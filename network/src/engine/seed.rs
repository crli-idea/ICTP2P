//! A single, certificate-checked upstream for the loopback WebSocket transport.
use anyhow::{Context, Result, ensure};
use reqwest::Url;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    task::{JoinHandle, JoinSet},
    time::{Duration, timeout},
};
pub struct Seed {
    pub uri: String,
    relay: Option<JoinHandle<()>>,
}
impl Drop for Seed {
    fn drop(&mut self) {
        if let Some(task) = self.relay.take() {
            task.abort()
        }
    }
}
impl Seed {
    pub async fn start(url: &str) -> Result<Self> {
        if !url.starts_with("wss://") {
            return Ok(Self {
                uri: url.into(),
                relay: None,
            });
        }
        let seed = Url::parse(url)?;
        let host = seed.host_str().context("host")?.to_owned();
        let port = seed.port().unwrap_or(443);
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let uri = format!("ws://{}/ictp/seed", listener.local_addr()?);
        let tls = tokio_native_tls::TlsConnector::from(
            tokio_native_tls::native_tls::TlsConnector::new()?,
        );
        let relay = tokio::spawn(async move {
            let mut sockets = JoinSet::new();
            loop {
                tokio::select! {
                    Some(_)=sockets.join_next(),if !sockets.is_empty()=>{},
                    result=listener.accept(),if sockets.len()<8=>{
                        let Ok((socket,_))=result else {break};
                        let (host,tls)=(host.clone(),tls.clone());
                        sockets.spawn(async move{bridge(socket,host,port,tls).await});
                    }
                }
            }
        });
        Ok(Self {
            uri,
            relay: Some(relay),
        })
    }
}
async fn bridge(
    socket: TcpStream,
    host: String,
    port: u16,
    tls: tokio_native_tls::TlsConnector,
) -> Result<()> {
    let mut local = BufReader::new(socket);
    let mut remote=timeout(Duration::from_secs(8),async{
        let mut raw=String::new();
        while !raw.ends_with("\r\n\r\n"){
            let size=(&mut local).take(8192-raw.len() as u64).read_line(&mut raw).await?;
            ensure!(size>0 && raw.len()<8192);
        }
        let mut lines=raw.lines();
        ensure!(lines.next()==Some("GET /ictp/seed HTTP/1.1"));
        let mut key=None;
        for (k,v) in lines.filter_map(|l|l.split_once(':')){
            ensure!(!k.eq_ignore_ascii_case("origin"));
            if k.eq_ignore_ascii_case("sec-websocket-key"){key=Some(v.trim());}
        }
        let key=key.context("key")?;
        ensure!(key.len()==24 && key.bytes().all(|b|b.is_ascii_alphanumeric()||b"+/=".contains(&b)));
        let tcp=TcpStream::connect((host.as_str(),port)).await?;
        let mut stream=tls.connect(&host,tcp).await?;
        stream.write_all(format!("GET /ictp/seed HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").as_bytes()).await?;
        Ok::<_,anyhow::Error>(stream)
    }).await??;
    tokio::io::copy_bidirectional(&mut local, &mut remote).await?;
    Ok(())
}
