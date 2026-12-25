use serde_json::Value;

#[cfg(target_os = "android")]
pub(crate) fn dispatch(args: &Value) -> Result<Value, String> {
    use crate::android_jni::{self, CachedClass};
    use jni::objects::{JString, JValue};
    static BRIDGE: CachedClass = CachedClass::new("com.superlooi.nsh.PhoneBridge");

    let vm = android_jni::java_vm().map_err(|e| e.to_string())?;
    let mut env = vm.attach_current_thread().map_err(|e| e.to_string())?;
    let result: jni::errors::Result<String> = env.with_local_frame(16, |env| {
        let class = BRIDGE.get(env)?;
        let input = env.new_string(args.to_string())?;
        let value = env
            .call_static_method(
                class,
                "dispatch",
                "(Ljava/lang/String;)Ljava/lang/String;",
                &[JValue::Object(&input)],
            )?
            .l()?;
        Ok(String::from(env.get_string(&JString::from(value))?))
    });
    let raw = result.map_err(|e| {
        android_jni::extract_java_exception(&mut env, "ERR_PHONE_JNI")
            .unwrap_or_else(|| format!("[stage=phone.android code=ERR_PHONE_JNI] {e}"))
    })?;
    serde_json::from_str(&raw).map_err(|e| format!("[stage=phone.android code=ERR_REPLY] {e}"))
}

#[cfg(not(target_os = "android"))]
pub(crate) fn dispatch(args: &Value) -> Result<Value, String> {
    use serde_json::json;
    let reason = if cfg!(target_os = "ios") {
        "当前 iOS 构建未接入 CoreDevice 或签名 PhoneRunner，前台操作、锁屏、挂起和独立显示均不可用"
    } else {
        "当前平台不支持手机操控"
    };
    Ok(match args["op"].as_str() {
        Some("status") => json!({"capability": {
            "enabled": false, "foreground": false, "virtual": false, "actions": [], "reason": reason
        }}),
        Some("stop" | "revoke") => json!({}),
        _ => {
            json!({"error": {"stage": "phone.capability", "code": "unsupported", "reason": reason}})
        }
    })
}
