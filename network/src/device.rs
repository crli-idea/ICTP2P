//! The registry sees a certificate and a per-member encrypted envelope, never the key.
use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use josekit::jwe::{self, ECDH_ES, JweHeader};
use openssl::{
    asn1::Asn1Time,
    bn::BigNum,
    ec::{EcGroup, EcKey},
    hash::MessageDigest,
    nid::Nid,
    pkey::{PKey, Private},
    sign::Signer,
    x509::{X509, X509Name},
};
use serde::{Deserialize, Serialize};
use std::{io::Write, path::Path};

pub fn random_id() -> Result<String> {
    let mut bytes = [0; 32];
    openssl::rand::rand_bytes(&mut bytes)?;
    Ok(B64.encode(bytes))
}
pub fn valid(id: &str) -> bool {
    id.len() == 43 && B64.decode(id).is_ok_and(|x| x.len() == 32)
}
pub fn digest(bytes: &[u8]) -> String {
    B64.encode(openssl::sha::sha256(bytes))
}
pub fn fingerprint(cert: &str) -> Result<String> {
    Ok(digest(&B64.decode(cert)?))
}

#[derive(Clone)]
pub struct Device {
    pub(crate) private: PKey<Private>,
    pub cert: String,
    pub id: String,
}
#[derive(Deserialize, Serialize)]
struct Envelope<'a> {
    network: &'a str,
    epoch: u64,
    secret: String,
}

fn provision(file: &Path) -> Result<()> {
    let curve = EcGroup::from_curve_name(Nid::X9_62_PRIME256V1)?;
    let key = PKey::from_ec_key(EcKey::generate(&curve)?)?;
    let mut subject = X509Name::builder()?;
    subject.append_entry_by_text("CN", "P2P network")?;
    let subject = subject.build();
    let mut cert = X509::builder()?;
    cert.set_version(2)?;
    cert.set_serial_number(BigNum::from_u32(1)?.to_asn1_integer()?.as_ref())?;
    cert.set_issuer_name(&subject)?;
    cert.set_subject_name(&subject)?;
    cert.set_pubkey(&key)?;
    cert.set_not_before(Asn1Time::days_from_now(0)?.as_ref())?;
    cert.set_not_after(Asn1Time::days_from_now(3650)?.as_ref())?;
    cert.sign(&key, MessageDigest::sha256())?;
    let mut tmp = tempfile::NamedTempFile::new_in(file.parent().unwrap())?;
    tmp.write_all(&key.private_key_to_pem_pkcs8()?)?;
    tmp.write_all(&cert.build().to_pem()?)?;
    tmp.as_file().sync_all()?;
    tmp.persist_noclobber(file)?;
    Ok(())
}

impl Device {
    pub fn load(dir: &Path) -> Result<Self> {
        let path = dir.join("device.pem");
        if !path.try_exists()? {
            provision(&path)?
        }
        let bytes = std::fs::read(path)?;
        let private = PKey::private_key_from_pem(&bytes)?;
        let cert = X509::from_pem(&bytes)?;
        ensure!(cert.public_key()?.public_eq(&private), "device_mismatch");
        let der = cert.to_der()?;
        Ok(Self {
            private,
            cert: B64.encode(&der),
            id: digest(&der),
        })
    }
    pub fn sign(&self, body: &[u8]) -> Result<String> {
        let mut signer = Signer::new(MessageDigest::sha256(), &self.private)?;
        signer.update(b"ictp-registry-v1\n")?;
        signer.update(body)?;
        Ok(B64.encode(signer.sign_to_vec()?))
    }
    pub fn open(&self, boxed: &str, id: &str, epoch: u64) -> Result<String> {
        ensure!(boxed.len() <= 1024);
        let key = ECDH_ES.decrypter_from_der(self.private.private_key_to_pkcs8()?)?;
        let (plain, h) = jwe::deserialize_compact(boxed, &key)?;
        ensure!(h.algorithm() == Some("ECDH-ES") && h.content_encryption() == Some("A256GCM"));
        let data: Envelope = serde_json::from_slice(&plain)?;
        ensure!(data.network == id && data.epoch == epoch && valid(&data.secret));
        Ok(data.secret)
    }
}
pub fn seal(cert: &str, network: &str, epoch: u64, secret: String) -> Result<String> {
    let public = X509::from_der(&B64.decode(cert)?)?.public_key()?;
    ensure!(public.ec_key()?.group().curve_name() == Some(Nid::X9_62_PRIME256V1));
    let key = ECDH_ES.encrypter_from_der(public.public_key_to_der()?)?;
    let mut header = JweHeader::new();
    header.set_content_encryption("A256GCM");
    Ok(jwe::serialize_compact(
        &serde_json::to_vec(&Envelope {
            network,
            epoch,
            secret,
        })?,
        &header,
        &key,
    )?)
}

#[test]
fn envelopes_are_bound_to_member_network_and_epoch() {
    let dir = tempfile::tempdir().unwrap();
    let a = Device::load(dir.path()).unwrap();
    let b = Device::load(tempfile::tempdir().unwrap().path()).unwrap();
    let secret = random_id().unwrap();
    let boxed = seal(&a.cert, "one", 3, secret.clone()).unwrap();
    assert_eq!(
        Device::load(dir.path())
            .unwrap()
            .open(&boxed, "one", 3)
            .unwrap(),
        secret
    );
    assert!(b.open(&boxed, "one", 3).is_err());
    assert!(a.open(&boxed, "two", 3).is_err());
    assert!(a.open(&boxed, "one", 4).is_err());
}
