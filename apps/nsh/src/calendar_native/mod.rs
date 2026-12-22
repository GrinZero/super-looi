//! App-owned native OS calendar bridge (`CalendarHost`: iOS EventKit / Android CalendarContract).
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[cfg(target_os = "android")]
mod android;
#[cfg(target_os = "ios")]
mod ios;

#[cfg(target_os = "android")]
use android as platform;
#[cfg(target_os = "ios")]
use ios as platform;

#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
pub(super) fn format_backend_error(stage: &str, default_code: &str, detail: &str) -> String {
    let trimmed = detail.trim();
    if trimmed.starts_with("[stage=") {
        return trimmed.to_owned();
    }
    if let Some(rest) = trimmed.strip_prefix("ERR_") {
        let split_at = rest
            .find(|c: char| !(c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_'))
            .unwrap_or(rest.len());
        let code = &trimmed[..4 + split_at];
        let message = trimmed[4 + split_at..].trim_start_matches(':').trim();
        let reason = if message.is_empty() { code } else { message };
        return format!("[stage={stage} code={code}] {reason}");
    }
    let reason = if trimmed.is_empty() {
        default_code
    } else {
        trimmed
    };
    format!("[stage={stage} code={default_code}] {reason}")
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct EventsQuery {
    pub start_ms: i64,
    pub end_ms: i64,
    #[serde(default)]
    pub calendar_ids: Vec<String>,
}

fn validate_json_object(raw: &str, stage: &str, code: &str) -> Result<Value, String> {
    let parsed: Value = serde_json::from_str(raw)
        .map_err(|err| format!("[stage={stage} code={code}] Invalid JSON payload: {err}"))?;
    if !parsed.is_object() {
        return Err(format!(
            "[stage={stage} code={code}] Payload must be a JSON object"
        ));
    }
    Ok(parsed)
}

fn validate_events_query(raw: &str) -> Result<EventsQuery, String> {
    let stage = "calendar.native.listEvents";
    let query: EventsQuery = serde_json::from_str(raw)
        .map_err(|err| format!("[stage={stage} code=ERR_INVALID_QUERY] {err}"))?;
    if query.end_ms < query.start_ms {
        return Err(format!(
            "[stage={stage} code=ERR_INVALID_RANGE] endMs must be >= startMs"
        ));
    }
    Ok(query)
}

fn validate_create_input(raw: &str) -> Result<String, String> {
    let stage = "calendar.native.createEvent";
    let obj = validate_json_object(raw, stage, "ERR_INVALID_EVENT_INPUT")?;
    let title = obj
        .get("title")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if title.is_empty() {
        return Err(format!(
            "[stage={stage} code=ERR_MISSING_TITLE] Event title is required"
        ));
    }
    let start_ms = obj.get("startMs").and_then(|v| v.as_i64()).ok_or_else(|| {
        format!("[stage={stage} code=ERR_INVALID_EVENT_TIME] startMs is required")
    })?;
    let end_ms = obj
        .get("endMs")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| format!("[stage={stage} code=ERR_INVALID_EVENT_TIME] endMs is required"))?;
    if end_ms < start_ms {
        return Err(format!(
            "[stage={stage} code=ERR_INVALID_EVENT_TIME] endMs must be >= startMs"
        ));
    }
    Ok(obj.to_string())
}

fn validate_update_input(event_id: &str, raw: &str) -> Result<(String, String), String> {
    let stage = "calendar.native.updateEvent";
    let id = event_id.trim();
    if id.is_empty() {
        return Err(format!(
            "[stage={stage} code=ERR_MISSING_EVENT_ID] eventId is required"
        ));
    }
    let obj = validate_json_object(raw, stage, "ERR_INVALID_EVENT_PATCH")?;
    if let (Some(start_ms), Some(end_ms)) = (
        obj.get("startMs").and_then(|v| v.as_i64()),
        obj.get("endMs").and_then(|v| v.as_i64()),
    ) && end_ms < start_ms
    {
        return Err(format!(
            "[stage={stage} code=ERR_INVALID_EVENT_TIME] endMs must be >= startMs"
        ));
    }
    Ok((id.to_owned(), obj.to_string()))
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod fallback {
    use super::EventsQuery;

    pub fn permission_status() -> String {
        "unavailable".to_owned()
    }

    pub fn request_permission_blocking() -> Result<String, String> {
        Ok("unavailable".to_owned())
    }

    pub fn open_settings() -> Result<bool, String> {
        Ok(false)
    }

    fn unavailable(op: &str) -> String {
        format!(
            "[stage=calendar.native.{op} code=ERR_SYSTEM_CALENDAR_UNAVAILABLE] System calendar is only available on iOS and Android"
        )
    }

    pub fn list_calendars() -> Result<String, String> {
        Err(unavailable("listCalendars"))
    }

    pub fn list_events(_query: &EventsQuery) -> Result<String, String> {
        Err(unavailable("listEvents"))
    }

    pub fn create_event(_input_json: &str) -> Result<String, String> {
        Err(unavailable("createEvent"))
    }

    pub fn update_event(_event_id: &str, _patch_json: &str) -> Result<String, String> {
        Err(unavailable("updateEvent"))
    }

    pub fn delete_event(_event_id: &str, _calendar_id: &str) -> Result<(), String> {
        Err(unavailable("deleteEvent"))
    }

    pub fn set_observing(_enabled: bool) {}

    pub fn take_change_count() -> u64 {
        0
    }
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
use fallback as platform;

async fn run_blocking_op<T, F>(stage: &str, op: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    let stage_owned = stage.to_owned();
    background(async move {
        tokio::task::spawn_blocking(op)
            .await
            .map_err(|err| format!("[stage={stage_owned} code=ERR_TASK_JOIN] {err}"))?
    })
    .await
    .map_err(|err| format!("[stage={stage} code=ERR_TASK_CANCELLED] {err:?}"))?
}

/// Native system calendar bridge exposed as `"super-looi/native"::CalendarHost`.
#[class]
pub struct CalendarHost {}

impl CalendarHost {
    pub(crate) async fn request_permission_direct(&self) -> Result<String, String> {
        tokio::task::spawn_blocking(platform::request_permission_blocking)
            .await
            .map_err(|e| format!("[stage=calendar.native.requestPermission code=ERR_JOIN] {e}"))?
    }

    pub(crate) async fn open_settings_direct(&self) -> Result<bool, String> {
        tokio::task::spawn_blocking(platform::open_settings)
            .await
            .map_err(|e| format!("[stage=calendar.native.openSettings code=ERR_JOIN] {e}"))?
    }

    pub(crate) async fn list_calendars_direct(&self) -> Result<String, String> {
        tokio::task::spawn_blocking(platform::list_calendars)
            .await
            .map_err(|e| format!("[stage=calendar.native.listCalendars code=ERR_JOIN] {e}"))?
    }

    pub(crate) async fn list_events_direct(&self, query_json: String) -> Result<String, String> {
        let query = validate_events_query(&query_json)?;
        tokio::task::spawn_blocking(move || platform::list_events(&query))
            .await
            .map_err(|e| format!("[stage=calendar.native.listEvents code=ERR_JOIN] {e}"))?
    }

    pub(crate) async fn create_event_direct(&self, input_json: String) -> Result<String, String> {
        let validated = validate_create_input(&input_json)?;
        tokio::task::spawn_blocking(move || platform::create_event(&validated))
            .await
            .map_err(|e| format!("[stage=calendar.native.createEvent code=ERR_JOIN] {e}"))?
    }

    pub(crate) async fn update_event_direct(
        &self,
        event_id: String,
        patch_json: String,
    ) -> Result<String, String> {
        let (id, validated) = validate_update_input(&event_id, &patch_json)?;
        tokio::task::spawn_blocking(move || platform::update_event(&id, &validated))
            .await
            .map_err(|e| format!("[stage=calendar.native.updateEvent code=ERR_JOIN] {e}"))?
    }

    pub(crate) async fn delete_event_direct(
        &self,
        event_id: String,
        calendar_id: String,
    ) -> Result<(), String> {
        let id = event_id.trim().to_owned();
        if id.is_empty() {
            return Err(
                "[stage=calendar.native.deleteEvent code=ERR_MISSING_EVENT_ID] eventId is required"
                    .into(),
            );
        }
        let cal_id = calendar_id.trim().to_owned();
        tokio::task::spawn_blocking(move || platform::delete_event(&id, &cal_id))
            .await
            .map_err(|e| format!("[stage=calendar.native.deleteEvent code=ERR_JOIN] {e}"))?
    }
    pub(crate) fn set_observing_direct(&self, enabled: bool) {
        platform::set_observing(enabled);
    }

    pub(crate) fn take_change_count_direct(&self) -> u64 {
        platform::take_change_count()
    }
}

#[class]
impl CalendarHost {
    /// Creates a new native calendar bridge handle.
    pub fn new() -> Self {
        Self {}
    }

    /// Returns the OS calendar permission status (`granted`, `write_only`, `read_only`, `denied`, `undetermined`, or `unavailable`).
    pub fn permission_status(&self) -> String {
        platform::permission_status()
    }

    /// Enables or disables OS calendar store change observation.
    pub fn set_observing(&self, enabled: bool) {
        platform::set_observing(enabled);
    }

    /// Returns and resets the number of OS calendar change notifications received since the last call.
    pub fn take_change_count(&self) -> u64 {
        platform::take_change_count()
    }

    /// Requests OS calendar permission from the user.
    pub async fn request_permission(this: Instance<Self>) -> Result<String, String> {
        let _ = this;
        run_blocking_op(
            "calendar.native.requestPermission",
            platform::request_permission_blocking,
        )
        .await
    }

    /// Opens the host app OS permission settings screen (`false` when unavailable).
    pub async fn open_settings(this: Instance<Self>) -> Result<bool, String> {
        let _ = this;
        run_blocking_op("calendar.native.openSettings", platform::open_settings).await
    }

    /// Lists available OS calendars serialized as JSON.
    pub async fn list_calendars(this: Instance<Self>) -> Result<String, String> {
        let _ = this;
        run_blocking_op("calendar.native.listCalendars", platform::list_calendars).await
    }

    /// Queries OS calendar events within `query_json` range serialized as JSON.
    pub async fn list_events(this: Instance<Self>, query_json: String) -> Result<String, String> {
        let _ = this;
        let query = validate_events_query(&query_json)?;
        run_blocking_op("calendar.native.listEvents", move || {
            platform::list_events(&query)
        })
        .await
    }

    /// Creates a new OS calendar event from `input_json` and returns the created event JSON.
    pub async fn create_event(this: Instance<Self>, input_json: String) -> Result<String, String> {
        let _ = this;
        let validated = validate_create_input(&input_json)?;
        run_blocking_op("calendar.native.createEvent", move || {
            platform::create_event(&validated)
        })
        .await
    }

    /// Updates an existing OS calendar event by `event_id` with `patch_json` and returns updated JSON.
    pub async fn update_event(
        this: Instance<Self>,
        event_id: String,
        patch_json: String,
    ) -> Result<String, String> {
        let _ = this;
        let (id, validated) = validate_update_input(&event_id, &patch_json)?;
        run_blocking_op("calendar.native.updateEvent", move || {
            platform::update_event(&id, &validated)
        })
        .await
    }

    /// Deletes an OS calendar event by `event_id`.
    pub async fn delete_event(
        this: Instance<Self>,
        event_id: String,
        calendar_id: String,
    ) -> Result<(), String> {
        let _ = this;
        let id = event_id.trim().to_owned();
        if id.is_empty() {
            return Err(
                "[stage=calendar.native.deleteEvent code=ERR_MISSING_EVENT_ID] eventId is required"
                    .into(),
            );
        }
        let cal_id = calendar_id.trim().to_owned();
        run_blocking_op("calendar.native.deleteEvent", move || {
            platform::delete_event(&id, &cal_id)
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_events_query_range() {
        let bad = validate_events_query(r#"{"startMs":2000,"endMs":1000}"#).unwrap_err();
        assert!(bad.contains("code=ERR_INVALID_RANGE"));
        let ok = validate_events_query(r#"{"startMs":1000,"endMs":2000}"#).unwrap();
        assert_eq!(ok.start_ms, 1000);
        assert_eq!(ok.end_ms, 2000);
    }

    #[test]
    fn validates_create_and_update_inputs() {
        let missing = validate_create_input(r#"{"title":"  ","startMs":1,"endMs":2}"#).unwrap_err();
        assert!(missing.contains("code=ERR_MISSING_TITLE"));
        let bad_time =
            validate_create_input(r#"{"title":"Sync","startMs":20,"endMs":10}"#).unwrap_err();
        assert!(bad_time.contains("code=ERR_INVALID_EVENT_TIME"));
        let ok = validate_create_input(r#"{"title":"Sync","startMs":10,"endMs":20}"#).unwrap();
        assert!(ok.contains("Sync"));

        let empty_id = validate_update_input("   ", "{}").unwrap_err();
        assert!(empty_id.contains("code=ERR_MISSING_EVENT_ID"));
    }

    #[test]
    fn formats_backend_errors_consistently() {
        assert_eq!(
            format_backend_error(
                "calendar.native.listEvents",
                "ERR_NATIVE",
                "ERR_DENIED: Calendar access denied"
            ),
            "[stage=calendar.native.listEvents code=ERR_DENIED] Calendar access denied"
        );
        assert_eq!(
            format_backend_error("calendar.native.createEvent", "ERR_NATIVE", "Plain failure"),
            "[stage=calendar.native.createEvent code=ERR_NATIVE] Plain failure"
        );
    }

    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    #[test]
    fn desktop_fallback_reports_unavailable_cleanly() {
        assert_eq!(platform::permission_status(), "unavailable");
        let err = platform::list_calendars().unwrap_err();
        assert!(err.contains("code=ERR_SYSTEM_CALENDAR_UNAVAILABLE"));
    }
}
