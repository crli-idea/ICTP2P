mod web;
mod worker;
use crate::{
    device::{self, Device},
    directory::{Registry, field},
    engine,
};
use peer::{Result, Service};
use reqwest::Url;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
    thread::JoinHandle,
    time::Instant,
};
use tokio::sync::{mpsc, oneshot};

#[derive(Clone, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    device_name: String,
    pub registry: String,
    pub seed: String,
    pub stun: bool,
}
impl Settings {
    pub fn name(&self) -> String {
        if !self.device_name.trim().is_empty() {
            return self.device_name.trim().into();
        }
        std::env::var("COMPUTERNAME")
            .or_else(|_| std::env::var("HOSTNAME"))
            .unwrap_or_else(|_| std::env::consts::OS.into())
    }
}
fn endpoint(input: &str, registry: bool) -> bool {
    let Ok(url) = Url::parse(input) else {
        return false;
    };
    if input.trim() != input
        || url.host().is_none()
        || url.port() == Some(0)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return false;
    }
    match (registry, url.scheme()) {
        (true, "https") => url.path() == "/ictp",
        (true, "http") => {
            url.path() == "/ictp" && url.host_str() == Some("127.0.0.1") && url.port().is_some()
        }
        (false, "wss") => url.path() == "/ictp/seed" && input.starts_with("wss://"),
        (false, "udp" | "tcp") => url.path().is_empty() && url.port().is_some(),
        _ => false,
    }
}

#[derive(Default)]
struct View {
    routes: BTreeMap<String, engine::Route>,
    status: Value,
    requests: Value,
    members: BTreeMap<String, Value>,
    tasks: BTreeMap<String, (Instant, Value)>,
}
type Shared = Arc<Mutex<View>>;
struct Job {
    id: String,
    op: String,
    params: Value,
}
#[derive(Clone)]
struct Actions {
    view: Shared,
    tx: mpsc::Sender<Job>,
    web: Arc<local_web::Access>,
}
pub struct Network {
    settings: Settings,
    actions: Actions,
    stop: Option<oneshot::Sender<()>>,
    thread: Option<JoinHandle<()>>,
}
impl Service for Network {
    type Settings = Settings;
    fn validate(s: &Settings) -> Result<()> {
        if s.name().len() > 100
            || s.name().chars().any(char::is_control)
            || s.name().starts_with('-')
        {
            return Err("device_name");
        }
        if !endpoint(&s.registry, true) {
            return Err("registry");
        }
        if !endpoint(&s.seed, false) {
            return Err("seed");
        }
        Ok(())
    }
    fn start(settings: Settings) -> Result<Self> {
        if !engine::installed() {
            return Err("missing_engine");
        }
        let path = std::env::current_exe().map_err(|_| "entry")?;
        let root = path.ancestors().nth(3).ok_or("entry")?;
        let dir = root
            .join("data/network")
            .join(device::digest(settings.registry.as_bytes()));
        std::fs::create_dir_all(&dir).map_err(|_| "storage")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))
                .map_err(|_| "storage")?;
        }
        let device = Device::load(&dir).map_err(|_| "identity")?;
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|_| "runtime")?;
        let reg = {
            let _scope = rt.enter();
            Registry::new(device, &settings)?
        };
        let view = Shared::default();
        let (tx, rx) = mpsc::channel(8);
        let (stop, end) = oneshot::channel();
        let state = worker::Worker::new(reg, settings.clone(), dir, view.clone())?;
        let socket = rt
            .block_on(tokio::net::TcpListener::bind("127.0.0.1:0"))
            .map_err(|_| "bind")?;
        let port = socket.local_addr().map_err(|_| "bind")?.port();
        let actions = Actions {
            view,
            tx,
            web: local_web::Access::new(port, std::time::Duration::from_secs(1800)),
        };
        let router = web::router(actions.clone());
        let thread = std::thread::spawn(move || {
            rt.block_on(async move {
                tokio::select! {
                    _=end=>{},
                    _=state.run(rx)=>{},
                    _=async{axum::serve(socket,router).await}=>{}
                }
            })
        });
        Ok(Self {
            settings,
            actions,
            stop: Some(stop),
            thread: Some(thread),
        })
    }
    fn reload(&mut self, s: Settings) -> Result<()> {
        if self.settings != s {
            *self = Self::start(s)?;
        }
        Ok(())
    }
    fn call(&mut self, method: &str, params: &Value) -> Result<Value> {
        if self.thread.as_ref().is_none_or(|h| h.is_finished()) {
            return Err("worker_stopped");
        }
        let op = method.strip_prefix("network.").ok_or("unsupported")?;
        match op {
            "url" => Ok(json!({"url":self.actions.web.url()?})),
            "open" => {
                local_web::open(&self.actions.web.url()?)?;
                Ok(json!({"opened":true}))
            }
            _ => self.actions.execute(op, params),
        }
    }
}
impl Actions {
    fn execute(&self, op: &str, params: &Value) -> Result<Value> {
        let mut v = self.view.lock().map_err(|_| "worker")?;
        v.tasks.retain(|_, (t, _)| t.elapsed().as_secs() < 120);
        match op {
            "status" if params.get("task").is_some() => {
                let key = field(params, "task")?;
                let reply = v.tasks.get(key).ok_or("unknown_task")?.1.clone();
                if reply["done"] == true {
                    v.tasks.remove(key);
                }
                Ok(reply)
            }
            "status" => Ok(v.status.clone()),
            "list" => Ok(v.status["networks"].clone()),
            "devices" => v
                .members
                .get(field(params, "network")?)
                .cloned()
                .ok_or("unknown_network"),
            "connect" | "accept" => {
                let route = v
                    .routes
                    .get(field(params, "network")?)
                    .ok_or("network_offline")?;
                route.open(op, params)
            }
            "requests" => Ok(v.requests.clone()),
            "sync" | "create" | "join" | "invite" | "approve" | "reject" | "resume"
            | "disconnect" => {
                if v.tasks.len() >= 32 {
                    return Err("busy");
                }
                let id = device::random_id().map_err(|_| "random")?;
                self.tx
                    .try_send(Job {
                        id: id.clone(),
                        op: op.into(),
                        params: params.clone(),
                    })
                    .map_err(|_| "busy")?;
                v.tasks
                    .insert(id.clone(), (Instant::now(), json!({"done":false})));
                Ok(json!({"task":id}))
            }
            _ => Err("unsupported"),
        }
    }
}
impl Drop for Network {
    fn drop(&mut self) {
        if let Some(tx) = self.stop.take() {
            let _ = tx.send(());
        }
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

#[test]
fn only_trusted_registry_schemes() {
    assert!(endpoint("https://example.test/ictp", true));
    assert!(endpoint("http://127.0.0.1:5500/ictp", true));
    assert!(!endpoint("http://external.test/ictp", true));
    assert!(!endpoint("https://user:pass@example.test/ictp", true));
    assert!(!endpoint("wss://example.test/admin", false));
    assert!(endpoint("udp://127.0.0.1:11010", false));
}
