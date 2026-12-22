//! iOS EventKit FFI bindings for `CalendarHost`.
use super::{EventsQuery, format_backend_error};
use std::ffi::{CStr, CString, c_char};

unsafe extern "C" {
    fn looi_calendar_permission_status() -> i32;
    fn looi_calendar_request_permission(error_out: *mut *mut c_char) -> i32;
    fn looi_calendar_open_settings() -> i32;
    fn looi_calendar_list_calendars(error_out: *mut *mut c_char) -> *mut c_char;
    fn looi_calendar_list_events(
        query_json: *const c_char,
        error_out: *mut *mut c_char,
    ) -> *mut c_char;
    fn looi_calendar_create_event(
        input_json: *const c_char,
        error_out: *mut *mut c_char,
    ) -> *mut c_char;
    fn looi_calendar_update_event(
        event_id: *const c_char,
        patch_json: *const c_char,
        error_out: *mut *mut c_char,
    ) -> *mut c_char;
    fn looi_calendar_delete_event(
        event_id: *const c_char,
        calendar_id: *const c_char,
        error_out: *mut *mut c_char,
    ) -> i32;
    fn looi_calendar_set_observing(enabled: i32);
    fn looi_calendar_take_change_count() -> u64;
    fn looi_calendar_free_string(ptr: *mut c_char);
}

unsafe fn take_c_string(ptr: *mut c_char) -> Option<String> {
    if ptr.is_null() {
        return None;
    }
    let text = unsafe { CStr::from_ptr(ptr).to_string_lossy().into_owned() };
    unsafe { looi_calendar_free_string(ptr) };
    Some(text)
}

fn map_permission(code: i32) -> &'static str {
    match code {
        1 => "granted",
        2 => "write_only",
        3 => "denied",
        4 => "unavailable",
        _ => "undetermined",
    }
}

pub fn permission_status() -> String {
    map_permission(unsafe { looi_calendar_permission_status() }).into()
}

pub fn request_permission_blocking() -> Result<String, String> {
    let mut err_ptr: *mut c_char = std::ptr::null_mut();
    let code = unsafe { looi_calendar_request_permission(&mut err_ptr) };
    if code < 0 {
        let detail = unsafe { take_c_string(err_ptr) }
            .unwrap_or_else(|| "ERR_IOS_CALENDAR_PERMISSION: Authorization failed".into());
        return Err(format_backend_error(
            "calendar.native.ios.requestPermission",
            "ERR_IOS_CALENDAR_PERMISSION",
            &detail,
        ));
    }
    let _ = unsafe { take_c_string(err_ptr) };
    Ok(map_permission(code).into())
}

pub fn open_settings() -> Result<bool, String> {
    Ok(unsafe { looi_calendar_open_settings() } == 1)
}

pub fn list_calendars() -> Result<String, String> {
    let mut err_ptr: *mut c_char = std::ptr::null_mut();
    let ptr = unsafe { looi_calendar_list_calendars(&mut err_ptr) };
    if let Some(json) = unsafe { take_c_string(ptr) } {
        let _ = unsafe { take_c_string(err_ptr) };
        return Ok(json);
    }
    let detail = unsafe { take_c_string(err_ptr) }
        .unwrap_or_else(|| "ERR_IOS_CALENDAR_LIST_CALENDARS: Failed".into());
    Err(format_backend_error(
        "calendar.native.ios.listCalendars",
        "ERR_IOS_CALENDAR_LIST_CALENDARS",
        &detail,
    ))
}

pub fn list_events(query: &EventsQuery) -> Result<String, String> {
    let json = serde_json::to_string(query).map_err(|err| {
        format!("[stage=calendar.native.ios.listEvents code=ERR_SERIALIZE_QUERY] {err}")
    })?;
    let c_json = CString::new(json).map_err(|err| {
        format!("[stage=calendar.native.ios.listEvents code=ERR_INVALID_QUERY] {err}")
    })?;
    let mut err_ptr: *mut c_char = std::ptr::null_mut();
    let ptr = unsafe { looi_calendar_list_events(c_json.as_ptr(), &mut err_ptr) };
    if let Some(out) = unsafe { take_c_string(ptr) } {
        let _ = unsafe { take_c_string(err_ptr) };
        return Ok(out);
    }
    let detail = unsafe { take_c_string(err_ptr) }
        .unwrap_or_else(|| "ERR_IOS_CALENDAR_LIST_EVENTS: Failed".into());
    Err(format_backend_error(
        "calendar.native.ios.listEvents",
        "ERR_IOS_CALENDAR_LIST_EVENTS",
        &detail,
    ))
}

