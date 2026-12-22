//! Android CalendarContract JNI bindings for `CalendarHost`.
use super::{EventsQuery, format_backend_error};
use crate::android_jni::{self, CachedClass};
use jni::{
    JNIEnv,
    objects::{JClass, JString, JValue},
};
use std::time::{Duration, Instant};

static CALENDAR_CLASS: CachedClass = CachedClass::new("com.superlooi.nsh.CalendarBridge");

fn java<T>(
    stage: &str,
    operation: impl FnOnce(&mut JNIEnv<'_>, &JClass<'_>) -> jni::errors::Result<T>,
) -> Result<T, String> {
    let vm = android_jni::java_vm()
        .map_err(|err| format!("[stage={stage} code=ERR_CALENDAR_ANDROID_UNAVAILABLE] {err}"))?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|err| format!("[stage={stage} code=ERR_CALENDAR_ANDROID_JNI_ATTACH] {err}"))?;
    let result = env.with_local_frame(32, |env| {
        let class = CALENDAR_CLASS.get(env)?;
        operation(env, class.as_obj().into())
    });
    match result {
        Ok(value) => Ok(value),
        Err(jni_err) => {
            let detail =
                android_jni::extract_java_exception(&mut env, "ERR_CALENDAR_ANDROID_EXCEPTION")
                    .unwrap_or_else(|| jni_err.to_string());
            let _ = env.exception_clear();
            Err(format_backend_error(
                stage,
                "ERR_CALENDAR_ANDROID_EXCEPTION",
                &detail,
            ))
        }
    }
}

fn call_string_method(
    stage: &str,
    name: &str,
    sig: &str,
    args: &[JValue<'_, '_>],
) -> Result<String, String> {
    java(stage, |env, class| {
        let obj = env.call_static_method(class, name, sig, args)?.l()?;
        if obj.is_null() {
            return Ok(String::new());
        }
        Ok(String::from(env.get_string(&JString::from(obj))?))
    })
}

fn is_permission_pending() -> bool {
    java("calendar.native.android.permissionPending", |env, class| {
        env.call_static_method(class, "isPermissionRequestPending", "()Z", &[])?
            .z()
    })
    .unwrap_or(false)
}

pub fn permission_status() -> String {
    call_string_method(
        "calendar.native.android.permission",
        "permission",
        "()Ljava/lang/String;",
        &[],
    )
    .unwrap_or_else(|_| "unavailable".into())
}

pub fn request_permission_blocking() -> Result<String, String> {
    let initial = call_string_method(
        "calendar.native.android.requestPermission",
        "requestPermission",
        "()Ljava/lang/String;",
        &[],
    )?;
    if initial != "undetermined" {
        return Ok(initial);
    }
    let deadline = Instant::now() + Duration::from_secs(60);
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(60));
        let current = permission_status();
        if current != "undetermined" || !is_permission_pending() {
            return Ok(current);
        }
    }
    Ok(permission_status())
}

pub fn open_settings() -> Result<bool, String> {
    java("calendar.native.android.openSettings", |env, class| {
        env.call_static_method(class, "openSettings", "()Z", &[])?
            .z()
    })
}

pub fn list_calendars() -> Result<String, String> {
    call_string_method(
        "calendar.native.android.listCalendars",
        "listCalendarsJson",
        "()Ljava/lang/String;",
        &[],
    )
}

pub fn list_events(query: &EventsQuery) -> Result<String, String> {
    let query_json = serde_json::to_string(query).map_err(|err| {
        format!("[stage=calendar.native.android.listEvents code=ERR_SERIALIZE_QUERY] {err}")
    })?;
    java("calendar.native.android.listEvents", |env, class| {
        let arg = env.new_string(&query_json)?;
        let obj = env
            .call_static_method(
                class,
                "listEventsJson",
                "(Ljava/lang/String;)Ljava/lang/String;",
                &[JValue::Object(&arg)],
            )?
            .l()?;
        if obj.is_null() {
            return Ok("[]".into());
        }
        Ok(String::from(env.get_string(&JString::from(obj))?))
    })
}

pub fn create_event(input_json: &str) -> Result<String, String> {
    java("calendar.native.android.createEvent", |env, class| {
        let arg = env.new_string(input_json)?;
        let obj = env
            .call_static_method(
                class,
                "createEventJson",
                "(Ljava/lang/String;)Ljava/lang/String;",
                &[JValue::Object(&arg)],
            )?
            .l()?;
        Ok(String::from(env.get_string(&JString::from(obj))?))
    })
}

pub fn update_event(event_id: &str, patch_json: &str) -> Result<String, String> {
    java("calendar.native.android.updateEvent", |env, class| {
        let arg_id = env.new_string(event_id)?;
        let arg_patch = env.new_string(patch_json)?;
        let obj = env
            .call_static_method(
                class,
                "updateEventJson",
                "(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
                &[JValue::Object(&arg_id), JValue::Object(&arg_patch)],
            )?
            .l()?;
        Ok(String::from(env.get_string(&JString::from(obj))?))
    })
}

pub fn delete_event(event_id: &str, calendar_id: &str) -> Result<(), String> {
    java("calendar.native.android.deleteEvent", |env, class| {
        let arg_id = env.new_string(event_id)?;
        let arg_cal = env.new_string(calendar_id)?;
        env.call_static_method(
            class,
            "deleteEvent",
            "(Ljava/lang/String;Ljava/lang/String;)V",
            &[JValue::Object(&arg_id), JValue::Object(&arg_cal)],
        )?;
        Ok(())
    })
}

pub fn set_observing(enabled: bool) {
    let _ = java("calendar.native.android.setObserving", |env, class| {
        env.call_static_method(
            class,
            "setObserving",
            "(Z)V",
            &[JValue::Bool(if enabled { 1 } else { 0 })],
        )?;
        Ok(())
    });
}

pub fn take_change_count() -> u64 {
    java("calendar.native.android.takeChangeCount", |env, class| {
        env.call_static_method(class, "takeChangeCount", "()J", &[])?
            .j()
    })
    .map(|v| if v > 0 { v as u64 } else { 0 })
    .unwrap_or(0)
}
