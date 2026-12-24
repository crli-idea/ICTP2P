use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use rustls_pki_types::CertificateDer;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap as Map;

pub type Result<T> = std::result::Result<T, &'static str>;
pub fn random() -> String {
    B64.encode(rand::random::<[u8; 32]>())
}
pub fn digest(raw: &[u8]) -> String {
    B64.encode(Sha256::digest(raw))
}
fn valid_id(id: &str) -> bool {
    id.len() == 43
        && id
            .bytes()
            .all(|x| x.is_ascii_alphanumeric() || x == b'_' || x == b'-')
}
fn valid_box(data: &str) -> bool {
    (181..1024).contains(&data.len()) && data.matches('.').count() == 4
}
pub fn name(s: &str) -> Result<&str> {
    let s = s.trim();
    if s.is_empty() || s.chars().count() > 40 || s.chars().any(char::is_control) {
        return Err("名称须为 1 至 40 个可见字符");
    }
    Ok(s)
}
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct Device {
    pub membership: String,
    pub name: String,
    cert: String,
    #[serde(rename = "IP")]
    pub ip: String,
    port: u16,
    pub invite: bool,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "PascalCase")]
pub struct Network {
    #[serde(rename = "ID")]
    pub id: String,
    pub label: String,
    pub owner: String,
    pub subnet: u8,
    pub revision: u64,
    epoch: u64,
    pub members: Map<String, Device>,
    boxes: Map<String, String>,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "PascalCase")]
