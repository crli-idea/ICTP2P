//! A download-only loopback adapter. stdin is owned by the local bridge.
//! Incoming streams terminate at the reserved, token-protected download gate.
use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use quinn::{
    ClientConfig, Connection, Endpoint, ServerConfig, TransportConfig,
    rustls::{RootCertStore, pki_types::PrivatePkcs8KeyDer},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    net::{Ipv4Addr, SocketAddr},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{self, AsyncBufReadExt, BufReader},
    net::{TcpListener, TcpStream},
    sync::{Mutex, Semaphore},
    time::timeout,
};
fn local(port: u16) -> SocketAddr {
    (Ipv4Addr::LOCALHOST, port).into()
}
fn transport() -> Arc<TransportConfig> {
    let mut cfg = TransportConfig::default();
    cfg.mtu_discovery_config(None)
        .initial_mtu(1200)
        .send_window(512 * 1024)
        .max_concurrent_uni_streams(0u32.into())
        .max_concurrent_bidi_streams(32u32.into());
    Arc::new(cfg)
}
async fn pump(mut tcp: TcpStream, (tx, rx): (quinn::SendStream, quinn::RecvStream)) -> Result<()> {
    tcp.set_nodelay(true)?;
    let mut stream = io::join(rx, tx);
    io::copy_bidirectional(&mut tcp, &mut stream).await?;
    Ok(())
}
async fn listen(endpoint: Endpoint, port: u16) {
    let slots = Arc::new(Semaphore::new(64));
    while let Some(inc) = endpoint.accept().await {
        let Ok(guard) = slots.clone().try_acquire_owned() else {
            inc.refuse();
            continue;
        };
        tokio::spawn(async move {
            let _guard = guard;
            let Ok(Ok(c)) = timeout(Duration::from_secs(8), inc).await else {
                return;
            };
            while let Ok(stream) = c.accept_bi().await {
                tokio::spawn(async move {
                    if let Ok(t) = TcpStream::connect(local(port)).await {
                        let _ = pump(t, stream).await;
                    }
                });
            }
        });
    }
}
async fn forward(cmd: &Value) -> Result<(u16, tokio::task::JoinHandle<()>)> {
    let p = u16::try_from(cmd["port"].as_u64().unwrap_or_default())?;
    ensure!(p >= 1024);
    let bytes = STANDARD.decode(cmd["cert"].as_str().unwrap_or_default())?;
    ensure!(bytes.len() <= 2048);
    let mut roots = RootCertStore::empty();
    roots.add(bytes.into())?;
    let mut client = ClientConfig::with_root_certificates(Arc::new(roots))?;
    client.transport_config(transport());
    let mut ep = Endpoint::client(local(0))?;
    ep.set_default_client_config(client);
    let server = TcpListener::bind(local(0)).await?;
    let bound = server.local_addr()?.port();
    let connection = Arc::new(Mutex::new(None::<Connection>));
    let task = tokio::spawn(async move {
        let slots = Arc::new(Semaphore::new(32));
        while let Ok((tcp, _)) = server.accept().await {
            let Ok(guard) = slots.clone().try_acquire_owned() else {
                continue;
            };
            let pool = connection.clone();
            let endpoint = ep.clone();
            tokio::spawn(async move {
                let _guard = guard;
                let connect = async {
                    let mut slot = pool.lock().await;
                    if slot.as_ref().is_none_or(|c| c.close_reason().is_some()) {
                        *slot = Some(endpoint.connect(local(p), "download.ictp.invalid")?.await?);
                    }
                    let c = slot.as_ref().unwrap().clone();
                    drop(slot);
                    Ok::<_, anyhow::Error>(c.open_bi().await?)
                };
                if let Ok(Ok(stream)) = timeout(Duration::from_secs(5), connect).await {
                    let _ = pump(tcp, stream).await;
                }
            });
        }
    });
    Ok((bound, task))
}
#[tokio::main(worker_threads = 2)]
async fn main() -> Result<()> {
    let port: u16 = std::env::args().nth(1).unwrap_or_default().parse()?;
    ensure!(port >= 1024);
    let id = rcgen::generate_simple_self_signed(vec!["download.ictp.invalid".into()])?;
    let mut server = ServerConfig::with_single_cert(
        vec![id.cert.der().clone()],
        PrivatePkcs8KeyDer::from(id.key_pair.serialize_der()).into(),
    )?;
    server.transport_config(transport());
    let endpoint = Endpoint::server(server, local(port))?;
    tokio::spawn(listen(endpoint, port));
    println!("{}", json!({"cert":STANDARD.encode(id.cert.der())}));
    let mut stdin = BufReader::new(io::stdin()).lines();
    let mut routes = HashMap::new();
    while let Some(line) = stdin.next_line().await? {
        let data: Value = serde_json::from_str(&line)?;
        let key = data["port"].as_u64().unwrap_or_default();
        if routes.len() >= 256 && !routes.contains_key(&key) {
            println!("{{}}");
            continue;
        }
        match forward(&data).await {
            Ok((port, task)) => {
                if let Some(old) = routes.insert(key, task) {
                    old.abort();
                }
                println!("{}", json!({"port":port}));
            }
            Err(_) => println!("{{}}"),
        }
    }
    Ok(())
}
