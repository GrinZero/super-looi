//! Closed UTF-8 JSON protocol types and strict validators for Intelligent UI v1.
//! Kept in lockstep with `apps/nsh/runtime/intelligent-ui/protocol.ts` and
//! `apps/nsh/tests/fixtures/intelligent-ui-v1.json`.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashSet;

pub const PROTOCOL_VERSION: u32 = 1;
pub const MAX_SOURCE_BYTES: usize = 24 * 1024;
pub const MAX_TOKENS: usize = 8192;
pub const MAX_AST_DEPTH: usize = 32;
pub const MAX_COMPONENTS: usize = 12;
pub const MAX_HOOKS: usize = 64;
pub const MAX_CALL_DEPTH: usize = 12;
pub const MAX_MAP_ITEMS: usize = 16;
pub const MAX_TREE_NODES: usize = 128;
pub const MAX_TREE_DEPTH: usize = 10;
pub const MAX_INTERACTIVE_NODES: usize = 16;
pub const MAX_SERIALIZED_TREE_BYTES: usize = 48 * 1024;
pub const MAX_CHECKPOINT_BYTES: usize = 16 * 1024;
pub const MAX_KEY_LENGTH: usize = 32;
pub const MAX_LABEL_SCALARS: usize = 24;
pub const MAX_TEXT_SCALARS: usize = 160;
pub const MAX_UNIT_SCALARS: usize = 8;
pub const MAX_SLIDER_STEPS: f64 = 1000.0;
pub const MAX_QUEUE_ITEMS: usize = 8;
pub const MAX_QUEUE_BYTES: usize = 128 * 1024;
#[allow(dead_code)]
pub const MAX_TOOL_CALLS_PER_SESSION: usize = 4;

pub const ALLOWED_TOOLS: &[&str] = &["facts.summary"];
pub const FORBIDDEN_KEYS: &[&str] = &["__proto__", "prototype", "constructor"];

pub const PRIMITIVES: &[&str] = &[
    "Panel", "Column", "Row", "Card", "Text", "Metric", "Button", "Slider", "Switch", "Segments",
    "List", "Progress", "Bars",
];

pub fn is_primitive(name: &str) -> bool {
    PRIMITIVES.contains(&name)
}

pub fn is_container_primitive(name: &str) -> bool {
    matches!(name, "Panel" | "Column" | "Row" | "Card" | "List")
}

pub fn is_input_primitive(name: &str) -> bool {
    matches!(name, "Slider" | "Switch" | "Segments")
}

pub fn is_interactive_primitive(name: &str) -> bool {
    matches!(name, "Button" | "Slider" | "Switch" | "Segments")
}

pub fn is_forbidden_key(key: &str) -> bool {
    FORBIDDEN_KEYS.contains(&key)
}