struct Invitation {
    network: String,
    issuer: String,
    applicant: String,
    device: Device,
    expires: u64,
}
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "PascalCase")]
pub struct Db {
    pub networks: Map<String, Network>,
    tickets: Map<String, Invitation>,
    pub used: Map<String, u64>,
}
#[derive(Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct Request {
    pub op: String,
    network: String,
    label: String,
    token: String,
    target: String,
    pub nonce: String,
    #[serde(rename = "Box")]
    envelope: String,
    pub time: u64,
    revision: u64,
    allow: bool,
    device: Device,
    boxes: Map<String, String>,
}
pub fn authenticate(raw: &[u8], signature: &str, now: u64) -> Result<(Request, String)> {
    const BAD: &str = "设备签名无效或系统时间偏差超过 90 秒";
    let q: Request = serde_json::from_slice(raw).map_err(|_| BAD)?;
    if !valid_id(&q.nonce) || q.time.abs_diff(now) > 90 || q.device.cert.len() > 2048 {
        return Err(BAD);
    }
    let der = CertificateDer::from(B64.decode(&q.device.cert).map_err(|_| BAD)?);
    let cert = webpki::EndEntityCert::try_from(&der).map_err(|_| BAD)?;
    let sig = B64.decode(signature).map_err(|_| BAD)?;
    let mut msg = b"ictp-registry-v1\n".to_vec();
    msg.extend_from_slice(raw);
    cert.verify_signature(webpki::ring::ECDSA_P256_SHA256, &msg, &sig)
        .map_err(|_| BAD)?;
    Ok((q, digest(&der)))
}
impl Db {
    fn count(&self, id: &str) -> usize {
        self.networks
            .values()
            .filter(|n| n.members.contains_key(id))
            .count()
    }
    pub fn view(&self, id: &str, now: u64) -> Value {
        let mut networks = vec![];
        let mut incoming = vec![];
        let mut applying = vec![];
        for n in self.networks.values() {
            if let Some(me) = n.members.get(id) {
                networks.push(json!({"id":n.id,"label":n.label,"owner":n.owner==id,"invite":me.invite,"me":me,"members":n.members,"box":n.boxes.get(id),"epoch":n.epoch,"revision":n.revision}));
            }
        }
        for (key, t) in &self.tickets {
            if t.expires <= now || t.applicant.is_empty() {
                continue;
            }
            let Some(n) = self.networks.get(&t.network) else {
                continue;
            };
            let info = json!({"request":key,"network":n.id,"label":n.label,"expires":t.expires,"target":t.applicant,"name":t.device.name,"cert":t.device.cert});
            if t.issuer == id {
                incoming.push(info.clone());
            }
            if t.applicant == id {
                applying.push(info);
            }
        }
        json!({"networks":networks,"incoming":incoming,"applying":applying})
    }
    // Called on a private snapshot. Only a successful write may replace the live DB.
    pub fn update(&mut self, q: Request, id: &str, now: u64) -> Result<Value> {
        self.tickets.retain(|_, t| t.expires > now);
        self.used.retain(|_, expiry| *expiry > now);
        if self.used.insert(q.nonce, q.time + 91).is_some() {
            return Err("重复请求");
        }
        if q.op == "create" || q.op == "join" {
            let mut d = q.device;
            if d.name.trim().is_empty()
                || d.name.len() > 128
                || d.port < 1024
                || self.count(id) >= 12
            {
                return Err("设备信息无效或已达 12 个网络上限");
            }
            d.membership = random();
            d.ip.clear();
            d.invite = false;
            if q.op == "create" {
                let label = name(&q.label)?;
                if self.networks.contains_key(&q.network)
                    || !valid_id(&q.network)
                    || !valid_box(&q.envelope)
                {
                    return Err("请检查网络名称和设备信息");
                }
                let subnet = (1..=254)
                    .find(|s| self.networks.values().all(|n| n.subnet != *s))
                    .ok_or("暂无可用网段")?;
                d.ip = format!("10.203.{subnet}.1");
                d.invite = true;
                self.networks.insert(
                    q.network.clone(),
                    Network {
                        id: q.network.clone(),
                        label: label.to_owned(),
                        owner: id.into(),
                        subnet,
                        revision: 1,
                        epoch: 1,
                        members: Map::from([(id.into(), d)]),
                        boxes: Map::from([(id.into(), q.envelope)]),
                    },
                );
            } else {
                let key = digest(q.token.as_bytes());
                let n = self.networks.get(&q.network).ok_or("网络不存在")?;
                if !self
                    .tickets
                    .get(&key)
                    .is_some_and(|t| t.network == q.network && t.applicant.is_empty())
                {
                    return Err("邀请无效、已使用或已过期");
                }
                if n.members.contains_key(id) {
                    return Err("本机已在该网络中");
                }
                if self
                    .tickets
                    .values()
                    .any(|t| t.network == q.network && t.applicant == id)
                {
                    return Err("已申请，请等待邀请方确认");
                }
                let t = self.tickets.get_mut(&key).unwrap();
                t.applicant = id.into();
                t.device = d;
            }
            return Ok(json!({"network":q.network}));
        }
        let target_count = self.count(&q.target);
        let n = self.networks.get_mut(&q.network).ok_or("网络不存在")?;
        let me = n.members.get(id).ok_or("没有网络权限")?;
        match q.op.as_str() {
            "invite" => {
                if !me.invite {
                    return Err("没有邀请权限");
                }
                if self.tickets.values().filter(|t| t.issuer == id).count() >= 12 {
                    return Err("有效邀请过多，请稍后重试");
                }
                let token = random();
                self.tickets.insert(
                    digest(token.as_bytes()),
                    Invitation {
                        network: n.id.clone(),
                        issuer: id.into(),
                        applicant: String::new(),
                        device: Device::default(),
                        expires: now + 300,
                    },
                );
                return Ok(json!({"token":token,"expires":now+300}));
            }
            "approve" | "reject" => {
                let mut t = self.tickets.remove(&q.token).ok_or("入网请求已失效")?;
                if !me.invite
                    || t.network != n.id
                    || t.issuer != id
                    || t.applicant.is_empty()
                    || t.applicant != q.target
                {
                    return Err("入网请求已失效");
                }
                if q.op == "approve" {
                    if !valid_box(&q.envelope)
                        || n.revision != q.revision
                        || target_count >= 12
                        || n.members.len() >= 64
                        || n.members.contains_key(&q.target)
                    {
                        return Err("成员状态变化或数量已达上限，请刷新");
                    }
                    t.device.ip = (2..=253)
                        .map(|i| format!("10.203.{}.{i}", n.subnet))
                        .find(|ip| n.members.values().all(|d| d.ip != *ip))
                        .ok_or("无可用地址")?;
                    n.members.insert(q.target.clone(), t.device);
                    n.boxes.insert(q.target, q.envelope);
                    n.revision += 1;
                }
            }
            "delegate" | "remove" | "dissolve" => {
                if id != n.owner || n.revision != q.revision {
                    return Err("仅网络所有者可管理，请刷新");
                }
                if q.op == "dissolve" {
                    self.networks.remove(&q.network);
                } else {
                    if q.target == id || !n.members.contains_key(&q.target) {
                        return Err("请选择其他设备");
                    }
                    if q.op == "delegate" {
                        n.members.get_mut(&q.target).unwrap().invite = q.allow;
                    } else {
                        n.members.remove(&q.target);
                        if q.boxes.len() != n.members.len()
                            || n.members
                                .keys()
                                .any(|k| !q.boxes.get(k).is_some_and(|b| valid_box(b)))
                        {
                            return Err("新密钥与成员不匹配");
                        }
                        n.boxes = q.boxes;
                        n.epoch += 1;
                    }
                    n.revision += 1;
                }
                self.tickets.retain(|_, t| {
                    t.network != q.network
                        || (q.op != "dissolve"
                            && (t.issuer != q.target || (q.op == "delegate" && q.allow)))
                });
            }
            _ => return Err("未知操作"),
        }
        Ok(json!({"ok":true}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn invitation_and_removal() {
        let mut db = Db::default();
        let network = random();
        let owner = random();
        let guest = random();
        let other = random();
        let req = |op: &str| Request {
            op: op.into(),
            network: network.clone(),
            time: 100,
            nonce: random(),
            revision: 1,
            device: Device {
                name: "test".into(),
                port: 12345,
                ..Default::default()
            },
            envelope: "x".repeat(200) + "....",
            ..Default::default()
        };
        db.update(
            Request {
                label: "lab".into(),
                ..req("create")
            },
            &owner,
            100,
        )
        .unwrap();
        let inv = db.update(req("invite"), &owner, 100).unwrap();
        let token = inv["token"].as_str().unwrap();
        let join = || Request {
            token: token.into(),
            ..req("join")
        };
        assert!(db.clone().update(join(), &guest, 400).is_err());
        db.update(join(), &guest, 101).unwrap();
        assert!(db.clone().update(join(), &other, 102).is_err());
        let approve = || Request {
            token: digest(token.as_bytes()),
            target: guest.clone(),
            ..req("approve")
        };
        assert!(db.clone().update(approve(), &owner, 400).is_err());
        assert!(db.clone().update(approve(), &other, 102).is_err());
        db.update(approve(), &owner, 102).unwrap();
        assert_eq!(db.networks[&network].members[&guest].ip, "10.203.1.2");
        let remove = || Request {
            revision: 2,
            target: guest.clone(),
            boxes: Map::from([(owner.clone(), "y".repeat(200) + "....")]),
            ..req("remove")
        };
        assert!(db.clone().update(remove(), &guest, 103).is_err());
        db.update(remove(), &owner, 103).unwrap();
        let restored: Db = serde_json::from_slice(&serde_json::to_vec(&db).unwrap()).unwrap();
        assert_eq!(restored.networks[&network].epoch, 2);
        assert_eq!(restored.view(&guest, 104)["networks"], json!([]));
    }
}
