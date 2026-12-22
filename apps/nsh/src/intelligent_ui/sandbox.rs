//! Single-live minimal QuickJS VM sandbox and Rust-side tree validation / patch engine.
//! Field order strictly ensures `Persistent` handles drop BEFORE `Context` and `Runtime`.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use rquickjs::{Context, Function, Object, Persistent, Runtime, context::intrinsic};
use serde_json::{Map, Value, json};

use super::compiler::{
    Bundle, CompileStep, DeclaredBound, DeclaredInput, DeclaredOptions, StreamingCompiler,
};
use super::lexer::line_col;
use super::protocol::{
    Action, EventName, FailureCode, Frame, FramePayload, HookSig, MAX_CHECKPOINT_BYTES,
    MAX_SERIALIZED_TREE_BYTES, PROTOCOL_VERSION, PatchOp, ScalarValue, SpanMap, StepBody,
    UiFailure, UiNode, apply_and_validate_frame, has_visible_content, is_input_primitive,
    validate_action, validate_frame, validate_slider_alignment, validate_tree,
};

pub const MAX_INTERNAL_META_BYTES: usize = 192 * 1024;
pub const VM_MEMORY_LIMIT: usize = 32 * 1024 * 1024;
pub const VM_MAX_STACK_SIZE: usize = 256 * 1024;
pub const VM_STEP_BUDGET: Duration = Duration::from_millis(250);
pub const VM_INTERRUPT_POLL_LIMIT: usize = 10_000;

#[cfg(test)]
static LIVE_VM_COUNT: AtomicUsize = AtomicUsize::new(0);
#[cfg(test)]
static PEAK_VM_COUNT: AtomicUsize = AtomicUsize::new(0);

#[cfg(test)]
pub fn vm_metrics() -> (usize, usize) {
    (
        LIVE_VM_COUNT.load(Ordering::SeqCst),
        PEAK_VM_COUNT.load(Ordering::SeqCst),
    )
}

#[cfg(test)]
pub fn reset_peak_vm_metric() {
    let cur = LIVE_VM_COUNT.load(Ordering::SeqCst);
    PEAK_VM_COUNT.store(cur, Ordering::SeqCst);
}

struct VmLifetimeToken;

impl VmLifetimeToken {
    fn acquire() -> Self {
        #[cfg(test)]
        {
            let now = LIVE_VM_COUNT.fetch_add(1, Ordering::SeqCst) + 1;
            let mut peak = PEAK_VM_COUNT.load(Ordering::SeqCst);
            while now > peak {
                match PEAK_VM_COUNT.compare_exchange_weak(
                    peak,
                    now,
                    Ordering::SeqCst,
                    Ordering::SeqCst,
                ) {
                    Ok(_) => break,
                    Err(actual) => peak = actual,
                }
            }
        }
        Self
    }
}

impl Drop for VmLifetimeToken {
    fn drop(&mut self) {
        #[cfg(test)]
        {
            LIVE_VM_COUNT.fetch_sub(1, Ordering::SeqCst);
        }
    }
}

#[derive(Clone)]
struct InterruptGuard {
    cancelled: Arc<AtomicBool>,
    deadline_ns: Arc<AtomicU64>,
    epoch_start: Instant,
    polls: Arc<AtomicUsize>,
    reason: Arc<std::sync::Mutex<Option<&'static str>>>,
}

impl InterruptGuard {
    fn new(cancelled: Arc<AtomicBool>) -> Self {
        let epoch_start = Instant::now();
        Self {
            cancelled,
            deadline_ns: Arc::new(AtomicU64::new(VM_STEP_BUDGET.as_nanos() as u64)),
            epoch_start,
            polls: Arc::new(AtomicUsize::new(0)),
            reason: Arc::new(std::sync::Mutex::new(None)),
        }
    }

    fn arm_step(&self, deadline: Instant) {
        self.polls.store(0, Ordering::Relaxed);
        let ns = deadline
            .saturating_duration_since(self.epoch_start)
            .as_nanos() as u64;
        self.deadline_ns.store(ns, Ordering::Relaxed);
        if let Ok(mut r) = self.reason.lock() {
            *r = None;
        }
    }

    fn record_first(&self, code: &'static str) {
        if let Ok(mut r) = self.reason.lock()
            && r.is_none()
        {
            *r = Some(code);
        }
    }

    fn check_budget(&self, stage: &str) -> Result<(), UiFailure> {
        if self.cancelled.load(Ordering::Relaxed) {
            self.record_first("E_CANCELLED");
            return Err(UiFailure::new(stage, "E_CANCELLED", "session cancelled"));
        }
        if self.epoch_start.elapsed().as_nanos() as u64 > self.deadline_ns.load(Ordering::Relaxed) {
            self.record_first("E_TIMEOUT");
            return Err(UiFailure::new(
                stage,
                "E_TIMEOUT",
                "execution deadline (250ms) exceeded",
            ));
        }
        if self.polls.load(Ordering::Relaxed) >= VM_INTERRUPT_POLL_LIMIT {
            self.record_first("E_POLL_LIMIT");
            return Err(UiFailure::new(
                stage,
                "E_POLL_LIMIT",
                "interrupt poll budget exceeded",
            ));
        }
        Ok(())
    }

    fn trip_reason(&self) -> Option<&'static str> {
        self.reason.lock().ok().and_then(|g| *g)
    }
}

fn is_fatal_code(err: &UiFailure) -> bool {
    matches!(
        &err.code,
        FailureCode::Text(c)
            if matches!(
                c.as_str(),
                "E_TIMEOUT" | "E_POLL_LIMIT" | "E_OUT_OF_MEMORY" | "E_CANCELLED" | "E_INTERNAL"
            )
    )
}

fn build_tmp_ui_node(raw: &Value, next: &mut u64) -> Result<UiNode, UiFailure> {
    let obj = raw
        .as_object()
        .ok_or_else(|| UiFailure::new("ui.reconciler", "E_INVALID_TREE", "node must be object"))?;
    let node_type = obj
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| UiFailure::new("ui.reconciler", "E_INVALID_TREE", "missing node type"))?
        .to_owned();
    let key = obj
        .get("key")
        .and_then(Value::as_str)
        .ok_or_else(|| UiFailure::new("ui.reconciler", "E_INVALID_TREE", "missing node key"))?
        .to_owned();
    let id = format!("t{}", *next);
    *next += 1;
    let props = obj
        .get("props")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut events = Map::new();
    if let Some(raw_ev) = obj.get("events").and_then(Value::as_object) {
        for (ek, ev) in raw_ev {
            if ev.as_bool() == Some(true) {
                events.insert(ek.clone(), Value::String(format!("tok_{id}_{ek}")));
            }
        }
    }
    let mut children = Vec::new();
    if let Some(raw_ch) = obj.get("children").and_then(Value::as_array) {
        for ch in raw_ch {
            children.push(build_tmp_ui_node(ch, next)?);
        }
    }
    Ok(UiNode {
        id,
        node_type,
        key,
        props,
        events,
        children,
    })
}

#[derive(Debug, Clone, PartialEq)]
struct DeclFingerprint {
    call_site_chain: Vec<u32>,
    decl_site_id: u32,
    comp_call_chain_sig: u64,
    parent_expr_sig: u64,
    parent_deps_sig: u64,
    parent_deps_truncated: bool,
    key_expr_sig: Option<u64>,
    min_decl: DeclaredBound,
    max_decl: DeclaredBound,
    step_decl: DeclaredBound,
    options_decl: DeclaredOptions,
    guard_sig: u64,
    deps_sig: u64,
    dep_slots: Vec<super::compiler::DepSlotRef>,
    deps_truncated: bool,
}

impl DeclFingerprint {
    fn from_decl(d: &DeclaredInput) -> Self {
        Self {
            call_site_chain: d.call_site_chain.clone(),
            decl_site_id: d.site_id,
            comp_call_chain_sig: d.comp_call_chain_sig,
            parent_expr_sig: d.parent_expr_sig,
            parent_deps_sig: d.parent_deps_sig,
            parent_deps_truncated: d.parent_deps_truncated,
            key_expr_sig: d.key_expr_sig,
            min_decl: d.min.clone(),
            max_decl: d.max.clone(),
            step_decl: d.step.clone(),
            options_decl: d.options.clone(),
            guard_sig: d.guard_sig,
            deps_sig: d.deps_sig,
            dep_slots: d.dep_slots.clone(),
            deps_truncated: d.deps_truncated,
        }
    }

    fn matches_exact(&self, d: &DeclaredInput) -> bool {
        !self.deps_truncated
            && !d.deps_truncated
            && !self.parent_deps_truncated
            && !d.parent_deps_truncated
            && self.comp_call_chain_sig == d.comp_call_chain_sig
            && self.parent_expr_sig == d.parent_expr_sig
            && self.parent_deps_sig == d.parent_deps_sig
            && self.key_expr_sig == d.key_expr_sig
            && self.min_decl == d.min
            && self.max_decl == d.max
            && self.step_decl == d.step
            && self.options_decl == d.options
            && self.guard_sig == d.guard_sig
            && self.deps_sig == d.deps_sig
    }
}

#[derive(Debug, Clone, PartialEq)]
struct InputWitness {
    site_id: u32,
    node_type: String,
    key: String,
    parent_path: String,
    comp_ancestor_paths: Vec<String>,
    raw_domain: Option<Value>,
    min: Option<f64>,
    max: Option<f64>,
    step: Option<f64>,
    options: Option<Vec<String>>,
    guards: Vec<Value>,
    domain_incomplete: bool,
    probes_incomplete: bool,
}

#[derive(Debug, Clone, PartialEq)]
struct CompWitness {
    site_id: u32,
    comp_path: String,
    parent_path: String,
    comp_ancestor_paths: Vec<String>,
    guards: Vec<Value>,
    probes_incomplete: bool,
}

fn opt_f64_bits_eq(a: Option<f64>, b: Option<f64>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(x), Some(y)) => x.to_bits() == y.to_bits(),
        _ => false,
    }
}

fn is_incomplete_witness_val(v: &Value) -> bool {
    v.as_object()
        .and_then(|o| o.get("t"))
        .and_then(Value::as_str)
        == Some("incomplete")
}

fn parse_witness_num(v: Option<&Value>) -> (Option<f64>, bool) {
    match v {
        None => (None, false),
        Some(Value::Number(n)) => match n.as_f64() {
            Some(f) if f.is_finite() => (Some(f), false),
            _ => (None, true),
        },
        Some(Value::Object(o)) => match o.get("t").and_then(Value::as_str) {
            Some("undef") => (None, false),
            _ => (None, true),
        },
        Some(_) => (None, true),
    }
}

