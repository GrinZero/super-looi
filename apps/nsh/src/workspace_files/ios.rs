//! UIKit consumes a private snapshot until the share activity finishes.
use super::mirror::Snapshot;
use std::{
    ffi::{CStr, CString, c_char, c_int, c_void},
    io,
    os::unix::ffi::OsStrExt,
    path::PathBuf,
};
use tokio::sync::oneshot;

unsafe extern "C" {
    fn looi_ios_documents_dir(buf: *mut c_char, cap: usize) -> c_int;
    fn looi_ios_share_file(
        path: *const c_char,
        context: *mut c_void,
        callback: unsafe extern "C" fn(*mut c_void, c_int, *const c_char),
    );
}

pub(super) fn documents_dir() -> io::Result<PathBuf> {
    let mut buf = [0u8; 4096];
    let written = unsafe { looi_ios_documents_dir(buf.as_mut_ptr().cast(), buf.len()) };
    if written <= 0 {
        return Err(io::Error::other(format!(
            "Cannot locate iOS Documents ({written})"
        )));
    }
    Ok(PathBuf::from(std::ffi::OsStr::from_bytes(
        &buf[..written as usize],
    )))
}

struct Activity {
    _snapshot: Snapshot,
    result: oneshot::Sender<Result<bool, String>>,
}

unsafe extern "C" fn finish(ctx: *mut c_void, status: c_int, detail: *const c_char) {
    // WorkspaceShare.m invokes the callback exactly once, including cancellation.
    let activity = unsafe { Box::from_raw(ctx.cast::<Activity>()) };
    let result = match status {
        0 => Ok(true),
        1 => Ok(false),
        _ => {
            let reason = unsafe { CStr::from_ptr(detail) }.to_string_lossy();
            Err(format!(
                "[stage=workspace.share.activity code={status}] {reason}"
            ))
        }
    };
    let _ = activity.result.send(result);
}

pub(super) async fn share(snapshot: Snapshot) -> Result<bool, String> {
    let path = CString::new(snapshot.path.as_os_str().as_bytes())
        .map_err(|e| format!("[stage=workspace.share code=ERR_PATH] {e}"))?;
    let (result, response) = oneshot::channel();
    let ctx = Box::into_raw(Box::new(Activity {
        _snapshot: snapshot,
        result,
    }));
    // The bridge copies the path before dispatching to the main queue.
    unsafe { looi_ios_share_file(path.as_ptr(), ctx.cast(), finish) };
    response
        .await
        .map_err(|e| format!("[stage=workspace.share code=ERR_CALLBACK] {e}"))?
}
