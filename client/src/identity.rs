use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, path::Path, sync::Arc};
use tokio_rustls::{
    TlsAcceptor, TlsConnector,
    rustls::{
        self, RootCertStore,
        pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer},
    },
};

#[derive(Clone, Serialize, Deserialize)]
pub struct Card {
    pub name: String,
    pub ip: String,
    pub port: u16,
    pub cert: String,
}
impl Card {
    pub fn id(&self) -> String {
        fingerprint(&B64.decode(&self.cert).expect("validated certificate"))
    }
    pub fn encode(&self) -> String {
        format!("ictp1.{}", B64.encode(serde_json::to_vec(self).unwrap()))
    }
    pub fn decode(code: &str) -> Result<Self> {
        let Some(body) = code.trim().strip_prefix("ictp1.") else {
            anyhow::bail!("请粘贴对方的设备名片。")
        };
        let c: Self = serde_json::from_slice(&B64.decode(body)?)?;
        let [a, b, d, n] = c.ip.parse::<std::net::Ipv4Addr>()?.octets();
        ensure!(
            (a, b) == (10, 203)
                && d < 255
                && (1..=253).contains(&n)
                && c.port >= 1024
                && c.name.len() <= 128,
            "名片地址无效。"
        );
        roots([&c])?;
        Ok(c)
    }
}
fn roots<'a>(cards: impl IntoIterator<Item = &'a Card>) -> Result<RootCertStore> {
    let mut roots = RootCertStore::empty();
    for card in cards {
        roots.add(CertificateDer::from(B64.decode(&card.cert)?))?;
    }
    Ok(roots)
}
pub fn fingerprint(cert: &[u8]) -> String {
    B64.encode(Sha256::digest(cert))
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Peer {
    #[serde(flatten)]
    pub card: Card,
    pub grants: BTreeMap<String, String>,
}
#[derive(Default, Clone, Serialize, Deserialize)]
pub struct Config {
    pub peers: BTreeMap<String, Peer>,
    pub network: Option<serde_json::Value>,
    #[serde(default)]
    pub enabled: BTreeMap<String, serde_json::Value>,
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub registered: bool,
    #[serde(default)]
    pub memberships: BTreeMap<String, String>,
}
#[derive(Clone)]
pub struct Identity {
    pub cert: Vec<u8>,
    pub(crate) key: Vec<u8>,
}
impl Identity {
    fn keys(&self) -> (Vec<CertificateDer<'static>>, PrivateKeyDer<'static>) {
        (
            vec![CertificateDer::from(self.cert.clone())],
            PrivatePkcs8KeyDer::from(self.key.clone()).into(),
        )
    }
    pub fn acceptor(&self, cfg: &Config) -> Result<TlsAcceptor> {
        let roots = roots(cfg.peers.values().map(|p| &p.card))?;
        let verifier = rustls::server::WebPkiClientVerifier::builder_with_provider(
            roots.into(),
            Arc::new(rustls::crypto::ring::default_provider()),
        )
        .build()?;
        let (cert, key) = self.keys();
        let cfg = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()?
        .with_client_cert_verifier(verifier)
        .with_single_cert(cert, key)?;
        Ok(TlsAcceptor::from(Arc::new(cfg)))
    }
    pub fn connector(&self, peer: &Card) -> Result<TlsConnector> {
        let (cert, key) = self.keys();
        let cfg = rustls::ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()?
        .with_root_certificates(roots([peer])?)
        .with_client_auth_cert(cert, key)?;
        Ok(TlsConnector::from(Arc::new(cfg)))
    }
}
pub struct Store {
    db: Connection,
    pub cfg: Config,
}
impl Store {
    pub fn load(path: &Path) -> Result<(Identity, Self)> {
        let db = Connection::open(path.join("client.db"))?;
        db.execute_batch("CREATE TABLE IF NOT EXISTS local(id INTEGER PRIMARY KEY, cert BLOB, key BLOB, config TEXT)")?;
        if !db.prepare("SELECT 1 FROM local WHERE id=1")?.exists([])? {
            let pair = rcgen::generate_simple_self_signed(vec!["device.ictp.invalid".into()])?;
            db.execute(
                "INSERT OR IGNORE INTO local VALUES(1,?1,?2,?3)",
                params![
                    pair.cert.der().as_ref(),
                    pair.key_pair.serialize_der(),
                    serde_json::to_string(&Config::default())?
                ],
            )?;
        }
        let (identity, data) =
            db.query_row("SELECT cert,key,config FROM local WHERE id=1", [], |r| {
                Ok((
                    Identity {
                        cert: r.get(0)?,
                        key: r.get(1)?,
                    },
                    r.get::<_, String>(2)?,
                ))
            })?;
        let cfg = serde_json::from_str(&data)?;
        Ok((identity, Self { db, cfg }))
    }
    pub fn save(&mut self, cfg: Config) -> Result<()> {
        self.db.execute(
            "UPDATE local SET config=?1 WHERE id=1",
            [serde_json::to_string(&cfg)?],
        )?;
        self.cfg = cfg;
        Ok(())
    }
}
