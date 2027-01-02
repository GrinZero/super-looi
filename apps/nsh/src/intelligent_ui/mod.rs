//! Super-LOOI Intelligent UI native host (`IntelligentUiHost`), process-global
//! single-live arbitration (`Supervisor`), and dedicated dormant worker thread `looi-iui`.

pub mod compiler;
pub mod emit;
pub mod lexer;
pub mod parser;
pub mod pressure;
pub mod protocol;
pub mod sandbox;
#[cfg(test)]
mod tests;

use std::{
    collections::VecDeque,
    sync::{
        Arc, Condvar, Mutex, OnceLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};

use nsh_core::prelude::*;
use tokio::sync::{broadcast, oneshot};

use protocol::{
    MAX_QUEUE_BYTES, MAX_QUEUE_ITEMS, OpenReply, PROTOCOL_VERSION, StepEnvelope, UiFailure,
    ok_envelope_json, parse_open, parse_step,
};
use sandbox::IntelligentUiSandbox;

const WORKER_STACK_SIZE: usize = 4 * 1024 * 1024;

#[cfg(test)]
type PrePublishHook = Box<dyn FnOnce() + Send>;

#[cfg(test)]
static TEST_PRE_PUBLISH_LOCK_HOOK: Mutex<Option<PrePublishHook>> = Mutex::new(None);

#[derive(Clone)]
struct SessionToken {
    owner: String,
    sid: String,
    epoch: String,
    allow: Vec<String>,
    cancelled: Arc<AtomicBool>,
}

impl SessionToken {
    fn matches(&self, owner: &str, sid: &str, epoch: &str) -> bool {
        self.owner == owner && self.sid == sid && self.epoch == epoch
    }
}

struct StepJob {
    owner: String,
    sid: String,
    epoch: String,
    bytes: usize,
    envelope: StepEnvelope,
    reply: oneshot::Sender<Result<String, UiFailure>>,
}

struct InitFailure {
    owner: String,
    sid: String,
    epoch: String,
    error: UiFailure,
}

struct SupervisorState {
    /// Sole logical active owner, atomically published under the mutex on `open`.
    active: Option<SessionToken>,
    /// Signals the worker thread to reconcile the physical VM with `active`.
    dirty_vm: bool,
    /// Preserved original init failure triple for the active session (P1-12).
    init_failure: Option<InitFailure>,
    queue: VecDeque<StepJob>,
    queue_bytes: usize,
    thread_started: bool,
    busy: bool,
}

struct Supervisor {
    inner: Mutex<SupervisorState>,
    wake: Condvar,
    epoch_seq: AtomicU64,
    revoked_tx: broadcast::Sender<(String, String)>,
}

static SUPERVISOR: OnceLock<Arc<Supervisor>> = OnceLock::new();

fn supervisor() -> &'static Arc<Supervisor> {
    SUPERVISOR.get_or_init(|| {
        let (revoked_tx, _) = broadcast::channel(16);
        Arc::new(Supervisor {
            inner: Mutex::new(SupervisorState {
                active: None,
                dirty_vm: false,
                init_failure: None,
                queue: VecDeque::new(),
                queue_bytes: 0,
                thread_started: false,
                busy: false,
            }),
            wake: Condvar::new(),
            epoch_seq: AtomicU64::new(1),
            revoked_tx,
        })
    })
}

impl Supervisor {
    fn ensure_thread_locked(self: &Arc<Self>, state: &mut SupervisorState) {
        if state.thread_started {
            return;
        }
        state.thread_started = true;
        let sup = Arc::clone(self);
        std::thread::Builder::new()
            .name("looi-iui".into())
            .stack_size(WORKER_STACK_SIZE)
            .spawn(move || sup.run_loop())
            .expect("spawn looi-iui thread");
    }

    fn drain_non_matching_locked(state: &mut SupervisorState, keep: Option<(&str, &str, &str)>) {
        let mut remaining = VecDeque::new();
        let mut kept_bytes = 0usize;
        while let Some(job) = state.queue.pop_front() {
            let matches =
                keep.is_some_and(|(o, s, e)| job.owner == o && job.sid == s && job.epoch == e);
            if matches {
                kept_bytes += job.bytes;
                remaining.push_back(job);
            } else {
                let _ = job.reply.send(Err(UiFailure::new(
                    "ui.supervisor",
                    "E_REPLACED",
                    "session replaced or closed",
                )));
            }
        }
        state.queue = remaining;
        state.queue_bytes = kept_bytes;
    }

