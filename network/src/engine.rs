mod gateway;
pub use gateway::Route;
mod process;
mod seed;
use crate::{directory::Group, service::Settings};
pub use process::installed;
use serde_json::{Value, json};
use std::{
    net::{TcpListener, UdpSocket},
    process::Stdio,
    time::Duration,
};
use tokio::{
    sync::watch,
    task::JoinHandle,
    time::{sleep, timeout},
};

#[derive(Clone, Default)]
struct State {
    phase: &'static str,
    peers: Vec<Value>,
}
impl State {
    fn phase(phase: &'static str) -> Self {
        Self {
            phase,
            peers: vec![],
        }
    }
}
pub struct Link {
    pub route: Route,
    revision: u64,
    epoch: u64,
    membership: String,
    view: watch::Receiver<State>,
    task: JoinHandle<()>,
}
impl Drop for Link {
    fn drop(&mut self) {
        self.task.abort()
    }
}

impl Link {
    pub fn current(&self, g: &Group) -> bool {
        self.revision == g.revision && self.epoch == g.epoch && self.membership == g.me.membership
    }
    pub fn start(group: &Group, s: &Settings, device: &crate::device::Device) -> Self {
        let (route, mut gateway) = gateway::Gateway::new(group, device);
        let (tx, view) = watch::channel(State::phase("starting"));
        let config = s.clone();
        let ip = group.me.ip.to_string();
        let key = group.secret.clone();
        let task = tokio::spawn(async move {
            for delay in [1, 3, 10] {
                let reason = run(&config, &ip, &key, &tx, &mut gateway)
                    .await
                    .err()
                    .unwrap_or("exited");
                tx.send_replace(State::phase(reason));
                sleep(Duration::from_secs(delay)).await;
            }
            tx.send_replace(State::phase("retry_limit"));
        });
        Self {
            route,
            revision: group.revision,
            epoch: group.epoch,
            membership: group.me.membership.clone(),
            view,
            task,
        }
    }
    pub fn summary(&self) -> Value {
        let view = self.view.borrow();
        let seed = view
            .peers
            .iter()
            .any(|r| r["cost"] == "p2p" && r["ipv4"] == "");
        json!({"engine":view.phase,"seed":seed})
    }
    pub fn direct(&self, ip: std::net::Ipv4Addr) -> Option<Value> {
        let view = self.view.borrow();
        let ip = ip.to_string();
        let p = view
            .peers
            .iter()
            .find(|v| v["ipv4"] == ip && v["cost"] == "p2p")?;
        Some(json!({"transport":p["tunnel_proto"],"latency_ms":p["lat_ms"],"loss":p["loss_rate"]}))
    }
}

async fn run(
    s: &Settings,
    ip: &str,
    key: &str,
    tx: &watch::Sender<State>,
    gateway: &mut gateway::Gateway,
) -> peer::Result<()> {
    let seed = seed::Seed::start(&s.seed)
        .await
        .map_err(|_| "seed_failed")?;
    let rpc = TcpListener::bind("127.0.0.1:0")
        .and_then(|s| s.local_addr())
        .map_err(|_| "rpc_bind")?
        .to_string();
    let udp = UdpSocket::bind("0.0.0.0:0")
        .and_then(|s| s.local_addr())
        .map_err(|_| "udp_bind")?
        .port();
    let hash = openssl::sha::sha256(key.as_bytes());
    let name = hash[..12]
        .iter()
        .map(|v| format!("{v:02x}"))
        .collect::<String>();
    let port = gateway.port();
    let mut cmd = process::command("core");
    // The group secret never appears on the command line or in shared YAML.
    cmd.env("ET_NETWORK_SECRET", key).args([
        "--network-name",
        &format!("ictp-{name}"),
        "--ipv4",
        &format!("{ip}/24"),
        "--listeners",
        &format!("udp://0.0.0.0:{udp}"),
        "--rpc-portal",
        &rpc,
        "--peers",
        &seed.uri,
        "--hostname",
        &s.name(),
        // The TLS shim and isolated seeds both listen on loopback.
        "--bind-device",
        "false",
        "--no-tun",
        "--use-smoltcp",
        "--disable-upnp",
        "--disable-ipv6",
        "--tcp-whitelist",
        &port.to_string(),
        "--udp-whitelist",
        "0",
        "--disable-relay-data",
        "--relay-network-whitelist",
        "--p2p-only",
    ]);
    if !s.stun {
        cmd.args(["--stun-servers", "--tcp-stun-servers"]);
    }
    let streams = gateway.run(&mut cmd, tx.subscribe()).await?;
    tokio::pin!(streams);
    let (mut child, _lifetime) = process::launch(cmd).map_err(|_| "spawn_failed")?;
    tx.send_replace(State::phase("starting"));
    let mut missed = 0;
    loop {
        tokio::select! {
            _=&mut streams=>return Err("gateway_exit"),
            _=child.wait()=>return Err("engine_exit"),
            _=sleep(Duration::from_millis(if missed==0 && tx.borrow().phase=="ready"{2000}else{450}))=>{}
        }
        match sample(&rpc, ip).await {
            Some(peers) => {
                missed = 0;
                tx.send_replace(State {
                    phase: "ready",
                    peers,
                });
            }
            None => {
                missed += 1;
                tx.send_replace(State::phase("waiting_rpc"));
                if missed >= 10 {
                    return Err("rpc_failure");
                }
            }
        }
    }
}

async fn sample(rpc: &str, ip: &str) -> Option<Vec<Value>> {
    let mut cli = process::command("cli");
    cli.stdout(Stdio::piped())
        .args(["-p", rpc, "-o", "json", "peer"]);
    let out = timeout(Duration::from_millis(1400), cli.output())
        .await
        .ok()?
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let rows: Vec<Value> = serde_json::from_slice(&out.stdout).ok()?;
    rows.iter()
        .any(|v| v["cost"] == "Local" && v["ipv4"] == ip)
        .then_some(rows)
}
