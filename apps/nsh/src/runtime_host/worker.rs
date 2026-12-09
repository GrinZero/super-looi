//! Dedicated OS thread hosting Runtime VM #2 (`rquickjs::AsyncRuntime` + single-thread Tokio).
//! Drives JS promises/timers via `AsyncRuntime::drive()` so concurrent Agent lanes, Voice
//! orchestration, RPC calls, and native I/O never deadlock or stall UI VM #1.

use rquickjs::{AsyncContext, AsyncRuntime, Function, Module, prelude::Async};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::sync::{broadcast, mpsc, oneshot};

use super::{native_bindings, net, plugin_loader, timers};

const WORKER_STACK_SIZE: usize = 8 * 1024 * 1024;
const WORKER_MEMORY_LIMIT: usize = 256 * 1024 * 1024;
const WORKER_MAX_STACK_SIZE: usize = 4 * 1024 * 1024;
const COALESCE_WINDOW_MS: u64 = 16;
const COALESCE_MAX_BATCH: usize = 64;

pub(crate) struct RpcRequest {
    pub(crate) method: String,
    pub(crate) params_json: String,
    pub(crate) reply: oneshot::Sender<Result<String, String>>,
}

pub(crate) enum WorkerControl {
    Rpc(RpcRequest),
    UiReply {
        request_id: String,
        result_json: String,
    },
    Shutdown,
}

#[derive(Clone)]
pub(crate) struct WorkerConfig {
    pub(crate) data_dir: PathBuf,
    pub(crate) platform_os: String,
    pub(crate) source: String,
    pub(crate) boot_options_json: String,
}

struct EmittedEvent {
    payload: String,
    urgent: bool,
    coalesce_key: Option<String>,
}

pub(crate) struct WorkerHandle {
    pub(crate) control_tx: mpsc::UnboundedSender<WorkerControl>,
    pub(crate) interrupt: Arc<AtomicBool>,
    pub(crate) alive: Arc<AtomicBool>,
    thread: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl WorkerHandle {
    pub(crate) fn shutdown(&self) {
        // Send graceful shutdown signal without flipping `interrupt` prematurely so the worker
        // can asynchronously flush SQLite Write-Behind buffers and close services before exit.
        let _ = self.control_tx.send(WorkerControl::Shutdown);
        if let Some(handle) = self.thread.lock().unwrap().take() {
            let _ = handle.join();
        }
    }
}

pub(crate) fn spawn_worker(
    config: WorkerConfig,
    event_tx: broadcast::Sender<String>,
    ui_req_tx: broadcast::Sender<String>,
    on_exit: Arc<dyn Fn(Option<String>) + Send + Sync>,
) -> Result<(WorkerHandle, oneshot::Receiver<Result<(), String>>), String> {
    let (control_tx, control_rx) = mpsc::unbounded_channel::<WorkerControl>();
    let (ready_tx, ready_rx) = oneshot::channel::<Result<(), String>>();
    let interrupt = Arc::new(AtomicBool::new(false));
    let alive = Arc::new(AtomicBool::new(true));

    let thread_interrupt = interrupt.clone();
    let thread_alive = alive.clone();

    let join = std::thread::Builder::new()
        .name("looi-runtime-vm".into())
        .stack_size(WORKER_STACK_SIZE)
        .spawn(move || {
            let result = run_worker_thread(
                config,
                control_rx,
                event_tx,
                ui_req_tx,
                thread_interrupt,
                ready_tx,
            );
            thread_alive.store(false, Ordering::Release);
            let exit_err = result.err();
            on_exit(exit_err);
        })
        .map_err(|e| format!("runtime_host.spawn: {e}"))?;

    Ok((
        WorkerHandle {
            control_tx,
            interrupt,
            alive,
            thread: Mutex::new(Some(join)),
        },
        ready_rx,
    ))
}

fn run_worker_thread(
    config: WorkerConfig,
    control_rx: mpsc::UnboundedReceiver<WorkerControl>,
    event_tx: broadcast::Sender<String>,
    ui_req_tx: broadcast::Sender<String>,
    interrupt: Arc<AtomicBool>,
    ready_tx: oneshot::Sender<Result<(), String>>,
) -> Result<(), String> {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("runtime_host.tokio: {e}"))?;
    let local = tokio::task::LocalSet::new();
    local.block_on(
        &rt,
        run_worker_async(config, control_rx, event_tx, ui_req_tx, interrupt, ready_tx),
    )
}