    fn drain_replaced_locked(state: &mut SupervisorState) {
        Self::drain_non_matching_locked(state, None);
    }

    fn open(self: &Arc<Self>, owner: &str, request_json: &str) -> Result<OpenReply, UiFailure> {
        let req = parse_open(request_json)?;
        let epoch = format!("e{}", self.epoch_seq.fetch_add(1, Ordering::SeqCst));
        let token = SessionToken {
            owner: owner.to_owned(),
            sid: req.sid.clone(),
            epoch: epoch.clone(),
            allow: req.allow,
            cancelled: Arc::new(AtomicBool::new(false)),
        };

        let mut state = self.inner.lock().unwrap();
        // P0-5: Atomically revoke prior holder and publish the sole logical owner under one lock.
        if let Some(prev) = &state.active {
            prev.cancelled.store(true, Ordering::SeqCst);
        }
        Self::drain_replaced_locked(&mut state);
        state.init_failure = None;
        state.active = Some(token);
        state.dirty_vm = true;
        self.ensure_thread_locked(&mut state);
        self.wake.notify_all();

        Ok(OpenReply {
            v: PROTOCOL_VERSION,
            sid: req.sid,
            epoch,
        })
    }

    fn enqueue_step(
        self: &Arc<Self>,
        owner: &str,
        request_json: &str,
    ) -> Result<oneshot::Receiver<Result<String, UiFailure>>, UiFailure> {
        let bytes = request_json.len();
        if bytes > MAX_QUEUE_BYTES {
            return Err(UiFailure::new(
                "ui.queue",
                "E_BUSY",
                "step payload exceeds queue byte limit",
            ));
        }
        let envelope = parse_step(request_json)?;

        let mut state = self.inner.lock().unwrap();
        let rx = Self::enqueue_step_locked(&mut state, owner, bytes, envelope)?;
        self.wake.notify_all();
        Ok(rx)
    }

    fn enqueue_step_locked(
        state: &mut SupervisorState,
        owner: &str,
        bytes: usize,
        envelope: StepEnvelope,
    ) -> Result<oneshot::Receiver<Result<String, UiFailure>>, UiFailure> {
        let active = state.active.as_ref().ok_or_else(|| {
            UiFailure::new(
                "ui.supervisor",
                "E_NO_SESSION",
                "no active Intelligent UI session",
            )
        })?;

        if !active.matches(owner, &envelope.sid, &envelope.epoch) {
            return Err(UiFailure::new(
                "ui.supervisor",
                "E_STALE_SESSION",
                "step owner, sid, or epoch does not match active session",
            ));
        }
        if active.cancelled.load(Ordering::SeqCst) {
            return Err(UiFailure::new(
                "ui.supervisor",
                "E_REPLACED",
                "session has been cancelled",
            ));
        }
        if state.queue.len() >= MAX_QUEUE_ITEMS || state.queue_bytes + bytes > MAX_QUEUE_BYTES {
            return Err(UiFailure::new(
                "ui.queue",
                "E_BUSY",
                "Intelligent UI command queue is full",
            ));
        }

        let (tx, rx) = oneshot::channel();
        state.queue_bytes += bytes;
        state.queue.push_back(StepJob {
            owner: owner.to_owned(),
            sid: envelope.sid.clone(),
            epoch: envelope.epoch.clone(),
            bytes,
            envelope,
            reply: tx,
        });
        Ok(rx)
    }

    fn close(self: &Arc<Self>, owner: &str, sid: &str, epoch: &str, _reason: &str) {
        let mut state = self.inner.lock().unwrap();
        let Some(active) = &state.active else {
            return;
        };
        // P0-5: Exact match on (owner, sid, epoch); stale close never touches a newer session.
        if !active.matches(owner, sid, epoch) {
            return;
        }
        active.cancelled.store(true, Ordering::SeqCst);
        state.active = None;
        state.init_failure = None;
        state.dirty_vm = true;
        Self::drain_non_matching_locked(&mut state, None);
        self.wake.notify_all();
    }

    fn release_owner(self: &Arc<Self>, owner: &str) {
        let mut state = self.inner.lock().unwrap();
        let Some(active) = &state.active else {
            return;
        };
        if active.owner != owner {
            return;
        }
        active.cancelled.store(true, Ordering::SeqCst);
        state.active = None;
        state.init_failure = None;
        state.dirty_vm = true;
        Self::drain_non_matching_locked(&mut state, None);
        self.wake.notify_all();
    }

