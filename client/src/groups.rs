use super::*;
use tokio::time::{Duration, sleep};

#[derive(Default)]
pub struct Groups {
    // Serialize membership changes with the poller, never with peer I/O.
    change: Mutex<()>,
    clients: Mutex<BTreeMap<String, App>>,
    directory: Mutex<Value>,
    error: Mutex<String>,
}

pub async fn select(root: &App, d: &Value) -> Result<App> {
    match d["group"].as_str().unwrap_or_default() {
        "" => Ok(root.clone()),
        id => root
            .groups
            .clients
            .lock()
            .await
            .get(id)
            .cloned()
            .context("此网络已退出或尚未加载。"),
    }
}
async fn rpc(root: &App, op: &str, body: Value) -> Result<Value> {
    root.network
        .call("registry", json!({"op":op,"body":body}))
        .await
}
pub async fn start(root: App) -> Result<()> {
    *root.groups.directory.lock().await = json!({"networks":[],"incoming":[],"applying":[]});
    rpc(
        &root,
        "identity",
        json!({"cert":B64.encode(&root.identity.cert),"key":B64.encode(&root.identity.key)}),
    )
    .await?;
    if !root.managed && std::env::var_os("ICTP_UPDATE_EVENT").is_some() {
        let _ = root.network.call("update", json!({
            "op":"bootUpdate", "current":env!("CARGO_PKG_VERSION")
        })).await;
    }
    tokio::spawn(async move {
        loop {
            if root.shutdown.is_cancelled() {
                break;
            }
            if root.host.lock().await.store.cfg.registered {
                let _lock = root.groups.change.lock().await;
                let _ = sync(&root).await;
            }
            sleep(Duration::from_secs(5)).await;
        }
    });
    Ok(())
}
fn instance(root: &App, id: &str) -> Result<App> {
    use sha2::{Digest, Sha256};
    let dir = root
        .dir
        .join("networks")
        .join(format!("{:x}", Sha256::digest(id.as_bytes())));
    std::fs::create_dir_all(&dir)?;
    let (_, store) = Store::load(&dir)?;
    let revoked = store
        .cfg
        .peers
        .keys()
        .map(|id| (id.clone(), CancellationToken::new()))
        .collect();
    let shutdown = root.shutdown.child_token();
    Ok(Arc::new(Client {
        network: NetworkManager::new(&dir, &root.name, shutdown.clone())?,
        dir,
        shutdown,
        host: Mutex::new(PluginHost {
            store,
            revoked,
            services: BTreeMap::new(),
            sessions: BTreeMap::new(),
            connected: None,
        }),
        identity: root.identity.clone(),
        name: root.name.clone(),
        token: root.token.clone(),
        browser_link: Mutex::new(None),
        port: root.port,
        mutation: Mutex::new(()),
        groups: Default::default(),
        managed: true,
    }))
}
async fn reconcile(app: &App, n: &mut Value, secret: Value) -> Result<()> {
    let membership: BTreeMap<String, String> = serde_json::from_value(n["memberships"].take())?;
    let cards: BTreeMap<String, Card> = serde_json::from_value(n["peers"].take())?;
    let (old, restore, connected, paused) = {
        let _lock = app.mutation.lock().await;
        let mut h = app.host.lock().await;
        let mut cfg = h.store.cfg.clone();
        let own = identity::fingerprint(&app.identity.cert);
        ensure!(membership.contains_key(&own), "成员信息缺失");
        let fresh = cfg.memberships.get(&own) != membership.get(&own);
        let mut peers = BTreeMap::new();
        for (id, card) in cards {
            let card = Card::decode(&card.encode())?;
            ensure!(
                id == card.id() && membership.contains_key(&id),
                "设备身份不匹配"
            );
            let grants = cfg
                .peers
                .get(&id)
                .filter(|_| !fresh && cfg.memberships.get(&id) == membership.get(&id))
                .map(|p| p.grants.clone())
                .unwrap_or_default();
            peers.insert(id, Peer { card, grants });
        }
        if fresh {
            cfg.paused = false;
            cfg.enabled.clear();
        }
        if cfg.memberships != membership || json!(cfg.peers) != json!(peers) {
            let previous = std::mem::replace(&mut cfg.memberships, membership);
            cfg.peers = peers;
            h.store.save(cfg.clone())?;
            h.revoked.retain(|id, stop| {
                let keep = !fresh
                    && cfg.peers.contains_key(id)
                    && previous.get(id) == cfg.memberships.get(id);
                if !keep {
                    stop.cancel()
                };
                keep
            });
            for id in cfg.peers.keys() {
                h.revoked.entry(id.clone()).or_default();
            }
        }
        (
            cfg.network.unwrap_or_default(),
            cfg.enabled,
            h.connected.is_some(),
            cfg.paused,
        )
    };
    n["paused"] = json!(paused);
    if paused {
        return Ok(());
    }
    if connected
        && old["epoch"] == n["epoch"]
        && old["ip"] == n["ip"]
        && old["pluginPort"] == n["pluginPort"]
    {
        let host = app.host.lock().await;
        let missing: Vec<_> = restore
            .keys()
            .filter(|id| id.as_str() != "download" && !host.services.contains_key(*id))
            .cloned()
            .collect();
        if !missing.is_empty() {
            n["warning"] = json!(format!(
                "{} 未能恢复，请检查本机服务后重新开启。",
                missing.join("、")
            ));
        }
        return Ok(());
    }
    if connected {
        action(app.clone(), "disconnect", Value::Null).await?;
    }
    let udp = tokio::net::UdpSocket::bind("0.0.0.0:0")
        .await?
        .local_addr()?
        .port();
    let port = match old["port"].as_u64() {
        Some(p) => p as u16,
        None => TcpListener::bind("127.0.0.1:0").await?.local_addr()?.port(),
    };
    let seed = std::env::var("ICTP_MANAGED_SEED")
        .unwrap_or_else(|_| "wss://all.1663543.xyz/ictp/seed".into());
    action(app.clone(),"connect",json!({"ip":n["ip"],"udp":udp,"port":port,"pluginPort":n["pluginPort"],"secret":secret,"seed":seed,"quic":true,"epoch":n["epoch"]})).await?;
    for (id, cfg) in restore {
        let op = if id == "download" {
            "download"
        } else {
            "enable"
        };
        if let Err(e) = action(app.clone(), op, cfg).await {
            n["warning"] = json!(format!("{id} 未能恢复：{e}"));
        }
    }
    Ok(())
}
async fn sync(root: &App) -> Result<()> {
    let mut data = match rpc(root, "sync", Value::Null).await {
        Ok(v) => v,
        Err(e) => {
            *root.groups.error.lock().await = e.to_string();
            return Err(e);
        }
    };
    let nets = data["networks"].as_array_mut().context("网络清单无效")?;
    nets.sort_by_key(|n| n["label"].as_str().unwrap_or_default().to_string());
    let current = root.groups.clients.lock().await.clone();
    for (id, app) in current {
        if app.shutdown.is_cancelled() || !nets.iter().any(|n| n["id"] == id) {
            root.groups.clients.lock().await.remove(&id);
            let _ = action(app, "quit", Value::Null).await;
        }
    }
    for n in nets {
        let id = n["id"].as_str().context("缺少网络 ID")?.to_string();
        let app = {
            let mut apps = root.groups.clients.lock().await;
            if !apps.contains_key(&id) {
                apps.insert(id.clone(), instance(root, &id)?);
            }
            apps[&id].clone()
        };
        let secret = n["secret"].take();
        if let Err(e) = reconcile(&app, n, secret).await {
            n["warning"] = json!(e.to_string());
        }
        for key in ["secret", "peers", "memberships"] {
            n.as_object_mut().unwrap().remove(key);
        }
        n["running"] = json!(app.host.lock().await.connected.is_some());
    }
    *root.groups.directory.lock().await = data;
    root.groups.error.lock().await.clear();
    Ok(())
}
pub async fn route(root: App, op: &str, d: Value) -> Result<Value> {
    match op {
        "checkUpdate" | "updateStatus" | "installUpdate" | "setAutoUpdate" => {
            return root
                .network
                .call(
                    "update",
                    json!({"op":op,"current":env!("CARGO_PKG_VERSION"),"enabled":d["enabled"]}),
                )
                .await;
        }
        "create" | "join" | "invite" | "approve" | "reject" | "delegate" | "remove"
        | "dissolve" | "sync" => {
            let _lock = root.groups.change.lock().await;
            let result = if op == "sync" {
                json!({})
            } else {
                rpc(&root, op, d).await?
            };
            if matches!(op, "join" | "create") {
                let mut host = root.host.lock().await;
                let mut cfg = host.store.cfg.clone();
                cfg.registered = true;
                host.store.save(cfg)?;
            }
            if op != "invite" {
                sync(&root).await?;
            }
            return Ok(result);
        }
        "quit" => {
            let _lock = root.groups.change.lock().await;
            let clients = std::mem::take(&mut *root.groups.clients.lock().await);
            for app in clients.into_values() {
                let _ = action(app, "quit", Value::Null).await;
            }
            return action(root.clone(), "quit", Value::Null).await;
        }
        _ => {}
    }
    if op == "state" {
        let app = select(&root, &d).await.unwrap_or_else(|_| root.clone());
        let mut snapshot = app.snapshot().await?;
        snapshot["group"] = if app.managed {
            d["group"].clone()
        } else {
            json!("")
        };
        snapshot["version"] = json!(env!("CARGO_PKG_VERSION"));
        snapshot["directory"] = root.groups.directory.lock().await.clone();
        snapshot["syncError"] = json!(*root.groups.error.lock().await);
        return Ok(snapshot);
    }
    let app = select(&root, &d).await?;
    if app.managed {
        ensure!(
            !matches!(op, "pair" | "forget" | "connect"),
            "请通过网络邀请管理设备"
        );
        if matches!(op, "disconnect" | "resume") {
            let _lock = root.groups.change.lock().await;
            {
                let mut host = app.host.lock().await;
                let mut cfg = host.store.cfg.clone();
                cfg.paused = op == "disconnect";
                host.store.save(cfg)?;
            }
            if op == "disconnect" {
                action(app, "disconnect", Value::Null).await?;
            }
            sync(&root).await?;
            return Ok(json!({}));
        }
    }
    action(app, op, d).await
}
