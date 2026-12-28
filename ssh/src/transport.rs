//! Only PlugHelm's bound network provider can supply a usable stream.
use anyhow::{Context, Result, ensure};
use peer::Client;
use russh::keys::{Algorithm, PrivateKey, PublicKey};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    time::{Duration, sleep, timeout},
};

#[derive(Clone, Deserialize, Serialize, Ord, PartialOrd, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Target {
    pub network: String,
    pub device: String,
}
#[derive(Debug)]
pub struct ProviderError(pub &'static str);
impl std::fmt::Display for ProviderError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for ProviderError {}
impl ProviderError {
    fn classify(code: &str) -> Self {
        Self(match code.strip_prefix("plugin:").unwrap_or(code) {
            "denied" => "provider_denied",
            "disabled" => "provider_disabled",
            "no_provider" | "missing_plugin" => "provider_missing",
            "not_ready" | "stopped" | "stopping" => "provider_not_ready",
            "undeclared" | "unsupported_command" => "provider_incompatible",
            "busy" => "provider_busy",
            "queue_timeout" | "timeout" => "provider_timeout",
            "stale_stream" | "stale_instance" => "stream_changed",
            "network_offline" | "unknown_network" => "network_offline",
            "not_member" => "not_member",
            "cancelled" | "disconnected" => "provider_disconnected",
            _ => "provider_rejected",
        })
    }
}

pub async fn call(
    client: &Client,
    method: &'static str,
    args: Value,
) -> Result<Value, ProviderError> {
    let version = match method {
        "network.connect" | "network.accept" => 2,
        _ => 1,
    };
    let client = client.clone();
    tokio::task::spawn_blocking(move || client.call(method, version, args))
        .await
        .map_err(|_| ProviderError("provider_disconnected"))?
        .map_err(|code| ProviderError::classify(&code))
}

pub struct Lease {
    method: &'static str,
    params: Value,
    binding: String,
}
impl Lease {
    pub async fn watchdog(&self, client: &Client) -> Result<()> {
        loop {
            sleep(Duration::from_secs(2)).await;
            let result = call(client, self.method, self.params.clone()).await?;
            if result["ok"] != true || result["binding"] != self.binding {
                return Err(ProviderError("stream_changed").into());
            }
        }
    }
}
impl Target {
    pub fn valid(&self) -> bool {
        [&self.network, &self.device].iter().all(|s| {
            s.len() == 43
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))
        })
    }
    pub async fn member(&self, client: &Client) -> Result<()> {
        ensure!(self.valid());
        let members = call(client, "network.devices", json!({"network":self.network})).await?;
        ensure!(
            members
                .as_array()
                .context("members")?
                .iter()
                .any(|m| m["device"] == self.device && m["local"] == false)
        );
        Ok(())
    }
    pub async fn claim(&self, client: &Client, incoming: bool) -> Result<(TcpStream, Lease)> {
        self.member(client).await?;
        let method = if incoming {
            "network.accept"
        } else {
            "network.connect"
        };
        let mut params =
            json!({"network":self.network,"device":self.device,"service":"terminal.ssh"});
        let r = call(client, method, params.clone()).await?;
        let stream = r["stream"].as_str().context("stream")?;
        let binding = r["binding"].as_str().context("binding")?;
        ensure!(stream.len() == 43 && binding.len() == 43);
        params["check"] = json!(true);
        params["stream"] = json!(stream);
        let lease = Lease {
            method,
            params,
            binding: binding.to_owned(),
        };
        let port = u16::try_from(r["port"].as_u64().context("port")?)?;
        let ticket = r["ticket"].as_str().context("ticket")?;
        ensure!(ticket.len() == 43 && port >= 1024);
        let mut io = TcpStream::connect(("127.0.0.1", port)).await?;
        io.set_nodelay(true)?;
        io.write_all(ticket.as_bytes()).await?;
        let mut proof = [0; 43];
        timeout(Duration::from_secs(4), io.read_exact(&mut proof)).await??;
        ensure!(r["proof"].as_str().context("proof")?.as_bytes() == proof);
        Ok((io, lease))
    }
}

// Exchange ephemeral Ed25519 public keys inside the pinned, device-authenticated
// stream. SSH still verifies possession on both sides. No shared login password.
pub async fn exchange(io: &mut TcpStream) -> Result<(PrivateKey, PublicKey)> {
    let private = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519)?;
    let public = private.public_key().to_bytes()?;
    io.write_u16(public.len().try_into()?).await?;
    io.write_all(&public).await?;
    let len = io.read_u16().await?;
    ensure!(len as usize == public.len());
    let mut bytes = vec![0; len.into()];
    io.read_exact(&mut bytes).await?;
    let remote = PublicKey::from_bytes(&bytes)?;
    ensure!(remote.algorithm() == Algorithm::Ed25519);
    Ok((private, remote))
}
