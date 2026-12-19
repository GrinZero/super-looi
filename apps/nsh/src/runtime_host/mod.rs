//! Process-global singleton coordinator for Runtime VM #2 (`LooiRuntimeHost`).
//! Keyed by canonical `data_dir` so production apps preserve one resilient background VM across
//! UI Surface recreations and backgrounding while parallel tests stay fully isolated.

pub(crate) mod native_bindings;
pub(crate) mod net;
pub(crate) mod plugin_loader;
pub(crate) mod services_media;
pub(crate) mod services_sys;
pub(crate) mod timers;
pub(crate) mod worker;

use nsh_core::prelude::*;
use serde_json::json;
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc, Mutex, OnceLock, Weak,
        atomic::{AtomicU32, Ordering},
    },
};
use tokio::sync::{broadcast, oneshot};

use worker::{RpcRequest, WorkerConfig, WorkerControl, WorkerHandle, spawn_worker};

include!(concat!(env!("OUT_DIR"), "/runtime-worker-bundle.rs"));

const EVENT_CHANNEL_CAPACITY: usize = 512;
const UI_REQ_CHANNEL_CAPACITY: usize = 64;

#[derive(Clone)]
struct RuntimeCoordinator {
    data_dir: PathBuf,
    platform_os: String,
    event_tx: broadcast::Sender<String>,
    ui_req_tx: broadcast::Sender<String>,
    lifecycle_lock: Arc<tokio::sync::Mutex<()>>,
    state: Arc<Mutex<CoordinatorState>>,
    restart_count: Arc<AtomicU32>,
}

struct CoordinatorState {
    generation: u64,
    handle: Option<WorkerHandle>,
    last_source: Option<String>,
    explicit_source: bool,
    last_boot_options: String,
    status: &'static str,
    last_error: Option<String>,
}

static RUNTIMES: OnceLock<Mutex<HashMap<PathBuf, Weak<RuntimeCoordinator>>>> = OnceLock::new();

fn registry() -> &'static Mutex<HashMap<PathBuf, Weak<RuntimeCoordinator>>> {
    RUNTIMES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn resolve_dev_worker_disk_source() -> Option<Result<String, String>> {
    let path = {
        #[cfg(debug_assertions)]
        {
            std::env::var("LOOI_RUNTIME_WORKER_PATH")
                .ok()
                .filter(|v| !v.is_empty())
                .or_else(|| bundled_dev_worker_path().map(str::to_owned))
        }
        #[cfg(not(debug_assertions))]
        {
            bundled_dev_worker_path().map(str::to_owned)
        }
    }?;
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return None;
    }
    Some(
        std::fs::read_to_string(&p)
            .map_err(|e| format!("runtime_host.worker_path {}: {e}", p.display())),
    )
}

fn resolve_default_worker_source() -> Result<String, String> {
    if let Some(res) = resolve_dev_worker_disk_source() {
        return res;
    }
    if let Some(bundled) = bundled_runtime_worker_source() {
        return Ok(bundled.to_owned());
    }
    Err("runtime_host.bundle: looi-runtime-worker.js is not bundled; pass source explicitly or run buildRuntime".into())
}

impl RuntimeCoordinator {
    fn get_or_create(data_dir: PathBuf, platform_os: String) -> Arc<Self> {
        let canonical = std::fs::canonicalize(&data_dir).unwrap_or(data_dir);
        let mut map = registry().lock().unwrap();
        if let Some(existing) = map.get(&canonical).and_then(Weak::upgrade) {
            return existing;
        }
        let (event_tx, _) = broadcast::channel(EVENT_CHANNEL_CAPACITY);
        let (ui_req_tx, _) = broadcast::channel(UI_REQ_CHANNEL_CAPACITY);
        let coord = Arc::new(Self {
            data_dir: canonical.clone(),
            platform_os,
            event_tx,
            ui_req_tx,
            lifecycle_lock: Arc::new(tokio::sync::Mutex::new(())),
            state: Arc::new(Mutex::new(CoordinatorState {
                generation: 0,
                handle: None,
                last_source: None,
                explicit_source: false,
                last_boot_options: "{}".into(),
                status: "idle",
                last_error: None,
            })),
            restart_count: Arc::new(AtomicU32::new(0)),
        });
        map.insert(canonical, Arc::downgrade(&coord));
        coord
    }