    #[cfg_attr(
        not(any(target_os = "ios", target_os = "android", test)),
        allow(dead_code)
    )]
    pub(crate) fn revoke_all(self: &Arc<Self>, reason: &str) {
        let revoked = {
            let mut state = self.inner.lock().unwrap();
            let active = state.active.take();
            if let Some(ref tok) = active {
                tok.cancelled.store(true, Ordering::SeqCst);
            }
            state.init_failure = None;
            state.dirty_vm = true;
            while let Some(job) = state.queue.pop_front() {
                state.queue_bytes = state.queue_bytes.saturating_sub(job.bytes);
                let _ = job.reply.send(Err(UiFailure::new(
                    "ui.pressure",
                    "E_SYSTEM_PRESSURE",
                    reason,
                )));
            }
            self.wake.notify_all();
            active
        };
        if let Some(tok) = revoked {
            let payload = serde_json::json!({
                "sid": tok.sid,
                "epoch": tok.epoch,
                "reason": reason,
            })
            .to_string();
            let _ = self.revoked_tx.send((tok.owner, payload));
        }
    }

    fn run_loop(self: Arc<Self>) {
        let mut live_vm: Option<(String, IntelligentUiSandbox)> = None;

        loop {
            let (need_reconcile, desired_active, next_job) = {
                let mut state = self.inner.lock().unwrap();
                state.busy = false;
                self.wake.notify_all();

                loop {
                    if state.dirty_vm || !state.queue.is_empty() {
                        break;
                    }
                    state = self.wake.wait(state).unwrap();
                }

                state.busy = true;
                let need_reconcile = state.dirty_vm;
                if need_reconcile {
                    state.dirty_vm = false;
                }
                let desired_active = state.active.clone();
                let next_job = if need_reconcile {
                    None
                } else {
                    let job = state.queue.pop_front();
                    if let Some(ref j) = job {
                        state.queue_bytes = state.queue_bytes.saturating_sub(j.bytes);
                    }
                    job
                };
                (need_reconcile, desired_active, next_job)
            };

            if need_reconcile {
                // Always physically destroy any non-matching live VM BEFORE constructing a new one.
                let keep_existing = match (&live_vm, &desired_active) {
                    (Some((live_owner, vm)), Some(tok)) => {
                        live_owner == &tok.owner && vm.sid == tok.sid && vm.epoch == tok.epoch
                    }
                    _ => false,
                };
                if !keep_existing {
                    drop(live_vm.take());
                }

                if let Some(tok) = desired_active
                    && !keep_existing
                    && !tok.cancelled.load(Ordering::SeqCst)
                {
                    match IntelligentUiSandbox::new(
                        tok.sid.clone(),
                        tok.epoch.clone(),
                        tok.allow.clone(),
                        tok.cancelled.clone(),
                    ) {
                        Ok(vm) => {
                            let still_active = {
                                let st = self.inner.lock().unwrap();
                                st.active.as_ref().is_some_and(|a| {
                                    a.matches(&tok.owner, &tok.sid, &tok.epoch)
                                        && !a.cancelled.load(Ordering::SeqCst)
                                })
                            };
                            if still_active {
                                live_vm = Some((tok.owner.clone(), vm));
                            } else {
                                drop(vm);
                            }
                        }
                        Err(init_err) => {
                            // P1-12: Preserve the original init failure triple.
                            let mut st = self.inner.lock().unwrap();
                            if st
                                .active
                                .as_ref()
                                .is_some_and(|a| a.matches(&tok.owner, &tok.sid, &tok.epoch))
                            {
                                st.init_failure = Some(InitFailure {
                                    owner: tok.owner,
                                    sid: tok.sid,
                                    epoch: tok.epoch,
                                    error: init_err,
                                });
                            }
                        }
                    }
                }
                continue;
            }

            if let Some(job) = next_job {
                let pre_check = {
                    let st = self.inner.lock().unwrap();
                    if st.active.as_ref().is_some_and(|a| {
                        a.matches(&job.owner, &job.sid, &job.epoch)
                            && !a.cancelled.load(Ordering::SeqCst)
                    }) {
                        Ok(st
                            .init_failure
                            .as_ref()
                            .filter(|f| {
                                f.owner == job.owner && f.sid == job.sid && f.epoch == job.epoch
                            })
                            .map(|f| f.error.clone()))
                    } else {
                        Err(UiFailure::new(
                            "ui.supervisor",
                            "E_REPLACED",
                            "session replaced before step execution",
                        ))
                    }
                };

                let init_err_opt = match pre_check {
                    Ok(opt) => opt,
                    Err(e) => {
                        let _ = job.reply.send(Err(e));
                        continue;
                    }
                };
                if let Some(init_err) = init_err_opt {
                    let _ = job.reply.send(Err(init_err));
                    continue;
                }

                let Some((live_owner, vm)) = live_vm.as_mut() else {
                    let _ = job.reply.send(Err(UiFailure::new(
                        "ui.sandbox",
                        "E_NO_VM",
                        "sandbox VM was closed or terminated",
                    )));
                    continue;
                };
                if live_owner != &job.owner || vm.sid != job.sid || vm.epoch != job.epoch {
                    let _ = job.reply.send(Err(UiFailure::new(
                        "ui.supervisor",
                        "E_STALE_SESSION",
                        "step does not match live VM identity",
                    )));
                    continue;
                }

                let deadline = std::time::Instant::now() + std::time::Duration::from_millis(250);
                let step_result = vm.handle_step_with_deadline(job.envelope.body, deadline);
                let poisoned = vm.is_poisoned();
                if poisoned {
                    drop(live_vm.take());
                }

                // Serialize first, then verify both deadline and ownership under lock before publishing (P0-5, P0-E).
                let mut payload = match step_result {
                    Ok(val) => Ok(ok_envelope_json(&val)),
                    Err(err) => Err(err),
                };
                if payload.is_ok() && std::time::Instant::now() > deadline {
                    drop(live_vm.take());
                    payload = Err(UiFailure::new(
                        "ui.sandbox.publish",
                        "E_TIMEOUT",
                        "step deadline exceeded before publish",
                    ));
                }
                let mut terminate_session = poisoned
                    || matches!(&payload, Err(e) if matches!(&e.code, protocol::FailureCode::Text(c) if c == "E_TIMEOUT"));
                #[cfg(test)]
                if let Some(hook) = TEST_PRE_PUBLISH_LOCK_HOOK.lock().unwrap().take() {
                    hook();
                }
                let mut st = self.inner.lock().unwrap();
                let still_valid = st.active.as_ref().is_some_and(|a| {
                    a.matches(&job.owner, &job.sid, &job.epoch)
                        && !a.cancelled.load(Ordering::SeqCst)
                });
                // P0-2 (Round 3): Re-check deadline AFTER acquiring the publish lock before sending Ok.
                if still_valid && payload.is_ok() && std::time::Instant::now() > deadline {
                    drop(live_vm.take());
                    payload = Err(UiFailure::new(
                        "ui.sandbox.publish",
                        "E_TIMEOUT",
                        "step deadline exceeded while waiting for publish lock",
                    ));
                    terminate_session = true;
                }
                if terminate_session && still_valid {
                    // P0-E: Tear down matching active session & drain its queued jobs immediately.
                    if let Some(tok) = st.active.take() {
                        tok.cancelled.store(true, Ordering::SeqCst);
                    }
                    st.dirty_vm = true;
                    let mut remaining = VecDeque::new();
                    while let Some(queued) = st.queue.pop_front() {
                        if queued.owner == job.owner
                            && queued.sid == job.sid
                            && queued.epoch == job.epoch
                        {
                            st.queue_bytes = st.queue_bytes.saturating_sub(queued.bytes);
                            let _ = queued.reply.send(Err(UiFailure::new(
                                "ui.sandbox",
                                "E_SANDBOX_TERMINATED",
                                "sandbox terminated after fatal budget or memory error",
                            )));
                        } else {
                            remaining.push_back(queued);
                        }
                    }
                    st.queue = remaining;
                }
                if still_valid {
                    let _ = job.reply.send(payload);
                } else {
                    let _ = job.reply.send(Err(UiFailure::new(
                        "ui.supervisor",
                        "E_REPLACED",
                        "session replaced during step execution",
                    )));
                }
            }
        }
    }

    #[cfg(test)]
    fn wait_until_idle(&self) {
        let mut state = self.inner.lock().unwrap();
        while state.busy || state.dirty_vm || !state.queue.is_empty() {
            state = self.wake.wait(state).unwrap();
        }
    }
}

