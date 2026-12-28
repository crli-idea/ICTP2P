//! One authenticated service stream per short-lived, local capability.
mod tls;

use super::State;
use crate::{
    device::Device,
    directory::{Group, Member},
};
use anyhow::{Context, Result, ensure};
use std::{
    collections::BTreeMap,
    net::TcpListener as Reservation,
    sync::{Arc, Mutex},
};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{mpsc, oneshot, watch},
    task::JoinSet,
    time::{Duration, timeout},
};
use tokio_openssl::SslStream;

const LIMIT: Duration = Duration::from_secs(8);
type Wire = SslStream<TcpStream>;
type Key = (String, String);
type Pending = Arc<Mutex<BTreeMap<Key, Option<oneshot::Sender<Wire>>>>>;
mod route;
use route::Request;
pub use route::Route;

pub struct Gateway {
    port: u16,
    rx: mpsc::Receiver<Request>,
    identity: Device,
    members: Arc<BTreeMap<String, Member>>,
    tag: String,
}
impl Gateway {
    pub fn new(g: &Group, d: &Device) -> (Route, Self) {
        let (tx, rx) = mpsc::channel(16);
        let mut members = g.members.clone();
        members.remove(&d.id);
        let members = Arc::new(members);
        (
            Route::new(tx, members.clone()),
            Self {
                port: g.me.port,
                rx,
                identity: d.clone(),
                members,
                tag: format!("tg/1/{}/{}/", g.id, g.epoch),
            },
        )
    }
    pub fn port(&self) -> u16 {
        self.port
    }
    pub async fn run(
        &mut self,
        cmd: &mut tokio::process::Command,
        state: watch::Receiver<State>,
    ) -> peer::Result<impl Future<Output = ()> + '_> {
        let listener = TcpListener::bind(("127.0.0.1", self.port))
            .await
            .map_err(|_| "gateway_bind")?;
        let auth = tls::Auth::new(&self.identity, self.members.clone(), self.tag.clone())
            .map_err(|_| "gateway_tls")?;
        let mut reservations = Vec::new();
        let mut forwards = BTreeMap::new();
        for (id, peer) in self.members.iter() {
            let socket = Reservation::bind("127.0.0.1:0").map_err(|_| "forward_bind")?;
            let addr = socket.local_addr().map_err(|_| "forward_bind")?;
            cmd.arg("--port-forward")
                .arg(format!("tcp://{addr}/{}:{}", peer.ip, peer.port));
            reservations.push(socket);
            forwards.insert(id.clone(), addr);
        }
        let gateway = Broker {
            auth,
            pending: Pending::default(),
            state,
            forwards: Arc::new(forwards),
        };
        Ok(async move {
            let mut tasks = JoinSet::new();
            loop {
                tokio::select! {
                    Some(_)=tasks.join_next(),if !tasks.is_empty()=>{},
                    item=listener.accept(),if tasks.len()<48=>{
                        let Ok((socket,_))=item else {break};
                        let g=gateway.clone();
                        tasks.spawn(async move{let _=timeout(LIMIT,g.inbound(socket)).await;});
                    }
                    Some(request)=self.rx.recv(),if tasks.len()<40=>{
                        let g=gateway.clone();
                        tasks.spawn(async move{let _=g.local(request).await;});
                    }
                }
            }
        })
    }
}

struct Waiting {
    key: Key,
    pending: Pending,
}
impl Drop for Waiting {
    fn drop(&mut self) {
        self.pending.lock().unwrap().remove(&self.key);
    }
}

