use super::*;
use crate::sdk::{Call, Plugin, Response, Task};
pub fn account(s: &str) -> Result<&str> {
    ensure!(
        !s.is_empty()
            && s.len() <= 64
            && !s.starts_with('-')
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c)),
        "系统账号格式无效。"
    );
    Ok(s)
}
async fn keygen(path: &Path) -> Result<String> {
    if !path.exists() {
        let mut cmd = command("ssh-keygen");
        cmd.args(["-q", "-t", "ed25519", "-N", "", "-C", "ICTP2P", "-f"])
            .arg(path);
        run(cmd).await?;
    }
    Ok(tokio::fs::read_to_string(path.with_extension("pub"))
        .await?
        .trim()
        .to_string())
}
pub async fn ca_key(dir: &Path) -> Result<String> {
    keygen(&dir.join("ssh_ca")).await
}
pub async fn trust_status(dir: &Path, user: &str) -> Result<Value> {
    let user = account(user)?.to_ascii_lowercase();
    let public = tokio::fs::read_to_string(dir.join("ssh_ca.pub"))
        .await
        .context("请先开启本网络的 SSH CA。")?;
    let expected = public.split_whitespace().nth(1).context("未找到 CA 公钥")?;
    // -T only evaluates configuration. A throwaway host key lets a non-admin
    // evaluate Match rules without accessing the service's private host keys.
    let temp = tempfile::tempdir_in(dir)?;
    let host = temp.path().join("host");
    keygen(&host).await?;
    let mut cmd = command("sshd");
    cmd.args(["-T", "-h"])
        .arg(host)
        .arg("-C")
        .arg(format!("user={user},host=localhost,addr=127.0.0.1"));
    let config = run(cmd)
        .await
        .context("无法检查默认 sshd 配置，请确认已安装 OpenSSH Server。")?;
    let path = config
        .lines()
        .find_map(|line| line.strip_prefix("trustedusercakeys "))
        .unwrap_or("none")
        .trim_matches('"');
    let pubkey = config
        .lines()
        .any(|line| line == "pubkeyauthentication yes");
    let trusted = if path == "none" {
        false
    } else {
        let file = tokio::fs::read_to_string(path)
            .await
            .context("系统已配置 CA，但当前用户无法读取信任列表。")?;
        file.lines().any(|line| {
            let mut fields = line.split_whitespace();
            fields.next() == Some("ssh-ed25519") && fields.next() == Some(expected)
        })
    };
    Ok(
        json!({"account":user,"trusted":trusted&&pubkey,"pubkey":pubkey,"password":config.lines().any(|l|l=="passwordauthentication yes"),"configured":path!="none"}),
    )
}
pub async fn login_key(dir: &Path) -> Result<(TempDir, String)> {
    let tmp = tempfile::tempdir_in(dir)?;
    let key = keygen(&tmp.path().join("login")).await?;
    Ok((tmp, key))
}
pub async fn sign(dir: &Path, peer: &str, user: &str, key: &str) -> Result<String> {
    account(user)?;
    let fields = key.split_ascii_whitespace().collect::<Vec<_>>();
    ensure!(
        fields.first() == Some(&"ssh-ed25519")
            && fields.get(1).is_some_and(|v| v.len() == 68
                && v.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"+/=".contains(&c))),
        "公钥无效"
    );
    let tmp = tempfile::tempdir_in(dir)?;
    let public = tmp.path().join("login.pub");
    tokio::fs::write(&public, format!("ssh-ed25519 {}\n", fields[1])).await?;
    let mut cmd = command("ssh-keygen");
    cmd.arg("-q")
        .arg("-s")
        .arg(dir.join("ssh_ca"))
        .args([
            "-I",
            peer,
            "-n",
            user,
            "-V",
            "-10s:+5m",
            "-O",
            "clear",
            "-O",
            "permit-pty",
        ])
        .arg(&public);
    run(cmd).await?;
    Ok(tokio::fs::read_to_string(tmp.path().join("login-cert.pub")).await?)
}

pub struct Ca;
impl Plugin for Ca {
    fn start<'a>(&'a self, _: &'a Value, dir: &'a Path, _: &'a [u16]) -> Task<'a, Value> {
        Box::pin(async move { Ok(json!({"publicKey":ca_key(dir).await?})) })
    }
    fn open<'a>(&'a self, c: Call<'a>) -> Task<'a, Response> {
        Box::pin(async move {
            let account = c.request["account"].as_str().context("Missing account")?;
            ensure!(
                c.grants.contains_key("ssh") && c.grants["ca"] == account,
                "Account not granted"
            );
            let cert = sign(
                c.dir,
                c.peer,
                account,
                c.request["publicKey"].as_str().context("Missing key")?,
            )
            .await?;
            Ok(Response::Data(json!({"certificate":cert})))
        })
    }
}