/// Thin NSH handle exposed to trusted UI VM #1.
#[class]
pub struct IntelligentUiHost {
    owner: String,
}

impl Drop for IntelligentUiHost {
    fn drop(&mut self) {
        supervisor().release_owner(&self.owner);
    }
}

impl Default for IntelligentUiHost {
    fn default() -> Self {
        Self::new()
    }
}

#[class]
impl IntelligentUiHost {
    /// Creates a lightweight host handle that only assigns a unique owner ID;
    /// the dedicated `looi-iui` worker thread starts lazily on the first `open`.
    pub fn new() -> Self {
        Self {
            owner: uuid::Uuid::new_v4().to_string(),
        }
    }

    /// Synchronously validates the Open header, atomically revokes any prior session,
    /// schedules VM handoff on `looi-iui`, and returns `{v:1,sid,epoch}`.
    pub fn open(&self, request_json: String) -> Result<String, String> {
        supervisor()
            .open(&self.owner, &request_json)
            .and_then(|reply| {
                serde_json::to_string(&reply)
                    .map_err(|e| UiFailure::new("ui.open", "E_SERIALIZE", e.to_string()))
            })
            .map_err(|err| err.to_error_envelope_json())
    }

    /// Executes a single serialized step off the UI thread.
    /// Business failures return `Ok("{ok:false,error:UiFailure}")`; binding failures return `Err(...)`.
    pub async fn step(this: Instance<Self>, request_json: String) -> Result<String, String> {
        let owner = this.with(|host| host.owner.clone());
        drop(this);
        let sup = Arc::clone(supervisor());
        background(async move {
            let rx = match sup.enqueue_step(&owner, &request_json) {
                Ok(rx) => rx,
                Err(err) => return err.to_error_envelope_json(),
            };
            match rx.await {
                Ok(Ok(ok_json)) => ok_json,
                Ok(Err(err)) => err.to_error_envelope_json(),
                Err(_) => UiFailure::new(
                    "ui.supervisor",
                    "E_WORKER_CLOSED",
                    "looi-iui worker channel dropped",
                )
                .to_error_envelope_json(),
            }
        })
        .await
        .map_err(|e| {
            UiFailure::new("ui.binding", "E_BACKGROUND_JOIN", format!("{e:?}"))
                .to_error_envelope_json()
        })
    }