async fn run_worker_async(
    config: WorkerConfig,
    mut control_rx: mpsc::UnboundedReceiver<WorkerControl>,
    event_tx: broadcast::Sender<String>,
    ui_req_tx: broadcast::Sender<String>,
    interrupt: Arc<AtomicBool>,
    ready_tx: oneshot::Sender<Result<(), String>>,
) -> Result<(), String> {
    let runtime = AsyncRuntime::new().map_err(|e| format!("runtime_host.vm: {e}"))?;
    runtime.set_memory_limit(WORKER_MEMORY_LIMIT).await;
    runtime.set_max_stack_size(WORKER_MAX_STACK_SIZE).await;
    let interrupt_flag = interrupt.clone();
    runtime
        .set_interrupt_handler(Some(Box::new(move || {
            interrupt_flag.load(Ordering::Acquire)
        })))
        .await;
    runtime
        .set_loader(quickjs_jit_stdlib::resolver(), quickjs_jit_stdlib::loader())
        .await;

    let context = AsyncContext::full(&runtime)
        .await
        .map_err(|e| format!("runtime_host.ctx: {e}"))?;

    let pending_rpcs: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<String, String>>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let pending_ui_reqs: Arc<Mutex<HashMap<String, oneshot::Sender<String>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let next_rpc_id = Arc::new(AtomicU64::new(1));

    // Coalesced event pipeline: buffers streaming events for 16ms and flushes urgent ones immediately.
    let (coalesce_tx, mut coalesce_rx) = mpsc::unbounded_channel::<EmittedEvent>();
    let coalesce_event_tx = event_tx.clone();
    let coalescer_task = tokio::task::spawn_local(async move {
        let mut buffer: Vec<String> = Vec::with_capacity(COALESCE_MAX_BATCH);
        let mut keyed_index: HashMap<String, usize> = HashMap::new();
        let mut flush_deadline: Option<tokio::time::Instant> = None;

        let flush = |buf: &mut Vec<String>,
                     keys: &mut HashMap<String, usize>,
                     tx: &broadcast::Sender<String>| {
            if buf.is_empty() {
                return;
            }
            let mut batch =
                String::with_capacity(buf.iter().map(|s| s.len() + 2).sum::<usize>() + 2);
            batch.push('[');
            for (idx, item) in buf.iter().enumerate() {
                if idx > 0 {
                    batch.push(',');
                }
                batch.push_str(item);
            }
            batch.push(']');
            buf.clear();
            keys.clear();
            let _ = tx.send(batch);
        };

        loop {
            if let Some(deadline) = flush_deadline {
                tokio::select! {
                    _ = tokio::time::sleep_until(deadline) => {
                        flush(&mut buffer, &mut keyed_index, &coalesce_event_tx);
                        flush_deadline = None;
                    }
                    maybe_ev = coalesce_rx.recv() => {
                        match maybe_ev {
                            Some(ev) => {
                                push_coalesced(&mut buffer, &mut keyed_index, ev.payload, ev.coalesce_key);
                                if ev.urgent || buffer.len() >= COALESCE_MAX_BATCH {
                                    flush(&mut buffer, &mut keyed_index, &coalesce_event_tx);
                                    flush_deadline = None;
                                }
                            }
                            None => {
                                flush(&mut buffer, &mut keyed_index, &coalesce_event_tx);
                                break;
                            }
                        }
                    }
                }
            } else {
                match coalesce_rx.recv().await {
                    Some(ev) => {
                        push_coalesced(&mut buffer, &mut keyed_index, ev.payload, ev.coalesce_key);
                        if ev.urgent || buffer.len() >= COALESCE_MAX_BATCH {
                            flush(&mut buffer, &mut keyed_index, &coalesce_event_tx);
                        } else {
                            flush_deadline = Some(
                                tokio::time::Instant::now()
                                    + Duration::from_millis(COALESCE_WINDOW_MS),
                            );
                        }
                    }
                    None => break,
                }
            }
        }
    });

    // Install stdlib, NodeCompat Bridge, HTTP/WS, plugin loader, and RPC/Event hooks.
    let boot_pending_rpcs = pending_rpcs.clone();
    let boot_pending_ui = pending_ui_reqs.clone();
    let boot_coalesce_tx = coalesce_tx.clone();
    let boot_ui_req_tx = ui_req_tx.clone();
    let boot_data_dir = config.data_dir.clone();
    let boot_platform_os = config.platform_os.clone();
    let boot_options = config.boot_options_json.clone();

    let mut native_guard: Option<native_bindings::NativeServicesGuard> = None;
    let mut net_guard: Option<net::WorkerNetGuard> = None;
    let vm_timers = timers::VmTimers::new();
    let (timer_fire_tx, mut timer_fire_rx) = mpsc::unbounded_channel::<u64>();
    let setup_timers = vm_timers.clone();
    let setup_timer_tx = timer_fire_tx.clone();

    let setup_res: Result<(), String> = context
        .with(|ctx| {
            quickjs_jit_stdlib::init(&ctx)?;
            quickjs_jit_stdlib::abort::init(&ctx)?;
            quickjs_jit_stdlib::stream_web::init(&ctx)?;
            timers::install(&ctx, setup_timers, setup_timer_tx)?;

            let guard = native_bindings::install(&ctx, &boot_data_dir, &boot_platform_os)?;
            native_guard = Some(guard);
            let net_g = net::install(&ctx)?;
            net_guard = Some(net_g);
            plugin_loader::install(&ctx, boot_data_dir.clone())?;

            ctx.globals().set("__looi_boot_options", boot_options)?;
            ctx.globals().set(
                "__nsh_print",
                Function::new(ctx.clone(), |msg: String| {
                    eprintln!("[looi-runtime-vm] {msg}");
                })?,
            )?;

            // JS -> Rust RPC completion callback
            let rpcs = boot_pending_rpcs.clone();
            ctx.globals().set(
                "__looi_rpc_reply",
                Function::new(
                    ctx.clone(),
                    move |id: f64, ok: bool, payload: String| {
                        let key = id as u64;
                        if let Some(tx) = rpcs.lock().unwrap().remove(&key) {
                            let res = if ok { Ok(payload) } else { Err(payload) };
                            let _ = tx.send(res);
                        }
                    },
                )?,
            )?;

            // JS -> Rust coalesced event emitter
            let ev_tx = boot_coalesce_tx.clone();
            ctx.globals().set(
                "__looi_emit_event",
                Function::new(
                    ctx.clone(),
                    move |payload: String, urgent: Option<bool>, coalesce_key: Option<String>| {
                        let _ = ev_tx.send(EmittedEvent {
                            payload,
                            urgent: urgent.unwrap_or(false),
                            coalesce_key: coalesce_key.filter(|k| !k.is_empty()),
                        });
                    },
                )?,
            )?;

            // JS -> UI reverse RPC (e.g., openUrl, OAuthSafariBrowser, MiotLoginBrowser)
            let ui_reqs = boot_pending_ui.clone();
            let ui_tx = boot_ui_req_tx.clone();
            ctx.globals().set(
                "__looi_ui_request",
                Function::new(
                    ctx.clone(),
                    Async(move |method: String, payload_json: String| {
                        let ui_reqs = ui_reqs.clone();
                        let ui_tx = ui_tx.clone();
                        async move {
                            let request_id = uuid::Uuid::new_v4().to_string();
                            let (tx, rx) = oneshot::channel::<String>();
                            ui_reqs.lock().unwrap().insert(request_id.clone(), tx);
                            let envelope = json!({
                                "id": request_id,
                                "method": method,
                                "payload": serde_json::from_str::<Value>(&payload_json)
                                    .unwrap_or(Value::String(payload_json)),
                            })
                            .to_string();
                            if ui_tx.send(envelope).is_err() {
                                ui_reqs.lock().unwrap().remove(&request_id);
                                return json!({
                                    "error": "ERR_UI_DETACHED: no UI subscriber attached for modal request"
                                })
                                .to_string();
                            }
                            match tokio::time::timeout(Duration::from_secs(300), rx).await {
                                Ok(Ok(reply)) => reply,
                                Ok(Err(_)) => {
                                    json!({ "error": "ERR_UI_CANCELLED: UI request channel closed" })
                                        .to_string()
                                }
                                Err(_) => {
                                    ui_reqs.lock().unwrap().remove(&request_id);
                                    json!({ "error": "ERR_UI_TIMEOUT: UI request timed out" })
                                        .to_string()
                                }
                            }
                        }
                    }),
                )?,
            )?;

            Ok(())
        })
        .await
        .map_err(|e: rquickjs::Error| format!("runtime_host.setup: {e}"));

    if let Err(err) = setup_res {
        let _ = ready_tx.send(Err(err.clone()));
        if let Some(guard) = native_guard {
            guard.close();
        }
        return Err(err);
    }

    // Evaluate the worker bundle module without holding the runtime lock across top-level awaits,
    // so per-VM timers and async native operations work even during boot.
    let (boot_tx, mut boot_rx) = oneshot::channel::<Result<(), String>>();
    let boot_tx_slot: Arc<Mutex<Option<oneshot::Sender<Result<(), String>>>>> =
        Arc::new(Mutex::new(Some(boot_tx)));
    let boot_tx_cb = boot_tx_slot.clone();

    let eval_start_res: Result<(), String> = context
        .with(|ctx| {
            let boot_fn = Function::new(ctx.clone(), move |ok: bool, err: Option<String>| {
                if let Some(tx) = boot_tx_cb.lock().unwrap().take() {
                    if ok {
                        let _ = tx.send(Ok(()));
                    } else {
                        let _ = tx.send(Err(err.unwrap_or_else(|| "worker boot failed".into())));
                    }
                }
            })
            .map_err(|e| format_js_exception(&ctx, e))?;
            ctx.globals()
                .set("__looi_boot_done", boot_fn)
                .map_err(|e| format_js_exception(&ctx, e))?;

            let promise = Module::evaluate(ctx.clone(), "looi-runtime-worker.mjs", config.source)
                .map_err(|e| format_js_exception(&ctx, e))?;
            ctx.globals()
                .set("__looi_boot_promise", promise)
                .map_err(|e| format_js_exception(&ctx, e))?;
            ctx.eval::<(), _>(
                r#"
                Promise.resolve(globalThis.__looi_boot_promise).then(
                  () => {
                    delete globalThis.__looi_boot_promise;
                    globalThis.__looi_boot_done(true, null);
                  },
                  (e) => {
                    delete globalThis.__looi_boot_promise;
                    const msg = e && typeof e === "object" && e.stack ? String(e.stack) : String(e);
                    globalThis.__looi_boot_done(false, msg);
                  }
                );
                "#,
            )
            .map_err(|e| format_js_exception(&ctx, e))?;
            while ctx.execute_pending_job() {}
            Ok(())
        })
        .await;

    // Drive the JS event loop concurrently right away so boot-time promises and timers run freely.
    let drive_task = tokio::task::spawn_local(runtime.drive());

    let eval_res: Result<(), String> = match eval_start_res {
        Err(err) => Err(err),
        Ok(()) => loop {
            tokio::select! {
                res = &mut boot_rx => {
                    break match res {
                        Ok(inner) => inner,
                        Err(_) => Err("worker boot channel dropped before completion".into()),
                    };
                }
                maybe_timer = timer_fire_rx.recv() => {
                    if let Some(timer_id) = maybe_timer {
                        context
                            .with(|ctx| {
                                timers::fire_in_ctx(&ctx, timer_id);
                            })
                            .await;
                    }
                }
            }
        },
    };

    if let Err(err) = eval_res {
        let _ = ready_tx.send(Err(err.clone()));
        vm_timers.cancel_all();
        drop(timer_fire_tx);
        let _ = context
            .with(|ctx| {
                if let Ok(clear_timers) =
                    ctx.globals().get::<_, Function>("__looi_clear_all_timers")
                {
                    let _ = clear_timers.call::<_, ()>(());
                }
            })
            .await;
        interrupt.store(true, Ordering::Release);
        drive_task.abort();
        let _ = drive_task.await;
        if let Some(guard) = native_guard {
            guard.close();
        }
        drop(context);
        runtime.run_gc().await;
        drop(coalesce_tx);
        coalescer_task.abort();
        return Err(err);
    }

    let _ = ready_tx.send(Ok(()));

    // Main control loop: non-blocking dispatch into QuickJS for both RPCs and per-VM timers.
    loop {
        tokio::select! {
            maybe_timer = timer_fire_rx.recv() => {
                if let Some(timer_id) = maybe_timer {
                    context
                        .with(|ctx| {
                            timers::fire_in_ctx(&ctx, timer_id);
                        })
                        .await;
                }
            }
            maybe_cmd = control_rx.recv() => {
                let Some(cmd) = maybe_cmd else { break };
                match cmd {
                    WorkerControl::Rpc(req) => {
                        let id = next_rpc_id.fetch_add(1, Ordering::Relaxed);
                        pending_rpcs.lock().unwrap().insert(id, req.reply);
                        let dispatch_err: Option<String> = context
                            .with(|ctx| {
                                let globals = ctx.globals();
                                let Ok(dispatch) = globals.get::<_, Function>("__looi_rpc_dispatch") else {
                                    return Some("ERR_RPC_NOT_READY: __looi_rpc_dispatch is not registered".to_owned());
                                };
                                if let Err(err) = dispatch.call::<_, ()>((id as f64, req.method, req.params_json)) {
                                    return Some(format_js_exception(&ctx, err));
                                }
                                while ctx.execute_pending_job() {}
                                None
                            })
                            .await;
                        if let Some(err) = dispatch_err {
                            if let Some(tx) = pending_rpcs.lock().unwrap().remove(&id) {
                                let _ = tx.send(Err(err));
                            }
                        }
                    }
                    WorkerControl::UiReply {
                        request_id,
                        result_json,
                    } => {
                        if let Some(tx) = pending_ui_reqs.lock().unwrap().remove(&request_id) {
                            let _ = tx.send(result_json);
                        }
                    }
                    WorkerControl::Shutdown => {
                        break;
                    }
                }
            }
        }
    }

    // Gracefully invoke async `__looi_shutdown` while `drive_task` and timers are still active
    // so SQLite Write-Behind flushes and plugins/voice close cleanly before native teardown.
    let (shutdown_done_tx, mut shutdown_done_rx) = oneshot::channel::<()>();
    let shutdown_tx_slot: Arc<Mutex<Option<oneshot::Sender<()>>>> =
        Arc::new(Mutex::new(Some(shutdown_done_tx)));
    let has_shutdown_hook = context
        .with(|ctx| {
            let tx_cb = shutdown_tx_slot.clone();
            if let Ok(done_fn) = Function::new(ctx.clone(), move || {
                if let Some(tx) = tx_cb.lock().unwrap().take() {
                    let _ = tx.send(());
                }
            }) {
                let _ = ctx.globals().set("__looi_shutdown_done", done_fn);
            }
            if let Ok(shutdown_fn) = ctx.globals().get::<_, Function>("__looi_shutdown") {
                let _ = shutdown_fn.call::<_, ()>(());
                while ctx.execute_pending_job() {}
                true
            } else {
                false
            }
        })
        .await;

    if has_shutdown_hook {
        let deadline = tokio::time::sleep(Duration::from_secs(2));
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                _ = &mut shutdown_done_rx => break,
                _ = &mut deadline => break,
                maybe_timer = timer_fire_rx.recv() => {
                    if let Some(timer_id) = maybe_timer {
                        context
                            .with(|ctx| {
                                timers::fire_in_ctx(&ctx, timer_id);
                            })
                            .await;
                    }
                }
            }
        }
    }

    // Cancel all remaining timers and inflight network connections before dropping the VM.
    vm_timers.cancel_all();
    drop(timer_fire_tx);
    if let Some(guard) = net_guard {
        guard.close_all();
    }
    let _ = context
        .with(|ctx| {
            if let Ok(clear_timers) = ctx.globals().get::<_, Function>("__looi_clear_all_timers") {
                let _ = clear_timers.call::<_, ()>(());
            }
            while ctx.execute_pending_job() {}
        })
        .await;

    // Reject any still-pending RPCs cleanly.
    for (_, tx) in pending_rpcs.lock().unwrap().drain() {
        let _ = tx.send(Err("ERR_RUNTIME_SHUTDOWN: runtime worker stopped".into()));
    }
    for (_, tx) in pending_ui_reqs.lock().unwrap().drain() {
        let _ = tx.send(json!({ "error": "ERR_RUNTIME_SHUTDOWN" }).to_string());
    }

    interrupt.store(true, Ordering::Release);
    drive_task.abort();
    let _ = drive_task.await;
    if let Some(guard) = native_guard {
        guard.close();
    }
    drop(context);
    runtime.run_gc().await;
    drop(coalesce_tx);
    coalescer_task.abort();
    Ok(())
}

fn push_coalesced(
    buffer: &mut Vec<String>,
    keyed_index: &mut HashMap<String, usize>,
    payload: String,
    coalesce_key: Option<String>,
) {
    if let Some(key) = coalesce_key {
        if let Some(&idx) = keyed_index.get(&key) {
            if let Some(slot) = buffer.get_mut(idx) {
                *slot = payload;
                return;
            }
        }
        let idx = buffer.len();
        buffer.push(payload);
        keyed_index.insert(key, idx);
    } else {
        buffer.push(payload);
    }
}

fn format_js_exception(ctx: &rquickjs::Ctx<'_>, fallback: rquickjs::Error) -> String {
    let exc = ctx.catch();
    if let Some(obj) = exc.as_object() {
        let msg = obj.get::<_, String>("message").ok();
        let stack = obj.get::<_, String>("stack").ok();
        match (msg, stack) {
            (Some(m), Some(s)) if !s.is_empty() => return format!("{m}\n{s}"),
            (Some(m), _) => return m,
            (_, Some(s)) if !s.is_empty() => return s,
            _ => {}
        }
    }
    fallback.to_string()
}