pub fn create_event(input_json: &str) -> Result<String, String> {
    let c_json = CString::new(input_json).map_err(|err| {
        format!("[stage=calendar.native.ios.createEvent code=ERR_INVALID_EVENT_INPUT] {err}")
    })?;
    let mut err_ptr: *mut c_char = std::ptr::null_mut();
    let ptr = unsafe { looi_calendar_create_event(c_json.as_ptr(), &mut err_ptr) };
    if let Some(out) = unsafe { take_c_string(ptr) } {
        let _ = unsafe { take_c_string(err_ptr) };
        return Ok(out);
    }
    let detail = unsafe { take_c_string(err_ptr) }
        .unwrap_or_else(|| "ERR_IOS_CALENDAR_CREATE_EVENT: Failed".into());
    Err(format_backend_error(
        "calendar.native.ios.createEvent",
        "ERR_IOS_CALENDAR_CREATE_EVENT",
        &detail,
    ))
}

pub fn update_event(event_id: &str, patch_json: &str) -> Result<String, String> {
    let c_id = CString::new(event_id).map_err(|err| {
        format!("[stage=calendar.native.ios.updateEvent code=ERR_INVALID_EVENT_ID] {err}")
    })?;
    let c_patch = CString::new(patch_json).map_err(|err| {
        format!("[stage=calendar.native.ios.updateEvent code=ERR_INVALID_EVENT_PATCH] {err}")
    })?;
    let mut err_ptr: *mut c_char = std::ptr::null_mut();
    let ptr = unsafe { looi_calendar_update_event(c_id.as_ptr(), c_patch.as_ptr(), &mut err_ptr) };
    if let Some(out) = unsafe { take_c_string(ptr) } {
        let _ = unsafe { take_c_string(err_ptr) };
        return Ok(out);
    }
    let detail = unsafe { take_c_string(err_ptr) }
        .unwrap_or_else(|| "ERR_IOS_CALENDAR_UPDATE_EVENT: Failed".into());
    Err(format_backend_error(
        "calendar.native.ios.updateEvent",
        "ERR_IOS_CALENDAR_UPDATE_EVENT",
        &detail,
    ))
}

pub fn delete_event(event_id: &str, calendar_id: &str) -> Result<(), String> {
    let c_id = CString::new(event_id).map_err(|err| {
        format!("[stage=calendar.native.ios.deleteEvent code=ERR_INVALID_EVENT_ID] {err}")
    })?;
    let c_cal = CString::new(calendar_id).map_err(|err| {
        format!("[stage=calendar.native.ios.deleteEvent code=ERR_INVALID_CALENDAR_ID] {err}")
    })?;
    let mut err_ptr: *mut c_char = std::ptr::null_mut();
    let ok = unsafe { looi_calendar_delete_event(c_id.as_ptr(), c_cal.as_ptr(), &mut err_ptr) };
    if ok == 1 {
        let _ = unsafe { take_c_string(err_ptr) };
        return Ok(());
    }
    let detail = unsafe { take_c_string(err_ptr) }
        .unwrap_or_else(|| "ERR_IOS_CALENDAR_DELETE_EVENT: Failed".into());
    Err(format_backend_error(
        "calendar.native.ios.deleteEvent",
        "ERR_IOS_CALENDAR_DELETE_EVENT",
        &detail,
    ))
}

pub fn set_observing(enabled: bool) {
    unsafe { looi_calendar_set_observing(if enabled { 1 } else { 0 }) };
}

pub fn take_change_count() -> u64 {
    unsafe { looi_calendar_take_change_count() }
}
