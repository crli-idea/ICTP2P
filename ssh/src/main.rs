mod client;
mod server;
mod terminal;
mod transport;
mod web;

use peer::{Client, Result, Service};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::Duration,
};
use tokio::{runtime::Handle, sync::oneshot, task::JoinHandle};
use transport::Target;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    session_minutes: u64,
}
struct Share {
    ready: Arc<AtomicBool>,
    task: JoinHandle<()>,
}
impl Drop for Share {
    fn drop(&mut self) {
        self.task.abort()
    }
}
struct App {
    web: Arc<local_web::Access>,
    life: Duration,
    runtime: Handle,
    client: Mutex<Option<Client>>,
    shares: Mutex<BTreeMap<Target, Share>>,
    last_error: Arc<Mutex<Option<&'static str>>>,
    slots: tokio::sync::Semaphore,
}
impl App {
    fn peer(&self) -> Result<Client> {
        self.client.lock().unwrap().clone().ok_or("not_ready")
    }
    fn authorize(&self, op: &str, target: Target) -> Result<Value> {
        if !target.valid() {
            return Err("invalid_device");
        }
        let mut shares = self.shares.lock().unwrap();
        shares.retain(|_, s| !s.task.is_finished());
        if op == "revoke" {
            shares.remove(&target);
            return Ok(json!({"revoked":true}));
        }
        if !terminal::allowed() {
            return Err("elevated_user");
        }
        if shares.len() >= 4 || shares.contains_key(&target) {
            return Err("busy");
        }
        let ready = Arc::new(AtomicBool::new(false));
        let request = server::share(self.peer()?, target.clone(), ready.clone());
        let life = self.life;
        let last_error = self.last_error.clone();
        last_error.lock().unwrap().take();
        let task = self.runtime.spawn(async move {
            if let Ok(Err(err)) = tokio::time::timeout(life, request).await {
                let reason = err
                    .downcast_ref::<transport::ProviderError>()
                    .map_or("session_closed", |e| e.0);
                *last_error.lock().unwrap() = Some(reason);
            }
        });
        shares.insert(target, Share { ready, task });
        Ok(json!({"pending":true}))
    }
    fn status(&self) -> Value {
        let mut shares = self.shares.lock().unwrap();
        shares.retain(|_, s| !s.task.is_finished());
        let rows:Vec<_>=shares.iter().map(|(k,s)| {
            json!({"network":k.network,"device":k.device,"ready":s.ready.load(Ordering::Acquire)})
        }).collect();
        json!({"shares":rows,"can_share":terminal::allowed(),"minutes":self.life.as_secs()/60,
               "last_error":*self.last_error.lock().unwrap()})
    }
}

struct Ssh {
    app: Arc<App>,
    stop: Option<oneshot::Sender<()>>,
    thread: Option<thread::JoinHandle<()>>,
}
impl Drop for Ssh {
    fn drop(&mut self) {
        self.stop.take();
        if let Some(worker) = self.thread.take() {
            let _ = worker.join();
        }
    }
}
impl Service for Ssh {
    type Settings = Settings;
    fn validate(s: &Settings) -> Result<()> {
        if !(1..=120).contains(&s.session_minutes) {
            return Err("session_minutes");
        }
        Ok(())
    }
    fn start(s: Settings) -> Result<Self> {
        let rt = tokio::runtime::Builder::new_current_thread()
            .max_blocking_threads(8)
            .enable_all()
            .build()
            .map_err(|_| "runtime")?;
        let socket = rt
            .block_on(tokio::net::TcpListener::bind("127.0.0.1:0"))
            .map_err(|_| "bind")?;
        let app = Arc::new(App {
            web: local_web::Access::new(
                socket.local_addr().map_err(|_| "bind")?.port(),
                Duration::from_secs(s.session_minutes * 60),
            ),
            life: Duration::from_secs(s.session_minutes * 60),
            runtime: rt.handle().clone(),
            client: Mutex::default(),
            shares: Mutex::default(),
            last_error: Arc::default(),
            slots: tokio::sync::Semaphore::new(4),
        });
        let router = web::router(app.clone());
        let (stop, end) = oneshot::channel();
        let thread = thread::spawn(move || {
            rt.block_on(async {
                tokio::select! {
                    _=end=>{},
                    _=async{axum::serve(socket,router).await}=>{}
                }
            });
            rt.shutdown_background();
        });
        Ok(Self {
            app,
            stop: Some(stop),
            thread: Some(thread),
        })
    }
    fn connected(&mut self, c: Client) {
        *self.app.client.lock().unwrap() = Some(c)
    }
    fn call(&mut self, method: &str, params: &Value) -> Result<Value> {
        match method {
            "ssh.status" => Ok(self.app.status()),
            "ssh.url" => Ok(json!({"url":self.app.web.url()?})),
            "ssh.open" => {
                local_web::open(&self.app.web.url()?)?;
                Ok(json!({"opened":true}))
            }
            "ssh.allow" | "ssh.revoke" => self.app.authorize(
                method.trim_start_matches("ssh."),
                serde_json::from_value(params.clone()).map_err(|_| "target")?,
            ),
            _ => Err("unsupported"),
        }
    }
}
fn main() -> std::process::ExitCode {
    peer::run::<Ssh>("ssh", env!("CARGO_PKG_VERSION"))
}