    async fn ensure_started(
        self: &Arc<Self>,
        source_override: Option<String>,
        boot_options_json: Option<String>,
    ) -> Result<(), String> {
        let _lifecycle = self.lifecycle_lock.lock().await;
        self.ensure_started_locked(source_override, boot_options_json)
            .await
    }

    async fn ensure_started_locked(
        self: &Arc<Self>,
        source_override: Option<String>,
        boot_options_json: Option<String>,
    ) -> Result<(), String> {
        // When built for `dev` (or debug tests), detect updated worker bundles on disk so
        // UI hot reloads automatically pick up runtime/worker changes without rebuilding host.
        let hot_reloaded_source: Option<String> = {
            let (is_running_default, current_source) = {
                let guard = self.state.lock().unwrap();
                let alive = guard.status == "running"
                    && guard
                        .handle
                        .as_ref()
                        .is_some_and(|h| h.alive.load(Ordering::Acquire));
                (
                    alive && source_override.is_none() && !guard.explicit_source,
                    guard.last_source.clone(),
                )
            };
            if is_running_default {
                match resolve_dev_worker_disk_source() {
                    Some(Ok(fresh)) if current_source.as_deref() != Some(fresh.as_str()) => {
                        eprintln!(
                            "[looi-runtime-vm] detected updated dev worker bundle; reloading VM #2"
                        );
                        self.shutdown_worker();
                        Some(fresh)
                    }
                    Some(Err(err)) => return Err(err),
                    _ => return Ok(()),
                }
            } else {
                None
            }
        };

        let (spawn_gen, ready_rx) = {
            let mut guard = self.state.lock().unwrap();
            if guard.status == "running" {
                if let Some(ref handle) = guard.handle {
                    if handle.alive.load(Ordering::Acquire) {
                        return Ok(());
                    }
                }
            }
            let explicit = source_override.is_some()
                || (hot_reloaded_source.is_none() && guard.explicit_source);
            let source = if let Some(src) = source_override {
                src
            } else if let Some(fresh) = hot_reloaded_source {
                fresh
            } else if guard.explicit_source {
                match guard.last_source.clone() {
                    Some(src) => src,
                    None => resolve_default_worker_source()?,
                }
            } else {
                resolve_default_worker_source()?
            };
            let boot_options = boot_options_json.unwrap_or_else(|| guard.last_boot_options.clone());
            guard.generation = guard.generation.wrapping_add(1);
            let spawn_gen = guard.generation;
            guard.last_source = Some(source.clone());
            guard.explicit_source = explicit;
            guard.last_boot_options = boot_options.clone();
            guard.status = "starting";
            guard.last_error = None;

            let weak_self = Arc::downgrade(self);
            let on_exit = Arc::new(move |err: Option<String>| {
                if let Some(coord) = weak_self.upgrade() {
                    let mut st = coord.state.lock().unwrap();
                    if st.generation != spawn_gen {
                        return;
                    }
                    if let Some(msg) = err {
                        st.status = "crashed";
                        st.last_error = Some(msg.clone());
                        let _ = coord.event_tx.send(
                            json!([{
                                "type": "runtime.crashed",
                                "reason": msg,
                                "restarts": coord.restart_count.load(Ordering::Relaxed),
                            }])
                            .to_string(),
                        );
                    } else if st.status != "crashed" {
                        st.status = "stopped";
                    }
                }
            });

            let (handle, ready_rx) = spawn_worker(
                WorkerConfig {
                    data_dir: self.data_dir.clone(),
                    platform_os: self.platform_os.clone(),
                    source,
                    boot_options_json: boot_options,
                },
                self.event_tx.clone(),
                self.ui_req_tx.clone(),
                on_exit,
            )?;
            guard.handle = Some(handle);
            (spawn_gen, ready_rx)
        };

        match ready_rx.await {
            Ok(Ok(())) => {
                let mut guard = self.state.lock().unwrap();
                if guard.generation == spawn_gen {
                    guard.status = "running";
                    guard.last_error = None;
                }
                Ok(())
            }
            Ok(Err(err)) => {
                let mut guard = self.state.lock().unwrap();
                if guard.generation == spawn_gen {
                    guard.status = "crashed";
                    guard.last_error = Some(err.clone());
                    guard.handle = None;
                }
                Err(err)
            }
            Err(_) => {
                let mut guard = self.state.lock().unwrap();
                if guard.generation == spawn_gen {
                    guard.status = "crashed";
                    guard.last_error = Some("runtime worker exited before ready".into());
                    guard.handle = None;
                }
                Err("runtime worker exited before ready".into())
            }
        }
    }