pub fn is_valid_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= MAX_KEY_LENGTH
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum FailureCode {
    Text(String),
    Number(i64),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct UiFailure {
    pub stage: String,
    pub code: FailureCode,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub column: Option<u32>,
    #[serde(rename = "siteId", skip_serializing_if = "Option::is_none")]
    pub site_id: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause: Option<Box<UiFailure>>,
}

impl UiFailure {
    pub fn new(
        stage: impl Into<String>,
        code: impl Into<String>,
        reason: impl Into<String>,
    ) -> Self {
        Self {
            stage: stage.into(),
            code: FailureCode::Text(code.into()),
            reason: reason.into(),
            line: None,
            column: None,
            site_id: None,
            cause: None,
        }
    }

    pub fn at(
        stage: impl Into<String>,
        code: impl Into<String>,
        reason: impl Into<String>,
        line: u32,
        column: u32,
        site_id: Option<u32>,
    ) -> Self {
        Self {
            stage: stage.into(),
            code: FailureCode::Text(code.into()),
            reason: reason.into(),
            line: Some(line),
            column: Some(column),
            site_id,
            cause: None,
        }
    }

    #[allow(dead_code)]
    pub fn with_cause(mut self, cause: UiFailure) -> Self {
        self.cause = Some(Box::new(cause));
        self
    }

    pub fn to_error_envelope_json(&self) -> String {
        serde_json::json!({ "ok": false, "error": self }).to_string()
    }
}

pub fn ok_envelope_json<T: Serialize>(result: &T) -> String {
    serde_json::json!({ "ok": true, "result": result }).to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct SpanMap {
    pub generated_start: u32,
    pub generated_end: u32,
    pub source_start: u32,
    pub source_end: u32,
    pub site_id: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Diagnostic {
    pub stage: String,
    pub code: String,
    pub reason: String,
    pub start: u32,
    pub end: u32,
    pub line: u32,
    pub column: u32,
    pub synthetic: bool,
    pub recoverable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct HookSig {
    pub component: String,
    pub index: u32,
    pub kind: String,
    pub binding: String,
    pub value_kind: String,
    pub site_id: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct OpenRequest {
    pub v: u32,
    pub sid: String,
    pub attempt: u8,
    pub allow: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct OpenReply {
    pub v: u32,
    pub sid: String,
    pub epoch: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum ScalarValue {
    Bool(bool),
    Number(f64),
    String(String),
}

impl ScalarValue {
    pub fn validate(&self) -> Result<(), String> {
        match self {
            ScalarValue::Bool(_) => Ok(()),
            ScalarValue::Number(n) if n.is_finite() => Ok(()),
            ScalarValue::Number(_) => Err("scalar number must be finite".into()),
            ScalarValue::String(s) if s.chars().count() <= MAX_TEXT_SCALARS => Ok(()),
            ScalarValue::String(_) => {
                Err(format!("scalar string exceeds {MAX_TEXT_SCALARS} chars"))
            }
        }
    }

    pub fn to_json_value(&self) -> Value {
        match self {
            ScalarValue::Bool(b) => Value::Bool(*b),
            ScalarValue::Number(n) => {
                let norm = if *n == 0.0 { 0.0 } else { *n };
                serde_json::Number::from_f64(norm)
                    .map(Value::Number)
                    .unwrap_or(Value::Null)
            }
            ScalarValue::String(s) => Value::String(s.clone()),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ToolCountValue {
    pub count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct StepEnvelope {
    pub v: u32,
    pub sid: String,
    pub epoch: String,
    #[serde(flatten)]
    pub body: StepBody,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum StepBody {
    Source {
        attempt: u8,
        offset: u32,
        chunk: String,
        eof: bool,
    },
    Event {
        rev: u64,
        #[serde(rename = "eventSeq")]
        event_seq: u64,
        id: String,
        binding: String,
        name: EventName,
        #[serde(skip_serializing_if = "Option::is_none")]
        value: Option<ScalarValue>,
    },
    Result {
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        value: Option<ToolCountValue>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<UiFailure>,
    },
    Accept {
        rev: u64,
    },
    Reject {
        rev: u64,
    },
    Snapshot {},
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum EventName {
    Change,
    End,
    Press,
}

impl EventName {
    pub fn as_str(&self) -> &'static str {
        match self {
            EventName::Change => "change",
            EventName::End => "end",
            EventName::Press => "press",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct UiNode {
    pub id: String,
    #[serde(rename = "type")]
    pub node_type: String,
    pub key: String,
    pub props: Map<String, Value>,
    pub events: Map<String, Value>,
    pub children: Vec<UiNode>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
pub enum PatchOp {
    Props {
        id: String,
        props: Map<String, Value>,
        events: Map<String, Value>,
    },
    Children {
        id: String,
        children: Vec<UiNode>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Frame {
    pub v: u32,
    pub sid: String,
    pub epoch: String,
    pub rev: u64,
    #[serde(rename = "baseRev")]
    pub base_rev: u64,
    #[serde(rename = "throughEvent")]
    pub through_event: u64,
    pub attempt: u8,
    #[serde(rename = "final")]
    pub is_final: bool,
    #[serde(flatten)]
    pub payload: FramePayload,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum FramePayload {
    Tree { root: UiNode },
    Patch { ops: Vec<PatchOp> },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Action {
    Submit {
        values: Map<String, Value>,
    },
    InvokeTool {
        name: String,
        #[serde(rename = "requestId")]
        request_id: String,
        args: Map<String, Value>,
    },
    Close {},
}

/// Scans raw JSON text for duplicate object keys and forbidden prototype keys
/// before serde deserialization.
pub fn scan_json_duplicate_keys(raw: &str) -> Result<(), UiFailure> {
    let bytes = raw.as_bytes();
    let mut pos = 0usize;

    fn skip_ws(bytes: &[u8], pos: &mut usize) {
        while *pos < bytes.len() {
            match bytes[*pos] {
                b' ' | b'\t' | b'\n' | b'\r' => *pos += 1,
                _ => break,
            }
        }
    }

    fn read_string(raw: &str, bytes: &[u8], pos: &mut usize) -> Result<String, UiFailure> {
        if bytes.get(*pos) != Some(&b'"') {
            return Err(UiFailure::new(
                "protocol.json",
                "E_INVALID_JSON",
                "expected JSON string",
            ));
        }
        let start = *pos;
        *pos += 1;
        while *pos < bytes.len() {
            match bytes[*pos] {
                b'\\' => {
                    *pos += 2;
                }
                b'"' => {
                    *pos += 1;
                    let slice = raw.get(start..*pos).ok_or_else(|| {
                        UiFailure::new("protocol.json", "E_INVALID_JSON", "invalid UTF-8 boundary")
                    })?;
                    return serde_json::from_str::<String>(slice).map_err(|e| {
                        UiFailure::new("protocol.json", "E_INVALID_JSON", e.to_string())
                    });
                }
                _ => *pos += 1,
            }
        }
        Err(UiFailure::new(
            "protocol.json",
            "E_INVALID_JSON",
            "unterminated JSON string",
        ))
    }

    fn parse_val(raw: &str, bytes: &[u8], pos: &mut usize, depth: usize) -> Result<(), UiFailure> {
        if depth > MAX_AST_DEPTH {
            return Err(UiFailure::new(
                "protocol.json",
                "E_LIMIT_EXCEEDED",
                "JSON nesting depth exceeded",
            ));
        }
        skip_ws(bytes, pos);
        let Some(&ch) = bytes.get(*pos) else {
            return Err(UiFailure::new(
                "protocol.json",
                "E_INVALID_JSON",
                "unexpected end of JSON",
            ));
        };
        match ch {
            b'{' => {
                *pos += 1;
                skip_ws(bytes, pos);
                if bytes.get(*pos) == Some(&b'}') {
                    *pos += 1;
                    return Ok(());
                }
                let mut seen = HashSet::new();
                loop {
                    skip_ws(bytes, pos);
                    let key = read_string(raw, bytes, pos)?;
                    if is_forbidden_key(&key) {
                        return Err(UiFailure::new(
                            "protocol.json",
                            "E_PROTO_POLLUTION",
                            format!("forbidden key \"{key}\""),
                        ));
                    }
                    if !seen.insert(key.clone()) {
                        return Err(UiFailure::new(
                            "protocol.json",
                            "E_DUPLICATE_KEY",
                            format!("duplicate key \"{key}\""),
                        ));
                    }
                    skip_ws(bytes, pos);
                    if bytes.get(*pos) != Some(&b':') {
                        return Err(UiFailure::new(
                            "protocol.json",
                            "E_INVALID_JSON",
                            "expected ':' after object key",
                        ));
                    }
                    *pos += 1;
                    parse_val(raw, bytes, pos, depth + 1)?;
                    skip_ws(bytes, pos);
                    match bytes.get(*pos) {
                        Some(b',') => *pos += 1,
                        Some(b'}') => {
                            *pos += 1;
                            return Ok(());
                        }
                        _ => {
                            return Err(UiFailure::new(
                                "protocol.json",
                                "E_INVALID_JSON",
                                "expected ',' or '}' in JSON object",
                            ));
                        }
                    }
                }
            }
            b'[' => {
                *pos += 1;
                skip_ws(bytes, pos);
                if bytes.get(*pos) == Some(&b']') {
                    *pos += 1;
                    return Ok(());
                }
                loop {
                    parse_val(raw, bytes, pos, depth + 1)?;
                    skip_ws(bytes, pos);
                    match bytes.get(*pos) {
                        Some(b',') => *pos += 1,
                        Some(b']') => {
                            *pos += 1;
                            return Ok(());
                        }
                        _ => {
                            return Err(UiFailure::new(
                                "protocol.json",
                                "E_INVALID_JSON",
                                "expected ',' or ']' in JSON array",
                            ));
                        }
                    }
                }
            }
            b'"' => {
                let _ = read_string(raw, bytes, pos)?;
                Ok(())
            }
            _ => {
                while *pos < bytes.len() {
                    match bytes[*pos] {
                        b',' | b']' | b'}' | b' ' | b'\t' | b'\n' | b'\r' => break,
                        _ => *pos += 1,
                    }
                }
                Ok(())
            }
        }
    }

    parse_val(raw, bytes, &mut pos, 0)?;
    skip_ws(bytes, &mut pos);
    if pos != bytes.len() {
        return Err(UiFailure::new(
            "protocol.json",
            "E_INVALID_JSON",
            "trailing data after JSON value",
        ));
    }
    Ok(())
}

pub fn parse_open(raw: &str) -> Result<OpenRequest, UiFailure> {
    scan_json_duplicate_keys(raw)?;
    let req: OpenRequest = serde_json::from_str(raw)
        .map_err(|e| UiFailure::new("protocol.open", "E_INVALID_JSON", e.to_string()))?;
    validate_open(&req)?;
    Ok(req)
}

pub fn validate_open(req: &OpenRequest) -> Result<(), UiFailure> {
    if req.v != PROTOCOL_VERSION {
        return Err(UiFailure::new("protocol.open", "E_VERSION", "expected v=1"));
    }
    if req.sid.is_empty() || req.sid.len() > 128 {
        return Err(UiFailure::new(
            "protocol.open",
            "E_INVALID_FIELD",
            "sid must be non-empty bounded string",
        ));
    }
    if req.attempt != 0 {
        return Err(UiFailure::new(
            "protocol.open",
            "E_INVALID_FIELD",
            "open attempt must be 0",
        ));
    }
    if req.allow.len() > ALLOWED_TOOLS.len() {
        return Err(UiFailure::new(
            "protocol.open",
            "E_INVALID_FIELD",
            "allow exceeds allowed tool count",
        ));
    }
    let mut seen = HashSet::new();
    for tool in &req.allow {
        if !ALLOWED_TOOLS.contains(&tool.as_str()) {
            return Err(UiFailure::new(
                "protocol.open",
                "E_FORBIDDEN_TOOL",
                format!("disallowed tool \"{tool}\""),
            ));
        }
        if !seen.insert(tool.as_str()) {
            return Err(UiFailure::new(
                "protocol.open",
                "E_DUPLICATE_KEY",
                format!("duplicate allow tool \"{tool}\""),
            ));
        }
    }
    Ok(())
}

fn check_top_keys(raw: &str, allowed: &[&str], stage: &str) -> Result<(), UiFailure> {
    let val: Value = serde_json::from_str(raw)
        .map_err(|e| UiFailure::new(stage, "E_INVALID_JSON", e.to_string()))?;
    let obj = val
        .as_object()
        .ok_or_else(|| UiFailure::new(stage, "E_INVALID_TYPE", "expected JSON object"))?;
    for key in obj.keys() {
        if is_forbidden_key(key) {
            return Err(UiFailure::new(
                stage,
                "E_PROTO_POLLUTION",
                format!("forbidden key \"{key}\""),
            ));
        }
        if !allowed.contains(&key.as_str()) {
            return Err(UiFailure::new(
                stage,
                "E_UNKNOWN_FIELD",
                format!("unknown field \"{key}\""),
            ));
        }
    }
    Ok(())
}

pub fn parse_step(raw: &str) -> Result<StepEnvelope, UiFailure> {
    scan_json_duplicate_keys(raw)?;
    let val: Value = serde_json::from_str(raw)
        .map_err(|e| UiFailure::new("protocol.step", "E_INVALID_JSON", e.to_string()))?;
    let kind = val
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| UiFailure::new("protocol.step", "E_INVALID_FIELD", "missing step kind"))?;
    let allowed: &[&str] = match kind {
        "source" => &[
            "v", "sid", "epoch", "kind", "attempt", "offset", "chunk", "eof",
        ],
        "event" => &[
            "v", "sid", "epoch", "kind", "rev", "eventSeq", "id", "binding", "name", "value",
        ],
        "result" => &["v", "sid", "epoch", "kind", "requestId", "value", "error"],
        "accept" | "reject" => &["v", "sid", "epoch", "kind", "rev"],
        "snapshot" => &["v", "sid", "epoch", "kind"],
        other => {
            return Err(UiFailure::new(
                "protocol.step",
                "E_UNKNOWN_KIND",
                format!("unknown step kind \"{other}\""),
            ));
        }
    };
    check_top_keys(raw, allowed, "protocol.step")?;
    let step: StepEnvelope = serde_json::from_value(val)
        .map_err(|e| UiFailure::new("protocol.step", "E_INVALID_JSON", e.to_string()))?;
    validate_step(&step)?;
    Ok(step)
}

pub fn validate_step(step: &StepEnvelope) -> Result<(), UiFailure> {
    if step.v != PROTOCOL_VERSION {
        return Err(UiFailure::new("protocol.step", "E_VERSION", "expected v=1"));
    }
    if step.sid.is_empty() || step.sid.len() > 128 {
        return Err(UiFailure::new(
            "protocol.step",
            "E_INVALID_FIELD",
            "sid must be non-empty bounded string",
        ));
    }
    if step.epoch.is_empty() || step.epoch.len() > 64 {
        return Err(UiFailure::new(
            "protocol.step",
            "E_INVALID_FIELD",
            "epoch must be non-empty bounded string",
        ));
    }
    match &step.body {
        StepBody::Source {
            attempt,
            offset,
            chunk,
            ..
        } => {
            if *attempt > 1 {
                return Err(UiFailure::new(
                    "protocol.step",
                    "E_INVALID_FIELD",
                    "attempt must be 0 or 1",
                ));
            }
            if *offset as usize > MAX_SOURCE_BYTES || chunk.len() > MAX_SOURCE_BYTES {
                return Err(UiFailure::new(
                    "protocol.step",
                    "E_LIMIT_EXCEEDED",
                    "source offset or chunk exceeds 24 KiB",
                ));
            }
        }
        StepBody::Event {
            rev,
            event_seq,
            id,
            binding,
            name,
            value,
        } => {
            if *rev < 1 || *event_seq < 1 {
                return Err(UiFailure::new(
                    "protocol.step",
                    "E_INVALID_FIELD",
                    "rev and eventSeq must be >= 1",
                ));
            }
            if id.is_empty() || id.len() > 64 || binding.is_empty() || binding.len() > 128 {
                return Err(UiFailure::new(
                    "protocol.step",
                    "E_INVALID_FIELD",
                    "id and binding must be non-empty bounded strings",
                ));
            }
            if matches!(name, EventName::Press) && value.is_some() {
                return Err(UiFailure::new(
                    "protocol.step",
                    "E_INVALID_FIELD",
                    "press event must not include value",
                ));
            }
            if let Some(val) = value {
                val.validate()
                    .map_err(|r| UiFailure::new("protocol.step", "E_INVALID_FIELD", r))?;
            }
        }
        StepBody::Result {
            request_id,
            value,
            error,
        } => {
            if request_id.is_empty() || request_id.len() > 128 {
                return Err(UiFailure::new(
                    "protocol.step",
                    "E_INVALID_FIELD",
                    "requestId must be non-empty bounded string",
                ));
            }
            if value.is_some() == error.is_some() {
                return Err(UiFailure::new(
                    "protocol.step",
                    "E_INVALID_FIELD",
                    "result requires exactly one of value or error",
                ));
            }
            if let Some(err) = error {
                validate_failure(err, 0)?;
            }
        }
        StepBody::Accept { rev } | StepBody::Reject { rev } => {
            if *rev < 1 {
                return Err(UiFailure::new(
                    "protocol.step",
                    "E_INVALID_FIELD",
                    "rev must be >= 1",
                ));
            }
        }
        StepBody::Snapshot {} => {}
    }
    Ok(())
}

pub fn validate_failure(failure: &UiFailure, depth: usize) -> Result<(), UiFailure> {
    if depth > 8 {
        return Err(UiFailure::new(
            "protocol.failure",
            "E_LIMIT_EXCEEDED",
            "failure cause depth exceeded",
        ));
    }
    if failure.stage.is_empty() || failure.stage.len() > 128 {
        return Err(UiFailure::new(
            "protocol.failure",
            "E_INVALID_FIELD",
            "failure.stage must be non-empty bounded string",
        ));
    }
    if failure.reason.len() > 1024 {
        return Err(UiFailure::new(
            "protocol.failure",
            "E_INVALID_FIELD",
            "failure.reason exceeds limit",
        ));
    }
    if let Some(cause) = &failure.cause {
        validate_failure(cause, depth + 1)?;
    }
    Ok(())
}

fn decimal_places(n: f64) -> u32 {
    let s = format!("{n}");
    let s = s.to_lowercase();
    if let Some(exp_idx) = s.find('e') {
        let mantissa = &s[..exp_idx];
        let exp: i32 = s[exp_idx + 1..].parse().unwrap_or(0);
        let frac = mantissa
            .find('.')
            .map(|i| mantissa.len() - i - 1)
            .unwrap_or(0) as i32;
        return (frac - exp).max(0) as u32;
    }
    s.find('.').map(|i| (s.len() - i - 1) as u32).unwrap_or(0)
}

pub fn validate_slider_alignment(min: f64, max: f64, step: f64, value: f64) -> Result<(), String> {
    if !min.is_finite() || !max.is_finite() || !step.is_finite() || !value.is_finite() {
        return Err("slider min/max/step/value must be finite numbers".into());
    }
    if min >= max {
        return Err("slider min must be less than max".into());
    }
    if step <= 0.0 {
        return Err("slider step must be greater than 0".into());
    }
    if value < min - 1e-9 || value > max + 1e-9 {
        return Err("slider value out of range".into());
    }
    let decimals = decimal_places(min)
        .max(decimal_places(max))
        .max(decimal_places(step))
        .max(decimal_places(value))
        .min(9);
    let scale = 10f64.powi(decimals as i32);
    let s_min = (min * scale).round();
    let s_max = (max * scale).round();
    let s_step = (step * scale).round();
    let s_val = (value * scale).round();
    if s_step <= 0.0 {
        return Err("slider step precision underflow".into());
    }
    let steps = (s_max - s_min) / s_step;
    if steps > MAX_SLIDER_STEPS {
        return Err(format!("slider exceeds max {MAX_SLIDER_STEPS} steps"));
    }
    let rem = (s_val - s_min) as i64 % (s_step as i64);
    if rem != 0 {
        return Err("slider value is not aligned to step".into());
    }
    Ok(())
}

fn check_only_keys(props: &Map<String, Value>, allowed: &[&str]) -> Result<(), String> {
    for key in props.keys() {
        if is_forbidden_key(key) {
            return Err(format!("forbidden key \"{key}\""));
        }
        if !allowed.contains(&key.as_str()) {
            return Err(format!("unknown prop \"{key}\""));
        }
    }
    Ok(())
}

fn check_label(val: Option<&Value>, field: &str) -> Result<(), String> {
    let s = val
        .and_then(Value::as_str)
        .ok_or_else(|| format!("{field} must be string"))?;
    let len = s.chars().count();
    if len == 0 || len > MAX_LABEL_SCALARS {
        return Err(format!(
            "{field} must be 1..={MAX_LABEL_SCALARS} unicode scalars"
        ));
    }
    Ok(())
}

fn check_opt_label(val: Option<&Value>, field: &str) -> Result<(), String> {
    if let Some(v) = val {
        check_label(Some(v), field)?;
    }
    Ok(())
}

fn check_opt_unit(val: Option<&Value>) -> Result<(), String> {
    if let Some(v) = val {
        let s = v.as_str().ok_or("unit must be string")?;
        if s.chars().count() > MAX_UNIT_SCALARS {
            return Err(format!("unit must be <={MAX_UNIT_SCALARS} unicode scalars"));
        }
    }
    Ok(())
}

fn check_opt_tone(val: Option<&Value>) -> Result<(), String> {
    if let Some(v) = val {
        let s = v.as_str().ok_or("tone must be string")?;
        if !matches!(s, "normal" | "muted" | "accent") {
            return Err(format!("invalid tone \"{s}\""));
        }
    }
    Ok(())
}

fn check_opt_bool(val: Option<&Value>, field: &str) -> Result<(), String> {
    if let Some(v) = val {
        if !v.is_boolean() {
            return Err(format!("{field} must be boolean"));
        }
    }
    Ok(())
}

pub fn validate_props_for_type(node_type: &str, props: &Map<String, Value>) -> Result<(), String> {
    match node_type {
        "Panel" => {
            check_only_keys(props, &["title"])?;
            check_label(props.get("title"), "Panel.title")
        }
        "Column" | "Row" => {
            check_only_keys(props, &["gap"])?;
            if let Some(gap) = props.get("gap") {
                let g = gap.as_f64().ok_or("gap must be number")?;
                if g != 4.0 && g != 8.0 && g != 12.0 {
                    return Err("gap must be 4, 8, or 12".into());
                }
            }
            Ok(())
        }
        "Card" => {
            check_only_keys(props, &["title"])?;
            check_opt_label(props.get("title"), "Card.title")
        }
        "Text" => {
            check_only_keys(props, &["text", "tone", "lines"])?;
            let text = props
                .get("text")
                .and_then(Value::as_str)
                .ok_or("Text.text must be string")?;
            if text.chars().count() > MAX_TEXT_SCALARS {
                return Err(format!(
                    "Text.text must be <={MAX_TEXT_SCALARS} unicode scalars"
                ));
            }
            check_opt_tone(props.get("tone"))?;
            if let Some(lines) = props.get("lines") {
                let n = lines.as_f64().ok_or("Text.lines must be integer 1..=4")?;
                if !matches!(n, 1.0 | 2.0 | 3.0 | 4.0) {
                    return Err("Text.lines must be 1..=4".into());
                }
            }
            Ok(())
        }
        "Metric" => {
            check_only_keys(props, &["label", "value", "unit", "tone"])?;
            check_label(props.get("label"), "Metric.label")?;
            match props.get("value") {
                Some(Value::Number(n)) if n.as_f64().is_some_and(f64::is_finite) => {}
                Some(Value::String(s)) if s.chars().count() <= MAX_LABEL_SCALARS => {}
                _ => return Err("Metric.value must be finite number or short string".into()),
            }
            check_opt_unit(props.get("unit"))?;
            check_opt_tone(props.get("tone"))
        }
        "Button" => {
            check_only_keys(props, &["label", "variant", "disabled"])?;
            check_label(props.get("label"), "Button.label")?;
            if let Some(variant) = props.get("variant") {
                let s = variant.as_str().ok_or("Button.variant must be string")?;
                if !matches!(s, "primary" | "quiet") {
                    return Err("Button.variant must be primary or quiet".into());
                }
            }
            check_opt_bool(props.get("disabled"), "Button.disabled")
        }
        "Slider" => {
            check_only_keys(
                props,
                &["label", "min", "max", "step", "value", "unit", "disabled"],
            )?;
            check_label(props.get("label"), "Slider.label")?;
            let min = props
                .get("min")
                .and_then(Value::as_f64)
                .ok_or("Slider.min must be number")?;
            let max = props
                .get("max")
                .and_then(Value::as_f64)
                .ok_or("Slider.max must be number")?;
            let step = props
                .get("step")
                .and_then(Value::as_f64)
                .ok_or("Slider.step must be number")?;
            let value = props
                .get("value")
                .and_then(Value::as_f64)
                .ok_or("Slider.value must be number")?;
            validate_slider_alignment(min, max, step, value)?;
            check_opt_unit(props.get("unit"))?;
            check_opt_bool(props.get("disabled"), "Slider.disabled")
        }
        "Switch" => {
            check_only_keys(props, &["label", "checked", "disabled"])?;
            check_label(props.get("label"), "Switch.label")?;
            if !props.get("checked").is_some_and(Value::is_boolean) {
                return Err("Switch.checked must be boolean".into());
            }
            check_opt_bool(props.get("disabled"), "Switch.disabled")
        }
        "Segments" => {
            check_only_keys(props, &["label", "options", "value", "disabled"])?;
            check_label(props.get("label"), "Segments.label")?;
            let options = props
                .get("options")
                .and_then(Value::as_array)
                .ok_or("Segments.options must be array")?;
            if !(2..=4).contains(&options.len()) {
                return Err("Segments.options must have 2..=4 items".into());
            }
            let mut vals = HashSet::new();
            for opt in options {
                let obj = opt.as_object().ok_or("Segments option must be object")?;
                check_only_keys(obj, &["value", "label"])?;
                let ov = obj
                    .get("value")
                    .and_then(Value::as_str)
                    .ok_or("Segments option.value must be string")?;
                if !is_valid_key(ov) {
                    return Err(format!("Segments option.value \"{ov}\" invalid"));
                }
                if !vals.insert(ov) {
                    return Err(format!("duplicate segment value \"{ov}\""));
                }
                check_label(obj.get("label"), "Segments.option.label")?;
            }
            let selected = props
                .get("value")
                .and_then(Value::as_str)
                .ok_or("Segments.value must be string")?;
            if !vals.contains(selected) {
                return Err("Segments.value must match one of options".into());
            }
            check_opt_bool(props.get("disabled"), "Segments.disabled")
        }
        "List" => {
            check_only_keys(props, &["label"])?;
            check_opt_label(props.get("label"), "List.label")
        }
        "Progress" => {
            check_only_keys(props, &["label", "value"])?;
            check_label(props.get("label"), "Progress.label")?;
            let v = props
                .get("value")
                .and_then(Value::as_f64)
                .ok_or("Progress.value must be number")?;
            if !v.is_finite() || !(0.0..=100.0).contains(&v) {
                return Err("Progress.value must be in 0..=100".into());
            }
            Ok(())
        }
        "Bars" => {
            check_only_keys(props, &["label", "values", "labels"])?;
            check_label(props.get("label"), "Bars.label")?;
            let values = props
                .get("values")
                .and_then(Value::as_array)
                .ok_or("Bars.values must be array")?;
            let labels = props
                .get("labels")
                .and_then(Value::as_array)
                .ok_or("Bars.labels must be array")?;
            if values.is_empty() || values.len() > 16 {
                return Err("Bars.values must have 1..=16 items".into());
            }
            if labels.len() != values.len() {
                return Err("Bars.labels length must match Bars.values".into());
            }
            for v in values {
                let n = v.as_f64().ok_or("Bars.values items must be numbers")?;
                if !n.is_finite() || n < 0.0 {
                    return Err("Bars.values items must be non-negative finite numbers".into());
                }
            }
            for l in labels {
                check_label(Some(l), "Bars.labels[]")?;
            }
            Ok(())
        }
        other => Err(format!("unknown primitive \"{other}\"")),
    }
}

fn validate_events_for_type(node_type: &str, events: &Map<String, Value>) -> Result<(), String> {
    let allowed: &[&str] = match node_type {
        "Button" => &["press"],
        "Slider" => &["change", "end"],
        "Switch" | "Segments" => &["change"],
        _ => &[],
    };
    for (k, v) in events {
        if is_forbidden_key(k) {
            return Err(format!("forbidden event key \"{k}\""));
        }
        if !allowed.contains(&k.as_str()) {
            return Err(format!("event \"{k}\" not allowed on {node_type}"));
        }
        let s = v.as_str().ok_or("event token must be string")?;
        if s.is_empty() || s.len() > 128 {
            return Err("event token must be non-empty bounded string".into());
        }
    }
    Ok(())
}

struct TreeStats {
    nodes: usize,
    interactive: usize,
    primary_buttons: usize,
    input_keys: HashSet<String>,
}

fn validate_node(
    node: &UiNode,
    depth: usize,
    in_card: bool,
    in_list: bool,
    stats: &mut TreeStats,
) -> Result<(), String> {
    if depth > MAX_TREE_DEPTH {
        return Err(format!("tree depth exceeds {MAX_TREE_DEPTH}"));
    }
    stats.nodes += 1;
    if stats.nodes > MAX_TREE_NODES {
        return Err(format!("tree nodes exceed {MAX_TREE_NODES}"));
    }
    if node.id.is_empty() || node.id.len() > 64 {
        return Err("node.id must be non-empty bounded string".into());
    }
    if !is_primitive(&node.node_type) {
        return Err(format!("unknown primitive \"{}\"", node.node_type));
    }
    if !is_valid_key(&node.key) {
        return Err(format!("invalid key \"{}\"", node.key));
    }
    if depth == 1 && node.node_type != "Panel" {
        return Err("root node must be Panel".into());
    }
    if depth > 1 && node.node_type == "Panel" {
        return Err("Panel can only be root".into());
    }
    if node.node_type == "Card" && in_card {
        return Err("Card cannot be nested inside Card".into());
    }
    if node.node_type == "List" && in_list {
        return Err("List cannot be nested inside List".into());
    }
    validate_props_for_type(&node.node_type, &node.props)?;
    validate_events_for_type(&node.node_type, &node.events)?;

    if is_interactive_primitive(&node.node_type) {
        stats.interactive += 1;
        if stats.interactive > MAX_INTERACTIVE_NODES {
            return Err(format!("interactive nodes exceed {MAX_INTERACTIVE_NODES}"));
        }
        if is_input_primitive(&node.node_type) {
            if !stats.input_keys.insert(node.key.clone()) {
                return Err(format!("duplicate input key \"{}\"", node.key));
            }
        } else if node.props.get("variant").and_then(Value::as_str) == Some("primary") {
            stats.primary_buttons += 1;
            if stats.primary_buttons > 1 {
                return Err("at most one primary Button allowed".into());
            }
        }
    }

    let count = node.children.len();
    match node.node_type.as_str() {
        "Panel" if !(1..=8).contains(&count) => return Err("Panel must have 1..=8 children".into()),
        "Column" if count > 8 => return Err("Column must have <=8 children".into()),
        "Row" if count > 2 => return Err("Row must have <=2 children".into()),
        "Card" if count > 6 => return Err("Card must have <=6 children".into()),
        "List" if count > 16 => return Err("List must have <=16 children".into()),
        t if !is_container_primitive(t) && count > 0 => {
            return Err(format!("{t} cannot have children"));
        }
        _ => {}
    }

    let mut sibling_keys = HashSet::new();
    for child in &node.children {
        if !sibling_keys.insert(child.key.as_str()) {
            return Err(format!("duplicate sibling key \"{}\"", child.key));
        }
        validate_node(
            child,
            depth + 1,
            in_card || node.node_type == "Card",
            in_list || node.node_type == "List",
            stats,
        )?;
    }
    Ok(())
}

pub fn validate_tree(root: &UiNode) -> Result<(), UiFailure> {
    let mut stats = TreeStats {
        nodes: 0,
        interactive: 0,
        primary_buttons: 0,
        input_keys: HashSet::new(),
    };
    validate_node(root, 1, false, false, &mut stats)
        .map_err(|r| UiFailure::new("protocol.tree", "E_INVALID_TREE", r))?;
    let serialized = serde_json::to_vec(root)
        .map_err(|e| UiFailure::new("protocol.tree", "E_SERIALIZE", e.to_string()))?;
    if serialized.len() > MAX_SERIALIZED_TREE_BYTES {
        return Err(UiFailure::new(
            "protocol.tree",
            "E_LIMIT_EXCEEDED",
            format!("serialized tree exceeds {MAX_SERIALIZED_TREE_BYTES} bytes"),
        ));
    }
    Ok(())
}

pub fn validate_frame(frame: &Frame) -> Result<(), UiFailure> {
    if frame.v != PROTOCOL_VERSION {
        return Err(UiFailure::new(
            "protocol.frame",
            "E_VERSION",
            "expected v=1",
        ));
    }
    if frame.rev < 1 {
        return Err(UiFailure::new(
            "protocol.frame",
            "E_INVALID_FIELD",
            "rev must be >= 1",
        ));
    }
    if frame.attempt > 1 {
        return Err(UiFailure::new(
            "protocol.frame",
            "E_INVALID_FIELD",
            "attempt must be 0 or 1",
        ));
    }
    match &frame.payload {
        FramePayload::Tree { root } => validate_tree(root),
        FramePayload::Patch { ops } => {
            if ops.len() > MAX_TREE_NODES {
                return Err(UiFailure::new(
                    "protocol.frame",
                    "E_LIMIT_EXCEEDED",
                    "ops exceeds limit",
                ));
            }
            for op in ops {
                match op {
                    PatchOp::Props { id, props, events } => {
                        if id.is_empty() || id.len() > 64 {
                            return Err(UiFailure::new(
                                "protocol.frame",
                                "E_INVALID_FIELD",
                                "op.id invalid",
                            ));
                        }
                        for k in props.keys() {
                            if is_forbidden_key(k) {
                                return Err(UiFailure::new(
                                    "protocol.frame",
                                    "E_PROTO_POLLUTION",
                                    format!("forbidden key \"{k}\""),
                                ));
                            }
                        }
                        for (k, v) in events {
                            if !matches!(k.as_str(), "change" | "end" | "press")
                                || !v.as_str().is_some_and(|s| !s.is_empty() && s.len() <= 128)
                            {
                                return Err(UiFailure::new(
                                    "protocol.frame",
                                    "E_INVALID_FIELD",
                                    format!("invalid op.events.{k}"),
                                ));
                            }
                        }
                    }
                    PatchOp::Children { id, children } => {
                        if id.is_empty() || id.len() > 64 {
                            return Err(UiFailure::new(
                                "protocol.frame",
                                "E_INVALID_FIELD",
                                "op.id invalid",
                            ));
                        }
                        if children.len() > MAX_MAP_ITEMS {
                            return Err(UiFailure::new(
                                "protocol.frame",
                                "E_LIMIT_EXCEEDED",
                                "op.children exceeds limit",
                            ));
                        }
                        let mut stats = TreeStats {
                            nodes: 0,
                            interactive: 0,
                            primary_buttons: 0,
                            input_keys: HashSet::new(),
                        };
                        let mut sibling_keys = HashSet::new();
                        for child in children {
                            if !sibling_keys.insert(child.key.as_str()) {
                                return Err(UiFailure::new(
                                    "protocol.frame",
                                    "E_DUPLICATE_KEY",
                                    format!("duplicate sibling key \"{}\"", child.key),
                                ));
                            }
                            validate_node(child, 2, false, false, &mut stats).map_err(|r| {
                                UiFailure::new("protocol.frame", "E_INVALID_TREE", r)
                            })?;
                        }
                    }
                }
            }
            Ok(())
        }
    }
}

pub fn validate_action(action: &Action) -> Result<(), UiFailure> {
    match action {
        Action::Submit { values } => {
            if values.len() > MAX_INTERACTIVE_NODES {
                return Err(UiFailure::new(
                    "protocol.action",
                    "E_LIMIT_EXCEEDED",
                    "submit values exceeds limit",
                ));
            }
            for (k, v) in values {
                if is_forbidden_key(k) {
                    return Err(UiFailure::new(
                        "protocol.action",
                        "E_PROTO_POLLUTION",
                        format!("forbidden key \"{k}\""),
                    ));
                }
                if !is_valid_key(k) {
                    return Err(UiFailure::new(
                        "protocol.action",
                        "E_INVALID_FIELD",
                        format!("invalid submit key \"{k}\""),
                    ));
                }
                match v {
                    Value::Bool(_) => {}
                    Value::Number(n) if n.as_f64().is_some_and(f64::is_finite) => {}
                    Value::String(s) if s.chars().count() <= MAX_TEXT_SCALARS => {}
                    _ => {
                        return Err(UiFailure::new(
                            "protocol.action",
                            "E_INVALID_FIELD",
                            format!("invalid submit value for \"{k}\""),
                        ));
                    }
                }
            }
            Ok(())
        }
        Action::InvokeTool {
            name,
            request_id,
            args,
        } => {
            if name != "facts.summary" {
                return Err(UiFailure::new(
                    "protocol.action",
                    "E_FORBIDDEN_TOOL",
                    "only facts.summary allowed",
                ));
            }
            if request_id.is_empty() || request_id.len() > 128 {
                return Err(UiFailure::new(
                    "protocol.action",
                    "E_INVALID_FIELD",
                    "requestId invalid",
                ));
            }
            if !args.is_empty() {
                return Err(UiFailure::new(
                    "protocol.action",
                    "E_INVALID_FIELD",
                    "facts.summary args must be empty object",
                ));
            }
            Ok(())
        }
        Action::Close {} => Ok(()),
    }
}
