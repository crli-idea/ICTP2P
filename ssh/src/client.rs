use crate::transport::{Target, exchange};
use anyhow::{Result, ensure};
use axum::extract::ws::{Message, WebSocket};
use russh::{
    Channel, ChannelMsg, client,
    keys::{PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate},
};
use std::sync::Arc;
use tokio::{
    io::AsyncReadExt,
    net::TcpStream,
    time::{Duration, timeout},
};

struct Verify(PublicKey);
impl client::Handler for Verify {
    type Error = russh::Error;
    async fn check_server_key(
        &mut self,
        key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        Ok(matches!(key,PublicKeyOrCertificate::PublicKey{key,..} if key==&self.0))
    }
}

// russh's client connection owns a background reader. Close its socket on
// cancellation too (revoked grants, disconnect, session lifetime).
struct Shutdown(std::net::TcpStream);
impl Drop for Shutdown {
    fn drop(&mut self) {
        let _ = self.0.shutdown(std::net::Shutdown::Both);
    }
}
struct Connection {
    _socket: Shutdown,
    _session: client::Handle<Verify>,
    channel: Channel<client::Msg>,
}
async fn connect(mut io: TcpStream) -> Result<Connection> {
    ensure!(io.read_u8().await? == 1);
    let (private, host) = exchange(&mut io).await?;
    let socket = Shutdown(io.into_std()?);
    let io = TcpStream::from_std(socket.0.try_clone()?)?;
    let mut session =
        client::connect_stream(Arc::new(client::Config::default()), io, Verify(host)).await?;
    let key = PrivateKeyWithHashAlg::new(Arc::new(private), None);
    ensure!(
        session
            .authenticate_publickey("local", key)
            .await?
            .success()
    );
    let mut channel = session.channel_open_session().await?;
    channel
        .request_pty(true, "xterm-256color", 100, 30, 0, 0, &[])
        .await?;
    ensure!(matches!(channel.wait().await, Some(ChannelMsg::Success)));
    channel.request_shell(true).await?;
    ensure!(matches!(channel.wait().await, Some(ChannelMsg::Success)));
    Ok(Connection {
        _socket: socket,
        _session: session,
        channel,
    })
}

pub async fn session(ws: &mut WebSocket, target: Target, client: peer::Client) -> Result<()> {
    let (io, lease) = target.claim(&client, false).await?;
    tokio::select! {
        ended=lease.watchdog(&client)=>ended,
        result=async {
            let mut conn=timeout(Duration::from_secs(18),connect(io)).await??;
            ws.send(Message::Text("ready".into())).await?;
            pump(ws,&mut conn.channel).await
        }=>result
    }
}
async fn pump(ws: &mut WebSocket, channel: &mut Channel<client::Msg>) -> Result<()> {
    loop {
        tokio::select! {
            event=channel.wait()=>match event{
                Some(ChannelMsg::Data{data})=>ws.send(Message::Binary(data)).await?,
                Some(ChannelMsg::Eof|ChannelMsg::Close)|None=>break,
                _=>{}
            },
            event=ws.recv()=>match event{
                Some(Ok(Message::Binary(data)))=>channel.data_bytes(data).await?,
                Some(Ok(Message::Text(text)))=>{
                    let [cols,rows]:[u32;2]=serde_json::from_str(&text)?;
                    channel.window_change(cols.clamp(10,512),rows.clamp(3,200),0,0).await?;
                }
                Some(Ok(Message::Ping(_)|Message::Pong(_)))=>{},
                _=>break,
            }
        }
    }
    Ok(())
}