    async fn call(self: &Arc<Self>, method: String, params_json: String) -> Result<String, String> {
        let control_tx = {
            let guard = self.state.lock().unwrap();
            let handle = guard
                .handle
                .as_ref()
                .ok_or_else(|| "ERR_RUNTIME_NOT_STARTED: call start() first".to_owned())?;
            if !handle.alive.load(Ordering::Acquire) {
                return Err("ERR_RUNTIME_CRASHED: worker thread is not alive".into());
            }
            handle.control_tx.clone()
        };

        let (tx, rx) = oneshot::channel();
        control_tx
            .send(WorkerControl::Rpc(RpcRequest {
                method,
                params_json,
                reply: tx,
            }))
            .map_err(|_| "ERR_RUNTIME_DISCONNECTED: worker channel closed".to_owned())?;

        rx.await
            .map_err(|_| "ERR_RUNTIME_DISCONNECTED: worker dropped RPC reply".to_owned())?
    }

    fn reply_ui_request(&self, request_id: String, result_json: String) -> Result<(), String> {
        let guard = self.state.lock().unwrap();
        let handle = guard
            .handle
            .as_ref()
            .ok_or_else(|| "ERR_RUNTIME_NOT_STARTED".to_owned())?;
        handle
            .control_tx
            .send(WorkerControl::UiReply {
                request_id,
                result_json,
            })
            .map_err(|_| "ERR_RUNTIME_DISCONNECTED".to_owned())
    }

    async fn restart(self: &Arc<Self>) -> Result<(), String> {
        let _lifecycle = self.lifecycle_lock.lock().await;
        self.shutdown_worker();
        self.restart_count.fetch_add(1, Ordering::Relaxed);
        self.ensure_started_locked(None, None).await
    }

    fn shutdown_worker(&self) {
        let handle = {
            let mut guard = self.state.lock().unwrap();
            guard.status = "stopping";
            guard.handle.take()
        };
        if let Some(handle) = handle {
            handle.shutdown();
        }
        let mut guard = self.state.lock().unwrap();
        guard.status = "stopped";
    }

    fn health_json(&self) -> String {
        let guard = self.state.lock().unwrap();
        let alive = guard
            .handle
            .as_ref()
            .is_some_and(|h| h.alive.load(Ordering::Acquire));
        json!({
            "status": guard.status,
            "alive": alive,
            "restarts": self.restart_count.load(Ordering::Relaxed),
            "subscribers": self.event_tx.receiver_count(),
            "lastError": guard.last_error,
        })
        .to_string()
    }
}

/// Thin NSH handle in UI VM #1 connecting to the process-global singleton Runtime VM #2.
#[class]
pub struct LooiRuntimeHost {
    coordinator: Arc<RuntimeCoordinator>,
}

