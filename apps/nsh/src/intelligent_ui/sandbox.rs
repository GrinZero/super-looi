//! Single-live minimal QuickJS VM sandbox and Rust-side tree validation / patch engine.
//! Field order strictly ensures `Persistent` handles drop BEFORE `Context` and `Runtime`.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use rquickjs::{Context, Function, Object, Persistent, Runtime, context::intrinsic};
use serde_json::{Map, Value, json};

use super::compiler::{Bundle, CompileStep, StreamingCompiler};
use super::protocol::{
    Action, EventName, Frame, FramePayload, HookSig, MAX_CHECKPOINT_BYTES,
    MAX_SERIALIZED_TREE_BYTES, PROTOCOL_VERSION, PatchOp, ScalarValue, SpanMap, StepBody,
    UiFailure, UiNode, validate_action, validate_frame, validate_tree,
};

pub const VM_MEMORY_LIMIT: usize = 32 * 1024 * 1024;
pub const VM_MAX_STACK_SIZE: usize = 256 * 1024;
pub const VM_STEP_BUDGET: Duration = Duration::from_millis(250);
pub const VM_INTERRUPT_POLL_LIMIT: usize = 10_000;

static LIVE_VM_COUNT: AtomicUsize = AtomicUsize::new(0);
static PEAK_VM_COUNT: AtomicUsize = AtomicUsize::new(0);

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
        let now = LIVE_VM_COUNT.fetch_add(1, Ordering::SeqCst) + 1;
        let mut peak = PEAK_VM_COUNT.load(Ordering::SeqCst);
        while now > peak {
            match PEAK_VM_COUNT.compare_exchange_weak(peak, now, Ordering::SeqCst, Ordering::SeqCst)
            {
                Ok(_) => break,
                Err(actual) => peak = actual,
            }
        }
        Self
    }
}

impl Drop for VmLifetimeToken {
    fn drop(&mut self) {
        LIVE_VM_COUNT.fetch_sub(1, Ordering::SeqCst);
    }
}

#[derive(Clone)]
struct InterruptGuard {
    cancelled: Arc<AtomicBool>,
    deadline_ns: Arc<std::sync::atomic::AtomicU64>,
    epoch_start: Instant,
    polls: Arc<AtomicUsize>,
    reason: Arc<std::sync::Mutex<Option<&'static str>>>,
}

impl InterruptGuard {
    fn new(cancelled: Arc<AtomicBool>) -> Self {
        let epoch_start = Instant::now();
        Self {
            cancelled,
            deadline_ns: Arc::new(std::sync::atomic::AtomicU64::new(
                VM_STEP_BUDGET.as_nanos() as u64
            )),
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

    fn trip_reason(&self) -> Option<&'static str> {
        self.reason.lock().ok().and_then(|g| *g)
    }
}

struct PendingTx {
    rev: u64,
    tree: UiNode,
    path_to_id: HashMap<String, String>,
    id_to_path: HashMap<String, String>,
    #[allow(dead_code)]
    actions: Vec<Action>,
    edited_keys: HashSet<String>,
    hooks: Vec<HookSig>,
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
    pub attempt: u8,
    pub compiler: StreamingCompiler,