fn parse_input_witnesses(raw: Option<&Value>) -> Vec<InputWitness> {
    let Some(arr) = raw.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(node_type) = obj.get("type").and_then(Value::as_str).map(str::to_owned) else {
            continue;
        };
        let Some(key) = obj.get("key").and_then(Value::as_str).map(str::to_owned) else {
            continue;
        };
        let parent_path = obj
            .get("parentPath")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let comp_ancestor_paths: Vec<String> = obj
            .get("compAncestorPaths")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        let site_id = obj.get("siteId").and_then(Value::as_u64).unwrap_or(0) as u32;
        let guards = obj
            .get("guards")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut min = None;
        let mut max = None;
        let mut step = None;
        let mut options = None;
        let mut domain_incomplete = false;
        if let Some(dom) = obj.get("domain").and_then(Value::as_object) {
            if dom.get("incomplete").and_then(Value::as_bool) == Some(true) {
                domain_incomplete = true;
            }
            match dom.get("kind").and_then(Value::as_str) {
                Some("Slider") => {
                    let (mn, mn_inc) = parse_witness_num(dom.get("min"));
                    let (mx, mx_inc) = parse_witness_num(dom.get("max"));
                    let (st, st_inc) = parse_witness_num(dom.get("step"));
                    min = mn;
                    max = mx;
                    step = st;
                    domain_incomplete |= mn_inc || mx_inc || st_inc;
                }
                Some("Segments") => {
                    if let Some(opt_arr) = dom.get("options").and_then(Value::as_array) {
                        let mut vals = Vec::with_capacity(opt_arr.len());
                        for ov in opt_arr {
                            if let Some(s) = ov.as_str() {
                                vals.push(s.to_owned());
                            } else {
                                domain_incomplete = true;
                                break;
                            }
                        }
                        if !domain_incomplete {
                            options = Some(vals);
                        }
                    } else {
                        domain_incomplete = true;
                    }
                }
                _ => {}
            }
        }
        let probes_incomplete = obj
            .get("inc")
            .or_else(|| obj.get("probesIncomplete"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let raw_domain = obj.get("domain").filter(|v| !v.is_null()).cloned();
        out.push(InputWitness {
            site_id,
            node_type,
            key,
            parent_path,
            comp_ancestor_paths,
            raw_domain,
            min,
            max,
            step,
            options,
            guards,
            domain_incomplete,
            probes_incomplete,
        });
    }
    out
}

fn parse_comp_witnesses(raw: Option<&Value>) -> Vec<CompWitness> {
    let Some(arr) = raw.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(comp_path) = obj
            .get("compPath")
            .and_then(Value::as_str)
            .map(str::to_owned)
        else {
            continue;
        };
        let parent_path = obj
            .get("parentPath")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let comp_ancestor_paths: Vec<String> = obj
            .get("compAncestorPaths")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        let site_id = obj.get("siteId").and_then(Value::as_u64).unwrap_or(0) as u32;
        let guards = obj
            .get("guards")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let probes_incomplete = obj
            .get("inc")
            .or_else(|| obj.get("probesIncomplete"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        out.push(CompWitness {
            site_id,
            comp_path,
            parent_path,
            comp_ancestor_paths,
            guards,
            probes_incomplete,
        });
    }
    out
}

fn guards_strict_equal(expected: &[Value], actual: &[Value]) -> bool {
    if expected.len() != actual.len() {
        return false;
    }
    expected.iter().zip(actual.iter()).all(|(e, a)| {
        !is_incomplete_witness_val(e)
            && !is_incomplete_witness_val(a)
            && json_values_strict_equal(e, a)
    })
}

#[derive(Debug, Clone, PartialEq)]
struct EditedInputMeta {
    path: String,
    comp_path: String,
    comp_ancestor_paths: Vec<String>,
    parent_path: String,
    key: String,
    node_type: String,
    decl_site_id: Option<u32>,
    binding_name: Option<String>,
    slot_index: Option<u64>,
    min: Option<f64>,
    max: Option<f64>,
    step: Option<f64>,
    options: Option<Vec<String>>,
    last_value: Option<Value>,
    guards: Option<Vec<Value>>,
    probes_incomplete: bool,
    hidden_baseline: Option<InputWitness>,
    decl_fp: Option<DeclFingerprint>,
}

fn json_values_equal(expected: &Value, actual: &Value) -> bool {
    if let (Some(a), Some(b)) = (expected.as_f64(), actual.as_f64()) {
        (a - b).abs() <= 1e-9
    } else {
        expected == actual
    }
}

/// Strict JS `Object.is`-equivalent comparison for dependency state/ref slots and props.
fn json_values_strict_equal(expected: &Value, actual: &Value) -> bool {
    match (expected, actual) {
        (Value::Number(a), Value::Number(b)) => match (a.as_f64(), b.as_f64()) {
            (Some(x), Some(y)) => x.to_bits() == y.to_bits(),
            _ => a == b,
        },
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len()
                && a.iter()
                    .zip(b.iter())
                    .all(|(x, y)| json_values_strict_equal(x, y))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(k, v)| b.get(k).is_some_and(|bv| json_values_strict_equal(v, bv)))
        }
        _ => expected == actual,
    }
}

fn find_checkpoint_instance<'a>(cp: &'a Value, comp_path: &str) -> Option<&'a Value> {
    cp.as_array()?
        .iter()
        .find(|entry| entry.get("path").and_then(Value::as_str) == Some(comp_path))
}

fn checkpoint_instance_all_slots_equal(prev_cp: &Value, next_cp: &Value, comp_path: &str) -> bool {
    let (prev_inst, next_inst) = match (
        find_checkpoint_instance(prev_cp, comp_path),
        find_checkpoint_instance(next_cp, comp_path),
    ) {
        (None, None) => return true, // stateless component instance (zero hooks in both versions)
        (Some(p), Some(n)) => (p, n),
        _ => return false,
    };
    for (arr_key, val_key) in [("states", "value"), ("refs", "current")] {
        let prev_arr = prev_inst.get(arr_key).and_then(Value::as_array);
        let next_arr = next_inst.get(arr_key).and_then(Value::as_array);
        match (prev_arr, next_arr) {
            (Some(pa), Some(na)) => {
                if pa.len() != na.len() {
                    return false;
                }
                for pe in pa {
                    let idx = pe.get("index").and_then(Value::as_u64);
                    let binding = pe.get("binding").and_then(Value::as_str);
                    let pv = pe.get(val_key);
                    let matching = na.iter().find(|ne| {
                        ne.get("index").and_then(Value::as_u64) == idx
                            && ne.get("binding").and_then(Value::as_str) == binding
                    });
                    match (pv, matching.and_then(|ne| ne.get(val_key))) {
                        (Some(p), Some(n)) if json_values_strict_equal(p, n) => {}
                        _ => return false,
                    }
                }
            }
            (None, None) => {}
            _ => return false,
        }
    }
    true
}

fn find_checkpoint_slot_any(
    cp: &Value,
    comp_path: &str,
    slot_index: u64,
    binding_name: &str,
    is_ref: bool,
) -> Option<Value> {
    let list = cp.as_array()?;
    let inst = list
        .iter()
        .find(|entry| entry.get("path").and_then(Value::as_str) == Some(comp_path))?;
    let (arr_key, val_key) = if is_ref {
        ("refs", "current")
    } else {
        ("states", "value")
    };
    let entries = inst.get(arr_key)?.as_array()?;
    for entry in entries {
        if entry.get("index").and_then(Value::as_u64) == Some(slot_index)
            && entry.get("binding").and_then(Value::as_str) == Some(binding_name)
        {
            return entry.get(val_key).cloned();
        }
    }
    None
}

fn parent_path_of(path: &str, node_type: &str, key: &str) -> String {
    let suffix = format!("\0{node_type}\0{key}");
    if let Some(prefix) = path.strip_suffix(&suffix) {
        prefix.to_owned()
    } else {
        String::new()
    }
}

fn find_checkpoint_slot(
    cp: &Value,
    comp_path: &str,
    slot_index: Option<u64>,
    binding_name: Option<&str>,
) -> Option<(u64, String, Value)> {
    let bname = binding_name?;
    let list = cp.as_array()?;
    let inst = list
        .iter()
        .find(|entry| entry.get("path").and_then(Value::as_str) == Some(comp_path))?;
    let states = inst.get("states")?.as_array()?;
    for st in states {
        let idx = st.get("index").and_then(Value::as_u64)?;
        let binding = st.get("binding").and_then(Value::as_str)?;
        if binding == bname && slot_index.is_none_or(|wanted| wanted == idx) {
            return Some((idx, binding.to_owned(), st.get("value")?.clone()));
        }
    }
    None
}

impl EditedInputMeta {
    fn current_value_from_node(node: &UiNode) -> Option<Value> {
        match node.node_type.as_str() {
            "Switch" => node.props.get("checked").cloned(),
            "Slider" | "Segments" => node.props.get("value").cloned(),
            _ => None,
        }
    }