    /// Revokes session ownership if `owner`, `sid`, and `epoch` all match and schedules VM teardown.
    pub fn close(&self, sid: String, epoch: String, reason: String) -> Result<(), String> {
        supervisor().close(&self.owner, &sid, &epoch, &reason);
        Ok(())
    }

    /// Subscribes to native OS memory/thermal pressure revocations scoped to this handle's owner.
    pub fn on_revoked(&self, listener: Callback<String>, cx: CallCx<'_>) -> Stop {
        let owner = self.owner.clone();
        let mut rx = supervisor().revoked_tx.subscribe();
        let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
        cx.start(async move {
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    msg = rx.recv() => {
                        match msg {
                            Ok((target_owner, payload_json)) => {
                                if target_owner == owner {
                                    listener.post(payload_json);
                                }
                            }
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
}

#[cfg(test)]
pub(crate) fn test_wait_idle() {
    supervisor().wait_until_idle();
}

/// Pure-Rust bridge entrypoints used by the offline evaluation CLI (`src/bin/iui-sandbox-cli.rs`)
/// to drive the exact production `Supervisor` + QuickJS `IntelligentUiSandbox` from Node evals.
pub fn cli_open(owner: &str, request_json: &str) -> Result<String, String> {
    supervisor()
        .open(owner, request_json)
        .and_then(|reply| {
            serde_json::to_string(&reply)
                .map_err(|e| UiFailure::new("ui.open", "E_SERIALIZE", e.to_string()))
        })
        .map_err(|err| err.to_error_envelope_json())
}

pub fn cli_step_blocking(owner: &str, request_json: &str) -> String {
    let rx = match supervisor().enqueue_step(owner, request_json) {
        Ok(rx) => rx,
        Err(err) => return err.to_error_envelope_json(),
    };
    match rx.blocking_recv() {
        Ok(Ok(ok_json)) => ok_json,
        Ok(Err(err)) => err.to_error_envelope_json(),
        Err(_) => UiFailure::new(
            "ui.supervisor",
            "E_WORKER_CLOSED",
            "looi-iui worker channel dropped",
        )
        .to_error_envelope_json(),
    }
}

pub fn cli_close(owner: &str, sid: &str, epoch: &str, reason: &str) {
    supervisor().close(owner, sid, epoch, reason);
}

pub fn cli_release_owner(owner: &str) {
    supervisor().release_owner(owner);
}