#[class]
impl LooiRuntimeHost {
    /// Create a handle bound to the process-global Runtime VM #2 for this App's data directory.
    pub fn new(sys: System) -> Result<Self, String> {
        let data = sys
            .data_dir
            .as_ref()
            .ok_or("ERR_ACCESS_DENIED: host has no app data directory")?;
        sys.access
            .authorize_file_with_paths(data, data, &sys.paths, true)
            .map_err(|e| format!("ERR_ACCESS_DENIED: {e:?}"))?;
        sys.access
            .authorize_file_with_paths(data, data, &sys.paths, false)
            .map_err(|e| format!("ERR_ACCESS_DENIED: {e:?}"))?;
        let coordinator = RuntimeCoordinator::get_or_create(data.clone(), sys.os.name().to_owned());
        Ok(Self { coordinator })
    }

    /// Start (or reattach to an already-running) Runtime VM #2 with the default bundled worker.
    pub async fn start(
        this: Instance<Self>,
        boot_options_json: Option<String>,
    ) -> Result<(), String> {
        let coord = this.with(|host| host.coordinator.clone());
        drop(this);
        background(async move { coord.ensure_started(None, boot_options_json).await })
            .await
            .map_err(|e| format!("runtime_host.start: {e:?}"))?
    }

    /// Start Runtime VM #2 with an explicit JS module source (used by tests and dev tooling).
    pub async fn start_with_source(
        this: Instance<Self>,
        source: String,
        boot_options_json: Option<String>,
    ) -> Result<(), String> {
        let coord = this.with(|host| host.coordinator.clone());
        drop(this);
        background(async move { coord.ensure_started(Some(source), boot_options_json).await })
            .await
            .map_err(|e| format!("runtime_host.start_with_source: {e:?}"))?
    }

    /// Execute an asynchronous JSON RPC command on Runtime VM #2 without blocking UI VM #1.
    pub async fn call(
        this: Instance<Self>,
        method: String,
        params_json: String,
    ) -> Result<String, String> {
        let coord = this.with(|host| host.coordinator.clone());
        drop(this);
        background(async move { coord.call(method, params_json).await })
            .await
            .map_err(|e| format!("runtime_host.call: {e:?}"))?
    }

