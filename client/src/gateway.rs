use crate::{
    App,
    identity::{Card, fingerprint},
    plugins,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, copy_bidirectional},
    net::{TcpListener, TcpStream},
    time::timeout,
};
use tokio_rustls::{client::TlsStream as Outgoing, server::TlsStream as Incoming};
use tokio_util::sync::CancellationToken;

const WAIT: Duration = Duration::from_secs(9);
async fn send(stream: &mut (impl AsyncWrite + Unpin), msg: Value) -> Result<()> {
    let data = serde_json::to_vec(&msg)?;
    stream.write_u16(data.len().try_into()?).await?;
    stream.write_all(&data).await?;
    stream.flush().await?;
    Ok(())
}
async fn recv(stream: &mut (impl AsyncRead + Unpin)) -> Result<Value> {
    let len = stream.read_u16().await?;
    ensure!(len <= 8192, "请求过大");
    let mut data = vec![0; len as usize];
    stream.read_exact(&mut data).await?;
    Ok(serde_json::from_slice(&data)?)
}
pub async fn listen(app: App, gate: TcpListener, stop: CancellationToken) {
    let slots = std::sync::Arc::new(tokio::sync::Semaphore::new(64));
    loop {
        let Ok((socket, _)) = (tokio::select! {_=stop.cancelled()=>break,r=gate.accept()=>r})
        else {
            break;
        };
        let Ok(permit) = slots.clone().try_acquire_owned() else {
            continue;
        };
        let app = app.clone();
        let stop = stop.clone();
        tokio::spawn(async move {
            let _permit = permit;
            tokio::select! {_=stop.cancelled()=>{},_=serve(app,socket)=>{}}
        });
    }
}
async fn serve(app: App, socket: TcpStream) -> Result<()> {
    let acceptor = app.identity.acceptor(&app.host.lock().await.store.cfg)?;
    let mut tls = timeout(WAIT, acceptor.accept(socket)).await??;
    let id = fingerprint(
        tls.get_ref()
            .1
            .peer_certificates()
            .context("设备身份缺失")?[0]
            .as_ref(),
    );
    let req = timeout(WAIT, recv(&mut tls)).await??;
    let plugin = req["plugin"].as_str().unwrap_or_default();
    let (allowed, stop, service_stop) = {
        let host = app.host.lock().await;
        let peer = host.store.cfg.peers.get(&id).context("设备未配对")?;
        let stop = host.revoked.get(&id).context("配对已失效")?.clone();
        let mut allowed = serde_json::Map::new();
        for (key, scope) in &peer.grants {
            if host.services.contains_key(key) && (key != "ca" || host.services.contains_key("ssh"))
            {
                allowed.insert(key.clone(), json!(scope));
            }
        }
        (allowed, stop, host.services.get(plugin).cloned())
    };
    if plugin == "list" {
        let ssh_pending = {
            let host = app.host.lock().await;
            host.store
                .cfg
                .peers
                .get(&id)
                .is_some_and(|p| p.grants.contains_key("ssh"))
                && !host.services.contains_key("ssh")
        };
        return send(
            &mut tls,
            json!({"services":allowed,"sshPending":ssh_pending}),
        )
        .await;
    }
    let Some((cfg, cancel)) = service_stop.filter(|_| allowed.contains_key(plugin)) else {
        return send(&mut tls, json!({"error":"对端未开放此功能。"})).await;
    };
    tokio::select! {biased; _=stop.cancelled()=>Ok(()),_=cancel.cancelled()=>Ok(()),r=dispatch(&app,&id,tls,&req,plugin,&cfg,&allowed)=>r}
}
async fn dispatch(
    app: &App,
    id: &str,
    mut tls: Incoming<TcpStream>,
    req: &Value,
    plugin: &str,
    cfg: &Value,
    allowed: &serde_json::Map<String, Value>,
) -> Result<()> {
    let call = crate::sdk::Call {
        dir: &app.dir,
        peer: id,
        request: req,
        config: cfg,
        grants: allowed,
    };
    let mut local = match plugins::device_service(plugin)?.open(call).await? {
        crate::sdk::Response::Data(data) => return send(&mut tls, data).await,
        crate::sdk::Response::Ssh(login) => {
            send(&mut tls, login.hello()?).await?;
            return login.serve(tls).await;
        }
        crate::sdk::Response::Stream(stream) => stream,
    };
    send(&mut tls, json!({"ok":true})).await?;
    copy_bidirectional(&mut tls, &mut local).await?;
    Ok(())
}
pub(crate) async fn request(
    app: &App,
    peer: &Card,
    port: u16,
    payload: Value,
) -> Result<(Value, Outgoing<TcpStream>)> {
    let wait = if payload["plugin"] == "agent" {
        Duration::from_secs(20)
    } else {
        WAIT
    };
    timeout(wait, async {
        let socket = TcpStream::connect(("127.0.0.1", port)).await?;
        let mut tls = app
            .identity
            .connector(peer)?
            .connect("device.ictp.invalid".try_into()?, socket)
            .await
            .context("设备身份验证失败，请核对两端的配对名片。")?;
        ensure!(
            fingerprint(
                tls.get_ref()
                    .1
                    .peer_certificates()
                    .context("未收到对端证书")?[0]
                    .as_ref()
            ) == peer.id(),
            "设备身份已更改。"
        );
        send(&mut tls, payload).await?;
        let response = recv(&mut tls)
            .await
            .context("对端未接受请求，请检查配对和服务状态。")?;
        if let Some(reason) = response["error"].as_str() {
            bail!("{reason}")
        }
        Ok((response, tls))
    })
    .await
    .context("连接超时。")?
}

