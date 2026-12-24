use anyhow::{Result, anyhow, ensure};
use serde_json::{Value, json};
use std::{path::Path, process::Stdio};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::{mpsc, oneshot},
};
use tokio_util::sync::CancellationToken;

pub struct NetworkManager(mpsc::Sender<(Value, oneshot::Sender<Result<Value>>)>);
impl NetworkManager {
    pub fn new(dir: &Path, name: &str, shutdown: CancellationToken) -> Result<Self> {
        let mut cmd = Command::new(if cfg!(windows) {
            "bin/node.exe"
        } else {
            "node"
        });
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        let mut child = cmd
            .arg("bridge.mjs")
            .arg(dir)
            .arg(name)
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .env_remove("ICTP_TOKEN")
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let mut input = child.stdin.take().unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let (tx, mut rx) = mpsc::channel::<(Value, oneshot::Sender<Result<Value>>)>(32);
        // A cancelled browser request must not leave its reply in the next call's pipe.
        tokio::spawn(async move {
            loop {
                let (req, reply) = tokio::select! {r=rx.recv()=>match r{Some(r)=>r,None=>break},_=child.wait()=>break,_=shutdown.cancelled()=>break};
                if input
                    .write_all(format!("{req}\n").as_bytes())
                    .await
                    .is_err()
                {
                    break;
                }
                let Ok(Ok(Some(line))) =
                    tokio::time::timeout(std::time::Duration::from_secs(45), lines.next_line())
                        .await
                else {
                    break;
                };
                let Ok(msg) = serde_json::from_str::<Value>(&line) else {
                    break;
                };
                let _ = reply.send(if let Some(err) = msg["error"].as_str() {
                    Err(anyhow!("{err}"))
                } else {
                    Ok(msg["result"].clone())
                });
            }
            shutdown.cancel();
        });
        Ok(Self(tx))
    }
    pub async fn call(&self, action: &str, data: Value) -> Result<Value> {
        let (tx, rx) = oneshot::channel();
        ensure!(
            self.0
                .send((json!({"action":action,"data":data}), tx))
                .await
                .is_ok(),
            "网络服务已关闭"
        );
        rx.await?
    }
}
