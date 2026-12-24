use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use std::{path::Path, process::Stdio, time::Duration};
use tempfile::TempDir;
use tokio::{net::TcpStream, process::Command, time::timeout};

mod agent;
pub mod native_ssh;
mod port;
mod ssh;
use crate::sdk::{Builtin, Manifest, Plugin};
pub use agent::agents;
use anyhow::Context;
pub use ssh::{account, login_key, trust_status};
// Only device services may be granted to peers or opened over the TLS gateway.
pub fn device_service(id: &str) -> Result<&'static dyn Plugin> {
    match PLUGINS
        .iter()
        .find(|m| m.id == id)
        .map(|m| &m.implementation)
    {
        Some(Builtin::Device(handler)) => Ok(*handler),
        Some(Builtin::Download) => bail!("请在分布式下载中设置角色和下载令牌。"),
        None => bail!("插件不存在。"),
    }
}
pub static PLUGINS: [Manifest; 7] = [
    Manifest {
        id: "native-ssh",
        manifest: include_str!("../../../plugins/native-ssh/plugin.json"),
        name: "内置 SSH",
        action: "使用当前账号的终端",
        implementation: Builtin::Device(&native_ssh::Embedded),
    },
    Manifest {
        id: "ssh",
        manifest: include_str!("../../../plugins/ssh/plugin.json"),
        name: "系统 OpenSSH",
        action: "登录",
        implementation: Builtin::Device(&port::Port("ssh")),
    },
    Manifest {
        id: "ca",
        manifest: include_str!("../../../plugins/ca/plugin.json"),
        name: "系统 OpenSSH CA",
        action: "签发证书",
        implementation: Builtin::Device(&ssh::Ca),
    },
    Manifest {
        id: "rdp",
        manifest: include_str!("../../../plugins/rdp/plugin.json"),
        name: "远程桌面",
        action: "连接桌面",
        implementation: Builtin::Device(&port::Port("rdp")),
    },
    Manifest {
        id: "http",
        manifest: include_str!("../../../plugins/http/plugin.json"),
        name: "HTTP 网页",
        action: "访问网页",
        implementation: Builtin::Device(&port::Port("http")),
    },
    Manifest {
        id: "agent",
        manifest: include_str!("../../../plugins/agent/plugin.json"),
        name: "Agent 状态",
        action: "查看进程",
        implementation: Builtin::Device(&agent::Agent),
    },
    Manifest {
        id: "download",
        manifest: include_str!("../../../plugins/download/plugin.json"),
        name: "分布式下载",
        action: "协作下载",
        implementation: Builtin::Download,
    },
];

pub fn command(file: &str) -> Command {
    let mut cmd = Command::new(file);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd.kill_on_drop(true).stdin(Stdio::null());
    cmd
}
async fn run(mut cmd: Command) -> Result<String> {
    let out = timeout(Duration::from_secs(6), cmd.output()).await??;
    ensure!(
        out.status.success(),
        "系统组件无法执行，请检查 OpenSSH 和本机权限。"
    );
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}
