//! One authenticated device stream carries exactly one SSH shell. The issuing
//! key, user certificate and SSH host key are scoped to this connection.
use crate::{
    App, gateway,
    sdk::{Call, Plugin, Response, Task},
};
use anyhow::{Context, Result, bail, ensure};
use axum::extract::ws::{Message, WebSocket};
use portable_pty::{CommandBuilder, PtySize, native_pty_system};
use russh::{
    Channel, ChannelMsg, client,
    keys::{
        Algorithm, Certificate, HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKey,
        PublicKeyOrCertificate,
        ssh_key::{
            certificate::{Builder, CertType},
            private::Ed25519Keypair,
        },
    },
    server,
};
use serde_json::{Value, json};
use std::{
    io::{Read, Write},
    path::Path,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::{mpsc, oneshot},
    time::timeout,
};

const SETUP: Duration = Duration::from_secs(20);
pub fn account() -> Result<String> {
    let user = whoami::fallible::username().context("无法读取本机账号")?;
    ensure!(
        !user.is_empty() && !user.chars().any(char::is_control),
        "本机账号无效"
    );
    Ok(user)
}
fn key() -> PrivateKey {
    Ed25519Keypair::from_seed(&rand::random()).into()
}
pub struct Embedded;
impl Plugin for Embedded {
    fn start<'a>(&'a self, _: &'a Value, _: &'a Path, _: &'a [u16]) -> Task<'a, Value> {
        Box::pin(async { Ok(json!({"account":account()?})) })
    }
    fn open<'a>(&'a self, c: Call<'a>) -> Task<'a, Response> {
        Box::pin(async move {
            let user = account()?;
            ensure!(
                c.grants.get("native-ssh").and_then(Value::as_str) == Some(&user)
                    && c.config["account"] == user
                    && c.request["account"] == user,
                "终端账号未授权"
            );
            let pk =
                PublicKey::from_openssh(c.request["publicKey"].as_str().context("缺少登录公钥")?)?;
            ensure!(pk.algorithm() == Algorithm::Ed25519, "需要 Ed25519 公钥");
            Ok(Response::Ssh(Box::new(Login::issue(user, c.peer, pk)?)))
        })
    }
}

