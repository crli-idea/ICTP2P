use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Request, State},
    http::{HeaderMap, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
type Result<T> = std::result::Result<T, &'static str>;
pub type Api = std::result::Result<Json<Value>, StatusCode>;
const DENY: StatusCode = StatusCode::FORBIDDEN;

pub struct Access {
    address: String,
    life: Duration,
    tickets: Mutex<BTreeMap<String, Instant>>,
    sessions: Mutex<BTreeMap<String, Instant>>,
}
fn token() -> String {
    rand::random::<[u8; 32]>()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

impl Access {
    pub fn new(port: u16, life: Duration) -> Arc<Self> {
        Arc::new(Self {
            address: format!("127.0.0.1:{port}"),
            life,
            tickets: Mutex::default(),
            sessions: Mutex::default(),
        })
    }
    pub fn protect(self: &Arc<Self>, router: Router) -> Router {
        router
            .layer(DefaultBodyLimit::max(4096))
            .layer(middleware::from_fn_with_state(self.clone(), secure))
    }
    pub fn url(&self) -> Result<String> {
        let mut tickets = self.tickets.lock().unwrap();
        tickets.retain(|_, expires| *expires > Instant::now());
        if tickets.len() >= 16 {
            return Err("too_many_links");
        }
        let id = token();
        tickets.insert(id.clone(), Instant::now() + Duration::from_secs(60));
        Ok(format!("http://{}/#{id}", self.address))
    }
    pub fn check(&self, headers: &HeaderMap) -> std::result::Result<(), StatusCode> {
        let key = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.strip_prefix("Bearer "))
            .ok_or(DENY)?;
        if !self.valid(key) {
            return Err(DENY);
        }

        Ok(())
    }
    pub fn valid(&self, key: &str) -> bool {
        self.sessions
            .lock()
            .unwrap()
            .get(key)
            .is_some_and(|t| *t > Instant::now())
    }
    pub fn login(&self, input: &Value) -> Api {
        let expiry = self
            .tickets
            .lock()
            .unwrap()
            .remove(input["ticket"].as_str().ok_or(DENY)?)
            .ok_or(DENY)?;
        if expiry <= Instant::now() {
            return Err(DENY);
        }
        let mut sessions = self.sessions.lock().unwrap();
        sessions.retain(|_, t| *t > Instant::now());
        if sessions.len() >= 16 {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        let key = token();
        sessions.insert(key.clone(), Instant::now() + self.life);
        Ok(Json(json!({"token":key})))
    }
}
async fn secure(State(app): State<Arc<Access>>, req: Request, next: Next) -> Response {
    let headers = req.headers();
    let origin = format!("http://{}", app.address);
    let uses_origin =
        req.method() != axum::http::Method::GET || headers.contains_key(header::UPGRADE);
    if headers.get(header::HOST).is_none_or(|v| v != &app.address)
        || (uses_origin && headers.get(header::ORIGIN).is_none_or(|v| v != &origin))
    {
        return DENY.into_response();
    }
    let mut response = next.run(req).await;
    let h = response.headers_mut();
    h.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    h.insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    h.insert(header::CONTENT_SECURITY_POLICY,format!("default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://{}; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",app.address).parse().unwrap());
    response
}
pub fn open(url: &str) -> Result<()> {
    #[cfg(windows)]
    let (program, args) = ("rundll32.exe", vec!["url.dll,FileProtocolHandler", url]);
    #[cfg(unix)]
    let (program, args) = ("xdg-open", vec![url]);
    use std::process::{Command, Stdio};
    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "browser")?;
    thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tickets_and_sessions_belong_to_one_instance() {
        let first = Access::new(8000, Duration::from_secs(60));
        let restarted = Access::new(8000, Duration::from_secs(60));
        let url = first.url().unwrap();
        let input = json!({"ticket":url.split_once('#').unwrap().1});
        assert_eq!(restarted.login(&input).unwrap_err(), DENY);
        let Json(auth) = first.login(&input).unwrap();
        assert_eq!(first.login(&input).unwrap_err(), DENY);
        let token = auth["token"].as_str().unwrap();
        assert!(first.valid(token));
        assert!(!restarted.valid(token));
    }
}
