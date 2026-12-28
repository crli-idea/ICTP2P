use crate::{
    terminal::{Terminal, size},
    transport::{Target, exchange},
};
use anyhow::{Context, Result, ensure};
use russh::{
    Channel, ChannelId, Pty,
    keys::PublicKey,
    server::{self, Auth, Msg, Session, VerifiedPublicKey},
};
use std::sync::Arc;
use tokio::{
    io::AsyncReadExt,
    net::TcpStream,
    time::{Duration, timeout},
};

pub async fn share(
    client: peer::Client,
    target: Target,
    ready: Arc<std::sync::atomic::AtomicBool>,
) -> Result<()> {
    let (mut io, lease) = target.claim(&client, true).await?;
    ready.store(true, std::sync::atomic::Ordering::Release);
    tokio::select! {
        ended=lease.watchdog(&client)=>ended,
        result=async{
            ensure!(io.read_u8().await?==1);
            serve(io).await
        }=>result
    }
}
async fn serve(mut io: TcpStream) -> Result<()> {
    let (key, expected) = timeout(Duration::from_secs(8), exchange(&mut io)).await??;
    let mut config = server::Config::default();
    config.keys = vec![key];
    config.max_auth_attempts = 3;
    config.auth_rejection_time_initial = Some(Duration::ZERO);
    config.inactivity_timeout = Some(Duration::from_secs(600));
    let handler = Login {
        expected,
        id: None,
        pty: None,
        shell: None,
    };
    // Keep the session in the revocable share future. Never detach its handler.
    let (_handle, session) = timeout(
        Duration::from_secs(10),
        server::start_stream(Arc::new(config), io, handler),
    )
    .await??;
    session.await
}

struct Login {
    expected: PublicKey,
    id: Option<ChannelId>,
    pty: Option<portable_pty::PtySize>,
    shell: Option<Terminal>,
}
impl server::Handler for Login {
    type Error = anyhow::Error;

    async fn auth_publickey(&mut self, user: &str, key: VerifiedPublicKey<'_>) -> Result<Auth> {
        Ok(if user == "local" && key.public_key == &self.expected {
            Auth::Accept
        } else {
            Auth::reject()
        })
    }
    async fn channel_open_session(
        &mut self,
        channel: Channel<Msg>,
        reply: server::ChannelOpenHandle,
        _: &mut Session,
    ) -> Result<()> {
        ensure!(self.id.is_none());
        self.id = Some(channel.id());
        reply.accept().await;
        Ok(())
    }
    async fn pty_request(
        &mut self,
        id: ChannelId,
        _: &str,
        cols: u32,
        rows: u32,
        _: u32,
        _: u32,
        _: &[(Pty, u32)],
        s: &mut Session,
    ) -> Result<()> {
        ensure!(Some(id) == self.id && self.pty.is_none() && self.shell.is_none());
        self.pty = Some(size(cols, rows));
        s.channel_success(id)?;
        Ok(())
    }
    async fn shell_request(&mut self, id: ChannelId, s: &mut Session) -> Result<()> {
        ensure!(Some(id) == self.id && self.shell.is_none());
        self.shell = Some(Terminal::start(
            self.pty.take().context("pty")?,
            s.handle(),
            id,
        )?);
        s.channel_success(id)?;
        Ok(())
    }
    async fn window_change_request(
        &mut self,
        id: ChannelId,
        cols: u32,
        rows: u32,
        _: u32,
        _: u32,
        _: &mut Session,
    ) -> Result<()> {
        ensure!(Some(id) == self.id);
        if let Some(shell) = &self.shell {
            shell.resize(size(cols, rows))?
        }
        Ok(())
    }
    async fn data(&mut self, id: ChannelId, bytes: &[u8], _: &mut Session) -> Result<()> {
        ensure!(Some(id) == self.id);
        self.shell.as_mut().context("shell")?.write(bytes).await
    }
    async fn channel_close(&mut self, _: ChannelId, _: &mut Session) -> Result<()> {
        self.shell.take();
        Ok(())
    }
    async fn channel_eof(&mut self, id: ChannelId, s: &mut Session) -> Result<()> {
        self.shell.take();
        s.close(id)?;
        Ok(())
    }
}
