use super::*;
use crate::android_jni::{self, CachedClass};
use jni::objects::{JClass, JString, JValue};
use std::{
    os::unix::process::CommandExt,
    process::{Command, Stdio},
    sync::atomic::AtomicBool,
    time::Instant,
};

static HOST_CLASS: CachedClass = CachedClass::new("com.superlooi.nsh.SuperLooiHost");
static NATIVE_LIBRARIES_DIR: OnceLock<PathBuf> = OnceLock::new();

fn native_libraries_dir() -> Result<&'static Path, String> {
    if let Some(dir) = NATIVE_LIBRARIES_DIR.get() {
        return Ok(dir.as_path());
    }
    let vm = android_jni::java_vm()?;
    let mut env = vm.attach_current_thread().map_err(|e| e.to_string())?;
    let dir: String = env
        .with_local_frame(16, |env| {
            let class = HOST_CLASS.get(env)?;
            let class_ref: &JClass<'_> = class.as_obj().into();
            let obj = env
                .call_static_method(
                    class_ref,
                    "linuxNativeLibraryDir",
                    "()Ljava/lang/String;",
                    &[],
                )?
                .l()?;
            if obj.is_null() {
                return Ok(String::new());
            }
            Ok(String::from(env.get_string(&JString::from(obj))?))
        })
        .map_err(|e: jni::errors::Error| {
            let detail = android_jni::extract_java_exception(&mut env, "ERR_LINUX_NATIVE_LIB_DIR")
                .unwrap_or_else(|| e.to_string());
            let _ = env.exception_clear();
            format!("Cannot resolve Android nativeLibraryDir: {detail}")
        })?;
    if dir.is_empty() {
        return Err("Android Linux Shell requires 64-bit arm64-v8a native libraries".into());
    }
    Ok(NATIVE_LIBRARIES_DIR
        .get_or_init(|| PathBuf::from(dir))
        .as_path())
}

pub fn archive(stage: &Path) -> Result<PathBuf, String> {
    let vm = android_jni::java_vm()?;
    let path = stage.join(".rootfs.tar.gz");
    let mut env = vm.attach_current_thread().map_err(|e| e.to_string())?;
    env.with_local_frame(16, |env| {
        let class = HOST_CLASS.get(env)?;
        let class_ref: &JClass<'_> = class.as_obj().into();
        let destination = env.new_string(path.to_string_lossy())?;
        env.call_static_method(
            class_ref,
            "copyLinuxArchive",
            "(Ljava/lang/String;)V",
            &[JValue::Object(&destination)],
        )?;
        Ok(())
    })
    .map_err(|e: jni::errors::Error| {
        let detail = android_jni::extract_java_exception(&mut env, "ERR_LINUX_ARCHIVE_COPY")
            .unwrap_or_else(|| e.to_string());
        let _ = env.exception_clear();
        format!("Cannot read bundled Debian archive: {detail}")
    })?;
    Ok(path)
}