    /// Subscribe to frame-coalesced JSON event batches pushed from Runtime VM #2.
    /// Zero polling; Stop holds only a Weak/oneshot signal (no strong ref to Callback)
    /// to avoid Rust-mediated JS GC cycles across Stop <-> RuntimeClient <-> Callback.
    pub fn on_events(&self, listener: Callback<String>, cx: CallCx<'_>) -> Stop {
        let mut rx = self.coordinator.event_tx.subscribe();
        let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
        cx.start(async move {
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    msg = rx.recv() => {
                        match msg {
                            Ok(batch_json) => listener.post(batch_json),
                            Err(broadcast::error::RecvError::Lagged(skipped)) => {
                                listener.post(
                                    json!([{
                                        "type": "runtime.events_lagged",
                                        "skipped": skipped,
                                    }])
                                    .to_string(),
                                );
                            }
                            Err(broadcast::error::RecvError::Closed) => break,
                        }
                    }
                }
            }
        });
        Stop::new(move || {
            let _ = stop_tx.send(());
        })
    }

    /// Subscribe to reverse-RPC UI requests (e.g., opening Safari OAuth or MIoT login modal).
    pub fn on_ui_request(&self, listener: Callback<String>, cx: CallCx<'_>) -> Stop {
        let mut rx = self.coordinator.ui_req_tx.subscribe();
        let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
        cx.start(async move {
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    msg = rx.recv() => {
                        match msg {
                            Ok(req_json) => listener.post(req_json),
                            Err(broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(broadcast::error::RecvError::Closed) => break,
                        }
                    }
                }
            }
        });
        Stop::new(move || {
            let _ = stop_tx.send(());
        })
    }

    /// Reply to a reverse-RPC UI request originated by Runtime VM #2.
    pub fn reply_ui_request(&self, request_id: String, result_json: String) -> Result<(), String> {
        self.coordinator.reply_ui_request(request_id, result_json)
    }

    /// Return current Runtime VM #2 health telemetry as a JSON string.
    pub fn health(&self) -> String {
        self.coordinator.health_json()
    }

    /// Restart Runtime VM #2 and wait until it finishes booting.
    pub async fn restart(this: Instance<Self>) -> Result<(), String> {
        let coord = this.with(|host| host.coordinator.clone());
        drop(this);
        background(async move { coord.restart().await })
            .await
            .map_err(|e| format!("runtime_host.restart: {e:?}"))?
    }

    /// Shut down Runtime VM #2 for this data directory.
    pub fn shutdown(&self) {
        self.coordinator.shutdown_worker();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn isolated_vm_runs_concurrent_rpc_timers_and_coalesced_events() {
        let dir = tempfile::tempdir().unwrap();
        let coord = RuntimeCoordinator::get_or_create(dir.path().to_path_buf(), "macos".into());
        let mut ev_rx = coord.event_tx.subscribe();

        let source = r#"
            globalThis.__looi_rpc_dispatch = (id, method, paramsJson) => {
                (async () => {
                    const params = JSON.parse(paramsJson || "{}");
                    if (method === "slow") {
                        await new Promise(r => setTimeout(r, 60));
                        __looi_rpc_reply(id, true, JSON.stringify({ order: "slow", tag: params.tag }));
                        return;
                    }
                    if (method === "fast") {
                        __looi_rpc_reply(id, true, JSON.stringify({ order: "fast", tag: params.tag }));
                        return;
                    }
                    if (method === "emit_burst") {
                        for (let i = 0; i < 5; i++) {
                            __looi_emit_event(JSON.stringify({ type: "audio.level", value: i }), false, "audio.level");
                        }
                        __looi_emit_event(JSON.stringify({ type: "state.ready" }), true, "");
                        __looi_rpc_reply(id, true, JSON.stringify({ ok: true }));
                        return;
                    }
                    if (method === "compat_sqlite") {
                        const open = JSON.parse(__nsh_compat(JSON.stringify({ op: "sqlite.open", path: ":memory:" })));
                        if (open.error) throw new Error(open.error);
                        const dbId = open.value;
                        JSON.parse(__nsh_compat(JSON.stringify({ op: "sqlite.exec", id: dbId, sql: "CREATE TABLE t(x INT); INSERT INTO t VALUES (42);" })));
                        const rows = JSON.parse(__nsh_compat(JSON.stringify({ op: "sqlite.all", id: dbId, sql: "SELECT x FROM t" })));
                        __looi_rpc_reply(id, true, JSON.stringify({ rows: rows.value }));
                        return;
                    }
                    __looi_rpc_reply(id, false, "unknown method: " + method);
                })().catch(e => __looi_rpc_reply(id, false, String(e)));
            };
        "#
        .to_owned();

        coord.ensure_started(Some(source), None).await.unwrap();

        // Concurrency: fast RPC must resolve without waiting for slow timer RPC.
        let c1 = coord.clone();
        let c2 = coord.clone();
        let slow_task =
            tokio::spawn(async move { c1.call("slow".into(), r#"{"tag":"A"}"#.into()).await });
        tokio::time::sleep(Duration::from_millis(5)).await;
        let fast_res = c2
            .call("fast".into(), r#"{"tag":"B"}"#.into())
            .await
            .unwrap();
        assert!(fast_res.contains("\"fast\""));
        let slow_res = slow_task.await.unwrap().unwrap();
        assert!(slow_res.contains("\"slow\""));

        // Event coalescing: 5 audio.level events with same coalesceKey collapse to 1 (latest value=4) + urgent state.ready.
        coord.call("emit_burst".into(), "{}".into()).await.unwrap();
        let batch_raw = tokio::time::timeout(Duration::from_secs(2), ev_rx.recv())
            .await
            .unwrap()
            .unwrap();
        let batch: Vec<serde_json::Value> = serde_json::from_str(&batch_raw).unwrap();
        assert_eq!(batch.len(), 2);
        assert_eq!(batch[0]["type"], "audio.level");
        assert_eq!(batch[0]["value"], 4);
        assert_eq!(batch[1]["type"], "state.ready");

        // SQLite WAL via VM #2's own Bridge.
        let sql_res = coord
            .call("compat_sqlite".into(), "{}".into())
            .await
            .unwrap();
        assert!(sql_res.contains("42"));

        // Process-global singleton reattach by same data_dir keeps the same live worker.
        let coord_reattach =
            RuntimeCoordinator::get_or_create(dir.path().to_path_buf(), "macos".into());
        assert!(Arc::ptr_eq(&coord, &coord_reattach));

        coord.shutdown_worker();
    }

    #[tokio::test]
    async fn isolated_vm_directly_invokes_native_services_without_ui_hop() {
        let dir = tempfile::tempdir().unwrap();
        // Use emulated os_name ("ios") on macOS host so vault uses isolated in-memory emulation.
        let coord = RuntimeCoordinator::get_or_create(dir.path().to_path_buf(), "ios".into());
        let source = r#"
            globalThis.__looi_rpc_dispatch = (id, method, paramsJson) => {
                (async () => {
                    if (method === "probe_native") {
                        const setRes = JSON.parse(__looi_native_sync("vault", "set", JSON.stringify({ key: "model", value: "secret-v1" })));
                        if (setRes.error) throw new Error(setRes.error);
                        const getRes = JSON.parse(__looi_native_sync("vault", "get", JSON.stringify({ key: "model" })));
                        const bleRes = JSON.parse(__looi_native_sync("ble", "status", "{}"));
                        const schedRes = JSON.parse(__looi_native_sync("schedule", "permissionStatus", "{}"));
                        const audioRes = JSON.parse(__looi_native_sync("audio", "status", "{}"));
                        const dmRes = JSON.parse(__looi_native_sync("device_motion", "availability", "{}"));
                        const roomRes = JSON.parse(await __looi_native_async("lan_room", "openLoopbackRoom", JSON.stringify({ requestedId: "test-room" })));
                        if (roomRes.error) throw new Error(roomRes.error);
                        __looi_native_sync("lan_room", "closeRoom", JSON.stringify({ roomId: roomRes.value.roomId }));
                        __looi_rpc_reply(id, true, JSON.stringify({
                            vault: getRes.value,
                            bleState: bleRes.value.state,
                            sched: schedRes.value,
                            audioState: audioRes.value.state,
                            dm: dmRes.value,
                            roomPort: roomRes.value.port,
                        }));
                        return;
                    }
                    __looi_rpc_reply(id, false, "unknown");
                })().catch(e => __looi_rpc_reply(id, false, String(e)));
            };
        "#
        .to_owned();
        coord.ensure_started(Some(source), None).await.unwrap();
        let out = coord
            .call("probe_native".into(), "{}".into())
            .await
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["vault"], "secret-v1");
        assert_eq!(parsed["bleState"], "disconnected");
        assert_eq!(parsed["audioState"], "idle");
        assert!(parsed["roomPort"].as_u64().unwrap_or(0) > 0);
        coord.shutdown_worker();
    }

    #[tokio::test]
    async fn real_looi_runtime_worker_boots_hydrates_and_executes_rpc() {
        let worker_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("generated/looi-runtime-worker.js");
        if !worker_path.is_file() {
            return;
        }
        let source = std::fs::read_to_string(&worker_path).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let coord = RuntimeCoordinator::get_or_create(dir.path().to_path_buf(), "ios".into());
        let mut ev_rx = coord.event_tx.subscribe();

        coord
            .ensure_started(Some(source), Some(r#"{"approvalMode":"ask"}"#.into()))
            .await
            .expect("real looi-runtime-worker.js should boot cleanly in VM #2");

        let hydrated_raw = coord
            .call("runtime.hydrate".into(), "{}".into())
            .await
            .expect("runtime.hydrate should succeed");
        let hydrated: serde_json::Value = serde_json::from_str(&hydrated_raw).unwrap();
        assert!(
            hydrated["uiSessionId"]
                .as_str()
                .is_some_and(|s| s.starts_with("ui_")),
            "expected uiSessionId, got: {hydrated}"
        );
        assert!(
            hydrated["plugins"]
                .as_array()
                .is_some_and(|arr| arr.iter().any(|p| p["id"] == "vision-person-tracker")),
            "expected builtin vision-person-tracker plugin"
        );
        assert!(hydrated["voiceState"]["phase"].is_string());

        // Exercise real SQLite WAL write + coalesced event stream inside VM #2.
        let created_raw = coord
            .call(
                "workItems.create".into(),
                serde_json::json!({
                    "input": {
                        "title": "Dual-VM smoke test item",
                        "summary": "Verify isolated VM #2 persistence",
                        "criteria": ["Runs off UI thread"]
                    }
                })
                .to_string(),
            )
            .await
            .expect("workItems.create should succeed");
        let created: serde_json::Value = serde_json::from_str(&created_raw).unwrap();
        assert_eq!(created["title"], "Dual-VM smoke test item");

        let list_raw = coord
            .call("workItems.list".into(), "{}".into())
            .await
            .expect("workItems.list should succeed");
        let list: serde_json::Value = serde_json::from_str(&list_raw).unwrap();
        assert_eq!(list.as_array().map(|a| a.len()), Some(1));

        // Ensure coalesced events arrived over broadcast channel.
        let batch_raw = tokio::time::timeout(Duration::from_secs(2), ev_rx.recv())
            .await
            .expect("expected event batch")
            .unwrap();
        assert!(batch_raw.starts_with('['));

        // Exercise UI lifecycle sync (background transition keeps VM #2 alive).
        coord
            .call(
                "runtime.syncUiContext".into(),
                r#"{"lifecycle":"background","activeSpace":"face"}"#.into(),
            )
            .await
            .expect("syncUiContext should succeed");
        let health: serde_json::Value = serde_json::from_str(&coord.health_json()).unwrap();
        assert_eq!(health["alive"], true);

        coord.shutdown_worker();
    }

    #[cfg(debug_assertions)]
    #[tokio::test]
    async fn dev_worker_hot_reloads_when_disk_bundle_changes() {
        let dir = tempfile::tempdir().unwrap();
        let bundle_path = dir.path().join("looi-runtime-worker.dev.js");
        let make_worker = |tag: &str| {
            format!(
                r#"
                globalThis.__looi_rpc_dispatch = (id, method) => {{
                    if (method === "version") {{
                        __looi_rpc_reply(id, true, JSON.stringify({{ tag: "{tag}" }}));
                        return;
                    }}
                    __looi_rpc_reply(id, false, "unknown");
                }};
                "#
            )
        };
        std::fs::write(&bundle_path, make_worker("v1")).unwrap();
        // SAFETY: unit test runs in isolation for this env key and restores it before exit.
        let prev = std::env::var_os("LOOI_RUNTIME_WORKER_PATH");
        unsafe { std::env::set_var("LOOI_RUNTIME_WORKER_PATH", &bundle_path) };

        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        let coord = RuntimeCoordinator::get_or_create(data_dir, "ios".into());

        coord.ensure_started(None, None).await.unwrap();
        let first: serde_json::Value =
            serde_json::from_str(&coord.call("version".into(), "{}".into()).await.unwrap())
                .unwrap();
        assert_eq!(first["tag"], "v1");

        // Update the worker file on disk and simulate a UI hot reload calling start().
        std::fs::write(&bundle_path, make_worker("v2")).unwrap();
        coord.ensure_started(None, None).await.unwrap();
        let second: serde_json::Value =
            serde_json::from_str(&coord.call("version".into(), "{}".into()).await.unwrap())
                .unwrap();
        assert_eq!(second["tag"], "v2");

        coord.shutdown_worker();
        match prev {
            Some(v) => unsafe { std::env::set_var("LOOI_RUNTIME_WORKER_PATH", v) },
            None => unsafe { std::env::remove_var("LOOI_RUNTIME_WORKER_PATH") },
        }
    }
}
