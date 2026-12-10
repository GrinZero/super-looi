//! App-private Linux guest. The compatibility crate owns only the process contract.

pub(crate) mod rootfs;

#[cfg(all(any(target_os = "android", target_os = "ios"), target_arch = "aarch64"))]
use self::rootfs::RootfsLayout;
#[cfg(all(any(target_os = "android", target_os = "ios"), target_arch = "aarch64"))]
use quickjs_node_compat::shell_runner::{
    ShellOutcome, ShellOutput, ShellRequest, ShellRunner, ShellStream, ShellTimings,
};
#[cfg(all(any(target_os = "android", target_os = "ios"), target_arch = "aarch64"))]
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock, atomic::Ordering},
    time::Duration,
};

#[cfg(all(target_os = "android", target_arch = "aarch64"))]
mod android;
#[cfg(all(target_os = "ios", target_arch = "aarch64"))]
mod ios;

#[cfg(all(any(target_os = "android", target_os = "ios"), target_arch = "aarch64"))]
pub struct LinuxShell {
    root: PathBuf,
    workspace: PathBuf,
    installation: Arc<Installation>,
}

#[cfg(all(any(target_os = "android", target_os = "ios"), target_arch = "aarch64"))]
#[derive(Default)]
struct Installation {
    started: std::sync::atomic::AtomicBool,
    result: Mutex<Option<Result<(), String>>>,
}

#[cfg(all(any(target_os = "android", target_os = "ios"), target_arch = "aarch64"))]
type Installations = Mutex<HashMap<PathBuf, Arc<Installation>>>;

#[cfg(all(any(target_os = "android", target_os = "ios"), target_arch = "aarch64"))]
static INSTALLATIONS: OnceLock<Installations> = OnceLock::new();

#[cfg(all(any(target_os = "android", target_os = "ios"), target_arch = "aarch64"))]
impl LinuxShell {
    pub fn new(data: &Path) -> Result<Self, String> {
        let root = data.join("debian-linux");
        let workspace = data.join("files/workspace");
        std::fs::create_dir_all(&workspace).map_err(|e| e.to_string())?;
        let workspace = std::fs::canonicalize(workspace).map_err(|e| e.to_string())?;
        let installation = {
            let mut installs = INSTALLATIONS.get_or_init(Default::default).lock().unwrap();
            installs.entry(root.clone()).or_default().clone()
        };
        Ok(Self {
            root,
            workspace,
            installation,
        })
    }
}

#[cfg(all(any(target_os = "android", target_os = "ios"), target_arch = "aarch64"))]
impl ShellRunner for LinuxShell {
    fn run(&self, mut request: ShellRequest, output: ShellOutput) -> Result<ShellOutcome, String> {
        let start = std::time::Instant::now();
        if !self.installation.started.swap(true, Ordering::AcqRel) {
            let state = self.installation.clone();
            let root = self.root.clone();
            std::thread::spawn(move || {
                *state.result.lock().unwrap() = Some(install(&root));
            });
        }
        let mut announced = false;
        let engine = if cfg!(target_os = "ios") {
            "ish"
        } else {
            "proot"
        };
        loop {
            if request.cancelled.load(Ordering::Relaxed) {
                return Ok(ShellOutcome {
                    status: 143,
                    timed_out: false,
                    cancelled: true,
                    timings: Some(ShellTimings {
                        engine,
                        install_ms: if announced {
                            start.elapsed().as_millis() as u64
                        } else {
                            0
                        },
                        ..Default::default()
                    }),
                });
            }
            if start.elapsed() >= request.timeout {
                return Ok(ShellOutcome {
                    status: 124,
                    timed_out: true,
                    cancelled: false,
                    timings: Some(ShellTimings {
                        engine,
                        install_ms: if announced {
                            start.elapsed().as_millis() as u64
                        } else {
                            0
                        },
                        ..Default::default()
                    }),
                });
            }
            if let Some(result) = self.installation.result.lock().unwrap().clone() {
                result?;
                break;
            }
            if !announced {
                output(ShellStream::Status, "@looi:linuxShellInstalling".into());
                announced = true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let install_ms = if announced {
            start.elapsed().as_millis() as u64
        } else {
            0
        };
        request.timeout = request.timeout.saturating_sub(start.elapsed());
        if announced {
            output(ShellStream::Status, "@looi:linuxShellReady".into());
        }
        #[cfg(target_os = "android")]
        let mut outcome = android::run(&self.root, &self.workspace, request, output)?;
        #[cfg(target_os = "ios")]
        let mut outcome = ios::run(&self.root, &self.workspace, request, output)?;
        if let Some(timings) = outcome.timings.as_mut() {
            timings.install_ms = install_ms;
        }
        Ok(outcome)
    }
}

#[cfg(all(any(target_os = "android", target_os = "ios"), target_arch = "aarch64"))]
fn install(root: &Path) -> Result<(), String> {
    rootfs::recover_interrupted_swap(root)?;
    let expected = rootfs::expected_stamp();
    #[cfg(target_os = "ios")]
    let layout = RootfsLayout::IshFakefs;
    #[cfg(target_os = "android")]
    let layout = RootfsLayout::Direct;

    if !rootfs::needs_install(root, layout, &expected) {
        return Ok(());
    }

    #[cfg(target_os = "ios")]
    {
        let archive = ios::archive()?;
        rootfs::install_or_upgrade(root, &archive, layout, &expected)
    }
    #[cfg(target_os = "android")]
    {
        let archive_dir = root.with_extension("archive");
        if archive_dir.exists() {
            std::fs::remove_dir_all(&archive_dir).map_err(|e| e.to_string())?;
        }
        std::fs::create_dir_all(&archive_dir).map_err(|e| e.to_string())?;
        let result = (|| {
            let archive = android::archive(&archive_dir)?;
            rootfs::install_or_upgrade(root, &archive, layout, &expected)
        })();
        let _ = std::fs::remove_dir_all(&archive_dir);
        result
    }
}

#[cfg(all(target_os = "android", target_arch = "aarch64"))]
pub fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

#[cfg(all(any(target_os = "android", target_os = "ios"), target_arch = "aarch64"))]
pub fn read_pipe<R: std::io::Read + std::os::fd::AsRawFd + Send + 'static>(
    mut pipe: R,
    stream: ShellStream,
    output: ShellOutput,
    halt: Arc<std::sync::atomic::AtomicBool>,
) -> std::thread::JoinHandle<Result<(), String>> {
    std::thread::spawn(move || {
        use quickjs_node_compat::shell_runner::Utf8Output;
        let fd = pipe.as_raw_fd();
        unsafe {
            libc::fcntl(
                fd,
                libc::F_SETFL,
                libc::fcntl(fd, libc::F_GETFL) | libc::O_NONBLOCK,
            );
        }
        let mut decoder = Utf8Output::default();
        let mut bytes = [0; 8192];
        loop {
            match pipe.read(&mut bytes) {
                Ok(0) => break,
                Ok(n) => {
                    let text = decoder.push(&bytes[..n]);
                    if !text.is_empty() {
                        output(stream, text);
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    if halt.load(Ordering::Relaxed) {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(e) => return Err(e.to_string()),
            }
        }
        let tail = decoder.finish();
        if !tail.is_empty() {
            output(stream, tail);
        }
        Ok(())
    })
}
