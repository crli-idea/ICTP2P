use crate::{
    device::{self, Device, random_id},
    service::Settings,
};
use peer::Result;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    net::{Ipv4Addr, TcpListener},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

#[derive(Clone, PartialEq, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct Member {
    pub name: String,
    pub cert: String,
    #[serde(rename = "IP")]
    pub ip: Ipv4Addr,
    pub port: u16,
    pub membership: String,
}
#[derive(Deserialize)]
pub struct Group {
    pub id: String,
    pub label: String,
    pub owner: bool,
    pub invite: bool,
    pub epoch: u64,
    pub revision: u64,
    #[serde(rename = "box")]
    boxed: String,
    pub me: Member,
    pub members: BTreeMap<String, Member>,
    #[serde(skip)]
    pub secret: String,
}
#[derive(Deserialize)]
struct Request {
    request: String,
    network: String,
    label: String,
    target: String,
    name: String,
    cert: String,
    expires: u64,
}
#[derive(Default, Deserialize)]
pub struct Directory {
    pub networks: Vec<Group>,
    incoming: Vec<Request>,
    applying: Vec<Request>,
}
impl Directory {
    pub fn requests(&self) -> Value {
        let plain = |items: &[Request]| {
            items
                .iter()
                .filter(|r| r.expires > now())
                .map(|r| {
                    json!({
                        "request":r.request,"network":r.network,"label":r.label,
                        "name":r.name,"target":r.target,"expires":r.expires
                    })
                })
                .collect::<Vec<_>>()
        };
        json!({"incoming":plain(&self.incoming),"applying":plain(&self.applying)})
    }
    pub fn find(&self, id: &str) -> Result<&Group> {
        self.networks
            .iter()
            .find(|g| g.id == id)
            .ok_or("unknown_network")
    }
    fn verify(&mut self, device: &Device) -> anyhow::Result<()> {
        anyhow::ensure!(self.networks.len() <= 12);
        let mut ids = std::collections::BTreeSet::new();
        for group in &mut self.networks {
            anyhow::ensure!(
                device::valid(&group.id) && ids.insert(&group.id) && group.members.len() <= 64
            );
            let me = group
                .members
                .get(&device.id)
                .ok_or_else(|| anyhow::anyhow!("not_member"))?;
            anyhow::ensure!(
                group.me.cert == device.cert
                    && me == &group.me
                    && me.membership == group.me.membership
            );
            let mut ips = std::collections::BTreeSet::new();
            for (id, m) in &group.members {
                anyhow::ensure!(
                    device::fingerprint(&m.cert)? == *id
                        && m.port >= 1024
                        && ips.insert(m.ip)
                        && m.ip.is_private()
                        && m.ip.octets()[..3] == me.ip.octets()[..3]
                );
            }
            group.secret = device.open(&group.boxed, &group.id, group.epoch)?;
        }
        for r in &self.incoming {
            anyhow::ensure!(device::fingerprint(&r.cert)? == r.target);
        }
        Ok(())
    }
}

pub struct Registry {
    pub device: Device,
    client: reqwest::Client,
    base: String,
    name: String,
}
pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
pub fn field<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("missing_argument")
}
fn fresh() -> Result<String> {
    random_id().map_err(|_| "random")
}

impl Registry {
    pub fn new(device: Device, s: &Settings) -> Result<Self> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(7))
            .build()
            .map_err(|_| "http_client")?;
        Ok(Self {
            device,
            client,
            base: s.registry.clone(),
            name: s.name(),
        })
    }
    async fn post(&self, op: &str, mut v: Value) -> Result<Value> {
        v["Device"] = json!({"Cert":self.device.cert,"Name":self.name});
        if matches!(op, "join" | "create") {
            // Only the authenticated network gateway may bind this loopback port.
            let addr = TcpListener::bind("127.0.0.1:0")
                .and_then(|l| l.local_addr())
                .map_err(|_| "port")?;
            v["Device"]["Port"] = json!(addr.port());
        }
        v["Time"] = json!(now());
        v["Op"] = json!(op);
        v["Nonce"] = json!(fresh()?);
        let body = serde_json::to_vec(&v).map_err(|_| "encode")?;
        let signature = self.device.sign(&body).map_err(|_| "signature")?;
        let mut reply = self
            .client
            .post(format!("{}/v1", self.base))
            .header("X-Device-Signature", signature)
            .header("Content-Type", "application/json")
            .body(body)
            .send()
            .await
            .map_err(|_| "registry_unavailable")?;
        if !reply.status().is_success() {
            return Err(match (reply.status().as_u16(), op) {
                (403, _) => "identity_or_clock",
                (429, _) => "rate_limited",
                (400, "join") => "invalid_invitation",
                (400, "approve" | "reject") => "request_expired",
                _ => "registry_rejected",
            });
        }
        let mut data = Vec::new();
        while let Some(chunk) = reply.chunk().await.map_err(|_| "registry_read")? {
            if data.len() + chunk.len() > 2_097_152 {
                return Err("registry_size");
            }
            data.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&data).map_err(|_| "registry_response")
    }
    pub async fn sync(&self) -> Result<Directory> {
        let mut view: Directory = serde_json::from_value(self.post("sync", json!({})).await?)
            .map_err(|_| "registry_schema")?;
        view.verify(&self.device)
            .map_err(|_| "invalid_membership")?;
        Ok(view)
    }
    pub async fn change(&self, dir: &Directory, op: &str, v: &Value) -> Result<Value> {
        let mut body = json!({});
        match op {
            "create" => {
                let label = field(v, "label")?.trim();
                if label.is_empty()
                    || label.chars().count() > 40
                    || label.chars().any(char::is_control)
                {
                    return Err("invalid_label");
                }
                let id = fresh()?;
                let boxed =
                    device::seal(&self.device.cert, &id, 1, fresh()?).map_err(|_| "envelope")?;
                body = json!({"Network":id,"Label":label,"Box":boxed});
            }
            "join" => {
                let (id, token) = field(v, "link")?
                    .trim()
                    .strip_prefix(&format!("{}/join#", self.base))
                    .and_then(|v| v.split_once('.'))
                    .filter(|(a, b)| device::valid(a) && device::valid(b))
                    .ok_or("invalid_invitation")?;
                body = json!({"Network":id,"Token":token})
            }
            "invite" | "approve" | "reject" => {
                let group = dir.find(field(v, "network")?)?;
                if !group.invite {
                    return Err("not_inviter");
                }
                body["Network"] = json!(group.id);
                body["Revision"] = json!(group.revision);
                if op == "invite" {
                    let ticket = self.post("invite", body).await?;
                    let token = field(&ticket, "token")?;
                    if !device::valid(token) {
                        return Err("invalid_invitation");
                    }
                    return Ok(
                        json!({"link":format!("{}/join#{}.{}",self.base,group.id,token),"expires":ticket["expires"]}),
                    );
                }
                let r = dir
                    .incoming
                    .iter()
                    .find(|r| {
                        r.request == v["request"]
                            && r.network == group.id
                            && r.target == v["target"]
                            && r.expires > now()
                    })
                    .ok_or("request_expired")?;
                body["Target"] = json!(r.target);
                body["Token"] = json!(r.request);
                if op == "approve" {
                    body["Box"] = json!(
                        device::seal(&r.cert, &group.id, group.epoch, group.secret.clone())
                            .map_err(|_| "envelope")?
                    );
                }
            }
            _ => return Err("unsupported"),
        }
        self.post(op, body.clone()).await?;
        Ok(json!({"network":body["Network"]}))
    }
}
