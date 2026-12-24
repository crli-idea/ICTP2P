use super::*;
use crate::sdk::{Call, Plugin, Response, Task};
pub async fn target(port: u16) -> Result<TcpStream> {
    timeout(
        Duration::from_secs(4),
        TcpStream::connect(("127.0.0.1", port)),
    )
    .await?
    .map_err(|_| anyhow::anyhow!("本机服务未监听该端口。"))
}
pub async fn start(id: &str, data: &Value, reserved: &[u16]) -> Result<Value> {
    let port = match id {
        "ssh" => {
            let port = u16::try_from(data["port"].as_u64().unwrap_or(22))?;
            ensure!(port == 22 || port >= 1024, "请选择本机 SSH 端口。");
            port
        }
        "rdp" => {
            let port = u16::try_from(data["port"].as_u64().unwrap_or(3389))?;
            ensure!(port >= 1024, "请选择本机 RDP 端口。");
            port
        }
        "http" => {
            let port = u16::try_from(data["port"].as_u64().unwrap_or_default())?;
            ensure!(port == 80 || port >= 1024, "请选择本机 HTTP 端口。");
            port
        }
        _ => bail!("插件不存在"),
    };
    ensure!(!reserved.contains(&port), "不能共享管理端口或插件入口。");
    let _ = target(port).await?;
    Ok(json!({"port":port}))
}

pub struct Port(pub &'static str);
impl Plugin for Port {
    fn start<'a>(&'a self, input: &'a Value, _: &'a Path, reserved: &'a [u16]) -> Task<'a, Value> {
        Box::pin(start(self.0, input, reserved))
    }
    fn open<'a>(&'a self, c: Call<'a>) -> Task<'a, Response> {
        Box::pin(async move {
            Ok(Response::Stream(
                target(c.config["port"].as_u64().context("No port")? as u16).await?,
            ))
        })
    }
}
