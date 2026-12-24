mod console;
mod protocol;
use axum::{
    Json,
    body::Bytes,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    response::Response,
    routing::post,
};
use protocol::Db;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::Mutex;

type App = Arc<Mutex<Registry>>;
type Error = (StatusCode, Json<Value>);
fn error(code: StatusCode, msg: &str) -> Error {
    (code, Json(json!({"error":msg})))
}
fn bad(msg: &str) -> Error {
    error(StatusCode::BAD_REQUEST, msg)
}
fn denied() -> Error {
    error(StatusCode::FORBIDDEN, "请先登录管理员账号")
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}
fn header<'a>(h: &'a HeaderMap, key: &str) -> &'a str {
    h.get(key).and_then(|x| x.to_str().ok()).unwrap_or("")
}
struct Registry {
    db: Db,
    seen: HashMap<String, u64>,
    last: HashMap<String, u64>,
    rates: HashMap<String, u32>,
    minute: u64,
    admin: String,
    sessions: HashMap<String, u64>,
}
impl Registry {
    fn limit(&mut self, bucket: &str, h: &HeaderMap, max: u32, at: u64) -> Result<(), Error> {
        if self.minute != at / 60 {
            self.minute = at / 60;
            self.rates.clear();
            self.seen.retain(|_, t| *t > at);
            self.sessions.retain(|_, t| *t > at);
        }
        let key = format!("{bucket}/{}", header(h, "x-forwarded-for"));
        let requests = self.rates.entry(key).or_default();
        *requests += 1;
        if *requests > max || self.seen.len() > 30000 {
            return Err(error(StatusCode::TOO_MANY_REQUESTS, "请求过多，请稍后重试"));
        }
        Ok(())
    }
    async fn commit(&mut self, next: Db) -> Result<(), Error> {
        let data = serde_json::to_vec(&next).map_err(|_| bad("无法编码网络数据"))?;
        // Keep the file swap and in-memory commit in one non-cancellable section.
        tokio::task::block_in_place(move || -> anyhow::Result<()> {
            use std::io::Write;
            let mut f = tempfile::NamedTempFile::new_in(".")?;
            f.write_all(&data)?;
            f.as_file().sync_all()?;
            f.persist("registry.json")?;
            Ok(())
        })
        .map_err(|_| error(StatusCode::INTERNAL_SERVER_ERROR, "无法保存网络"))?;
        let active: std::collections::HashSet<_> = next
            .networks
            .values()
            .flat_map(|n| n.members.values().map(|m| &m.membership))
            .collect();
        self.last.retain(|k, _| active.contains(k));
        self.db = next;
        Ok(())
    }
}
async fn device(State(app): State<App>, h: HeaderMap, raw: Bytes) -> Result<Json<Value>, Error> {
    if h.contains_key("origin") {
        return Err(denied());
    }
    let at = now();
    app.lock().await.limit("device", &h, 480, at)?;
    let (q, id) = protocol::authenticate(&raw, header(&h, "x-device-signature"), at)
        .map_err(|m| error(StatusCode::FORBIDDEN, m))?;
    let mut r = app.lock().await;
    if r.seen.contains_key(&q.nonce) || r.db.used.get(&q.nonce).is_some_and(|t| *t > at) {
        return Err(error(StatusCode::CONFLICT, "重复请求"));
    }
    r.seen.insert(q.nonce.clone(), q.time + 91);
    if q.op == "sync" {
        let Registry { db, last, .. } = &mut *r;
        for n in db.networks.values() {
            if let Some(m) = n.members.get(&id) {
                last.insert(m.membership.clone(), at);
            }
        }
        return Ok(Json(db.view(&id, at)));
    }
    if q.op == "create" {
        r.limit("new", &h, 6, at)?;
    }
    let mut next = r.db.clone();
    let reply = next.update(q, &id, at).map_err(bad)?;
    r.commit(next).await?;
    Ok(Json(reply))
}
async fn headers(req: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let mut res = next.run(req).await;
    for (k, v) in [
        ("cache-control", "no-store"),
        ("x-content-type-options", "nosniff"),
        ("referrer-policy", "no-referrer"),
        (
            "content-security-policy",
            "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",
        ),
    ] {
        res.headers_mut().insert(k, v.parse().unwrap());
    }
    res
}
#[tokio::main(worker_threads = 2)]
async fn main() -> anyhow::Result<()> {
    let db = match std::fs::read("registry.json") {
        Ok(b) => serde_json::from_slice::<Db>(&b)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Db::default(),
        Err(e) => return Err(e.into()),
    };
    for (id, n) in &db.networks {
        anyhow::ensure!(
            id == &n.id
                && n.members.contains_key(&n.owner)
                && n.members.values().all(|d| !d.membership.is_empty()),
            "Invalid membership records"
        )
    }
    let password = std::fs::read_to_string("admin-password")?;
    anyhow::ensure!(
        password.trim().len() >= 16,
        "Set admin-password before starting"
    );
    let state = Arc::new(Mutex::new(Registry {
        db,
        admin: protocol::digest(password.trim().as_bytes()),
        last: HashMap::new(),
        seen: HashMap::new(),
        rates: HashMap::new(),
        minute: 0,
        sessions: HashMap::new(),
    }));
    let router = console::routes()
        .route("/ictp/v1", post(device))
        .layer(DefaultBodyLimit::max(96 * 1024))
        .layer(axum::middleware::from_fn(headers))
        .with_state(state);
    let addr = std::env::var("ICTP_REGISTRY_LISTEN").unwrap_or_else(|_| "127.0.0.1:11211".into());
    axum::serve(tokio::net::TcpListener::bind(addr).await?, router).await?;
    Ok(())
}
