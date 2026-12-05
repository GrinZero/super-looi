//! iOS bundle metadata bindings for `AppUpdateHost`.
use std::ffi::{CStr, c_char};
use std::path::Path;

unsafe extern "C" {
    fn looi_app_update_bundle_version_json() -> *mut c_char;
    fn looi_app_update_free_string(ptr: *mut c_char);
}

pub fn app_info_json() -> Option<String> {
    let ptr = unsafe { looi_app_update_bundle_version_json() };
    if ptr.is_null() {
        return None;
    }
    let text = unsafe { CStr::from_ptr(ptr).to_string_lossy().into_owned() };
    unsafe { looi_app_update_free_string(ptr) };
    if text.trim().is_empty() {
        None
    } else {
        Some(text)
    }
}

pub fn can_request_package_installs() -> String {
    "unavailable".into()
}

pub fn open_install_permission_settings() -> Result<bool, String> {
    Ok(false)
}

pub fn install_apk(_host_path: &Path) -> Result<String, String> {
    Err(
        "[stage=app.update.native.ios.installApk code=ERR_IOS_APK_UNSUPPORTED] Android APK installation is not supported on iOS"
            .into(),
    )
}
