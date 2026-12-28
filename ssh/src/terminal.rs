use anyhow::{Result, ensure};
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use russh::{ChannelId, server::Handle};
use std::{io::Write, thread};
use tokio::sync::mpsc;

pub fn allowed() -> bool {
    #[cfg(unix)]
    // SAFETY: no arguments or pointers. Do not expose a root login.
    unsafe {
        libc::geteuid() != 0
    }
    #[cfg(windows)]
    // SAFETY: reads the effective shell token, no handle is retained.
    unsafe {
        windows_sys::Win32::UI::Shell::IsUserAnAdmin() == 0
    }
}

pub fn size(cols: u32, rows: u32) -> PtySize {
    PtySize {
        cols: cols.clamp(10, 512) as u16,
        rows: rows.clamp(3, 200) as u16,
        pixel_width: 0,
        pixel_height: 0,
    }
}
fn shell() -> CommandBuilder {
    #[cfg(unix)]
    let mut cmd = CommandBuilder::new(if std::path::Path::new("/bin/bash").exists() {
        "/bin/bash"
    } else {
        "/bin/sh"
    });
    #[cfg(windows)]
    let mut cmd = CommandBuilder::new(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");
    #[cfg(windows)]
    cmd.args(["-NoLogo", "-NoProfile"]);
    cmd.env_clear();
    for key in [
        "HOME",
        "LANG",
        "USER",
        "PATH",
        "USERPROFILE",
        "SystemRoot",
        "SystemDrive",
        "COMSPEC",
        "TEMP",
        "TMP",
        "USERNAME",
        "APPDATA",
        "LOCALAPPDATA",
        "PATHEXT",
        "ProgramFiles",
        "PSModulePath",
    ] {
        if let Some(value) = std::env::var_os(key) {
            cmd.env(key, value)
        }
    }
    if let Some(home) = std::env::home_dir() {
        cmd.cwd(home)
    }
    cmd.env("TERM", "xterm-256color");
    cmd
}
pub struct Terminal {
    child: Box<dyn Child + Send + Sync>,
    master: Box<dyn MasterPty + Send>,
    input: mpsc::Sender<Vec<u8>>,
}
impl Terminal {
    pub fn start(size: PtySize, handle: Handle, id: ChannelId) -> Result<Self> {
        ensure!(allowed());
        let pair = native_pty_system().openpty(size)?;
        let mut reader = pair.master.try_clone_reader()?;
        let mut writer = pair.master.take_writer()?;
        let child = pair.slave.spawn_command(shell())?;
        drop(pair.slave);
        let (input, mut rx) = mpsc::channel::<Vec<u8>>(16);
        let term = Self {
            child,
            master: pair.master,
            input,
        };
        thread::Builder::new().spawn(move || {
            while let Some(bytes) = rx.blocking_recv() {
                if writer
                    .write_all(&bytes)
                    .and_then(|_| writer.flush())
                    .is_err()
                {
                    break;
                }
            }
        })?;
        let (output, mut data) = mpsc::channel(16);
        thread::Builder::new().spawn(move || {
            let mut buf = [0; 8192];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 || output.blocking_send(buf[..n].to_vec()).is_err() {
                    break;
                }
            }
        })?;
        tokio::spawn(async move {
            while let Some(packet) = data.recv().await {
                if handle.data(id, packet).await.is_err() {
                    return;
                }
            }
            let _ = handle.eof(id).await;
            let _ = handle.close(id).await;
        });
        Ok(term)
    }
    pub async fn write(&mut self, bytes: &[u8]) -> Result<()> {
        self.input.send(bytes.to_vec()).await?;
        Ok(())
    }
    pub fn resize(&self, size: PtySize) -> Result<()> {
        self.master.resize(size)
    }
}
impl Drop for Terminal {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
