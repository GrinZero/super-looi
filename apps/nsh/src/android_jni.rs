//! Shared Android JNI access backed by NSH's `ndk-context` initialization.
//!
//! `nsh-platform-android` initializes `ndk_context` in `Native.create` before any
//! app `#[native_module]` code executes, so every Android bridge can resolve the
//! process `JavaVM` and app classes through the `Application` `ClassLoader` without
//! per-bridge `registerVm` hooks.
use jni::{
    JNIEnv, JavaVM,
    objects::{GlobalRef, JObject, JString, JValue},
};
use std::sync::OnceLock;

static CLASS_LOADER: OnceLock<GlobalRef> = OnceLock::new();

pub(crate) fn java_vm() -> Result<JavaVM, String> {
    let raw = ndk_context::android_context().vm();
    if raw.is_null() {
        return Err("Android JavaVM is unavailable".into());
    }
    // SAFETY: NSH initializes ndk-context with the process JavaVM before running app code.
    unsafe { JavaVM::from_raw(raw.cast()) }
        .map_err(|error| format!("Android JavaVM handle failed: {error}"))
}

fn app_class_loader(env: &mut JNIEnv<'_>) -> jni::errors::Result<&'static GlobalRef> {
    if let Some(loader) = CLASS_LOADER.get() {
        return Ok(loader);
    }
    let raw_context = ndk_context::android_context().context();
    if raw_context.is_null() {
        return Err(jni::errors::Error::NullPtr("android application context"));
    }
    // SAFETY: NSH stores a leaked global reference to the Application Context for the process lifetime.
    let context = unsafe { JObject::from_raw(raw_context.cast()) };
    let loader = env
        .call_method(&context, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
        .l()?;
    if loader.is_null() {
        return Err(jni::errors::Error::NullPtr("android class loader"));
    }
    let global = env.new_global_ref(loader)?;
    Ok(CLASS_LOADER.get_or_init(|| global))
}

pub(crate) struct CachedClass {
    name: &'static str,
    class: OnceLock<GlobalRef>,
}

impl CachedClass {
    pub(crate) const fn new(dot_name: &'static str) -> Self {
        Self {
            name: dot_name,
            class: OnceLock::new(),
        }
    }

    pub(crate) fn get<'a>(&'a self, env: &mut JNIEnv<'_>) -> jni::errors::Result<&'a GlobalRef> {
        if let Some(class) = self.class.get() {
            return Ok(class);
        }
        let loader = app_class_loader(env)?;
        let class_name = env.new_string(self.name)?;
        let loaded = env
            .call_method(
                loader.as_obj(),
                "loadClass",
                "(Ljava/lang/String;)Ljava/lang/Class;",
                &[JValue::Object(&class_name)],
            )?
            .l()?;
        if loaded.is_null() {
            return Err(jni::errors::Error::NullPtr("loaded app class"));
        }
        let global = env.new_global_ref(loaded)?;
        Ok(self.class.get_or_init(|| global))
    }
}

pub(crate) fn extract_java_exception(env: &mut JNIEnv<'_>, fallback: &str) -> Option<String> {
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
        return Some(fallback.into());
    }
    env.get_string(&JString::from(msg_obj))
        .ok()
        .map(String::from)
}
