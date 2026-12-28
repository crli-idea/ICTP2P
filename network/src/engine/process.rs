use std::{path::PathBuf, process::Stdio};
use tokio::process::{Child, Command};

fn binary(name: &str) -> PathBuf {
    PathBuf::from("bin").join(format!("easytier-{name}{}", std::env::consts::EXE_SUFFIX))
}
pub fn installed() -> bool {
    binary("core").is_file() && binary("cli").is_file()
}

pub fn command(name: &str) -> Command {
    let mut cmd = Command::new(binary(name));
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    for (key, _) in std::env::vars_os() {
        if key
            .to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("ET_")
        {
            cmd.env_remove(key);
        }
    }
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd
}

// The core also must exit if its plugin process is terminated without a stop frame.
#[cfg(windows)]
pub struct Lifetime {
    _job: std::os::windows::io::OwnedHandle,
}
#[cfg(windows)]
pub fn launch(mut cmd: Command) -> std::io::Result<(Child, Lifetime)> {
    use std::{
        io::Error,
        os::windows::io::{FromRawHandle, OwnedHandle},
    };
    use windows_sys::Win32::System::JobObjects::*;
    // SAFETY: one owned handle, borrowed during assignment. Windows copies the
    // limits immediately. Failed assignment drops the kill-on-drop child.
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return Err(Error::last_os_error());
        }
        let owner = Lifetime {
            _job: OwnedHandle::from_raw_handle(job),
        };
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of_val(&limits) as u32,
        ) == 0
        {
            return Err(Error::last_os_error());
        }
        let child = cmd.spawn()?;
        let handle = child
            .raw_handle()
            .ok_or_else(|| Error::other("child exited"))?;
        if AssignProcessToJobObject(job, handle) == 0 {
            return Err(Error::last_os_error());
        }
        Ok((child, owner))
    }
}

#[cfg(target_os = "linux")]
pub struct Lifetime;
#[cfg(target_os = "linux")]
pub fn launch(mut cmd: Command) -> std::io::Result<(Child, Lifetime)> {
    // SAFETY: only direct process syscalls in the fork/exec gap.
    unsafe {
        let parent = libc::getpid();
        cmd.pre_exec(move || {
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            if libc::getppid() != parent {
                return Err(std::io::Error::from_raw_os_error(libc::ESRCH));
            }
            Ok(())
        });
    }
    Ok((cmd.spawn()?, Lifetime))
}
