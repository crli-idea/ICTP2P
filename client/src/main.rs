mod gateway;
mod groups;
mod identity;
mod network;
mod plugins;
mod sdk;
mod terminal;
use anyhow::{Context, Result, bail, ensure};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path as Route, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use identity::{Card, Identity, Peer, Store};
use network::NetworkManager;
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::PathBuf, sync::Arc};
use tokio::{net::TcpListener, sync::Mutex};
use tokio_util::sync::CancellationToken;
use tower_http::services::ServeDir;

fn random() -> String {
    B64.encode(rand::random::<[u8; 32]>())
}
type Resources = BTreeMap<String, (Value, CancellationToken)>;
struct PluginHost {
    store: Store,
    services: Resources,
    sessions: Resources,
    revoked: BTreeMap<String, CancellationToken>,
    connected: Option<CancellationToken>,
}
impl PluginHost {
    fn disconnect(&mut self) {
        if let Some(stop) = self.connected.take() {
            stop.cancel()
        }
        for (_, (_, stop)) in std::mem::take(&mut self.services) {
            stop.cancel()
        }
        for (_, (_, stop)) in std::mem::take(&mut self.sessions) {
            stop.cancel()
        }
    }
    fn change_peer(&mut self, action: &str, body: &Value, own: &str) -> Result<()> {
        let mut cfg = self.store.cfg.clone();
        let mut id = body["id"].as_str().unwrap_or_default().to_owned();
        if action == "pair" {
            let card = Card::decode(body["code"].as_str().unwrap_or_default())?;
            id = card.id();
            ensure!(id != own, "不能配对本机。");
            ensure!(
                !cfg.peers
                    .iter()
                    .any(|(k, p)| *k != id && p.card.ip == card.ip),
                "已有设备使用此 IP，请先移除旧配对。"
            );
            cfg.peers
                .entry(id.clone())
                .and_modify(|p| p.card = card.clone())
                .or_insert(Peer {
                    card,
                    grants: BTreeMap::new(),
                });
        } else if action == "forget" {
            cfg.peers.remove(&id).context("设备不存在")?;
        } else {
            let peer = cfg.peers.get_mut(&id).context("设备不存在")?;
            let grants: BTreeMap<String, String> = serde_json::from_value(body["grants"].clone())?;
            for (id, scope) in &grants {
                plugins::device_service(id)?;
                if id == "native-ssh" {
                    ensure!(
                        *scope == plugins::native_ssh::account()?,
                        "内置 SSH 仅可授权当前系统账号"
                    );
                } else if id == "ca" {
                    plugins::account(scope)?;
                    ensure!(grants.contains_key("ssh"), "请先允许 SSH");
                } else {
                    ensure!(scope == "allow", "无效权限");
                }
            }
            peer.grants = grants;
        }
        self.store.save(cfg)?;
        if let Some(stop) = self.revoked.remove(&id) {
            stop.cancel()
        }
        if action != "forget" {
            self.revoked.insert(id, CancellationToken::new());
        }
        Ok(())
    }
}
struct Client {
    host: Mutex<PluginHost>,
    identity: Identity,
    network: NetworkManager,
    dir: PathBuf,
    name: String,
    token: String,
    browser_link: Mutex<Option<(String, std::time::Instant)>>,
    port: u16,
    shutdown: CancellationToken,
    mutation: Mutex<()>,
    groups: groups::Groups,
    managed: bool,
}
type App = Arc<Client>;
fn data_dir() -> Result<PathBuf> {
    let path = if let Some(p) = std::env::var_os("ICTP_CLIENT_DIR") {
        PathBuf::from(p)
    } else if cfg!(windows) {
        PathBuf::from(std::env::var_os("LOCALAPPDATA").context("LOCALAPPDATA")?).join("ICTP2P")
    } else {
        PathBuf::from(std::env::var_os("HOME").context("HOME")?).join(".local/share/ictp2p")
    };
    std::fs::create_dir_all(&path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(path)
}
impl Client {
    fn host_ok(&self, headers: &HeaderMap) -> bool {
        let host = format!("127.0.0.1:{}", self.port);
        headers.get("host").is_some_and(|h| h == &host)
            && headers
                .get("origin")
                .is_none_or(|h| h == &format!("http://{host}"))
    }
    async fn snapshot(&self) -> Result<Value> {
        let mut v = self.network.call("state", Value::Null).await?;
        let h = self.host.lock().await;
        let config = &h.store.cfg;
        let n=config.network.clone().unwrap_or_else(||json!({"ip":"10.203.0.1","udp":11010,"pluginPort":19090,"port":8787,"seed":"wss://all.1663543.xyz/ictp/seed","quic":true}));
        let card = Card {
            name: self.name.clone(),
            ip: n["ip"].as_str().unwrap_or_default().to_owned(),
            port: n["pluginPort"].as_u64().unwrap_or(19090) as u16,
            cert: B64.encode(&self.identity.cert),
        };
        v["self"] =
            json!({"id":card.id(),"name":card.name,"code":card.encode(),"os":std::env::consts::OS});
        v["self"]["account"] = json!(plugins::native_ssh::account().ok());
        v["settings"] = n;
        v["peers"] = json!(config.peers);
        let mut catalog = Vec::new();
        for plugin in &plugins::PLUGINS {
            let mut entry: Value = serde_json::from_str(plugin.manifest)?;
            ensure!(entry["id"] == plugin.id, "Plugin ID mismatch");
            entry["name"] = json!(plugin.name);
            entry["action"] = json!(plugin.action);
            let (access, active) = match plugin.implementation {
                sdk::Builtin::Device(_) => ("device", h.services.get(plugin.id).map(|v| &v.0)),
                sdk::Builtin::Download => ("token", v.get("download")),
            };
            entry["access"] = json!(access);
            entry["active"] = json!(active);
            catalog.push(entry);
        }
        v["plugins"] = Value::Array(catalog);
        v["sessions"] = json!(h.sessions.values().map(|v| &v.0).collect::<Vec<_>>());
        Ok(v)
    }
}
async fn action(app: App, op: &str, d: Value) -> Result<Value> {
    if op == "state" {
        return app.snapshot().await;
    }
    let _guard = app.mutation.lock().await;
    match op {
        "connect" => {
            let ip = d["ip"].as_str().context("请填写虚拟 IP")?;
            let port = u16::try_from(d["pluginPort"].as_u64().unwrap_or_default())?;
            ensure!(port >= 1024, "插件入口端口无效");
            {
                let h = app.host.lock().await;
                ensure!(h.connected.is_none(), "已连接网络。");
                ensure!(
                    !h.store.cfg.peers.values().any(|p| p.card.ip == ip),
                    "IP 已分配给另一台设备。"
                );
            }
            let gate = TcpListener::bind(("127.0.0.1", port))
                .await
                .context("插件入口端口已被占用。")?;
            app.network.call("connect", d.clone()).await?;
            let stop = app.shutdown.child_token();
            let mut h = app.host.lock().await;
            let mut cfg = h.store.cfg.clone();
            cfg.network = Some(
                json!({"ip":ip,"port":d["port"],"pluginPort":port,"seed":d["seed"],"udp":d["udp"],"quic":d["quic"],"epoch":d["epoch"]}),
            );
            if let Err(e) = h.store.save(cfg) {
                drop(h);
                app.network.call("disconnect", Value::Null).await?;
                return Err(e);
            }
            h.connected = Some(stop.clone());
            tokio::spawn(gateway::listen(app.clone(), gate, stop));
        }
        "disconnect" | "quit" => {
            app.host.lock().await.disconnect();
            let result = app.network.call("disconnect", Value::Null).await;
            if op == "quit" {
                app.shutdown.cancel()
            }
            result?;
        }
        "pair" | "forget" | "grant" => {
            app.host
                .lock()
                .await
                .change_peer(op, &d, &identity::fingerprint(&app.identity.cert))?
        }
        "enable" | "disable" => {
            let id = d["plugin"].as_str().context("请选择插件")?;
            let service = plugins::device_service(id)?;
            let mut h = app.host.lock().await;
            if op == "enable" {
                ensure!(h.connected.is_some(), "请先连接网络。");
                ensure!(!h.services.contains_key(id), "插件已开启。");
                let settings = h.store.cfg.network.as_ref().unwrap();
                let mut reserved = vec![
                    app.port,
                    settings["port"].as_u64().unwrap() as u16,
                    settings["pluginPort"].as_u64().unwrap() as u16,
                ];
                reserved.extend(
                    h.sessions
                        .values()
                        .filter_map(|v| v.0["port"].as_u64().map(|p| p as u16)),
                );
                let cfg = service.start(&d, &app.dir, &reserved).await?;
                if app.managed {
                    let mut next = h.store.cfg.clone();
                    next.enabled
                        .insert(id.into(), json!({"plugin":id,"port":cfg["port"]}));
                    h.store.save(next)?;
                }
                h.services
                    .insert(id.into(), (cfg, CancellationToken::new()));
            } else {
                if app.managed {
                    let mut next = h.store.cfg.clone();
                    next.enabled.remove(id);
                    h.store.save(next)?;
                }
                if let Some((_, stop)) = h.services.remove(id) {
                    stop.cancel();
                }
            }
        }
        "open" => return gateway::open(app.clone(), &d).await,
        "caStatus" => {
            let user = d["account"].as_str().context("请填写目标账号")?;
            let host = app.host.lock().await;
            ensure!(host.services.contains_key("ca"), "请先开启 SSH CA");
            ensure!(
                host.store
                    .cfg
                    .peers
                    .values()
                    .any(|p| p.grants.get("ca").is_some_and(|v| v == user)),
                "请选择已授权的账号"
            );
            drop(host);
            return plugins::trust_status(&app.dir, user).await;
        }
        "desktop" => {
            let id = d["session"].as_str().context("缺少桌面会话")?;
            let (session, stop) = app
                .host
                .lock()
                .await
                .sessions
                .get(id)
                .cloned()
                .context("桌面会话已关闭")?;
            ensure!(
                session["plugin"] == "rdp" && !stop.is_cancelled(),
                "无效的桌面会话"
            );
            let result=app.network.call("desktop",json!({"port":session["port"],"origin":format!("http://127.0.0.1:{}",app.port),"id":id,"peer":session["id"]})).await?;
            let app = app.clone();
            let id = id.to_owned();
            tokio::spawn(async move {
                stop.cancelled().await;
                let _ = app.network.call("endDesktop", json!({"id":id})).await;
            });
            return Ok(result);
        }
        "close" => {
            if let Some((_, stop)) = app
                .host
                .lock()
                .await
                .sessions
                .remove(d["session"].as_str().unwrap_or_default())
            {
                stop.cancel()
            }
        }
        "download" | "stop" if app.managed => {
            let result = app.network.call(op, d.clone()).await?;
            let mut h = app.host.lock().await;
            let mut next = h.store.cfg.clone();
            if op == "stop" {
                next.enabled.remove("download");
            } else {
                next.enabled.insert("download".into(),json!({"role":d["role"],"coordinator":d["coordinator"],"up":d["up"],"down":d["down"],"allow":d["allow"],"restore":true}));
            }
            h.store.save(next)?;
            return Ok(result);
        }
        "download" | "stop" | "token" => return app.network.call(op, d).await,
        "agents" => return plugins::agents().await,
        _ => bail!("操作不存在"),
    }
    Ok(json!({}))
}
async fn handle(
    State(app): State<App>,
    Route(op): Route<String>,
    headers: HeaderMap,
    Json(d): Json<Value>,
) -> Response {
    if !app.host_ok(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    // Only a local browser can exchange the fragment. Consume it under the
    // lock, so simultaneous tabs cannot both redeem the same invitation.
    if op == "redeemBrowserLink" {
        let mut link = app.browser_link.lock().await;
        if headers.contains_key("origin")
            && link.as_ref().is_some_and(|(key, issued)| {
                issued.elapsed().as_secs() < 60 && d["ticket"].as_str() == Some(key.as_str())
            })
        {
            *link = None;
            return Json(json!({"token":app.token})).into_response();
        }
        return StatusCode::FORBIDDEN.into_response();
    }
    if !headers
        .get("authorization")
        .is_some_and(|v| v == &format!("Bearer {}", app.token))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    if op == "newBrowserLink" {
        let ticket = random();
        *app.browser_link.lock().await = Some((ticket.clone(), std::time::Instant::now()));
        return Json(json!({"ticket":ticket})).into_response();
    }
    match groups::route(app, &op, d).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(json!({"error":e.to_string()})),
        )
            .into_response(),
    }
}
#[tokio::main]
async fn main() -> Result<()> {
    let dir = data_dir()?;
    let (identity, store) = Store::load(&dir)?;
    let name = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "ICTP2P".into());
    let revoked = store
        .cfg
        .peers
        .keys()
        .cloned()
        .map(|id| (id, CancellationToken::new()))
        .collect();
    let host = Mutex::new(PluginHost {
        store,
        revoked,
        services: BTreeMap::new(),
        sessions: BTreeMap::new(),
        connected: None,
    });
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let shutdown = CancellationToken::new();
    let network = NetworkManager::new(&dir, &name, shutdown.clone())?;
    let app = Arc::new(Client {
        host,
        identity,
        network,
        dir,
        name,
        token: random(),
        browser_link: Mutex::new(None),
        port,
        shutdown: shutdown.clone(),
        mutation: Mutex::new(()),
        groups: Default::default(),
        managed: false,
    });
    groups::start(app.clone()).await?;
    let router=Router::new().route("/api/{op}",post(handle)).route("/terminal",get(terminal::upgrade)).layer(DefaultBodyLimit::max(16384))
        .fallback_service(ServeDir::new("panel")).with_state(app.clone()).layer(axum::middleware::from_fn(|req:axum::extract::Request,next:axum::middleware::Next|async move{
            let mut r=next.run(req).await;
            r.headers_mut().insert("content-security-policy","default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self' data: ws://127.0.0.1:*; frame-ancestors 'none'; base-uri 'none'; object-src 'none'".parse().unwrap());
            r.headers_mut().insert("cache-control","no-store".parse().unwrap());r
        }));
    println!("http://127.0.0.1:{port}/#{}", app.token);
    axum::serve(listener, router)
        .with_graceful_shutdown(shutdown.cancelled_owned())
        .await?;
    Ok(())
}
