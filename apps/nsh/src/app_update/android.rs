//! Android JNI bindings for `AppUpdateHost`.
use super::format_backend_error;
use jni::{
    JNIEnv, JavaVM,
    objects::{GlobalRef, JClass, JString, JValue},
};
use std::{path::Path, sync::OnceLock};

static JAVA: OnceLock<(JavaVM, GlobalRef)> = OnceLock::new();

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_superlooi_nsh_AppUpdateBridge_registerVm(
    env: JNIEnv<'_>,
    class: JClass<'_>,
) {
    if let (Ok(vm), Ok(class)) = (env.get_java_vm(), env.new_global_ref(class)) {
        let _ = JAVA.set((vm, class));
    }
}

fn extract_java_exception(env: &mut JNIEnv<'_>) -> Option<String> {
    if !env.exception_check().unwrap_or(false) {
        return None;
    }
    let throwable = env.exception_occurred().ok()?;
    let _ = env.exception_clear();
    let msg_obj = env
        .call_method(&throwable, "getMessage", "()Ljava/lang/String;", &[])
        .ok()?
        .l()
        .ok()?;
    if msg_obj.is_null() {
        return Some("ERR_APP_UPDATE_ANDROID_EXCEPTION".into());
    }
    env.get_string(&JString::from(msg_obj))
        .ok()
        .map(String::from)
}

fn java<T>(
    stage: &str,
    operation: impl FnOnce(&mut JNIEnv<'_>, &JClass<'_>) -> jni::errors::Result<T>,
) -> Result<T, String> {
    let (vm, class) = JAVA.get().ok_or_else(|| {
        format!(
            "[stage={stage} code=ERR_APP_UPDATE_ANDROID_UNAVAILABLE] Android AppUpdateBridge VM not registered"
        )
    })?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|err| format!("[stage={stage} code=ERR_APP_UPDATE_JNI_ATTACH] {err}"))?;
    let result = env.with_local_frame(32, |env| operation(env, class.as_obj().into()));
    match result {
        Ok(value) => Ok(value),
        Err(jni_err) => {
            let detail = extract_java_exception(&mut env).unwrap_or_else(|| jni_err.to_string());
            let _ = env.exception_clear();
            Err(format_backend_error(
                stage,
                "ERR_APP_UPDATE_ANDROID_EXCEPTION",
                &detail,
            ))
        }
    }
}

pub fn app_info_json() -> Option<String> {
    java("app.update.native.android.appInfo", |env, class| {
        let obj = env
            .call_static_method(class, "appVersionJson", "()Ljava/lang/String;", &[])?
            .l()?;
        if obj.is_null() {
            return Ok(String::new());
        }
        Ok(String::from(env.get_string(&JString::from(obj))?))
    })
    .ok()
    .filter(|raw| !raw.trim().is_empty())
}

pub fn can_request_package_installs() -> String {
    java(
        "app.update.native.android.canRequestPackageInstalls",
        |env, class| {
            let obj = env
                .call_static_method(
                    class,
                    "canRequestPackageInstalls",
                    "()Ljava/lang/String;",
                    &[],
                )?
                .l()?;
            if obj.is_null() {
                return Ok("unavailable".into());
            }
            Ok(String::from(env.get_string(&JString::from(obj))?))
        },
    )
    .unwrap_or_else(|_| "unavailable".into())
}

pub fn open_install_permission_settings() -> Result<bool, String> {
    java(
        "app.update.native.android.openInstallPermissionSettings",
        |env, class| {
            env.call_static_method(class, "openInstallPermissionSettings", "()Z", &[])?
                .z()
        },
    )
}

pub fn install_apk(host_path: &Path) -> Result<String, String> {
    let path_str = host_path.to_str().ok_or_else(|| {
        "[stage=app.update.native.android.installApk code=ERR_INVALID_APK_PATH] Non-UTF8 APK path"
            .to_owned()
    })?;
    java("app.update.native.android.installApk", |env, class| {
        let arg = env.new_string(path_str)?;
        let obj = env
            .call_static_method(
                class,
                "installApk",
                "(Ljava/lang/String;)Ljava/lang/String;",
                &[JValue::Object(&arg)],
            )?
            .l()?;
        if obj.is_null() {
            return Ok("{\"status\":\"launched\"}".into());
        }
        Ok(String::from(env.get_string(&JString::from(obj))?))
    })
}
