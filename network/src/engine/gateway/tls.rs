use super::{
    Arc, AsyncReadExt, AsyncWriteExt, BTreeMap, Context, Device, Key, Member, Result, TcpStream,
    Wire, ensure,
};
use crate::device::digest;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use openssl::{
    ssl::{Ssl, SslContext, SslMethod, SslVerifyMode, SslVersion},
    x509::X509,
};
use std::pin::Pin;

#[derive(Clone)]
pub struct Auth {
    ctx: SslContext,
    members: Arc<BTreeMap<String, Member>>,
    tag: String,
}
impl Auth {
    pub fn new(d: &Device, members: Arc<BTreeMap<String, Member>>, tag: String) -> Result<Self> {
        let mut ctx = SslContext::builder(SslMethod::tls())?;
        ctx.set_min_proto_version(Some(SslVersion::TLS1_3))?;
        let cert = X509::from_der(&B64.decode(&d.cert)?)?;
        ctx.set_certificate(&cert)?;
        ctx.set_private_key(&d.private)?;
        ctx.check_private_key()?;
        let allowed = members.clone();
        // Registry identities are self-signed. Pin the exact leaf on both sides.
        ctx.set_verify_callback(
            SslVerifyMode::PEER | SslVerifyMode::FAIL_IF_NO_PEER_CERT,
            move |ok, chain| {
                if chain.error_depth() != 0 || (!ok && chain.error().as_raw() != 18) {
                    return false;
                }
                chain
                    .current_cert()
                    .and_then(|c| c.to_der().ok())
                    .is_some_and(|der| allowed.contains_key(&digest(&der)))
            },
        );
        Ok(Self {
            ctx: ctx.build(),
            members,
            tag,
        })
    }
    pub fn peer(&self, id: &str) -> Result<&Member> {
        self.members.get(id).context("not_member")
    }
    fn identity(&self, wire: &Wire) -> Result<String> {
        let cert = wire.ssl().peer_certificate().context("certificate")?;
        let id = digest(&cert.to_der()?);
        self.peer(&id)?;
        Ok(id)
    }
    pub async fn accept(&self, s: TcpStream) -> Result<(Key, Wire)> {
        let mut wire = Wire::new(Ssl::new(&self.ctx)?, s)?;
        Pin::new(&mut wire).accept().await?;
        let id = self.identity(&wire)?;
        let len = wire.read_u8().await?;
        let mut bytes = vec![0; usize::from(len)];
        wire.read_exact(&mut bytes).await?;
        let service = std::str::from_utf8(&bytes)?
            .strip_prefix(&self.tag)
            .context("wrong_network")?;
        Ok(((id, service.into()), wire))
    }
    pub async fn connect(&self, s: TcpStream, key: &Key) -> Result<Wire> {
        let mut wire = Wire::new(Ssl::new(&self.ctx)?, s)?;
        Pin::new(&mut wire).connect().await?;
        ensure!(self.identity(&wire)? == key.0);
        let request = format!("{}{}", self.tag, key.1);
        wire.write_u8(request.len().try_into()?).await?;
        wire.write_all(request.as_bytes()).await?;
        ensure!(wire.read_u8().await? == 1);
        Ok(wire)
    }
}
