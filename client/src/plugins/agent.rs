use super::*;
use crate::sdk::{Call, Plugin, Response, Task};
pub async fn agents() -> Result<Value> {
    let mut cmd = command(if cfg!(windows) { "tasklist.exe" } else { "ps" });
    if cfg!(windows) {
        cmd.args(["/FO", "CSV", "/NH"]);
    } else {
        cmd.args(["-A", "-o", "comm="]);
    }
    let result = timeout(Duration::from_secs(15), cmd.output())
        .await
        .context("获取本机进程列表超时，请稍后重试。")??;
    ensure!(result.status.success(), "无法读取本机进程列表。");
    let output = String::from_utf8_lossy(&result.stdout).to_ascii_lowercase();
    let count = |name: &str| {
        output
            .lines()
            .filter(|line| {
                line.split(',')
                    .next()
                    .unwrap_or("")
                    .trim()
                    .trim_matches('"')
                    .trim_end_matches(".exe")
                    == name
            })
            .count()
    };
    Ok(json!({"Codex":count("codex"),"Claude":count("claude")}))
}

pub struct Agent;
impl Plugin for Agent {
    fn start<'a>(&'a self, _: &'a Value, _: &'a Path, _: &'a [u16]) -> Task<'a, Value> {
        Box::pin(async move {
            agents().await?;
            Ok(json!({}))
        })
    }
    fn open<'a>(&'a self, _: Call<'a>) -> Task<'a, Response> {
        Box::pin(async move { Ok(Response::Data(json!({"agents":agents().await?}))) })
    }
}