pub fn run(
    root: &Path,
    workspace: &Path,
    request: ShellRequest,
    output: ShellOutput,
) -> Result<ShellOutcome, String> {
    let libraries = native_libraries_dir()?;
    let temporary = root.parent().unwrap().join("linux-tmp");
    std::fs::create_dir_all(&temporary).map_err(|e| e.to_string())?;
    let dns = temporary.join("resolv.conf");
    std::fs::write(&dns, "nameserver 1.1.1.1\nnameserver 8.8.8.8\n").map_err(|e| e.to_string())?;
    let id = format!(
        "nsh-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    );
    let started = root.join("tmp").join(format!("{id}.started"));
    let receipt = root.join("tmp").join(format!("{id}.exit"));
    let wrapper = format!(
        "printf ready > /tmp/{id}.started; /bin/sh -c {}; r=$?; printf '%s\\n' \"$r\" > /tmp/{id}.exit; exit \"$r\"",
        super::quote(&request.command)
    );
    let mut process = Command::new(libraries.join("libproot.so"));
    process
        .args(["-0", "--link2symlink", "-v", "-1", "-r"])
        .arg(root)
        .args(["-b", "/dev", "-b", "/proc", "-b", "/sys", "-b"])
        .arg(format!("{}:/workspace", workspace.display()))
        .arg("-b")
        .arg(format!("{}:/etc/resolv.conf", dns.display()))
        .arg("-w")
        .arg(&request.cwd)
        .args(["/bin/sh", "-c", &wrapper])
        .env_clear()
        .envs(&request.env)
        .env("PROOT_TMP_DIR", &temporary)
        .env("PROOT_LOADER", libraries.join("libproot-loader.so"))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    unsafe {
        process.pre_exec(|| {
            if libc::setpgid(0, 0) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            let mut mask: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut mask);
            libc::sigaddset(&mut mask, libc::SIGPIPE);
            libc::sigaddset(&mut mask, libc::SIGQUIT);
            if libc::pthread_sigmask(libc::SIG_UNBLOCK, &mask, std::ptr::null_mut()) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            libc::signal(libc::SIGPIPE, libc::SIG_DFL);
            Ok(())
        });
    }
    let mut child = process
        .spawn()
        .map_err(|e| format!("Debian PRoot launch failed: {e}"))?;
    let halt = Arc::new(AtomicBool::new(false));
    let stdout = super::read_pipe(
        child.stdout.take().unwrap(),
        ShellStream::Stdout,
        output.clone(),
        halt.clone(),
    );
    let stderr = super::read_pipe(
        child.stderr.take().unwrap(),
        ShellStream::Stderr,
        output,
        halt.clone(),
    );
    let clock = Instant::now();
    let mut stopping = None;
    let mut status = None;
    let mut cancelled = false;
    let mut timed_out = false;
    let mut failure = None;
    let mut stop_requested = None;
    loop {
        if status.is_none() {
            status = std::fs::read_to_string(&receipt).ok().and_then(|s| {
                s.ends_with('\n')
                    .then(|| s.trim().parse::<i32>().ok())
                    .flatten()
            });
        }
        if stopping.is_none() {
            if status.is_none() {
                cancelled = request.cancelled.load(Ordering::Relaxed);
                timed_out = !cancelled && clock.elapsed() >= request.timeout;
                if cancelled || timed_out {
                    stop_requested.get_or_insert_with(Instant::now);
                }
            }
            if status.is_some() || ((cancelled || timed_out) && started.is_file()) {
                // PRoot's handler kills every tracee, including setsid descendants.
                unsafe {
                    libc::kill(child.id() as i32, libc::SIGQUIT);
                }
                stopping = Some(Instant::now());
            }
        }
        match child.try_wait() {
            Ok(Some(exit)) => {
                if status.is_none() {
                    status = std::fs::read_to_string(&receipt).ok().and_then(|s| {
                        s.ends_with('\n')
                            .then(|| s.trim().parse::<i32>().ok())
                            .flatten()
                    });
                }
                if status.is_none() && !cancelled && !timed_out {
                    failure = Some(format!("Debian command exited without a receipt: {exit}"));
                }
                break;
            }
            Err(e) => {
                failure = Some(e.to_string());
                break;
            }
            _ => (),
        }
        if stopping.is_some_and(|t| t.elapsed() >= Duration::from_millis(2500))
            || (stopping.is_none()
                && (cancelled || timed_out)
                && stop_requested.is_some_and(|t| t.elapsed() >= Duration::from_millis(2500)))
        {
            unsafe {
                libc::kill(-(child.id() as i32), libc::SIGKILL);
            }
            let _ = child.wait();
            failure = Some("ERR_SHELL_CLEANUP: Debian process cleanup was not confirmed".into());
            halt.store(true, Ordering::Relaxed);
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let exec_ms = clock.elapsed().as_millis() as u64;
    let cleanup_start = Instant::now();
    let reads = [stdout.join(), stderr.join()];
    for read in reads {
        read.map_err(|_| "Debian output reader failed")??;
    }
    let _ = std::fs::remove_file(started);
    let _ = std::fs::remove_file(receipt);
    let cleanup_ms = cleanup_start.elapsed().as_millis() as u64;
    if let Some(error) = failure {
        return Err(error);
    }
    Ok(ShellOutcome {
        status: if timed_out {
            124
        } else if cancelled {
            143
        } else {
            status.unwrap_or(1)
        },
        timed_out,
        cancelled,
        timings: Some(ShellTimings {
            engine: "proot",
            install_ms: 0,
            boot_ms: 0,
            exec_ms,
            cleanup_ms,
        }),
    })
}
static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