pub struct Login {
    host: PrivateKey,
    ca: PublicKey,
    certificate: Certificate,
    user: String,
}
impl Login {
    fn issue(user: String, peer: &str, public: PublicKey) -> Result<Self> {
        let ca = key();
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
        let mut builder = Builder::new(
            rand::random::<[u8; 32]>(),
            public,
            now.saturating_sub(5),
            now + 300,
        )?;
        builder
            .serial(rand::random())?
            .cert_type(CertType::User)?
            .key_id(peer)?
            .valid_principal(&user)?
            .extension("permit-pty", "")?;
        let certificate = builder.sign(&ca)?;
        Ok(Self {
            host: key(),
            ca: ca.public_key().clone(),
            certificate,
            user,
        })
    }
    pub fn hello(&self) -> Result<Value> {
        Ok(
            json!({"hostKey":self.host.public_key().to_openssh()?,"certificate":self.certificate.to_openssh()?}),
        )
    }
    pub async fn serve(
        self,
        stream: impl AsyncRead + AsyncWrite + Unpin + Send + 'static,
    ) -> Result<()> {
        let (tx, rx) = oneshot::channel();
        let mut config = server::Config::default();
        config.keys = vec![self.host];
        config.max_channels = 1;
        config.max_auth_attempts = 2;
        config.keepalive_interval = Some(Duration::from_secs(30));
        let handler = Endpoint {
            user: self.user,
            expected: self.certificate,
            ca: self.ca,
            tx: Some(tx),
        };
        // Do not detach the session: dropping it on revocation must close the shell.
        let (handle, running) = timeout(
            SETUP,
            server::start_stream(Arc::new(config), stream, handler),
        )
        .await??;
        tokio::select! {r=running=>r,r=run_terminal(handle,rx)=>r}
    }
}
struct Endpoint {
    user: String,
    expected: Certificate,
    ca: PublicKey,
    tx: Option<oneshot::Sender<Channel<server::Msg>>>,
}
impl server::Handler for Endpoint {
    type Error = anyhow::Error;
    async fn auth_openssh_certificate(
        &mut self,
        user: &str,
        cert: &Certificate,
    ) -> Result<server::Auth> {
        // russh verifies possession of the client private key. Only accept the
        // certificate issued to this peer on this same authenticated connection.
        Ok(
            if user == self.user
                && cert == &self.expected
                && cert.cert_type() == CertType::User
                && cert.valid_principals() == [user]
                && cert.critical_options().is_empty()
                && cert
                    .validate([&self.ca.fingerprint(HashAlg::Sha256)])
                    .is_ok()
            {
                server::Auth::Accept
            } else {
                server::Auth::reject()
            },
        )
    }
    async fn channel_open_session(
        &mut self,
        channel: Channel<server::Msg>,
        reply: server::ChannelOpenHandle,
        _: &mut server::Session,
    ) -> Result<()> {
        if let Some(tx) = self.tx.take() {
            reply.accept().await;
            let _ = tx.send(channel);
        }
        Ok(())
    }
}
struct Process(Box<dyn portable_pty::Child + Send + Sync>);
impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
fn size(cols: u32, rows: u32) -> PtySize {
    PtySize {
        cols: cols.clamp(10, 500) as u16,
        rows: rows.clamp(3, 240) as u16,
        ..Default::default()
    }
}
fn command() -> Result<CommandBuilder> {
    #[cfg(windows)]
    let mut cmd = {
        let root = std::env::var_os("SystemRoot").context("缺少系统目录")?;
        let mut cmd = CommandBuilder::new(
            Path::new(&root).join(r"System32\WindowsPowerShell\v1.0\powershell.exe"),
        );
        cmd.args(["-NoLogo", "-NoProfile"]);
        cmd
    };
    #[cfg(not(windows))]
    let mut cmd = CommandBuilder::new_default_prog();
    if let Some(home) = std::env::home_dir() {
        cmd.cwd(home);
    }
    for (k, _) in std::env::vars_os() {
        if k.to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("ICTP_")
        {
            cmd.env_remove(k);
        }
    }
    cmd.env("TERM", "xterm-256color");
    Ok(cmd)
}
async fn run_terminal(
    handle: server::Handle,
    rx: oneshot::Receiver<Channel<server::Msg>>,
) -> Result<()> {
    let mut channel = timeout(SETUP, rx).await??;
    let id = channel.id();
    let Some(ChannelMsg::RequestPty {
        col_width,
        row_height,
        ..
    }) = timeout(SETUP, channel.wait()).await?
    else {
        bail!("需要交互终端")
    };
    let pair = native_pty_system().openpty(size(col_width, row_height))?;
    let mut reader = pair.master.try_clone_reader()?;
    let mut writer = pair.master.take_writer()?;
    handle
        .channel_success(id)
        .await
        .map_err(|_| anyhow::anyhow!("连接已关闭"))?;
    ensure!(
        matches!(
            timeout(SETUP, channel.wait()).await?,
            Some(ChannelMsg::RequestShell { .. })
        ),
        "仅支持交互终端"
    );
    let _child = Process(pair.slave.spawn_command(command()?)?);
    drop(pair.slave);
    let (out, mut output) = mpsc::channel::<Vec<u8>>(16);
    let (input, mut incoming) = mpsc::channel::<axum::body::Bytes>(16);
    tokio::task::spawn_blocking(move || {
        let mut buf = [0; 8192];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 || out.blocking_send(buf[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    tokio::task::spawn_blocking(move || {
        while let Some(bytes) = incoming.blocking_recv() {
            if writer
                .write_all(&bytes)
                .and_then(|_| writer.flush())
                .is_err()
            {
                break;
            }
        }
    });
    handle
        .channel_success(id)
        .await
        .map_err(|_| anyhow::anyhow!("连接已关闭"))?;
    loop {
        tokio::select! {
        bytes=output.recv()=>match bytes{Some(data)=>channel.data_bytes(data).await?,None=>{let _=channel.eof().await;let _=channel.close().await;break}},
        msg=channel.wait()=>match msg{
        Some(ChannelMsg::Data{data})=>input.send(data).await.context("终端输入已关闭")?,
        Some(ChannelMsg::WindowChange{col_width,row_height,..})=>pair.master.resize(size(col_width,row_height))?,
        Some(ChannelMsg::WindowAdjusted{..})=>{},_=>break,
        }
        }
    }
    Ok(())
}

struct HostKey(PublicKey);
impl client::Handler for HostKey {
    type Error = anyhow::Error;
    async fn check_server_key(&mut self, k: &PublicKeyOrCertificate) -> Result<bool> {
        Ok(
            matches!(k,PublicKeyOrCertificate::PublicKey{key,..} if self.0.key_data()==key.key_data()),
        )
    }
}
async fn accepted(ch: &mut Channel<client::Msg>) -> Result<()> {
    ensure!(
        matches!(ch.wait().await, Some(ChannelMsg::Success)),
        "目标设备未能启动交互终端"
    );
    Ok(())
}
pub async fn connect(app: &App, ws: &mut WebSocket, session: &Value, msg: &Value) -> Result<()> {
    let user = session["account"].as_str().context("缺少授权账号")?;
    let id = session["id"].as_str().context("缺少设备身份")?;
    let card = app
        .host
        .lock()
        .await
        .store
        .cfg
        .peers
        .get(id)
        .context("配对已失效")?
        .card
        .clone();
    let (client, mut channel) = timeout(SETUP, async {
        let map = app
            .network
            .call("forward", json!({"ip":card.ip,"port":card.port}))
            .await?;
        let port = u16::try_from(map["port"].as_u64().context("无法连接插件")?)?;
        let ephemeral = key();
        let payload = json!({
            "plugin": "native-ssh", "account": user,
            "publicKey": ephemeral.public_key().to_openssh()?
        });
        let (hello, stream) = gateway::request(app, &card, port, payload).await?;
        let host = PublicKey::from_openssh(hello["hostKey"].as_str().context("缺少主机公钥")?)?;
        let cert =
            Certificate::from_openssh(hello["certificate"].as_str().context("缺少登录证书")?)?;
        ensure!(
            cert.public_key() == ephemeral.public_key().key_data()
                && cert.valid_principals() == [user]
                && cert.key_id() == crate::identity::fingerprint(&app.identity.cert),
            "证书与此设备或账号不匹配"
        );
        let mut conn =
            client::connect_stream(Arc::new(client::Config::default()), stream, HostKey(host))
                .await?;
        let signing_key = PrivateKeyWithHashAlg::new(Arc::new(ephemeral), None);
        let login = conn
            .authenticate_openssh_cert(user, signing_key, cert)
            .await?;
        ensure!(login.success(), "内置 SSH 证书认证失败");
        let mut ch = conn.channel_open_session().await?;
        let dims = size(
            msg["cols"].as_u64().unwrap_or(86) as u32,
            msg["rows"].as_u64().unwrap_or(24) as u32,
        );
        ch.request_pty(
            true,
            "xterm-256color",
            dims.cols.into(),
            dims.rows.into(),
            0,
            0,
            &[],
        )
        .await?;
        accepted(&mut ch).await?;
        ch.request_shell(true).await?;
        accepted(&mut ch).await?;
        anyhow::Ok((conn, ch))
    })
    .await
    .context("内置 SSH 握手超时")??;
    loop {
        tokio::select! {
            item = channel.wait() => match item {
                Some(ChannelMsg::Data{data} | ChannelMsg::ExtendedData{data,..}) => ws.send(Message::Binary(data)).await?,
                Some(ChannelMsg::Eof | ChannelMsg::Close | ChannelMsg::Failure) | None => break,
                _ => {}
            },
            input = ws.recv() => match input {
                Some(Ok(Message::Text(text))) => channel.data_bytes(text.as_bytes().to_vec()).await?,
                Some(Ok(Message::Binary(b))) if b.len()==4 => {
                    let cols = u16::from_be_bytes([b[0], b[1]]);
                    let rows = u16::from_be_bytes([b[2], b[3]]);
                    channel.window_change(cols.into(), rows.into(), 0, 0).await?;
                },
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {},
                _ => break,
            }
        }
    }
    let _ = client
        .disconnect(russh::Disconnect::ByApplication, "终端关闭", "zh")
        .await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh::server::Handler;
    #[tokio::test]
    async fn certificate_is_bound_to_connection_and_account() {
        let pair = key();
        let login = Login::issue("tester".into(), "device-a", pair.public_key().clone()).unwrap();
        let other = Login::issue("tester".into(), "device-a", pair.public_key().clone()).unwrap();
        let cert = login.certificate.clone();
        let mut server = Endpoint {
            user: login.user,
            ca: login.ca,
            expected: login.certificate,
            tx: None,
        };
        assert!(matches!(
            server
                .auth_openssh_certificate("tester", &cert)
                .await
                .unwrap(),
            server::Auth::Accept
        ));
        assert!(!matches!(
            server
                .auth_openssh_certificate("root", &cert)
                .await
                .unwrap(),
            server::Auth::Accept
        ));
        assert!(!matches!(
            server
                .auth_openssh_certificate("tester", &other.certificate)
                .await
                .unwrap(),
            server::Auth::Accept
        ));
        server.ca = other.ca;
        assert!(!matches!(
            server
                .auth_openssh_certificate("tester", &cert)
                .await
                .unwrap(),
            server::Auth::Accept
        ));
    }
}