#[derive(Clone)]
struct Broker {
    auth: tls::Auth,
    pending: Pending,
    state: watch::Receiver<State>,
    forwards: Arc<BTreeMap<String, std::net::SocketAddr>>,
}
impl Broker {
    fn direct(&self, ip: &str) -> bool {
        self.state
            .borrow()
            .peers
            .iter()
            .any(|p| p["cost"] == "p2p" && p["ipv4"] == ip)
    }
    async fn inbound(&self, socket: TcpStream) -> Result<()> {
        let (key, wire) = self.auth.accept(socket).await?;
        let tx = self
            .pending
            .lock()
            .unwrap()
            .get_mut(&key)
            .and_then(Option::take)
            .context("not_shared")?;
        tx.send(wire).map_err(|_| anyhow::anyhow!("withdrawn"))
    }
    async fn local(self, r: Request) -> Result<()> {
        let Request { lease, channel } = r;
        tokio::select! {
            _ = lease.expired() => anyhow::bail!("stream_expired"),
            result = self.transfer(channel) => result
        }
    }
    async fn transfer(mut self, channel: route::Channel) -> Result<()> {
        let route::Channel {
            key,
            incoming,
            listener,
            ticket,
            proof,
            expires,
        } = channel;
        let member = self.auth.peer(&key.0)?;
        let ip = member.ip.to_string();
        ensure!(tokio::time::Instant::now() < expires);
        let mut local =
            tokio::time::timeout_at(expires, claim(listener, &ticket, &proof)).await??;

        let wire = if incoming {
            self.wait(&mut local, key).await?
        } else {
            ensure!(self.direct(&ip));
            let addr = self.forwards.get(&key.0).context("unknown_peer")?;
            let socket = timeout(LIMIT, TcpStream::connect(addr)).await??;
            socket.set_nodelay(true)?;
            timeout(LIMIT, self.auth.connect(socket, &key)).await??
        };
        ensure!(self.direct(&ip));
        local.write_u8(1).await?;
        // Abort both directions even if one endpoint stalls after losing its route.
        let (inbound, outbound) = local.split();
        let (reader, writer) = tokio::io::split(wire);
        tokio::select! {
            _=send(inbound,writer)=>{},
            _=receive(reader,outbound)=>{},
            _=async {while self.state.changed().await.is_ok() && self.direct(&ip) {}}=>{}
        }

        Ok(())
    }
    async fn wait(&self, local: &mut TcpStream, key: Key) -> Result<Wire> {
        let (tx, rx) = oneshot::channel();
        {
            let mut map = self.pending.lock().unwrap();
            ensure!(!map.contains_key(&key));
            map.insert(key.clone(), Some(tx));
        }
        // Cancellation (including lease expiry) must release this service slot.
        let slot = Waiting {
            key,
            pending: self.pending.clone(),
        };
        let wire = tokio::select! {
            r=rx=>r.context("withdrawn"),
            _=local.read_u8()=>anyhow::bail!("cancelled")
        }?;
        drop(slot);
        let mut wire = wire;
        wire.write_u8(1).await?;
        Ok(wire)
    }
}
async fn claim(listener: Reservation, ticket: &str, proof: &str) -> Result<TcpStream> {
    let listener = TcpListener::from_std(listener)?;
    let (mut stream, _) = listener.accept().await?;
    stream.set_nodelay(true)?;
    let mut supplied = [0; 43];
    stream.read_exact(&mut supplied).await?;
    ensure!(openssl::memcmp::eq(&supplied, ticket.as_bytes()));
    stream.write_all(proof.as_bytes()).await?;
    Ok(stream)
}

// A killed userspace TCP stack cannot send FIN. Empty frames carry liveness
// during idle terminal sessions; never resume an old stream after reconnect.
async fn send(mut src: impl AsyncRead + Unpin, mut dst: impl AsyncWrite + Unpin) -> Result<()> {
    let mut buf = [0; 16384];
    loop {
        let count = match timeout(Duration::from_secs(2), src.read(&mut buf)).await {
            Ok(Ok(0)) => return Ok(()),
            Ok(n) => n?,
            Err(_) => 0,
        };
        dst.write_u16(count as u16).await?;
        dst.write_all(&buf[..count]).await?;
        dst.flush().await?;
    }
}
async fn receive(mut src: impl AsyncRead + Unpin, mut dst: impl AsyncWrite + Unpin) -> Result<()> {
    let mut buf = [0; 16384];
    loop {
        let len = timeout(LIMIT, src.read_u16()).await?? as usize;
        ensure!(len <= buf.len());
        timeout(LIMIT, src.read_exact(&mut buf[..len])).await??;
        timeout(LIMIT, dst.write_all(&buf[..len])).await??;
    }
}
