use crate::{App, plugins};
use anyhow::{Context, Result, ensure};
use axum::{
    extract::{
        State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use std::process::Stdio;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    time::{Duration, timeout},
};

pub async fn upgrade(State(app): State<App>, headers: HeaderMap, ws: WebSocketUpgrade) -> Response {
    if !app.host_ok(&headers) || !headers.contains_key("origin") {
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.max_message_size(16384)
        .on_upgrade(move |mut socket| async move {
            if let Err(e) = terminal(&mut socket, app).await {
                let _ = socket
                    .send(Message::Text(format!("\r\n{e}\r\n").into()))
                    .await;
            }
        })
}
async fn terminal(socket: &mut WebSocket, app: App) -> Result<()> {
    let Some(Ok(Message::Text(first))) = timeout(Duration::from_secs(5), socket.recv()).await?
    else {
        anyhow::bail!("缺少会话")
    };
    let msg: serde_json::Value = serde_json::from_str(&first)?;
    ensure!(msg["token"] == app.token, "本机身份无效");
    let app = crate::groups::select(&app, &msg).await?;
    let (session, stop) = app
        .host
        .lock()
        .await
        .sessions
        .get(msg["session"].as_str().unwrap_or_default())
        .cloned()
        .context("会话已关闭")?;
    ensure!(session["plugin"] == "ssh", "需要 SSH 连接");
    let key = session["key"]
        .as_str()
        .context("浏览器终端需要 SSH CA 证书")?;
    let alias = format!("ictp-{}", session["id"].as_str().unwrap());
    let mut cmd = plugins::command("ssh");
    let known_hosts = app
        .dir
        .join("known_hosts")
        .to_string_lossy()
        .replace('\\', "/");
    cmd.args([
        "-F",
        "none",
        "-tt",
        "-o",
        "BatchMode=yes",
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-o",
        "ConnectTimeout=8",
        "-o",
        &format!("HostKeyAlias={alias}"),
        "-o",
        &format!("UserKnownHostsFile=\"{known_hosts}\""),
        "-i",
        key,
        "-p",
        &session["port"].to_string(),
        "-l",
        session["account"].as_str().unwrap(),
        "127.0.0.1",
    ]);
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut input = child.stdin.take().unwrap();
    let mut out = child.stdout.take().unwrap();
    let mut err = child.stderr.take().unwrap();
    let (mut buf, mut errors) = ([0; 8192], [0; 2048]);
    let mut stderr = true;
    loop {
        tokio::select! {
            _=stop.cancelled()=>break,
            n=out.read(&mut buf)=>{let n=n?;if n==0{break}socket.send(Message::Binary(buf[..n].to_vec().into())).await?;},
            n=err.read(&mut errors),if stderr=>{let n=n?;if n==0{stderr=false}else{socket.send(Message::Binary(errors[..n].to_vec().into())).await?;}},
            msg=socket.recv()=>match msg{Some(Ok(Message::Text(data)))=>input.write_all(data.as_bytes()).await?,Some(Ok(Message::Ping(_)))=>{},_=>break}
        }
    }
    Ok(())
}
