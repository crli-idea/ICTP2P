use super::{App, Error, Registry, bad, denied, error, header, now, protocol};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use subtle::ConstantTimeEq;

pub fn routes() -> Router<App> {
    const JOIN: &str = "<!doctype html><html lang=zh-CN><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><title>加入 ICTP2P</title><link rel=stylesheet href=/console.css><main class=login><h1>加入 ICTP2P</h1><p>复制地址栏里的完整链接，在客户端选择「加入网络」，粘贴链接后等待邀请方确认。</p></main></html>";
    Router::new()
        .route("/", get(async || Html(include_str!("../web/index.html"))))
        .route(
            "/console.css",
            get(async || {
                (
                    [("content-type", "text/css; charset=utf-8")],
                    include_str!("../web/console.css"),
                )
            }),
        )
        .route(
            "/console.js",
            get(async || {
                (
                    [("content-type", "text/javascript; charset=utf-8")],
                    include_str!("../web/console.js"),
                )
            }),
        )
        .route("/ictp/join", get(async || Html(JOIN)))
        .route("/api/v1/auth/login", post(login))
        .route("/ictp/console/logout", post(logout))
        .route("/ictp/console/networks", get(summary))
        .route("/ictp/console/rename", post(rename))
        .layer(DefaultBodyLimit::max(2048))
}
fn same_origin(h: &HeaderMap) -> Result<(), Error> {
    if header(h, "x-ictp-console") != "1"
        || header(h, "origin") != format!("https://{}", header(h, "host"))
    {
        return Err(denied());
    }
    Ok(())
}
fn session(h: &HeaderMap, r: &Registry) -> Result<String, Error> {
    let token = header(h, "cookie")
        .split(';')
        .find_map(|s| s.trim().strip_prefix("__Host-ictp="))
        .ok_or_else(denied)?;
    let id = protocol::digest(token.as_bytes());
    if r.sessions.get(&id).is_some_and(|expiry| *expiry > now()) {
        Ok(id)
    } else {
        Err(denied())
    }
}
fn cookie(value: &str, life: u64) -> Response {
    (
        [(
            "set-cookie",
            format!(
                "__Host-ictp={value}; Path=/; Max-Age={life}; Secure; HttpOnly; SameSite=Strict"
            ),
        )],
        Json(json!({"ok":true})),
    )
        .into_response()
}
#[derive(Deserialize)]
struct Login {
    username: String,
    password: String,
}
async fn login(
    State(app): State<App>,
    h: HeaderMap,
    Json(input): Json<Login>,
) -> Result<Response, Error> {
    same_origin(&h)?;
    let mut r = app.lock().await;
    let at = now();
    r.limit("login", &h, 8, at)?;
    if !bool::from(
        r.admin
            .as_bytes()
            .ct_eq(protocol::digest(input.password.as_bytes()).as_bytes()),
    ) || input.username != "admin"
    {
        return Err(error(StatusCode::FORBIDDEN, "账号或密码有误"));
    }
    if let Ok(old) = session(&h, &r) {
        r.sessions.remove(&old);
    }
    if r.sessions.len() >= 128 {
        return Err(error(StatusCode::TOO_MANY_REQUESTS, "登录会话过多"));
    }
    let key = protocol::random();
    let life = 8 * 3600;
    r.sessions
        .insert(protocol::digest(key.as_bytes()), at + life);
    Ok(cookie(&key, life))
}
async fn logout(State(app): State<App>, h: HeaderMap) -> Result<Response, Error> {
    same_origin(&h)?;
    let mut r = app.lock().await;
    if let Ok(id) = session(&h, &r) {
        r.sessions.remove(&id);
    }
    Ok(cookie("", 0))
}
fn inventory(r: &Registry) -> Value {
    let mut nets: Vec<_> = r.db.networks.values().collect();
    nets.sort_by_key(|n| n.subnet);
    let networks: Vec<_> = nets
        .into_iter()
        .map(|n| {
            let mut members: Vec<_> = n.members.iter().collect();
            members.sort_by_key(|(_, m)| m.ip.parse::<std::net::Ipv4Addr>().ok());
            let rows: Vec<_> = members
                .into_iter()
                .map(|(id, m)| {
                    json!({
                        "ID": id, "Name": m.name, "IP": m.ip,
                        "Owner": id == &n.owner, "Inviter": m.invite,
                        "LastSync": r.last.get(&m.membership).copied().unwrap_or(0)
                    })
                })
                .collect();
            json!({
                "ID": n.id, "Label": n.label, "Subnet": format!("10.203.{}.0/24", n.subnet),
                "Revision": n.revision, "Members": rows
            })
        })
        .collect();
    json!({"networks":networks,"now":now()})
}
async fn summary(State(app): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let r = app.lock().await;
    session(&h, &r)?;
    Ok(Json(inventory(&r)))
}
#[derive(Deserialize)]
struct Rename {
    network: String,
    label: String,
    revision: u64,
}
async fn rename(
    State(app): State<App>,
    h: HeaderMap,
    Json(input): Json<Rename>,
) -> Result<Json<Value>, Error> {
    same_origin(&h)?;
    let mut r = app.lock().await;
    session(&h, &r)?;
    let label = protocol::name(&input.label).map_err(bad)?;
    let mut next = r.db.clone();
    let n = next
        .networks
        .get_mut(&input.network)
        .ok_or_else(|| bad("网络不存在"))?;
    if n.revision != input.revision {
        return Err(error(StatusCode::CONFLICT, "网络已发生变化，请刷新后重试"));
    }
    n.label = label.into();
    n.revision += 1;
    r.commit(next).await?;
    Ok(Json(inventory(&r)))
}