    fn from_node(
        node: &UiNode,
        path: &str,
        comp_path: &str,
        binding_name: Option<String>,
        slot_index: Option<u64>,
    ) -> Self {
        let (min, max, step) = if node.node_type == "Slider" {
            (
                node.props.get("min").and_then(Value::as_f64),
                node.props.get("max").and_then(Value::as_f64),
                node.props.get("step").and_then(Value::as_f64),
            )
        } else {
            (None, None, None)
        };
        let options = if node.node_type == "Segments" {
            node.props
                .get("options")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|o| o.get("value").and_then(Value::as_str).map(str::to_owned))
                        .collect()
                })
        } else {
            None
        };
        Self {
            path: path.to_owned(),
            comp_path: comp_path.to_owned(),
            comp_ancestor_paths: vec![comp_path.to_owned()],
            parent_path: parent_path_of(path, &node.node_type, &node.key),
            key: node.key.clone(),
            node_type: node.node_type.clone(),
            decl_site_id: None,
            binding_name,
            slot_index,
            min,
            max,
            step,
            options,
            last_value: Self::current_value_from_node(node),
            guards: None,
            probes_incomplete: false,
            hidden_baseline: None,
            decl_fp: None,
        }
    }

    fn is_compatible(&self, candidate: &Self) -> bool {
        self.path == candidate.path
            && self.comp_path == candidate.comp_path
            && self.parent_path == candidate.parent_path
            && self.key == candidate.key
            && self.node_type == candidate.node_type
            && self.binding_name == candidate.binding_name
            && self.slot_index == candidate.slot_index
            && self.min == candidate.min
            && self.max == candidate.max
            && self.step == candidate.step
            && self.options == candidate.options
    }

    fn matches_value(&self, candidate: &Self) -> bool {
        match (&self.last_value, &candidate.last_value) {
            (Some(expected), Some(actual)) => json_values_equal(expected, actual),
            (None, _) => true,
            (Some(_), None) => false,
        }
    }

    fn matches_declared(&self, decl: &DeclaredInput) -> bool {
        if self.node_type != decl.node_type {
            return false;
        }
        let comp_ok = decl.comp_path.as_deref() == Some(self.comp_path.as_str())
            || (decl.comp_path.is_none()
                && self.decl_fp.as_ref().is_some_and(|fp| {
                    fp.comp_call_chain_sig == decl.comp_call_chain_sig
                        && fp.parent_deps_sig == decl.parent_deps_sig
                }));
        if !comp_ok {
            return false;
        }
        let parent_ok = decl.parent_path.as_deref() == Some(self.parent_path.as_str())
            || (decl.parent_path.is_none()
                && self.decl_fp.as_ref().is_some_and(|fp| {
                    fp.parent_expr_sig == decl.parent_expr_sig
                        && fp.parent_deps_sig == decl.parent_deps_sig
                }));
        if !parent_ok {
            return false;
        }
        let key_ok = decl.key.as_deref() == Some(self.key.as_str())
            || (decl.key.is_none()
                && self.decl_fp.as_ref().is_some_and(|fp| {
                    fp.key_expr_sig.is_some() && fp.key_expr_sig == decl.key_expr_sig
                }));
        if !key_ok {
            return false;
        }
        if self.binding_name.as_deref() != decl.state_binding.as_deref() {
            return false;
        }
        // P0-2 & P1-1 (Round 6/7/8): If the canonical declaration fingerprint (component call
        // chain, ancestor expr chain & deps, key expr, domain exprs, enclosing guard condition,
        // and full transitive deps) is COMPLETELY UNCHANGED, accept immediately.
        if let Some(fp) = &self.decl_fp {
            if fp.matches_exact(decl) {
                return true;
            }
            // P0-2 (Round 7/8): While a control is hidden, ANY change to its enclosing visibility
            // condition, unresolved dynamic parent/component call chain, or their dependencies
            // fails closed unless proven identical above.
            if fp.guard_sig != decl.guard_sig {
                return false;
            }
            if decl.comp_path.is_none()
                && (fp.comp_call_chain_sig != decl.comp_call_chain_sig
                    || fp.parent_deps_sig != decl.parent_deps_sig
                    || fp.parent_deps_truncated
                    || decl.parent_deps_truncated)
            {
                return false;
            }
            if decl.parent_path.is_none()
                && (fp.parent_expr_sig != decl.parent_expr_sig
                    || fp.parent_deps_sig != decl.parent_deps_sig
                    || fp.parent_deps_truncated
                    || decl.parent_deps_truncated)
            {
                return false;
            }
        }
        // If `key` was unresolved dynamically, only an exact fingerprint match above may preserve it.
        if decl.key.as_deref() != Some(self.key.as_str()) {
            return false;
        }
        // Otherwise something non-guard in the declaration changed: prove strict IEEE-754 literal equivalence.
        if self.node_type == "Slider" {
            let bound_eq = |expected: Option<f64>, actual: &DeclaredBound| match (expected, actual)
            {
                (Some(e), DeclaredBound::Literal(a)) => e == *a,
                (None, DeclaredBound::Missing) => true,
                _ => false,
            };
            if !bound_eq(self.min, &decl.min)
                || !bound_eq(self.max, &decl.max)
                || !bound_eq(self.step, &decl.step)
            {
                return false;
            }
        }
        if self.node_type == "Segments" {
            match (&self.options, &decl.options) {
                (Some(e), DeclaredOptions::Literal(a)) if e == a => {}
                _ => return false,
            }
        }
        true
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TxKind {
    Source,
    Event,
    Result,
}

struct PendingTx {
    kind: TxKind,
    rev: u64,
    through_event: u64,
    attempt: u8,
    is_final: bool,
    tree: UiNode,
    path_to_id: HashMap<String, String>,
    id_to_path: HashMap<String, String>,
    input_meta_by_key: HashMap<String, EditedInputMeta>,
    declared_inputs: Vec<DeclaredInput>,
    actions: Vec<Action>,
    edited_meta: Vec<(String, EditedInputMeta)>,
    hooks: Vec<HookSig>,
    checkpoint: String,
    witnesses: Vec<InputWitness>,
    comp_witnesses: Vec<CompWitness>,
    visited_paths: HashSet<String>,
    spans: Vec<SpanMap>,
    source: String,
    source_end: u32,
}

/// Strictly single-threaded QuickJS sandbox owned exclusively by `looi-iui`.
/// Drop order: `engine` (Persistent) -> `context` -> `runtime` -> `_lifetime`.
pub struct IntelligentUiSandbox {
    engine: Option<Persistent<Object<'static>>>,
    context: Context,
    #[allow(dead_code)]
    runtime: Runtime,
    guard: InterruptGuard,
    _lifetime: VmLifetimeToken,

    pub sid: String,
    pub epoch: String,
    #[allow(dead_code)]
    pub allow: Vec<String>,
    pub compiler: StreamingCompiler,

    // Committed state (only updated atomically inside `handle_accept`).
    next_id: u64,
    path_to_id: HashMap<String, String>,
    id_to_path: HashMap<String, String>,
    input_meta_by_key: HashMap<String, EditedInputMeta>,
    committed_rev: u64,
    committed_through_event: u64,
    committed_attempt: u8,
    committed_final: bool,
    committed_tree: Option<UiNode>,
    committed_hooks: Vec<HookSig>,
    committed_checkpoint: Option<String>,
    committed_witnesses: Vec<InputWitness>,
    committed_comp_witnesses: Vec<CompWitness>,
    committed_visited_paths: HashSet<String>,
    committed_spans: Vec<SpanMap>,
    committed_source: String,
    committed_declared_inputs: Vec<DeclaredInput>,
    edited_inputs: HashMap<String, EditedInputMeta>,

    // Compile/event/tool lifecycle guards.
    compile_attempt: u8,
    source_eof_seen: bool,
    source_sealed: bool,
    events_sealed: bool,
    last_consumed_event_seq: u64,
    pending_tool_attempt: Option<u8>,
    pending: Option<PendingTx>,
    poisoned: bool,
}

impl IntelligentUiSandbox {
    pub fn new(
        sid: String,
        epoch: String,
        allow: Vec<String>,
        cancelled: Arc<AtomicBool>,
    ) -> Result<Self, UiFailure> {
        let lifetime = VmLifetimeToken::acquire();
        let runtime = Runtime::new()
            .map_err(|e| UiFailure::new("ui.sandbox.init", "E_RUNTIME_INIT", e.to_string()))?;
        runtime.set_memory_limit(VM_MEMORY_LIMIT);
        runtime.set_max_stack_size(VM_MAX_STACK_SIZE);

        let guard = InterruptGuard::new(cancelled);
        let deadline = Instant::now() + VM_STEP_BUDGET;
        guard.arm_step(deadline);

        let g_cancel = guard.cancelled.clone();
        let g_deadline = guard.deadline_ns.clone();
        let g_start = guard.epoch_start;
        let g_polls = guard.polls.clone();
        let g_reason = guard.reason.clone();
        runtime.set_interrupt_handler(Some(Box::new(move || {
            // Strict precedence: cancelled -> actual deadline -> poll limit (10,000th poll trips).
            let reason = if g_cancel.load(Ordering::Relaxed) {
                Some("E_CANCELLED")
            } else if g_start.elapsed().as_nanos() as u64 > g_deadline.load(Ordering::Relaxed) {
                Some("E_TIMEOUT")
            } else if g_polls.fetch_add(1, Ordering::Relaxed) + 1 >= VM_INTERRUPT_POLL_LIMIT {
                Some("E_POLL_LIMIT")
            } else {
                None
            };
            if let Some(code) = reason {
                if let Ok(mut slot) = g_reason.lock()
                    && slot.is_none()
                {
                    *slot = Some(code);
                }
                true
            } else {
                false
            }
        })));

        // Minimal intrinsics only: Eval (host-side compile), Json, MapSet.
        let context = Context::builder()
            .with::<intrinsic::Eval>()
            .with::<intrinsic::Json>()
            .with::<intrinsic::MapSet>()
            .build(&runtime)
            .map_err(|e| UiFailure::new("ui.sandbox.init", "E_CONTEXT_INIT", e.to_string()))?;

        let config_json = json!({ "allow": allow }).to_string();
        let engine_persistent =
            context.with(|ctx| -> Result<Persistent<Object<'static>>, UiFailure> {
                let factory: Function = ctx
                    .eval(include_str!("reconciler.js"))
                    .map_err(|e| map_js_error(&ctx, &guard, "ui.sandbox.bootstrap", e, "", &[]))?;
                let validate_fn = Function::new(ctx.clone(), |tree_json: String| -> String {
                    let raw: Value = match serde_json::from_str(&tree_json) {
                        Ok(v) => v,
                        Err(e) => {
                            return serde_json::to_string(&UiFailure::new(
                                "ui.reconciler",
                                "E_INVALID_JSON",
                                e.to_string(),
                            ))
                            .unwrap_or_default();
                        }
                    };
                    let mut next = 1u64;
                    let tmp_tree = match build_tmp_ui_node(&raw, &mut next) {
                        Ok(t) => t,
                        Err(err) => return serde_json::to_string(&err).unwrap_or_default(),
                    };
                    match validate_tree(&tmp_tree) {
                        Ok(()) => String::new(),
                        Err(err) => serde_json::to_string(&err).unwrap_or_default(),
                    }
                })
                .map_err(|e| UiFailure::new("ui.sandbox.bootstrap", "E_INTERNAL", e.to_string()))?;
                let engine: Object = factory
                    .call((config_json, validate_fn))
                    .map_err(|e| map_js_error(&ctx, &guard, "ui.sandbox.bootstrap", e, "", &[]))?;

                // Host-side assertion: verify ctx.eval still works and all constructors are gone.
                let probe: i32 = ctx
                    .eval("1 + 2")
                    .map_err(|e| map_js_error(&ctx, &guard, "ui.sandbox.assert", e, "", &[]))?;
                if probe != 3 {
                    return Err(UiFailure::new(
                        "ui.sandbox.assert",
                        "E_LOCKDOWN_ASSERT",
                        "host eval probe returned unexpected result",
                    ));
                }
                let lockdown_ok: bool = ctx
                    .eval(
                        "typeof eval === 'undefined' && typeof Function === 'undefined' && typeof (()=>{}).constructor === 'undefined' && typeof (function*(){}).constructor === 'undefined' && typeof Promise === 'undefined' && typeof console === 'undefined' && typeof __looi_native_sync === 'undefined'",
                    )
                    .map_err(|e| map_js_error(&ctx, &guard, "ui.sandbox.assert", e, "", &[]))?;
                if !lockdown_ok {
                    return Err(UiFailure::new(
                        "ui.sandbox.assert",
                        "E_LOCKDOWN_ASSERT",
                        "sandbox global lockdown assertion failed",
                    ));
                }
                Ok(Persistent::save(&ctx, engine))
            })?;

        Ok(Self {
            engine: Some(engine_persistent),
            context,
            runtime,
            guard,
            _lifetime: lifetime,
            sid,
            epoch,
            allow,
            compiler: StreamingCompiler::new(),
            next_id: 1,
            path_to_id: HashMap::new(),
            id_to_path: HashMap::new(),
            input_meta_by_key: HashMap::new(),
            committed_rev: 0,
            committed_through_event: 0,
            committed_attempt: 0,
            committed_final: false,
            committed_tree: None,
            committed_hooks: Vec::new(),
            committed_checkpoint: None,
            committed_witnesses: Vec::new(),
            committed_comp_witnesses: Vec::new(),
            committed_visited_paths: HashSet::new(),
            committed_spans: Vec::new(),
            committed_source: String::new(),
            committed_declared_inputs: Vec::new(),
            edited_inputs: HashMap::new(),
            compile_attempt: 0,
            source_eof_seen: false,
            source_sealed: false,
            events_sealed: false,
            last_consumed_event_seq: 0,
            pending_tool_attempt: None,
            pending: None,
            poisoned: false,
        })
    }

    pub fn is_poisoned(&self) -> bool {
        self.poisoned
    }

    fn alloc_id(
        &mut self,
        path: &str,
        map: &mut HashMap<String, String>,
        rev: &mut HashMap<String, String>,
    ) -> String {
        if let Some(existing) = map.get(path) {
            return existing.clone();
        }
        let id = format!("n{}", self.next_id);
        self.next_id += 1;
        map.insert(path.to_owned(), id.clone());
        rev.insert(id.clone(), path.to_owned());
        id
    }

    #[cfg(test)]
    pub fn handle_step(&mut self, body: StepBody) -> Result<Value, UiFailure> {
        self.handle_step_with_deadline(body, Instant::now() + VM_STEP_BUDGET)
    }

    pub fn handle_step_with_deadline(
        &mut self,
        body: StepBody,
        deadline: Instant,
    ) -> Result<Value, UiFailure> {
        if self.poisoned {
            return Err(UiFailure::new(
                "ui.sandbox",
                "E_SANDBOX_TERMINATED",
                "sandbox terminated after fatal budget or memory error",
            ));
        }
        self.guard.arm_step(deadline);

        let result = match body {
            StepBody::Source {
                attempt,
                offset,
                chunk,
                eof,
            } => self.handle_source(attempt, offset, &chunk, eof, deadline),
            StepBody::Event {
                rev,
                event_seq,
                id,
                binding,
                name,
                value,
            } => self.handle_event(rev, event_seq, &id, &binding, name, value),
            StepBody::Result {
                request_id,
                value,
                error,
            } => self.handle_result(&request_id, value.map(|v| v.count), error),
            StepBody::Accept { rev } => self.handle_accept(rev),
            StepBody::Reject { rev } => self.handle_reject(rev),
            StepBody::Snapshot {} => self.handle_snapshot(),
        };

        if let Err(ref err) = result {
            self.check_poison(err);
            return result;
        }
        if let Err(budget_err) = self.guard.check_budget("ui.sandbox.publish") {
            self.poisoned = true;
            return Err(budget_err);
        }
        result
    }

    fn handle_snapshot(&self) -> Result<Value, UiFailure> {
        Ok(match &self.committed_tree {
            Some(tree) => json!({
                "frame": {
                    "v": PROTOCOL_VERSION,
                    "sid": self.sid,
                    "epoch": self.epoch,
                    "rev": self.committed_rev,
                    "baseRev": 0,
                    "throughEvent": self.committed_through_event,
                    "attempt": self.committed_attempt,
                    "final": self.committed_final,
                    "kind": "tree",
                    "root": tree,
                }
            }),
            None => json!({ "frame": null }),
        })
    }

    fn check_poison(&mut self, err: &UiFailure) {
        if is_fatal_code(err) {
            self.poisoned = true;
        }
    }

    fn handle_source(
        &mut self,
        attempt: u8,
        offset: u32,
        chunk: &str,
        eof: bool,
        deadline: Instant,
    ) -> Result<Value, UiFailure> {
        if self.pending.is_some() {
            return Err(UiFailure::new(
                "ui.tx",
                "E_TX_PENDING",
                "pending transaction must be accepted or rejected before source step",
            ));
        }
        self.guard.check_budget("ui.sandbox")?;

        // P0-A: attempt may only advance 0 -> 1, never roll back 1 -> 0.
        // Once an attempt's strict EOF has been accepted/sealed, disallow further appends on it.
        if attempt < self.compile_attempt {
            return Err(UiFailure::new(
                "ui.compiler",
                "E_INVALID_ATTEMPT",
                format!(
                    "attempt cannot regress from {} to {attempt}",
                    self.compile_attempt
                ),
            ));
        }
        if attempt == self.compile_attempt && self.source_sealed {
            return Err(UiFailure::new(
                "ui.compiler",
                "E_INVALID_ATTEMPT",
                format!("source stream for attempt {attempt} is already sealed"),
            ));
        }
        if attempt != self.compile_attempt {
            if offset != 0 {
                return Err(UiFailure::new(
                    "ui.compiler",
                    "E_OFFSET_MISMATCH",
                    "new attempt must start at offset 0",
                ));
            }
            self.compile_attempt = attempt;
            self.source_eof_seen = false;
            self.source_sealed = false;
            self.events_sealed = true; // Freeze old tree events until repair strictly succeeds.
            self.pending_tool_attempt = None; // Revoke stale in-flight tool requests from older attempt.
            self.compiler.reset();
        }

        // P0-A & P1-9: Repair mode (attempt > 0) ALWAYS buffers source chunks until `eof=true`,
        // even when there is no committed LKG tree yet, so non-interactive provisional repair controls
        // are never published to the host.
        let is_repair_buffering = attempt > 0
            && (self.committed_tree.is_none() || attempt > self.committed_attempt)
            && !eof;
        if is_repair_buffering {
            let expected = self.compiler.consumed_to();
            if offset != expected {
                return Err(UiFailure::new(
                    "ui.compiler",
                    "E_OFFSET_MISMATCH",
                    format!("expected offset {expected}, got {offset}"),
                ));
            }
            match self.compiler.push_with_budget(
                offset,
                chunk,
                false,
                Some(deadline),
                Some(self.guard.cancelled.clone()),
            ) {
                Ok(_) => {
                    return Ok(json!({ "consumedTo": self.compiler.consumed_to() }));
                }
                Err(err) => {
                    if is_fatal_code(&err) {
                        self.poisoned = true;
                        return Err(err);
                    }
                    // Even if chunk contains forbidden syntax, keep buffering until strict EOF
                    // or report fatal immediately.
                    return Err(err);
                }
            }
        }

        let step = match self.compiler.push_with_budget(
            offset,
            chunk,
            eof,
            Some(deadline),
            Some(self.guard.cancelled.clone()),
        ) {
            Ok(s) => s,
            Err(err) => {
                if eof {
                    self.source_eof_seen = true;
                    self.source_sealed = true;
                    self.events_sealed = true;
                }
                if is_fatal_code(&err) {
                    self.poisoned = true;
                }
                return Err(err);
            }
        };
        if eof {
            self.source_eof_seen = true;
        }
        let fallback_consumed = self.compiler.consumed_to();
        match step {
            CompileStep::NeedMore | CompileStep::Unchanged => Ok(json!({
                "consumedTo": fallback_consumed,
            })),
            CompileStep::Candidate(bundle) => {
                let consumed_to = bundle.source_end;
                self.guard.check_budget("ui.sandbox.eval")?;
                // P0-1: Non-EOF candidates are strictly provisional.
                let is_final = eof && !bundle.provisional;
                match self.execute_bundle(&bundle, is_final) {
                    Ok(true) => {}
                    Ok(false) => {
                        // P1-H (hideEmpty): Provisional candidate had no visible leaf; wait for more source.
                        return Ok(json!({ "consumedTo": consumed_to }));
                    }
                    Err(err) => {
                        if eof {
                            self.source_sealed = true;
                            self.events_sealed = true;
                        }
                        if is_fatal_code(&err) {
                            // P0-E: Never invoke JS discardDraft after fatal error.
                            self.poisoned = true;
                            return Err(err);
                        }
                        self.compiler.rollback_pending();
                        if let Err(discard_err) = self.call_engine_discard()
                            && is_fatal_code(&discard_err)
                        {
                            self.poisoned = true;
                            return Err(err);
                        }
                        return Err(err);
                    }
                }
                let pending = self.pending.as_ref().unwrap();
                let frame = self.build_frame(
                    pending.rev,
                    self.committed_rev,
                    pending.through_event,
                    pending.attempt,
                    pending.is_final,
                    &pending.tree,
                )?;
                Ok(json!({
                    "consumedTo": consumed_to,
                    "frame": frame,
                }))
            }
        }
    }

    fn execute_bundle(&mut self, bundle: &Bundle, is_final: bool) -> Result<bool, UiFailure> {
        let meta_json = json!({
            "attempt": self.compile_attempt,
            "provisional": !is_final,
        })
        .to_string();
        let src = self.compiler.source().to_owned();
        let raw_out = self.context.with(|ctx| -> Result<String, UiFailure> {
            let fn_val: Function = ctx.eval(bundle.js.as_str()).map_err(|e| {
                map_js_error(&ctx, &self.guard, "ui.sandbox.eval", e, &src, &bundle.spans)
            })?;
            let engine = self
                .engine
                .as_ref()
                .ok_or_else(|| UiFailure::new("ui.sandbox", "E_INTERNAL", "engine missing"))?
                .clone()
                .restore(&ctx)
                .map_err(|e| UiFailure::new("ui.sandbox", "E_INTERNAL", e.to_string()))?;
            let func: Function = engine
                .get("compileAndRender")
                .map_err(|e| UiFailure::new("ui.sandbox", "E_INTERNAL", e.to_string()))?;
            func.call::<_, String>((fn_val, meta_json)).map_err(|e| {
                map_js_error(&ctx, &self.guard, "ui.reconciler", e, &src, &bundle.spans)
            })
        })?;
        self.guard.check_budget("ui.reconciler")?;
        if let Ok(v) = serde_json::from_str::<Value>(&raw_out)
            && v.get("emptyProvisional").and_then(Value::as_bool) == Some(true)
        {
            return Ok(false);
        }
        self.stage_candidate_output(
            TxKind::Source,
            &raw_out,
            &bundle.hooks,
            &bundle.spans,
            &bundle.declared_inputs,
            &[],
            &src,
            bundle.source_end,
            is_final,
            self.compile_attempt,
            self.committed_through_event,
            None,
        )?;
        Ok(true)
    }

    fn handle_event(
        &mut self,
        rev: u64,
        event_seq: u64,
        id: &str,
        binding: &str,
        name: EventName,
        value: Option<ScalarValue>,
    ) -> Result<Value, UiFailure> {
        if self.pending.is_some() {
            return Err(UiFailure::new(
                "ui.tx",
                "E_TX_PENDING",
                "pending transaction must be accepted or rejected before event",
            ));
        }
        if self.events_sealed {
            return Err(UiFailure::new(
                "ui.event",
                "E_EVENTS_SEALED",
                "events are sealed after final failure or during repair",
            ));
        }
        if rev != self.committed_rev {
            return Err(UiFailure::new(
                "ui.event",
                "E_STALE_REV",
                format!("event rev {rev} != committed rev {}", self.committed_rev),
            ));
        }
        if event_seq <= self.last_consumed_event_seq {
            return Err(UiFailure::new(
                "ui.event",
                "E_STALE_EVENT",
                "eventSeq has already been consumed",
            ));
        }
        let expected_binding = format!("tok_{id}_{}", name.as_str());
        if binding != expected_binding {
            return Err(UiFailure::new(
                "ui.event",
                "E_INVALID_TOKEN",
                "event binding token mismatch",
            ));
        }
        let path = self
            .id_to_path
            .get(id)
            .cloned()
            .ok_or_else(|| UiFailure::new("ui.event", "E_UNKNOWN_NODE", "unknown node id"))?;

        // Snapshot confirmed visible input values AND full edited metadata BEFORE executing callback (P0-2, P1-J).
        let mut confirmed_submit_values = Map::new();
        let mut edited_meta_next = Vec::new();
        if let Some(tree) = &self.committed_tree {
            let node = find_node_by_id(tree, id).ok_or_else(|| {
                UiFailure::new("ui.event", "E_UNKNOWN_NODE", "node not in confirmed tree")
            })?;
            validate_event_value(node, name, value.as_ref())?;
            if is_input_primitive(&node.node_type) {
                let mut meta = self
                    .input_meta_by_key
                    .get(&path)
                    .cloned()
                    .unwrap_or_else(|| {
                        EditedInputMeta::from_node(node, &path, "App\0root", None, None)
                    });
                if let Some(v) = &value {
                    meta.last_value = Some(v.to_json_value());
                }
                edited_meta_next.push((path.clone(), meta));
            }
            collect_visible_submit_values(tree, &mut confirmed_submit_values);
        }

        // P0-D: Advance anti-replay watermark before executing callback; never roll back on reject.
        self.last_consumed_event_seq = event_seq;

        let req_json = json!({
            "rev": rev,
            "eventSeq": event_seq,
            "path": path,
            "name": name.as_str(),
            "value": value.as_ref().map(ScalarValue::to_json_value).unwrap_or(Value::Null),
        })
        .to_string();

        // P0-B: Always pair `committed_spans` with `committed_source` (same confirmed version).
        let src = self.committed_source.clone();
        let spans = self.committed_spans.clone();
        let raw_out = self.context.with(|ctx| -> Result<String, UiFailure> {
            let engine = self
                .engine
                .as_ref()
                .ok_or_else(|| UiFailure::new("ui.sandbox", "E_INTERNAL", "engine missing"))?
                .clone()
                .restore(&ctx)
                .map_err(|e| UiFailure::new("ui.sandbox", "E_INTERNAL", e.to_string()))?;
            let func: Function = engine
                .get("dispatchEvent")
                .map_err(|e| UiFailure::new("ui.sandbox", "E_INTERNAL", e.to_string()))?;
            func.call::<_, String>((req_json,))
                .map_err(|e| map_js_error(&ctx, &self.guard, "ui.event", e, &src, &spans))
        })?;
        self.guard.check_budget("ui.event")?;

        let hooks = self.committed_hooks.clone();
        let decls = self.committed_declared_inputs.clone();
        if let Err(err) = self.stage_candidate_output(
            TxKind::Event,
            &raw_out,
            &hooks,
            &spans,
            &decls,
            &edited_meta_next,
            &src,
            self.committed_source.len() as u32,
            self.committed_final,
            self.committed_attempt,
            event_seq,
            Some(&confirmed_submit_values),
        ) {
            if is_fatal_code(&err) {
                self.poisoned = true;
                return Err(err);
            }
            let _ = self.call_engine_discard();
            return Err(err);
        }
        if let Some(pending) = &mut self.pending {
            pending.edited_meta.extend(edited_meta_next);
        }
        let pending = self.pending.as_ref().unwrap();
        let frame = self.build_frame(
            pending.rev,
            self.committed_rev,
            pending.through_event,
            pending.attempt,
            pending.is_final,
            &pending.tree,
        )?;
        Ok(json!({ "frame": frame }))
    }

    fn handle_result(
        &mut self,
        request_id: &str,
        count: Option<u64>,
        error: Option<UiFailure>,
    ) -> Result<Value, UiFailure> {
        if self.pending.is_some() {
            return Err(UiFailure::new(
                "ui.tx",
                "E_TX_PENDING",
                "pending transaction must be accepted or rejected before result",
            ));
        }
        // P0-A: Reject stale tool results from a superseded attempt or while sealed/repairing.
        if self.events_sealed || self.pending_tool_attempt != Some(self.committed_attempt) {
            return Err(UiFailure::new(
                "ui.tool",
                "E_STALE_REQUEST",
                "tool request belongs to a superseded or sealed attempt",
            ));
        }
        let req_json = json!({
            "requestId": request_id,
            "attempt": self.committed_attempt,
            "hasValue": count.is_some(),
            "count": count,
            "error": error,
        })
        .to_string();
        // P0-B: Always pair `committed_spans` with `committed_source` (same confirmed version).
        let src = self.committed_source.clone();
        let spans = self.committed_spans.clone();
        let call_res = self.context.with(|ctx| -> Result<String, UiFailure> {
            let engine = self
                .engine
                .as_ref()
                .ok_or_else(|| UiFailure::new("ui.sandbox", "E_INTERNAL", "engine missing"))?
                .clone()
                .restore(&ctx)
                .map_err(|e| UiFailure::new("ui.sandbox", "E_INTERNAL", e.to_string()))?;
            let func: Function = engine
                .get("deliverResult")
                .map_err(|e| UiFailure::new("ui.sandbox", "E_INTERNAL", e.to_string()))?;
            func.call::<_, String>((req_json,))
                .map_err(|e| map_js_error(&ctx, &self.guard, "ui.tool", e, &src, &spans))
        });
        // P1-M: JS matched and cleared `committed.pendingTool` before rendering; release Rust tracker
        // even if validation/render failed (unless error was E_TX_PENDING or fatal).
        if let Err(ref err) = call_res {
            if !matches!(&err.code, FailureCode::Text(c) if c == "E_TX_PENDING" || c == "E_STALE_REQUEST")
            {
                self.pending_tool_attempt = None;
            }
            if is_fatal_code(err) {
                self.poisoned = true;
            }
            return Err(err.clone());
        }
        let raw_out = call_res?;
        self.pending_tool_attempt = None;
        self.guard.check_budget("ui.tool")?;

        let parsed: Value = serde_json::from_str(&raw_out)
            .map_err(|e| UiFailure::new("ui.tool", "E_INVALID_JSON", e.to_string()))?;
        let tool_error = parsed.get("toolError").filter(|v| !v.is_null()).cloned();

        let hooks = self.committed_hooks.clone();
        let decls = self.committed_declared_inputs.clone();
        if let Err(err) = self.stage_candidate_output(
            TxKind::Result,
            &raw_out,
            &hooks,
            &spans,
            &decls,
            &[],
            &src,
            self.committed_source.len() as u32,
            self.committed_final,
            self.committed_attempt,
            self.committed_through_event,
            None,
        ) {
            if is_fatal_code(&err) {
                self.poisoned = true;
                return Err(err);
            }
            let _ = self.call_engine_discard();
            return Err(err);
        }
        let pending = self.pending.as_ref().unwrap();
        let frame = self.build_frame(
            pending.rev,
            self.committed_rev,
            pending.through_event,
            pending.attempt,
            pending.is_final,
            &pending.tree,
        )?;
        let mut resp = json!({ "frame": frame });
        if let Some(te) = tool_error {
            resp["error"] = te;
        }
        Ok(resp)
    }

    fn handle_accept(&mut self, rev: u64) -> Result<Value, UiFailure> {
        let Some(pending) = self.pending.take() else {
            return Err(UiFailure::new(
                "ui.tx",
                "E_STALE_REV",
                "no pending transaction",
            ));
        };
        if pending.rev != rev {
            self.pending = Some(pending);
            return Err(UiFailure::new(
                "ui.tx",
                "E_STALE_REV",
                format!("accept rev {rev} != pending rev"),
            ));
        }
        self.guard.check_budget("ui.tx")?;

        let accept_out = self.context.with(|ctx| -> Result<String, UiFailure> {
            let engine = self
                .engine
                .as_ref()
                .ok_or_else(|| UiFailure::new("ui.sandbox", "E_INTERNAL", "engine missing"))?
                .clone()
                .restore(&ctx)
                .map_err(|e| UiFailure::new("ui.sandbox", "E_INTERNAL", e.to_string()))?;
            let func: Function = engine
                .get("accept")
                .map_err(|e| UiFailure::new("ui.sandbox", "E_INTERNAL", e.to_string()))?;
            func.call::<_, String>((rev as f64,))
                .map_err(|e| map_js_error(&ctx, &self.guard, "ui.tx", e, "", &[]))
        })?;
        let _ = accept_out;
        for act in &pending.actions {
            validate_action(act)?;
            if matches!(act, Action::InvokeTool { .. }) {
                self.pending_tool_attempt = Some(pending.attempt);
            }
        }

        // Swap all committed state atomically.
        self.committed_rev = pending.rev;
        self.committed_through_event = pending.through_event;
        self.last_consumed_event_seq = self.last_consumed_event_seq.max(pending.through_event);
        self.committed_attempt = pending.attempt;
        self.committed_final = pending.is_final;
        let mut live_paths = HashSet::new();
        collect_paths(&pending.tree, &pending.path_to_id, &mut live_paths);
        self.path_to_id = pending
            .path_to_id
            .into_iter()
            .filter(|(p, _)| live_paths.contains(p))
            .collect();
        self.id_to_path = pending
            .id_to_path
            .into_iter()
            .filter(|(_, p)| live_paths.contains(p))
            .collect();
        self.input_meta_by_key = pending.input_meta_by_key;
        self.committed_hooks = pending.hooks;
        let prev_checkpoint_val: Option<Value> = self
            .committed_checkpoint
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok());
        let next_checkpoint_val: Option<Value> = serde_json::from_str(&pending.checkpoint).ok();
        self.committed_checkpoint = Some(pending.checkpoint);
        self.committed_witnesses = pending.witnesses;
        self.committed_comp_witnesses = pending.comp_witnesses;
        self.committed_visited_paths = pending.visited_paths;
        if pending.kind == TxKind::Source {
            self.committed_spans = pending.spans;
            self.committed_source = pending.source;
            self.committed_declared_inputs = pending.declared_inputs;
            if pending.is_final {
                // P0-A: Only a strict EOF `source` tx for the active attempt seals the source stream
                // and unseals events.
                self.source_sealed = true;
                self.events_sealed = false;
            }
            self.compiler.mark_committed();
        }
        // P0-1 & P1-J: Record pre-event input metadata & target value even if this edit hid the node.
        let mut directly_edited_paths = HashSet::new();
        for (p, meta) in pending.edited_meta {
            directly_edited_paths.insert(p.clone());
            self.edited_inputs.insert(p, meta);
        }
        // P0-1 & P1-1: For local button/event/result updates that did NOT directly target the input,
        // only advance the baseline when the bound Hook slot value actually changed relative to the
        // previous confirmed checkpoint (never treat a plain remount / `Show` as a user value edit!).
        // Also refresh runtime guard witness baseline from the newly accepted local event state.
        if pending.kind != TxKind::Source {
            for (p, meta) in &mut self.edited_inputs {
                if !directly_edited_paths.contains(p)
                    && let (Some(prev_cp), Some(next_cp)) =
                        (prev_checkpoint_val.as_ref(), next_checkpoint_val.as_ref())
                {
                    let prev_slot = find_checkpoint_slot(
                        prev_cp,
                        &meta.comp_path,
                        meta.slot_index,
                        meta.binding_name.as_deref(),
                    );
                    let next_slot = find_checkpoint_slot(
                        next_cp,
                        &meta.comp_path,
                        meta.slot_index,
                        meta.binding_name.as_deref(),
                    );
                    if let (Some((_, _, pv)), Some((_, _, nv))) = (prev_slot, next_slot)
                        && !json_values_equal(&pv, &nv)
                    {
                        meta.last_value = Some(nv);
                    }
                }
                if let Some(vis) = self.input_meta_by_key.get(p) {
                    if vis.guards.is_some() {
                        meta.guards = vis.guards.clone();
                    }
                    meta.probes_incomplete = vis.probes_incomplete;
                    meta.hidden_baseline = None;
                } else {
                    let mut matching: Vec<&InputWitness> = self
                        .committed_witnesses
                        .iter()
                        .filter(|w| {
                            w.comp_ancestor_paths == meta.comp_ancestor_paths
                                && w.parent_path == meta.parent_path
                                && w.key == meta.key
                                && w.node_type == meta.node_type
                        })
                        .collect();
                    // P1-1 (Round 12): If the input's dynamic key or parent key changed solely
                    // because it entered the hidden branch during a local event (e.g. `same-out`
                    // `key` / `parent`), match uniquely by `(comp_ancestor_paths, decl_site_id, node_type)`
                    // to record the dual `hidden_baseline`.
                    if matching.is_empty()
                        && let Some(exp_sid) = meta.decl_site_id
                    {
                        let by_site: Vec<&InputWitness> = self
                            .committed_witnesses
                            .iter()
                            .filter(|w| {
                                w.comp_ancestor_paths == meta.comp_ancestor_paths
                                    && w.site_id == exp_sid
                                    && w.node_type == meta.node_type
                            })
                            .collect();
                        if by_site.len() == 1 {
                            matching = by_site;
                        }
                    }
                    if matching.len() == 1 {
                        let w = matching[0];
                        meta.guards = Some(w.guards.clone());
                        meta.probes_incomplete = w.probes_incomplete;
                        meta.hidden_baseline = Some(w.clone());
                    }
                }
            }
        }
        self.committed_tree = Some(pending.tree);
        let _ = pending.source_end;
        Ok(json!({ "actions": pending.actions }))
    }

    fn handle_reject(&mut self, rev: u64) -> Result<Value, UiFailure> {
        // P0-C: Missing or mismatched rev MUST return E_STALE_REV with zero side effects.
        let Some(pending_ref) = &self.pending else {
            return Err(UiFailure::new(
                "ui.tx",
                "E_STALE_REV",
                "no pending transaction to reject",
            ));
        };
        if pending_ref.rev != rev {
            return Err(UiFailure::new(
                "ui.tx",
                "E_STALE_REV",
                "reject rev does not match pending transaction",
            ));
        }
        let pending = self.pending.take().unwrap();
        // P0-C: Ordinary reject only discards the draft; NEVER overwrite committed instances
        // with a partial state/ref-only checkpoint (preserves useMemo/useEffect/deps/cleanup).
        self.context.with(|ctx| -> Result<(), UiFailure> {
            let eng = self
                .engine
                .as_ref()
                .ok_or_else(|| UiFailure::new("ui.sandbox", "E_INTERNAL", "engine missing"))?
                .clone()
                .restore(&ctx)
                .map_err(|e| UiFailure::new("ui.sandbox", "E_INTERNAL", e.to_string()))?;
            let rej: Function = eng
                .get("reject")
                .map_err(|e| UiFailure::new("ui.sandbox", "E_INTERNAL", e.to_string()))?;
            let _: String = rej
                .call((rev as f64,))
                .map_err(|e| map_js_error(&ctx, &self.guard, "ui.tx", e, "", &[]))?;
            Ok(())
        })?;
        if pending.kind == TxKind::Source {
            // P0-3: Never discard already-consumed monotonic source bytes on reject,
            // even when `committed_rev == 0`. Only clear candidate emission cache & EOF seals.
            self.compiler.rollback_pending();
            self.source_eof_seen = false;
            self.source_sealed = false;
        }
        Ok(json!({
            "rev": self.committed_rev,
            "throughEvent": self.committed_through_event,
        }))
    }

    fn call_engine_discard(&mut self) -> Result<(), UiFailure> {
        let res = self.context.with(|ctx| -> Result<(), UiFailure> {
            if let Some(eng) = &self.engine {
                let obj = eng
                    .clone()
                    .restore(&ctx)
                    .map_err(|e| UiFailure::new("ui.sandbox", "E_INTERNAL", e.to_string()))?;
                let func: Function = obj
                    .get("discardDraft")
                    .map_err(|e| UiFailure::new("ui.sandbox", "E_INTERNAL", e.to_string()))?;
                let _: String = func
                    .call(())
                    .map_err(|e| map_js_error(&ctx, &self.guard, "ui.tx", e, "", &[]))?;
            }
            Ok(())
        });
        if let Err(ref err) = res {
            self.check_poison(err);
        }
        res
    }

    #[allow(clippy::too_many_arguments)]
    fn stage_candidate_output(
        &mut self,
        kind: TxKind,
        raw_out: &str,
        hooks: &[HookSig],
        spans: &[SpanMap],
        declared_inputs: &[DeclaredInput],
        pending_edited: &[(String, EditedInputMeta)],
        source: &str,
        source_end: u32,
        is_final: bool,
        attempt: u8,
        through_event: u64,
        submit_values: Option<&Map<String, Value>>,
    ) -> Result<(), UiFailure> {
        self.guard.check_budget("ui.reconciler")?;
        if raw_out.len() > MAX_INTERNAL_META_BYTES {
            return Err(UiFailure::new(
                "ui.reconciler",
                "E_LIMIT_EXCEEDED",
                format!("internal payload exceeds {MAX_INTERNAL_META_BYTES} bytes"),
            ));
        }
        let parsed: Value = serde_json::from_str(raw_out)
            .map_err(|e| UiFailure::new("ui.reconciler", "E_INVALID_JSON", e.to_string()))?;
        let rev = parsed
            .get("rev")
            .and_then(Value::as_u64)
            .ok_or_else(|| UiFailure::new("ui.reconciler", "E_INTERNAL", "missing rev"))?;
        let raw_tree = parsed
            .get("tree")
            .ok_or_else(|| UiFailure::new("ui.reconciler", "E_INTERNAL", "missing tree"))?;
        let cp = parsed.get("checkpoint").cloned().unwrap_or(json!([]));
        let cp_json = cp.to_string();
        if cp_json.len() > MAX_CHECKPOINT_BYTES {
            return Err(UiFailure::new(
                "ui.reconciler",
                "E_LIMIT_EXCEEDED",
                format!("hook checkpoint exceeds {MAX_CHECKPOINT_BYTES} bytes"),
            ));
        }
        let next_witnesses = parse_input_witnesses(parsed.get("witnesses"));
        let next_comp_witnesses = parse_comp_witnesses(parsed.get("compWitnesses"));
        let next_visited_paths: HashSet<String> = parsed
            .get("visitedPaths")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();

        let mut next_path_to_id = self.path_to_id.clone();
        let mut next_id_to_path = self.id_to_path.clone();
        let mut next_input_meta = HashMap::new();
        let tree = self.build_ui_node(
            raw_tree,
            &cp,
            declared_inputs,
            kind == TxKind::Source,
            &mut next_path_to_id,
            &mut next_id_to_path,
            &mut next_input_meta,
        )?;
        self.guard.check_budget("ui.reconciler")?;

        if !has_visible_content(&tree) {
            return Err(UiFailure::new(
                "ui.reconciler",
                "E_EMPTY_PANEL",
                "Panel must contain at least one visible leaf element",
            ));
        }

        // P0-1 (Round 5): Build global input-key index over the candidate tree AND merge
        // `pending_edited` (the input currently being edited by this event) before validation
        // so cross-parent/cross-binding rebinding is caught immediately even on the first edit.
        let mut next_input_by_key: HashMap<&str, Vec<&EditedInputMeta>> = HashMap::new();
        let mut next_input_by_slot: HashMap<(&str, u64, &str), Vec<&EditedInputMeta>> =
            HashMap::new();
        for meta in next_input_meta.values() {
            next_input_by_key
                .entry(meta.key.as_str())
                .or_default()
                .push(meta);
            if let (Some(slot_idx), Some(bname)) = (meta.slot_index, meta.binding_name.as_deref()) {
                next_input_by_slot
                    .entry((meta.comp_path.as_str(), slot_idx, bname))
                    .or_default()
                    .push(meta);
            }
        }
        let mut tracked_edited: Vec<(&str, &EditedInputMeta)> = self
            .edited_inputs
            .iter()
            .map(|(p, m)| (p.as_str(), m))
            .collect();
        for (p, m) in pending_edited {
            if !self.edited_inputs.contains_key(p) {
                tracked_edited.push((p.as_str(), m));
            }
        }

        // P0-1 & P0-2 (Round 4/5/7): Verify every tracked edited input globally by `key` AND
        // reverse-check by `(comp_path, slot_index, binding_name)` so key renames or cross-parent
        // rebindings are rejected immediately, then verify Hook slot value & reachable AST decl.
        if !tracked_edited.is_empty() {
            for &(edited_path, expected_meta) in &tracked_edited {
                if let Some(cands) = next_input_by_key.get(expected_meta.key.as_str()) {
                    for cand in cands {
                        if cand.path != edited_path || !expected_meta.is_compatible(cand) {
                            return Err(UiFailure::new(
                                "ui.reconciler",
                                "E_EDIT_CONFLICT",
                                format!(
                                    "edited input \"{}\" rebound to a different path, binding, or domain",
                                    expected_meta.key
                                ),
                            ));
                        }
                    }
                }
                // P1-2 (Round 8): Reverse slot->key rename check only fires when the original
                // edited control itself disappeared from the visible candidate tree; mounting a
                // second distinct input bound to the same state slot while the original remains
                // intact is allowed.
                let edited_still_present = next_input_meta
                    .get(edited_path)
                    .is_some_and(|cand| expected_meta.is_compatible(cand));
                if !edited_still_present
                    && let (Some(slot_idx), Some(bname)) = (
                        expected_meta.slot_index,
                        expected_meta.binding_name.as_deref(),
                    )
                    && let Some(cands) =
                        next_input_by_slot.get(&(expected_meta.comp_path.as_str(), slot_idx, bname))
                {
                    for cand in cands {
                        if cand.key != expected_meta.key {
                            let existed_before =
                                self.input_meta_by_key.get(&cand.path).is_some_and(|orig| {
                                    orig.key == cand.key
                                        && orig.comp_path == cand.comp_path
                                        && orig.slot_index == cand.slot_index
                                        && orig.binding_name == cand.binding_name
                                });
                            if !existed_before {
                                return Err(UiFailure::new(
                                    "ui.reconciler",
                                    "E_EDIT_CONFLICT",
                                    format!(
                                        "edited input \"{}\" changed key to \"{}\"",
                                        expected_meta.key, cand.key
                                    ),
                                ));
                            }
                        }
                    }
                }
            }

            let prev_cp_val: Option<Value> = self
                .committed_checkpoint
                .as_deref()
                .and_then(|s| serde_json::from_str(s).ok());

            if kind == TxKind::Source && (attempt > self.committed_attempt || is_final) {
                for &(edited_path, expected_meta) in &tracked_edited {
                    // Always verify the underlying state slot value in the candidate checkpoint
                    // regardless of whether the control is currently visible or hidden.
                    if let (Some(expected_val), Some(bname)) = (
                        expected_meta.last_value.as_ref(),
                        expected_meta.binding_name.as_deref(),
                    ) {
                        match find_checkpoint_slot(
                            &cp,
                            &expected_meta.comp_path,
                            expected_meta.slot_index,
                            Some(bname),
                        ) {
                            Some((_, _, actual_val))
                                if json_values_equal(expected_val, &actual_val) => {}
                            Some(_) => {
                                return Err(UiFailure::new(
                                    "ui.reconciler",
                                    "E_EDIT_CONFLICT",
                                    format!(
                                        "edited input \"{}\" state slot was overwritten during update",
                                        expected_meta.key
                                    ),
                                ));
                            }
                            None => {
                                return Err(UiFailure::new(
                                    "ui.reconciler",
                                    "E_EDIT_CONFLICT",
                                    format!(
                                        "edited input \"{}\" state slot is missing after update",
                                        expected_meta.key
                                    ),
                                ));
                            }
                        }
                    }

                    match next_input_meta.get(edited_path) {
                        Some(cand) if !expected_meta.is_compatible(cand) => {
                            return Err(UiFailure::new(
                                "ui.reconciler",
                                "E_EDIT_CONFLICT",
                                format!(
                                    "edited input \"{}\" changed path, binding, or domain",
                                    expected_meta.key
                                ),
                            ));
                        }
                        Some(cand) if !expected_meta.matches_value(cand) => {
                            return Err(UiFailure::new(
                                "ui.reconciler",
                                "E_EDIT_CONFLICT",
                                format!(
                                    "edited input \"{}\" value was overwritten during update",
                                    expected_meta.key
                                ),
                            ));
                        }
                        Some(_) => {}
                        None => {
                            let is_identical_source = source == self.committed_source;
                            // Compute declaration matching & exactness up front so:
                            // (1) P1-1: `hidden_baseline` applies whenever the target input's own
                            //     full declaration fingerprint matches exactly (streaming tail
                            //     completion, trailing whitespace, unrelated button label edits),
                            //     not only on byte-identical full source.
                            // (2) P0-3: Truncation (`probes_incomplete`, `deps_truncated`,
                            //     `parent_deps_truncated`) is NEVER bypassed on identical-source
                            //     or exact-decl paths; it always triggers full ancestor proof on
                            //     identical-source EOF and fails closed on repairs.
                            let matches: Vec<&DeclaredInput> = declared_inputs
                                .iter()
                                .filter(|d| {
                                    let comp_ok = d.comp_path.as_deref()
                                        == Some(expected_meta.comp_path.as_str())
                                        || (d.comp_path.is_none()
                                            && expected_meta.decl_fp.as_ref().is_some_and(|fp| {
                                                fp.comp_call_chain_sig == d.comp_call_chain_sig
                                                    && fp.parent_deps_sig == d.parent_deps_sig
                                            }));
                                    let parent_ok = d.parent_path.as_deref()
                                        == Some(expected_meta.parent_path.as_str())
                                        || (d.parent_path.is_none()
                                            && expected_meta.decl_fp.as_ref().is_some_and(|fp| {
                                                fp.parent_expr_sig == d.parent_expr_sig
                                                    && fp.parent_deps_sig == d.parent_deps_sig
                                            }));
                                    comp_ok
                                        && parent_ok
                                        && (d.key.as_deref() == Some(expected_meta.key.as_str())
                                            || (d.key.is_none()
                                                && expected_meta.decl_fp.as_ref().is_some_and(
                                                    |fp| {
                                                        fp.key_expr_sig.is_some()
                                                            && fp.key_expr_sig == d.key_expr_sig
                                                    },
                                                )))
                                })
                                .collect();
                            if matches.is_empty() {
                                return Err(UiFailure::new(
                                    "ui.reconciler",
                                    "E_EDIT_CONFLICT",
                                    format!(
                                        "edited input \"{}\" was removed by update",
                                        expected_meta.key
                                    ),
                                ));
                            }
                            let effective_matches: Vec<&DeclaredInput> = if is_identical_source
                                && let Some(fp) = expected_meta.decl_fp.as_ref()
                            {
                                let exact: Vec<&DeclaredInput> = matches
                                    .iter()
                                    .copied()
                                    .filter(|d| {
                                        d.call_site_chain == fp.call_site_chain
                                            && d.site_id == fp.decl_site_id
                                    })
                                    .collect();
                                if !exact.is_empty() { exact } else { matches }
                            } else {
                                matches
                            };
                            let any_decl_truncated =
                                expected_meta.decl_fp.as_ref().is_some_and(|fp| {
                                    fp.deps_truncated || fp.parent_deps_truncated
                                }) || effective_matches
                                    .iter()
                                    .any(|d| d.deps_truncated || d.parent_deps_truncated);
                            let decl_exact_match = !any_decl_truncated
                                && expected_meta.decl_fp.as_ref().is_some_and(|fp| {
                                    effective_matches.iter().all(|d| fp.matches_exact(d))
                                });
                            let can_use_hidden_baseline = (is_identical_source || decl_exact_match)
                                && expected_meta.hidden_baseline.is_some();
                            let mut any_probes_incomplete = expected_meta.probes_incomplete;

                            // Round 11 Runtime Witness verification (replaces `propsMap` deep copy):
                            // Verify exact runtime existence, parentPath, key, domain, and JS-evaluated
                            // pure guard subexpressions for every hidden edited input — covering raw
                            // primitive maps, deeply nested props, object identity, and undefined/null.
                            let all_matching_witnesses: Vec<&InputWitness> = next_witnesses
                                .iter()
                                .filter(|w| {
                                    w.comp_ancestor_paths == expected_meta.comp_ancestor_paths
                                        && w.parent_path == expected_meta.parent_path
                                        && w.key == expected_meta.key
                                        && w.node_type == expected_meta.node_type
                                })
                                .collect();
                            let matching_witnesses: Vec<&InputWitness> =
                                if !all_matching_witnesses.is_empty() {
                                    if is_identical_source
                                        && let Some(exp_sid) = expected_meta.decl_site_id
                                    {
                                        let exact: Vec<&InputWitness> = all_matching_witnesses
                                            .iter()
                                            .copied()
                                            .filter(|w| w.site_id == exp_sid)
                                            .collect();
                                        if !exact.is_empty() {
                                            exact
                                        } else {
                                            all_matching_witnesses
                                        }
                                    } else {
                                        all_matching_witnesses
                                    }
                                } else if can_use_hidden_baseline
                                    && let Some(hb) = expected_meta.hidden_baseline.as_ref()
                                {
                                    let by_site: Vec<&InputWitness> = next_witnesses
                                        .iter()
                                        .filter(|w| {
                                            w.comp_ancestor_paths == hb.comp_ancestor_paths
                                                && w.parent_path == hb.parent_path
                                                && w.key == hb.key
                                                && w.site_id == hb.site_id
                                                && w.node_type == hb.node_type
                                        })
                                        .collect();
                                    if !by_site.is_empty() {
                                        by_site
                                    } else {
                                        next_witnesses
                                            .iter()
                                            .filter(|w| {
                                                w.comp_ancestor_paths == hb.comp_ancestor_paths
                                                    && w.parent_path == hb.parent_path
                                                    && w.key == hb.key
                                                    && w.node_type == hb.node_type
                                            })
                                            .collect()
                                    }
                                } else {
                                    Vec::new()
                                };
                            if !matching_witnesses.is_empty() {
                                for w in &matching_witnesses {
                                    if w.probes_incomplete {
                                        any_probes_incomplete = true;
                                    }
                                    if w.guards.iter().any(is_incomplete_witness_val) {
                                        return Err(UiFailure::new(
                                            "ui.reconciler",
                                            "E_EDIT_CONFLICT",
                                            format!(
                                                "hidden edited input \"{}\" guard witness is incomplete",
                                                expected_meta.key
                                            ),
                                        ));
                                    }
                                    // P0-3 (Round 13): Fail closed on ANY truncated or incomplete
                                    // probe extraction during non-identical-source repair; never
                                    // skip via `hidden_baseline` `continue`!
                                    if any_probes_incomplete && !is_identical_source {
                                        return Err(UiFailure::new(
                                            "ui.reconciler",
                                            "E_EDIT_CONFLICT",
                                            format!(
                                                "hidden edited input \"{}\" probe witness is incomplete",
                                                expected_meta.key
                                            ),
                                        ));
                                    }
                                    // P1-1 (Round 12/13): On identical-source EOF OR when the
                                    // target input's own full declaration fingerprint matches
                                    // exactly (`decl_exact_match`) and a confirmed dual
                                    // `hidden_baseline` exists, compare directly against the
                                    // hidden-instant witness (`9 === 9`, `Inf === Inf`,
                                    // `"hidden" === "hidden"`), while `probes_incomplete` /
                                    // `dep_slots` checks below still run unconditionally.
                                    if can_use_hidden_baseline
                                        && let Some(hb) = expected_meta.hidden_baseline.as_ref()
                                    {
                                        let raw_dom_eq = match (&hb.raw_domain, &w.raw_domain) {
                                            (Some(a), Some(b)) => json_values_strict_equal(a, b),
                                            (None, None) => true,
                                            _ => false,
                                        };
                                        let same_hidden_loc =
                                            hb.key == w.key && hb.parent_path == w.parent_path;
                                        if !same_hidden_loc || !raw_dom_eq {
                                            return Err(UiFailure::new(
                                                "ui.reconciler",
                                                "E_EDIT_CONFLICT",
                                                format!(
                                                    "hidden edited input \"{}\" changed during update",
                                                    expected_meta.key
                                                ),
                                            ));
                                        }
                                        if !guards_strict_equal(&hb.guards, &w.guards) {
                                            return Err(UiFailure::new(
                                                "ui.reconciler",
                                                "E_EDIT_CONFLICT",
                                                format!(
                                                    "hidden edited input \"{}\" visibility condition changed during update",
                                                    expected_meta.key
                                                ),
                                            ));
                                        }
                                        continue;
                                    }
                                    if w.domain_incomplete {
                                        return Err(UiFailure::new(
                                            "ui.reconciler",
                                            "E_EDIT_CONFLICT",
                                            format!(
                                                "hidden edited input \"{}\" domain witness is incomplete",
                                                expected_meta.key
                                            ),
                                        ));
                                    }
                                    let domain_ok = match expected_meta.node_type.as_str() {
                                        "Slider" => {
                                            opt_f64_bits_eq(expected_meta.min, w.min)
                                                && opt_f64_bits_eq(expected_meta.max, w.max)
                                                && opt_f64_bits_eq(expected_meta.step, w.step)
                                        }
                                        "Segments" => expected_meta.options == w.options,
                                        _ => true,
                                    };
                                    if !domain_ok {
                                        return Err(UiFailure::new(
                                            "ui.reconciler",
                                            "E_EDIT_CONFLICT",
                                            format!(
                                                "hidden edited input \"{}\" domain changed during update",
                                                expected_meta.key
                                            ),
                                        ));
                                    }
                                    if let Some(exp_guards) = expected_meta.guards.as_deref()
                                        && !guards_strict_equal(exp_guards, &w.guards)
                                    {
                                        return Err(UiFailure::new(
                                            "ui.reconciler",
                                            "E_EDIT_CONFLICT",
                                            format!(
                                                "hidden edited input \"{}\" visibility condition changed during update",
                                                expected_meta.key
                                            ),
                                        ));
                                    }
                                }
                            } else if next_visited_paths.contains(&expected_meta.comp_path) {
                                // The owning component instance actually executed during this render,
                                // yet neither a visible node nor a runtime hidden witness was emitted
                                // at the expected `(compAncestorPaths, parentPath, key)` — the row was
                                // removed, renamed, or moved!
                                return Err(UiFailure::new(
                                    "ui.reconciler",
                                    "E_EDIT_CONFLICT",
                                    format!(
                                        "hidden edited input \"{}\" was removed or renamed during update",
                                        expected_meta.key
                                    ),
                                ));
                            } else {
                                // The owning component itself did not mount during this render.
                                // Find the deepest unmounted ancestor component and verify its hidden
                                // component witness exists and preserves its outer guard values.
                                let mut found_unmounted_witness = false;
                                let mut unmounted_parent_ran = false;
                                for i in (1..expected_meta.comp_ancestor_paths.len()).rev() {
                                    let anc = &expected_meta.comp_ancestor_paths[i];
                                    if next_visited_paths.contains(anc) {
                                        break;
                                    }
                                    let parent_anc = &expected_meta.comp_ancestor_paths[i - 1];
                                    if next_visited_paths.contains(parent_anc) {
                                        unmounted_parent_ran = true;
                                        let cw_matches: Vec<&CompWitness> = next_comp_witnesses
                                            .iter()
                                            .filter(|cw| cw.comp_path == *anc)
                                            .collect();
                                        if !cw_matches.is_empty() {
                                            found_unmounted_witness = true;
                                            let prev_cw = self
                                                .committed_comp_witnesses
                                                .iter()
                                                .find(|cw| cw.comp_path == *anc);
                                            for cw in cw_matches {
                                                if cw.probes_incomplete {
                                                    any_probes_incomplete = true;
                                                    if !is_identical_source {
                                                        return Err(UiFailure::new(
                                                            "ui.reconciler",
                                                            "E_EDIT_CONFLICT",
                                                            format!(
                                                                "hidden edited input \"{}\" ancestor component guard probe is incomplete",
                                                                expected_meta.key
                                                            ),
                                                        ));
                                                    }
                                                }
                                                if cw.guards.iter().any(is_incomplete_witness_val) {
                                                    return Err(UiFailure::new(
                                                        "ui.reconciler",
                                                        "E_EDIT_CONFLICT",
                                                        format!(
                                                            "hidden edited input \"{}\" ancestor component guard witness is incomplete",
                                                            expected_meta.key
                                                        ),
                                                    ));
                                                }
                                                if let Some(pcw) = prev_cw
                                                    && !guards_strict_equal(&pcw.guards, &cw.guards)
                                                {
                                                    return Err(UiFailure::new(
                                                        "ui.reconciler",
                                                        "E_EDIT_CONFLICT",
                                                        format!(
                                                            "hidden edited input \"{}\" ancestor component guard changed during update",
                                                            expected_meta.key
                                                        ),
                                                    ));
                                                }
                                            }
                                        }
                                        break;
                                    }
                                }
                                if unmounted_parent_ran && !found_unmounted_witness {
                                    return Err(UiFailure::new(
                                        "ui.reconciler",
                                        "E_EDIT_CONFLICT",
                                        format!(
                                            "hidden edited input \"{}\" owning component instance was removed or renamed",
                                            expected_meta.key
                                        ),
                                    ));
                                }
                            }
                            if any_decl_truncated || any_probes_incomplete {
                                if !is_identical_source {
                                    // Real repair with truncated dependency graph or witness probes
                                    // MUST fail closed!
                                    let msg = if any_probes_incomplete {
                                        format!(
                                            "hidden edited input \"{}\" probe witness is incomplete",
                                            expected_meta.key
                                        )
                                    } else {
                                        format!(
                                            "hidden edited input \"{}\" dependency graph exceeded limit",
                                            expected_meta.key
                                        )
                                    };
                                    return Err(UiFailure::new(
                                        "ui.reconciler",
                                        "E_EDIT_CONFLICT",
                                        msg,
                                    ));
                                }
                                // Identical-source empty EOF with truncated dependency graph OR
                                // truncated runtime probes: prove compatibility via FULL runtime
                                // ancestor verification (ALL states, ALL refs, and visible ancestor
                                // container path).
                                let Some(prev_cp) = prev_cp_val.as_ref() else {
                                    return Err(UiFailure::new(
                                        "ui.reconciler",
                                        "E_EDIT_CONFLICT",
                                        format!(
                                            "hidden edited input \"{}\" missing prior checkpoint for EOF proof",
                                            expected_meta.key
                                        ),
                                    ));
                                };
                                for anc_path in &expected_meta.comp_ancestor_paths {
                                    if !checkpoint_instance_all_slots_equal(prev_cp, &cp, anc_path)
                                    {
                                        return Err(UiFailure::new(
                                            "ui.reconciler",
                                            "E_EDIT_CONFLICT",
                                            format!(
                                                "hidden edited input \"{}\" ancestor state or ref changed during EOF",
                                                expected_meta.key
                                            ),
                                        ));
                                    }
                                }
                                if !expected_meta.parent_path.is_empty()
                                    && self.path_to_id.contains_key(&expected_meta.parent_path)
                                    && !next_path_to_id.contains_key(&expected_meta.parent_path)
                                {
                                    return Err(UiFailure::new(
                                        "ui.reconciler",
                                        "E_EDIT_CONFLICT",
                                        format!(
                                            "hidden edited input \"{}\" ancestor container path changed during EOF",
                                            expected_meta.key
                                        ),
                                    ));
                                }
                            } else {
                                if effective_matches
                                    .iter()
                                    .any(|d| !expected_meta.matches_declared(d))
                                {
                                    return Err(UiFailure::new(
                                        "ui.reconciler",
                                        "E_EDIT_CONFLICT",
                                        format!(
                                            "hidden edited input \"{}\" changed declaration binding or domain",
                                            expected_meta.key
                                        ),
                                    ));
                                }
                                // Cut 1 (P0-1 Round 10): Resolve every dependency slot via the
                                // exact per-input `comp_ancestor_paths[slot.dep_ancestor_depth]`
                                // (never the overwritten global `callSiteMap`!).
                                if let (Some(prev_cp), Some(fp)) =
                                    (prev_cp_val.as_ref(), expected_meta.decl_fp.as_ref())
                                {
                                    for slot in &fp.dep_slots {
                                        let slot_comp = expected_meta
                                            .comp_ancestor_paths
                                            .get(slot.dep_ancestor_depth)
                                            .map(String::as_str);
                                        let prev_val = slot_comp.and_then(|cp_str| {
                                            find_checkpoint_slot_any(
                                                prev_cp,
                                                cp_str,
                                                slot.hook_index as u64,
                                                &slot.binding,
                                                slot.is_ref,
                                            )
                                        });
                                        let next_val = slot_comp.and_then(|cp_str| {
                                            find_checkpoint_slot_any(
                                                &cp,
                                                cp_str,
                                                slot.hook_index as u64,
                                                &slot.binding,
                                                slot.is_ref,
                                            )
                                        });
                                        let unchanged = match (prev_val.as_ref(), next_val.as_ref())
                                        {
                                            (Some(pv), Some(nv)) => {
                                                json_values_strict_equal(pv, nv)
                                            }
                                            _ => false,
                                        };
                                        if !unchanged {
                                            return Err(UiFailure::new(
                                                "ui.reconciler",
                                                "E_EDIT_CONFLICT",
                                                format!(
                                                    "hidden edited input \"{}\" dependency slot \"{}\" changed or unresolved during update",
                                                    expected_meta.key, slot.binding
                                                ),
                                            ));
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        validate_tree(&tree)?;

        // P0-1 & P0-2: Translate JS action intents into Rust-validated actions.
        let raw_actions = parsed
            .get("actions")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut actions = Vec::new();
        for act in raw_actions {
            if !self.committed_final {
                return Err(UiFailure::new(
                    "ui.permission",
                    "E_ACTION_DENIED",
                    "external actions are disabled on provisional frames",
                ));
            }
            let kind = act.get("kind").and_then(Value::as_str).unwrap_or("");
            match kind {
                "submit" => {
                    let values = submit_values.cloned().ok_or_else(|| {
                        UiFailure::new(
                            "ui.permission",
                            "E_ACTION_DENIED",
                            "submit() requires confirmed user press snapshot",
                        )
                    })?;
                    let a = Action::Submit { values };
                    validate_action(&a)?;
                    actions.push(a);
                }
                "close" => {
                    let a = Action::Close {};
                    validate_action(&a)?;
                    actions.push(a);
                }
                "invokeTool" => {
                    let name = act
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    let request_id = act
                        .get("requestId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    let args = act
                        .get("args")
                        .and_then(Value::as_object)
                        .cloned()
                        .unwrap_or_default();
                    let a = Action::InvokeTool {
                        name,
                        request_id,
                        args,
                    };
                    validate_action(&a)?;
                    actions.push(a);
                }
                other => {
                    return Err(UiFailure::new(
                        "ui.permission",
                        "E_UNKNOWN_ACTION",
                        format!("unknown action intent \"{other}\""),
                    ));
                }
            }
        }

        self.pending = Some(PendingTx {
            kind,
            rev,
            through_event,
            attempt,
            is_final,
            tree,
            path_to_id: next_path_to_id,
            id_to_path: next_id_to_path,
            input_meta_by_key: next_input_meta,
            declared_inputs: declared_inputs.to_vec(),
            actions,
            edited_meta: Vec::new(),
            hooks: hooks.to_vec(),
            checkpoint: cp_json,
            witnesses: next_witnesses,
            comp_witnesses: next_comp_witnesses,
            visited_paths: next_visited_paths,
            spans: spans.to_vec(),
            source: source.to_owned(),
            source_end,
        });
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn build_ui_node(
        &mut self,
        raw: &Value,
        checkpoint: &Value,
        declared_inputs: &[DeclaredInput],
        is_source_tx: bool,
        path_to_id: &mut HashMap<String, String>,
        id_to_path: &mut HashMap<String, String>,
        input_meta: &mut HashMap<String, EditedInputMeta>,
    ) -> Result<UiNode, UiFailure> {
        self.guard.check_budget("ui.reconciler")?;
        let obj = raw.as_object().ok_or_else(|| {
            UiFailure::new("ui.reconciler", "E_INVALID_TREE", "node must be object")
        })?;
        let path = obj.get("path").and_then(Value::as_str).ok_or_else(|| {
            UiFailure::new("ui.reconciler", "E_INVALID_TREE", "missing node path")
        })?;
        let node_type = obj
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| UiFailure::new("ui.reconciler", "E_INVALID_TREE", "missing node type"))?
            .to_owned();
        let key = obj
            .get("key")
            .and_then(Value::as_str)
            .ok_or_else(|| UiFailure::new("ui.reconciler", "E_INVALID_TREE", "missing node key"))?
            .to_owned();
        let id = self.alloc_id(path, path_to_id, id_to_path);

        let props = obj
            .get("props")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();

        let mut events = Map::new();
        if let Some(raw_events) = obj.get("events").and_then(Value::as_object) {
            for (ev_name, enabled) in raw_events {
                if enabled.as_bool() == Some(true) {
                    events.insert(
                        ev_name.clone(),
                        Value::String(format!("tok_{id}_{ev_name}")),
                    );
                }
            }
        }

        let mut children = Vec::new();
        if let Some(raw_children) = obj.get("children").and_then(Value::as_array) {
            for ch in raw_children {
                children.push(self.build_ui_node(
                    ch,
                    checkpoint,
                    declared_inputs,
                    is_source_tx,
                    path_to_id,
                    id_to_path,
                    input_meta,
                )?);
            }
        }

        let node = UiNode {
            id,
            node_type,
            key,
            props,
            events,
            children,
        };

        if is_input_primitive(&node.node_type) {
            let binding_name = obj
                .get("binding")
                .and_then(Value::as_object)
                .and_then(|b| b.get("name"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            let comp_path = obj
                .get("compPath")
                .and_then(Value::as_str)
                .unwrap_or("App\0root");
            let slot_index =
                find_checkpoint_slot(checkpoint, comp_path, None, binding_name.as_deref())
                    .map(|(idx, _, _)| idx);
            let mut meta =
                EditedInputMeta::from_node(&node, path, comp_path, binding_name, slot_index);
            if let Some(arr) = obj.get("compAncestorPaths").and_then(Value::as_array) {
                let parsed_ancestors: Vec<String> = arr
                    .iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect();
                if !parsed_ancestors.is_empty() {
                    meta.comp_ancestor_paths = parsed_ancestors;
                }
            }
            meta.decl_site_id = obj.get("siteId").and_then(Value::as_u64).map(|n| n as u32);
            meta.guards = obj.get("guardWitnesses").and_then(Value::as_array).cloned();
            meta.probes_incomplete = obj
                .get("probesIncomplete")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let lookup_decl_fp = || {
                // P0-1 & P1-1 (Round 8/9): Lock 1:1 by `(call_site_chain, decl_site_id)` first!
                // Works even when BOTH component call keys and input keys are dynamic expressions
                // across repeated sibling component instantiations (e.g. `dynBoth`).
                let raw_site_id = obj.get("siteId").and_then(Value::as_u64).map(|n| n as u32);
                let node_call_site_chain: Vec<u32> = obj
                    .get("callSiteChain")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v.as_u64().map(|n| n as u32))
                            .collect()
                    })
                    .unwrap_or_default();
                let matches_site_and_shape = |d: &&DeclaredInput| {
                    d.node_type == meta.node_type
                        && d.state_binding.as_deref() == meta.binding_name.as_deref()
                        && (d.key.as_deref() == Some(meta.key.as_str()) || d.key.is_none())
                        && raw_site_id.is_none_or(|sid| d.site_id == sid)
                };
                declared_inputs
                    .iter()
                    .find(|d| {
                        d.call_site_chain == node_call_site_chain && matches_site_and_shape(d)
                    })
                    .or_else(|| {
                        declared_inputs.iter().find(|d| {
                            d.comp_path.as_deref() == Some(comp_path)
                                && d.parent_path.as_deref() == Some(meta.parent_path.as_str())
                                && matches_site_and_shape(d)
                        })
                    })
                    .map(DeclFingerprint::from_decl)
            };
            if is_source_tx {
                meta.decl_fp = lookup_decl_fp();
            } else {
                // P1-1 (Round 7): Retain `committed_declared_inputs` so controls mounted for the
                // first time inside an event/result still receive their canonical fingerprint.
                meta.decl_fp = self
                    .input_meta_by_key
                    .get(path)
                    .and_then(|prev| prev.decl_fp.clone())
                    .or_else(|| {
                        self.edited_inputs
                            .get(path)
                            .and_then(|prev| prev.decl_fp.clone())
                    })
                    .or_else(lookup_decl_fp);
            }
            input_meta.insert(path.to_owned(), meta);
        }

        Ok(node)
    }

    fn build_frame(
        &self,
        rev: u64,
        base_rev: u64,
        through_event: u64,
        attempt: u8,
        is_final: bool,
        new_tree: &UiNode,
    ) -> Result<Frame, UiFailure> {
        self.guard.check_budget("ui.frame")?;
        let tree_frame = Frame {
            v: PROTOCOL_VERSION,
            sid: self.sid.clone(),
            epoch: self.epoch.clone(),
            rev,
            base_rev,
            through_event,
            attempt,
            is_final,
            payload: FramePayload::Tree {
                root: Box::new(new_tree.clone()),
            },
        };
        let tree_bytes = serde_json::to_vec(&tree_frame)
            .map_err(|e| UiFailure::new("ui.frame", "E_SERIALIZE", e.to_string()))?
            .len();
        if tree_bytes > MAX_SERIALIZED_TREE_BYTES {
            return Err(UiFailure::new(
                "ui.frame",
                "E_LIMIT_EXCEEDED",
                format!("serialized frame exceeds {MAX_SERIALIZED_TREE_BYTES} bytes"),
            ));
        }

        if let Some(old_tree) = &self.committed_tree
            && old_tree.id == new_tree.id
            && old_tree.node_type == new_tree.node_type
        {
            let mut ops = Vec::new();
            diff_nodes(old_tree, new_tree, &mut ops);
            let patch_frame = Frame {
                v: PROTOCOL_VERSION,
                sid: self.sid.clone(),
                epoch: self.epoch.clone(),
                rev,
                base_rev,
                through_event,
                attempt,
                is_final,
                payload: FramePayload::Patch { ops },
            };
            let patch_bytes = serde_json::to_vec(&patch_frame)
                .map_err(|e| UiFailure::new("ui.frame", "E_SERIALIZE", e.to_string()))?
                .len();
            if patch_bytes < tree_bytes {
                let _ = apply_and_validate_frame(Some(old_tree), base_rev, &patch_frame)?;
                return Ok(patch_frame);
            }
        }
        validate_frame(&tree_frame)?;
        Ok(tree_frame)
    }

    #[cfg(test)]
    pub(crate) fn witness_counts_for_test(&self) -> (usize, usize) {
        (
            self.committed_witnesses.len(),
            self.committed_comp_witnesses.len(),
        )
    }

    #[cfg(test)]
    pub(crate) fn eval_raw_for_security_test(&self, code: &str) -> Result<String, UiFailure> {
        self.guard.arm_step(Instant::now() + VM_STEP_BUDGET);
        self.context.with(|ctx| {
            let val: rquickjs::Value = ctx
                .eval(code)
                .map_err(|e| map_js_error(&ctx, &self.guard, "ui.test", e, "", &[]))?;
            Ok(format!("{val:?}"))
        })
    }

    #[cfg(test)]
    pub(crate) fn inspect_state_for_test(&self, path: &str, idx: u32) -> Option<Value> {
        self.context.with(|ctx| {
            let eng = self.engine.as_ref()?.clone().restore(&ctx).ok()?;
            let func: Function = eng.get("inspectState").ok()?;
            let raw: Option<String> = func.call((path, idx)).ok()?;
            raw.and_then(|s| serde_json::from_str(&s).ok())
        })
    }

    #[cfg(test)]
    pub(crate) fn inspect_ref_for_test(&self, path: &str, idx: u32) -> Option<Value> {
        self.context.with(|ctx| {
            let eng = self.engine.as_ref()?.clone().restore(&ctx).ok()?;
            let func: Function = eng.get("inspectRef").ok()?;
            let raw: Option<String> = func.call((path, idx)).ok()?;
            raw.and_then(|s| serde_json::from_str(&s).ok())
        })
    }
}

fn collect_paths(node: &UiNode, path_to_id: &HashMap<String, String>, out: &mut HashSet<String>) {
    for (p, id) in path_to_id {
        if id == &node.id {
            out.insert(p.clone());
            break;
        }
    }
    for ch in &node.children {
        collect_paths(ch, path_to_id, out);
    }
}

fn collect_visible_submit_values(node: &UiNode, out: &mut Map<String, Value>) {
    match node.node_type.as_str() {
        "Slider" => {
            if let Some(v) = node.props.get("value") {
                out.insert(node.key.clone(), v.clone());
            }
        }
        "Switch" => {
            if let Some(v) = node.props.get("checked") {
                out.insert(node.key.clone(), v.clone());
            }
        }
        "Segments" => {
            if let Some(v) = node.props.get("value") {
                out.insert(node.key.clone(), v.clone());
            }
        }
        _ => {}
    }
    for ch in &node.children {
        collect_visible_submit_values(ch, out);
    }
}

fn diff_nodes(old: &UiNode, new: &UiNode, ops: &mut Vec<PatchOp>) {
    if old.props != new.props || old.events != new.events {
        ops.push(PatchOp::Props {
            id: new.id.clone(),
            props: new.props.clone(),
            events: new.events.clone(),
        });
    }
    let same_structure = old.children.len() == new.children.len()
        && old
            .children
            .iter()
            .zip(new.children.iter())
            .all(|(a, b)| a.id == b.id && a.node_type == b.node_type && a.key == b.key);
    if !same_structure {
        ops.push(PatchOp::Children {
            id: new.id.clone(),
            children: new.children.clone(),
        });
        return;
    }
    for (a, b) in old.children.iter().zip(new.children.iter()) {
        diff_nodes(a, b, ops);
    }
}

fn find_node_by_id<'a>(node: &'a UiNode, id: &str) -> Option<&'a UiNode> {
    if node.id == id {
        return Some(node);
    }
    for ch in &node.children {
        if let Some(found) = find_node_by_id(ch, id) {
            return Some(found);
        }
    }
    None
}

fn validate_event_value(
    node: &UiNode,
    name: EventName,
    value: Option<&ScalarValue>,
) -> Result<(), UiFailure> {
    match (node.node_type.as_str(), name) {
        ("Button", EventName::Press) => {
            if value.is_some() {
                return Err(UiFailure::new(
                    "ui.event",
                    "E_INVALID_VALUE",
                    "press event must not carry value",
                ));
            }
            Ok(())
        }
        ("Slider", EventName::Change | EventName::End) => {
            let Some(ScalarValue::Number(v)) = value else {
                return Err(UiFailure::new(
                    "ui.event",
                    "E_TYPE_MISMATCH",
                    "slider event requires finite number",
                ));
            };
            let min = node.props.get("min").and_then(Value::as_f64).unwrap_or(0.0);
            let max = node.props.get("max").and_then(Value::as_f64).unwrap_or(0.0);
            let step = node
                .props
                .get("step")
                .and_then(Value::as_f64)
                .unwrap_or(1.0);
            validate_slider_alignment(min, max, step, *v)
                .map_err(|r| UiFailure::new("ui.event", "E_OUT_OF_RANGE", r))
        }
        ("Switch", EventName::Change) => {
            if !matches!(value, Some(ScalarValue::Bool(_))) {
                return Err(UiFailure::new(
                    "ui.event",
                    "E_TYPE_MISMATCH",
                    "switch event requires boolean",
                ));
            }
            Ok(())
        }
        ("Segments", EventName::Change) => {
            let Some(ScalarValue::String(s)) = value else {
                return Err(UiFailure::new(
                    "ui.event",
                    "E_TYPE_MISMATCH",
                    "segments event requires string",
                ));
            };
            let ok = node
                .props
                .get("options")
                .and_then(Value::as_array)
                .is_some_and(|arr| {
                    arr.iter()
                        .any(|o| o.get("value").and_then(Value::as_str) == Some(s.as_str()))
                });
            if !ok {
                return Err(UiFailure::new(
                    "ui.event",
                    "E_OUT_OF_RANGE",
                    "segment value not in options",
                ));
            }
            Ok(())
        }
        _ => Err(UiFailure::new(
            "ui.event",
            "E_UNKNOWN_EVENT",
            format!("event {:?} invalid on {}", name, node.node_type),
        )),
    }
}

fn attach_span_location(failure: UiFailure, source: &str, spans: &[SpanMap]) -> UiFailure {
    let Some(site_id) = failure.site_id else {
        return failure;
    };
    if let Some(span) = spans.iter().find(|s| s.site_id == site_id) {
        let (line, col) = line_col(source, span.source_start as usize);
        return failure.with_site_location(line, col, site_id);
    }
    failure
}

fn map_js_error(
    ctx: &rquickjs::Ctx<'_>,
    guard: &InterruptGuard,
    stage: &str,
    err: rquickjs::Error,
    source: &str,
    spans: &[SpanMap],
) -> UiFailure {
    if let Some(code) = guard.trip_reason() {
        let _ = ctx.catch();
        return UiFailure::new(stage, code, format!("execution interrupted: {code}"));
    }
    let exc = ctx.catch();
    if let Some(obj) = exc.as_object() {
        if let (Ok(s), Ok(c), Ok(r)) = (
            obj.get::<_, String>("stage"),
            obj.get::<_, String>("code"),
            obj.get::<_, String>("reason"),
        ) {
            let mut f = UiFailure::new(s, c, r);
            if let Ok(site_id) = obj.get::<_, u32>("siteId") {
                f.site_id = Some(site_id);
            }
            return attach_span_location(f, source, spans);
        }
        let msg = obj
            .get::<_, String>("message")
            .unwrap_or_else(|_| err.to_string());
        let name = obj
            .get::<_, String>("name")
            .unwrap_or_else(|_| "Error".into());
        if msg.contains("out of memory") {
            return UiFailure::new(stage, "E_OUT_OF_MEMORY", msg);
        }
        if msg.contains("stack overflow") {
            return UiFailure::new(stage, "E_STACK_OVERFLOW", msg);
        }
        return UiFailure::new(stage, name, msg);
    }
    let s = err.to_string();
    if s.contains("out of memory") {
        UiFailure::new(stage, "E_OUT_OF_MEMORY", s)
    } else {
        // P1-12: Only report E_TIMEOUT when the time guard actually tripped.
        UiFailure::new(stage, "E_JS_ERROR", s)
    }
}
