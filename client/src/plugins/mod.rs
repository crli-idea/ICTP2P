use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use std::{path::Path, process::Stdio, time::Duration};
use tempfile::TempDir;
use tokio::{net::TcpStream, process::Command, time::timeout};

mod agent;
mod port;
mod ssh;
use crate::sdk::Manifest;
pub use agent::agents;
use anyhow::Context;
pub use ssh::{account, login_key};
pub fn get(id: &str) -> Result<&'static Manifest> {
    PLUGINS
        .iter()
        .find(|m| m.id == id)
        .context("Unknown plugin")
}
pub static PLUGINS: [Manifest; 5] = [
    Manifest {
        id: "ssh",
        manifest: include_str!("../../../plugins/ssh/plugin.json"),
        name: "SSH 终端",
        action: "登录",
        handler: &port::Port("ssh"),
    },
    Manifest {
        id: "ca",
        manifest: include_str!("../../../plugins/ca/plugin.json"),
        name: "SSH CA",
        action: "签发证书",
        handler: &ssh::Ca,
    },
    Manifest {
        id: "rdp",
        manifest: include_str!("../../../plugins/rdp/plugin.json"),
        name: "远程桌面",
        action: "连接桌面",
        handler: &port::Port("rdp"),
    },
    Manifest {
        id: "http",
        manifest: include_str!("../../../plugins/http/plugin.json"),
        name: "HTTP 网页",
        action: "访问网页",
        handler: &port::Port("http"),
    },
    Manifest {
        id: "agent",
        manifest: include_str!("../../../plugins/agent/plugin.json"),
        name: "Agent 状态",
        action: "查看进程",
        handler: &agent::Agent,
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