    // Session state owned by Rust (never exposed as arbitrary handles to JS/VM1).
    next_id: u64,
    path_to_id: HashMap<String, String>,
    id_to_path: HashMap<String, String>,
    committed_rev: u64,
    committed_tree: Option<UiNode>,
    committed_hooks: Vec<HookSig>,
    committed_checkpoint: Option<String>,
    last_spans: Vec<SpanMap>,
    edited_input_keys: HashMap<String, String>, // key -> node_type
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
            let reason = if g_cancel.load(Ordering::Relaxed) {
                Some("E_CANCELLED")
            } else if g_polls.fetch_add(1, Ordering::Relaxed) >= VM_INTERRUPT_POLL_LIMIT {
                Some("E_POLL_LIMIT")
            } else if g_start.elapsed().as_nanos() as u64 > g_deadline.load(Ordering::Relaxed) {
                Some("E_TIMEOUT")
            } else {
                None
            };
            if let Some(code) = reason {
                if let Ok(mut slot) = g_reason.lock() {
                    if slot.is_none() {
                        *slot = Some(code);
                    }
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
        let engine_persistent = context.with(|ctx| -> Result<Persistent<Object<'static>>, UiFailure> {
            let factory: Function = ctx
                .eval(include_str!("reconciler.js"))
                .map_err(|e| map_js_error(&ctx, &guard, "ui.sandbox.bootstrap", e, &[]))?;
            let engine: Object = factory
                .call((config_json,))
                .map_err(|e| map_js_error(&ctx, &guard, "ui.sandbox.bootstrap", e, &[]))?;

            // Host-side assertion: verify ctx.eval still compiles after global eval/Function lockdown.
            let probe: i32 = ctx
                .eval("1 + 2")
                .map_err(|e| map_js_error(&ctx, &guard, "ui.sandbox.assert", e, &[]))?;
            if probe != 3 {
                return Err(UiFailure::new(
                    "ui.sandbox.assert",
                    "E_LOCKDOWN_ASSERT",
                    "host eval probe returned unexpected result",
                ));
            }
            let lockdown_ok: bool = ctx
                .eval(
                    "typeof eval === 'undefined' && typeof Function === 'undefined' && typeof (()=>{}).constructor === 'undefined' && typeof Promise === 'undefined' && typeof console === 'undefined' && typeof __looi_native_sync === 'undefined'",
                )
                .map_err(|e| map_js_error(&ctx, &guard, "ui.sandbox.assert", e, &[]))?;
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
            attempt: 0,
            compiler: StreamingCompiler::new(),
            next_id: 1,
            path_to_id: HashMap::new(),
            id_to_path: HashMap::new(),
            committed_rev: 0,
            committed_tree: None,
            committed_hooks: Vec::new(),
            committed_checkpoint: None,
            last_spans: Vec::new(),
            edited_input_keys: HashMap::new(),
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

    pub fn handle_step(&mut self, body: StepBody) -> Result<Value, UiFailure> {
        if self.poisoned {
            return Err(UiFailure::new(
                "ui.sandbox",
                "E_SANDBOX_TERMINATED",
                "sandbox terminated after fatal budget or memory error",
            ));
        }
        let deadline = Instant::now() + VM_STEP_BUDGET;
        self.guard.arm_step(deadline);

        match body {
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
            StepBody::Snapshot {} => Ok(match &self.committed_tree {
                Some(tree) => json!({
                    "frame": {
                        "v": PROTOCOL_VERSION,
                        "sid": self.sid,
                        "epoch": self.epoch,
                        "rev": self.committed_rev,
                        "baseRev": 0,
                        "throughEvent": 0,
                        "attempt": self.attempt,
                        "final": true,
                        "kind": "tree",
                        "root": tree,
                    }
                }),
                None => json!({ "frame": null }),
            }),
        }
    }

    fn check_poison(&mut self, err: &UiFailure) {
        if let super::protocol::FailureCode::Text(c) = &err.code {
            if matches!(
                c.as_str(),
                "E_TIMEOUT" | "E_POLL_LIMIT" | "E_OUT_OF_MEMORY" | "E_CANCELLED"
            ) {
                self.poisoned = true;
            }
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
        if self.guard.cancelled.load(Ordering::Relaxed) {
            return Err(UiFailure::new(
                "ui.sandbox",
                "E_CANCELLED",
                "session cancelled",
            ));
        }
        if Instant::now() >= deadline {
            self.poisoned = true;
            return Err(UiFailure::new(
                "ui.sandbox",
                "E_TIMEOUT",
                "step deadline exceeded",
            ));
        }

        // Switching to a new attempt resets source log from offset 0 while keeping LKG state.
        if attempt != self.attempt {
            if offset != 0 {
                return Err(UiFailure::new(
                    "ui.compiler",
                    "E_OFFSET_MISMATCH",
                    "new attempt must start at offset 0",
                ));
            }
            self.attempt = attempt;
            self.compiler.reset();
            self.pending = None;
            let _ = self.call_engine_discard();
        }

        let step = self.compiler.push(offset, chunk, eof)?;
        let consumed_to = self.compiler.consumed_to();
        match step {
            CompileStep::NeedMore | CompileStep::Unchanged => Ok(json!({
                "consumedTo": consumed_to,
            })),
            CompileStep::Candidate(bundle) => {
                // Reject attempt that silently alters hook shape of committed slots.
                if let Err(err) = self.execute_bundle(&bundle) {
                    self.check_poison(&err);
                    return Err(err);
                }
                let pending = self.pending.as_ref().unwrap();
                let frame = self.build_frame(
                    pending.rev,
                    self.committed_rev,
                    0,
                    self.attempt,
                    !bundle.provisional,
                    &pending.tree,
                )?;
                Ok(json!({
                    "consumedTo": consumed_to,
                    "frame": frame,
                }))
            }
        }
    }

    fn execute_bundle(&mut self, bundle: &Bundle) -> Result<(), UiFailure> {
        let meta_json = json!({
            "attempt": self.attempt,
            "provisional": bundle.provisional,
        })
        .to_string();
        let raw_out = self.context.with(|ctx| -> Result<String, UiFailure> {
            let fn_val: Function = ctx.eval(bundle.js.as_str()).map_err(|e| {
                map_js_error(&ctx, &self.guard, "ui.sandbox.eval", e, &bundle.spans)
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
            func.call::<_, String>((fn_val, meta_json))
                .map_err(|e| map_js_error(&ctx, &self.guard, "ui.reconciler", e, &bundle.spans))
        })?;
        self.last_spans = bundle.spans.clone();
        self.stage_candidate_output(&raw_out, &bundle.hooks)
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
        if rev != self.committed_rev {
            return Err(UiFailure::new(
                "ui.event",
                "E_STALE_REV",
                format!("event rev {rev} != committed rev {}", self.committed_rev),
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

        // Track edited input keys so hot-update/repair cannot silently drop user edits.
        let mut edited_next = HashSet::new();
        if let Some(tree) = &self.committed_tree {
            if let Some(node) = find_node_by_id(tree, id) {
                if super::protocol::is_input_primitive(&node.node_type) {
                    edited_next.insert(node.key.clone());
                }
                validate_event_value(node, name, value.as_ref())?;
            }
        }

        let req_json = json!({
            "rev": rev,
            "eventSeq": event_seq,
            "path": path,
            "name": name.as_str(),
            "value": value.as_ref().map(ScalarValue::to_json_value).unwrap_or(Value::Null),
        })
        .to_string();

        let spans = self.last_spans.clone();
        let raw_out = self
            .context
            .with(|ctx| -> Result<String, UiFailure> {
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
                    .map_err(|e| map_js_error(&ctx, &self.guard, "ui.event", e, &spans))
            })
            .map_err(|err| {
                self.check_poison(&err);
                err
            })?;

        let hooks = self.committed_hooks.clone();
        self.stage_candidate_output(&raw_out, &hooks)?;
        if let Some(pending) = &mut self.pending {
            pending.edited_keys.extend(edited_next);
        }
        let pending = self.pending.as_ref().unwrap();
        let frame = self.build_frame(
            pending.rev,
            self.committed_rev,
            event_seq,
            self.attempt,
            self.committed_tree.is_some()
                && self.compiler.source().len() > 0
                && pending.rev > 0
                && is_final_from_json(&raw_out),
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
        let req_json = json!({
            "requestId": request_id,
            "hasValue": count.is_some(),
            "count": count,
            "error": error,
        })
        .to_string();
        let spans = self.last_spans.clone();
        let raw_out = self
            .context
            .with(|ctx| -> Result<String, UiFailure> {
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
                    .map_err(|e| map_js_error(&ctx, &self.guard, "ui.tool", e, &spans))
            })
            .map_err(|err| {
                self.check_poison(&err);
                err
            })?;
        let hooks = self.committed_hooks.clone();
        self.stage_candidate_output(&raw_out, &hooks)?;
        let pending = self.pending.as_ref().unwrap();
        let frame = self.build_frame(
            pending.rev,
            self.committed_rev,
            0,
            self.attempt,
            is_final_from_json(&raw_out),
            &pending.tree,
        )?;
        Ok(json!({ "frame": frame }))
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
                format!(
                    "accept rev {rev} != pending rev {}",
                    self.pending.as_ref().unwrap().rev
                ),
            ));
        }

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
                .map_err(|e| map_js_error(&ctx, &self.guard, "ui.tx", e, &[]))
        })?;
        let parsed: Value = serde_json::from_str(&accept_out)
            .map_err(|e| UiFailure::new("ui.tx", "E_INVALID_JSON", e.to_string()))?;
        let actions_val = parsed.get("actions").cloned().unwrap_or(json!([]));
        let actions: Vec<Action> = serde_json::from_value(actions_val)
            .map_err(|e| UiFailure::new("ui.tx", "E_INVALID_ACTION", e.to_string()))?;
        for act in &actions {
            validate_action(act)?;
        }

        self.committed_rev = pending.rev;
        self.path_to_id = pending.path_to_id;
        self.id_to_path = pending.id_to_path;
        self.committed_hooks = pending.hooks;
        for k in pending.edited_keys {
            if let Some(node) = find_node_by_key(&pending.tree, &k) {
                self.edited_input_keys.insert(k, node.node_type.clone());
            }
        }
        self.committed_tree = Some(pending.tree);
        Ok(json!({ "actions": actions }))
    }

    fn handle_reject(&mut self, rev: u64) -> Result<Value, UiFailure> {
        if let Some(pending) = &self.pending {
            if pending.rev == rev {
                self.pending = None;
            }
        }
        let _ = self.context.with(|ctx| -> rquickjs::Result<()> {
            if let Some(eng) = &self.engine {
                let obj = eng.clone().restore(&ctx)?;
                let func: Function = obj.get("reject")?;
                let _: String = func.call((rev as f64,))?;
            }
            Ok(())
        });
        Ok(json!({ "rev": self.committed_rev }))
    }

    fn call_engine_discard(&self) -> Result<(), UiFailure> {
        self.context.with(|ctx| {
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
                    .map_err(|e| map_js_error(&ctx, &self.guard, "ui.tx", e, &[]))?;
            }
            Ok(())
        })
    }

    fn stage_candidate_output(
        &mut self,
        raw_out: &str,
        hooks: &[HookSig],
    ) -> Result<(), UiFailure> {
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

        let mut next_path_to_id = self.path_to_id.clone();
        let mut next_id_to_path = self.id_to_path.clone();
        let tree = self.build_ui_node(raw_tree, &mut next_path_to_id, &mut next_id_to_path)?;

        // Verify edited input keys are not silently dropped or type-changed during hot-update.
        if !self.edited_input_keys.is_empty()
            && parsed.get("final").and_then(Value::as_bool) == Some(true)
        {
            for (edited_key, expected_type) in &self.edited_input_keys {
                match find_node_by_key(&tree, edited_key) {
                    Some(n) if &n.node_type == expected_type => {}
                    Some(_) => {
                        let _ = self.call_engine_discard();
                        return Err(UiFailure::new(
                            "ui.reconciler",
                            "E_EDIT_CONFLICT",
                            format!("edited input \"{edited_key}\" changed type"),
                        ));
                    }
                    None => {
                        let _ = self.call_engine_discard();
                        return Err(UiFailure::new(
                            "ui.reconciler",
                            "E_EDIT_CONFLICT",
                            format!("edited input \"{edited_key}\" was removed by update"),
                        ));
                    }
                }
            }
        }

        validate_tree(&tree)?;

        let actions_val = parsed.get("actions").cloned().unwrap_or(json!([]));
        let actions: Vec<Action> = serde_json::from_value(actions_val)
            .map_err(|e| UiFailure::new("ui.reconciler", "E_INVALID_ACTION", e.to_string()))?;
        for act in &actions {
            validate_action(act)?;
        }

        self.committed_checkpoint = Some(cp_json);
        self.pending = Some(PendingTx {
            rev,
            tree,
            path_to_id: next_path_to_id,
            id_to_path: next_id_to_path,
            actions,
            edited_keys: HashSet::new(),
            hooks: hooks.to_vec(),
        });
        Ok(())
    }

    fn build_ui_node(
        &mut self,
        raw: &Value,
        path_to_id: &mut HashMap<String, String>,
        id_to_path: &mut HashMap<String, String>,
    ) -> Result<UiNode, UiFailure> {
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

        // Build stable event tokens bound to node id + event name.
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
                children.push(self.build_ui_node(ch, path_to_id, id_to_path)?);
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

    fn build_frame(
        &self,
        rev: u64,
        base_rev: u64,
        through_event: u64,
        attempt: u8,
        is_final: bool,
        new_tree: &UiNode,
    ) -> Result<Frame, UiFailure> {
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
                root: new_tree.clone(),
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

        if let Some(old_tree) = &self.committed_tree {
            if old_tree.id == new_tree.id && old_tree.node_type == new_tree.node_type {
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
                    validate_frame(&patch_frame)?;
                    return Ok(patch_frame);
                }
            }
        }
        validate_frame(&tree_frame)?;
        Ok(tree_frame)
    }

    #[cfg(test)]
    pub(crate) fn eval_raw_for_security_test(&self, code: &str) -> Result<String, UiFailure> {
        self.guard.arm_step(Instant::now() + VM_STEP_BUDGET);
        self.context.with(|ctx| {
            let val: rquickjs::Value = ctx
                .eval(code)
                .map_err(|e| map_js_error(&ctx, &self.guard, "ui.test", e, &[]))?;
            Ok(format!("{:?}", val))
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

fn is_final_from_json(raw: &str) -> bool {
    serde_json::from_str::<Value>(raw)
        .ok()
        .and_then(|v| v.get("final").and_then(Value::as_bool))
        .unwrap_or(false)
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

fn find_node_by_key<'a>(node: &'a UiNode, key: &str) -> Option<&'a UiNode> {
    if node.key == key {
        return Some(node);
    }
    for ch in &node.children {
        if let Some(found) = find_node_by_key(ch, key) {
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
            super::protocol::validate_slider_alignment(min, max, step, *v)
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

fn map_js_error(
    ctx: &rquickjs::Ctx<'_>,
    guard: &InterruptGuard,
    stage: &str,
    err: rquickjs::Error,
    _spans: &[SpanMap],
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
            return f;
        }
        let msg = obj
            .get::<_, String>("message")
            .unwrap_or_else(|_| err.to_string());
        let name = obj
            .get::<_, String>("name")
            .unwrap_or_else(|_| "Error".into());
        if msg.contains("out of memory") || name.contains("InternalError") && msg.contains("memory")
        {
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
    } else if s.contains("interrupted") {
        UiFailure::new(stage, "E_TIMEOUT", s)
    } else {
        UiFailure::new(stage, "E_JS_ERROR", s)
    }
}
