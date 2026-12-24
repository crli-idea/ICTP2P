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
    let (session, stop) = {
        let mut host = app.host.lock().await;
        let entry = host
            .sessions
            .get_mut(msg["session"].as_str().unwrap_or_default())
            .context("会话已关闭")?;
        if entry.0["plugin"] == "native-ssh" {
            ensure!(entry.0["attached"] != true, "终端已经打开");
            entry.0["attached"] = serde_json::json!(true);
        }
        entry.clone()
    };
    if session["plugin"] == "native-ssh" {
        let _cleanup = stop.clone().drop_guard();
        return tokio::select! {
            biased;
            _=stop.cancelled()=>Ok(()),
            r=plugins::native_ssh::connect(&app,socket,&session,&msg)=>r,
        };
    }
    ensure!(session["plugin"] == "ssh", "需要 SSH 连接");
    let alias = format!("ictp-{}", session["id"].as_str().unwrap());
    let use_pty = cfg!(windows) && msg["pty"] == true;
    let mut cmd = if use_pty {
        plugins::command("bin/node.exe")
    } else {
        plugins::command("ssh")
    };
    let known_hosts = app
        .dir
        .join("known_hosts")
        .to_string_lossy()
        .replace('\\', "/");
    if use_pty {
        cmd.arg("terminal.mjs")
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH");
    } else {
        let key = session["key"]
            .as_str()
            .context("此平台暂仅支持 CA 网页登录")?;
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
    }
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut input = child.stdin.take().unwrap();
    if use_pty {
        let init = serde_json::json!({"id":session["id"],"known":known_hosts,"key":session["key"],"account":session["account"],"port":session["port"],"cols":msg["cols"],"rows":msg["rows"]});
        input.write_all(format!("{init}\n").as_bytes()).await?;
    }
    let _cleanup = stop.clone().drop_guard();
    let mut out = child.stdout.take().unwrap();
    let mut err = child.stderr.take().unwrap();
    let (mut buf, mut errors) = ([0; 8192], [0; 2048]);
    let mut stderr = true;
    loop {
        tokio::select! {
            _=stop.cancelled()=>break,
            n=out.read(&mut buf)=>{let n=n?;if n==0{break}socket.send(Message::Binary(buf[..n].to_vec().into())).await?;},
            n=err.read(&mut errors),if stderr=>{let n=n?;if n==0{stderr=false}else{socket.send(Message::Binary(errors[..n].to_vec().into())).await?;}},
            msg=socket.recv()=>match msg{
                Some(Ok(Message::Text(data))) if use_pty=>{
                    let payload=serde_json::json!({"input":data.as_str()});
                    input.write_all(format!("{payload}\n").as_bytes()).await?;
                },
                Some(Ok(Message::Binary(bytes))) if use_pty && bytes.len()==4=>{
                    let cols=u16::from_be_bytes([bytes[0],bytes[1]]);
                    let rows=u16::from_be_bytes([bytes[2],bytes[3]]);
                    let payload=serde_json::json!({"cols":cols,"rows":rows});
                    input.write_all(format!("{payload}\n").as_bytes()).await?;
                },
                Some(Ok(Message::Text(data)))=>input.write_all(data.as_bytes()).await?,
                Some(Ok(Message::Ping(_)|Message::Binary(_)))=>{},_=>break}
        }
    }
    Ok(())
}