pub async fn open(app: App, body: &Value) -> Result<Value> {
    let id = body["id"].as_str().context("请选择设备")?.to_owned();
    let plugin = body["plugin"].as_str().context("请选择插件")?.to_owned();
    let (card, revoked, network) = {
        let host = app.host.lock().await;
        let card = host
            .store
            .cfg
            .peers
            .get(&id)
            .context("设备尚未配对")?
            .card
            .clone();
        (
            card,
            host.revoked[&id].clone(),
            host.connected.as_ref().context("未连接网络")?.clone(),
        )
    };
    let map = app
        .network
        .call("forward", json!({"ip":card.ip,"port":card.port}))
        .await?;
    let port = map["port"].as_u64().context("无法连接目标设备")? as u16;
    if plugin == "list" || plugin == "agent" {
        return Ok(request(&app, &card, port, json!({"plugin":plugin}))
            .await?
            .0);
    }
    ensure!(
        ["http", "ssh", "rdp", "native-ssh"].contains(&plugin.as_str()),
        "该插件无法建立连接。"
    );
    let user = if plugin == "ssh" {
        plugins::account(body["account"].as_str().unwrap_or_default())?
    } else {
        ""
    };
    let mut keys = None;
    if plugin == "ssh" && body["certificate"] == true {
        let (tmp, public) = plugins::login_key(&app.dir).await?;
        let cert = request(
            &app,
            &card,
            port,
            json!({"plugin":"ca","account":user,"publicKey":public}),
        )
        .await?
        .0;
        let value = cert["certificate"].as_str().context("未收到证书")?;
        ensure!(
            value.starts_with("ssh-ed25519-cert-v01@openssh.com "),
            "证书格式无效"
        );
        tokio::fs::write(tmp.path().join("login-cert.pub"), value).await?;
        keys = Some(tmp);
    }
    let info = request(&app, &card, port, json!({"plugin":"list"}))
        .await?
        .0;
    ensure!(
        info["services"].get(&plugin).is_some(),
        "对端未开放此功能。"
    );
    if plugin == "native-ssh" {
        let account = info["services"][&plugin]
            .as_str()
            .context("未收到目标账号")?;
        ensure!(
            body["account"].as_str().is_none_or(|v| v == account),
            "目标账号已变化，请重新打开设备"
        );
        let session = crate::random();
        let cancel = network.child_token();
        let data = json!({"id":id,"plugin":plugin,"account":account,"session":session});
        {
            let mut host = app.host.lock().await;
            ensure!(host.sessions.len() < 32, "打开的连接过多。");
            host.sessions
                .insert(session.clone(), (data.clone(), cancel.clone()));
        }
        tokio::spawn(async move {
            tokio::select! {
                _=revoked.cancelled()=>{},
                _=cancel.cancelled()=>{},
                _=tokio::time::sleep(Duration::from_secs(45))=>{
                    if app.host.lock().await.sessions.get(&session).is_some_and(|s|s.0["attached"]==true) {
                        tokio::select!{_=revoked.cancelled()=>{},_=cancel.cancelled()=>{}}
                    }
                }
            }
            cancel.cancel();
            app.host.lock().await.sessions.remove(&session);
        });
        return Ok(data);
    }
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let local = listener.local_addr()?.port();
    let keypath = keys.as_ref().map(|tmp| tmp.path().join("login"));
    let session = crate::random();
    let cancel = network.child_token();
    let data = json!({"id":id,"plugin":plugin,"port":local,"account":user,"key":keypath,"session":session});
    {
        let mut host = app.host.lock().await;
        ensure!(host.sessions.len() < 32, "打开的连接过多。");
        host.sessions
            .insert(session.clone(), (data.clone(), cancel.clone()));
    }
    tokio::spawn(async move {
        let _key_guard = keys;
        let mut clients = tokio::task::JoinSet::new();
        loop {
            tokio::select! {
                _=revoked.cancelled()=>break, _=cancel.cancelled()=>break,
                Some(_)=clients.join_next()=>{},
                client=listener.accept()=>{
                    let Ok((mut local,_))=client else {break};
                    if clients.len()>=48 {continue}
                    let (app,card,plugin)=(app.clone(),card.clone(),plugin.clone());
                    clients.spawn(async move {
                        if let Ok((_,mut remote))=request(&app,&card,port,json!({"plugin":plugin})).await {
                            let _=copy_bidirectional(&mut local,&mut remote).await;
                        }
                    });
                }
            }
        }
        cancel.cancel();
        clients.shutdown().await;
        app.host.lock().await.sessions.remove(&session);
    });
    Ok(data)
}
