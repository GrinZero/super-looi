//! Super-LOOI Intelligent UI native host (`IntelligentUiHost`), process-global
//! single-live arbitration (`Supervisor`), and dedicated dormant worker thread `looi-iui`.

pub mod compiler;
pub mod emit;
pub mod lexer;
pub mod parser;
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
use tokio::sync::oneshot;

use protocol::{
    MAX_QUEUE_BYTES, MAX_QUEUE_ITEMS, OpenReply, PROTOCOL_VERSION, StepEnvelope, UiFailure,
    ok_envelope_json, parse_open, parse_step,
};
use sandbox::IntelligentUiSandbox;

const WORKER_STACK_SIZE: usize = 4 * 1024 * 1024;

struct SessionToken {
    owner: String,
    sid: String,
    epoch: String,
    allow: Vec<String>,
    cancelled: Arc<AtomicBool>,
}

struct StepJob {
    owner: String,
    sid: String,
    epoch: String,
    bytes: usize,
    envelope: StepEnvelope,
    reply: oneshot::Sender<Result<String, UiFailure>>,
}

struct SupervisorState {
    current: Option<SessionToken>,
    pending_open: Option<SessionToken>,
    pending_close: bool,
    queue: VecDeque<StepJob>,
    queue_bytes: usize,
    thread_started: bool,
    busy: bool,
}

struct Supervisor {
    inner: Mutex<SupervisorState>,
    wake: Condvar,
    epoch_seq: AtomicU64,
}

static SUPERVISOR: OnceLock<Arc<Supervisor>> = OnceLock::new();

fn supervisor() -> &'static Arc<Supervisor> {
    SUPERVISOR.get_or_init(|| {
        Arc::new(Supervisor {
            inner: Mutex::new(SupervisorState {
                current: None,
                pending_open: None,
                pending_close: false,
                queue: VecDeque::new(),
                queue_bytes: 0,
                thread_started: false,
                busy: false,
            }),
            wake: Condvar::new(),
            epoch_seq: AtomicU64::new(1),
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

    fn drain_replaced_locked(state: &mut SupervisorState) {
        while let Some(job) = state.queue.pop_front() {
            state.queue_bytes = state.queue_bytes.saturating_sub(job.bytes);
            let _ = job.reply.send(Err(UiFailure::new(
                "ui.supervisor",
                "E_REPLACED",
                "session replaced or closed",
            )));
        }
        state.queue_bytes = 0;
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
        // Immediately cancel previous session token and clear stale queued commands.
        if let Some(prev) = &state.current {
            prev.cancelled.store(true, Ordering::SeqCst);
        }
        if let Some(prev_open) = &state.pending_open {
            prev_open.cancelled.store(true, Ordering::SeqCst);
        }
        Self::drain_replaced_locked(&mut state);

        state.pending_open = Some(token);
        state.pending_close = false;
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
        let active = state
            .pending_open
            .as_ref()
            .or(state.current.as_ref())
            .ok_or_else(|| {
                UiFailure::new(
                    "ui.supervisor",
                    "E_NO_SESSION",
                    "no active Intelligent UI session",
                )
            })?;

        if active.owner != owner || active.sid != envelope.sid || active.epoch != envelope.epoch {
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
        let matches_pending = state
            .pending_open
            .as_ref()
            .is_some_and(|t| t.owner == owner && t.sid == sid && t.epoch == epoch);
        let matches_current = state
            .current
            .as_ref()
            .is_some_and(|t| t.owner == owner && t.sid == sid && t.epoch == epoch);
        if !matches_pending && !matches_current {
            return;
        }
        if let Some(t) = &state.pending_open {
            if matches_pending {
                t.cancelled.store(true, Ordering::SeqCst);
            }
        }
        if let Some(t) = &state.current {
            if matches_current {
                t.cancelled.store(true, Ordering::SeqCst);
            }
        }
        if matches_pending {
            state.pending_open = None;
        }
        state.pending_close = true;
        Self::drain_replaced_locked(&mut state);
        self.wake.notify_all();
    }

    fn release_owner(self: &Arc<Self>, owner: &str) {
        let mut state = self.inner.lock().unwrap();
        let matches_pending = state
            .pending_open
            .as_ref()
            .is_some_and(|t| t.owner == owner);
        let matches_current = state.current.as_ref().is_some_and(|t| t.owner == owner);
        if !matches_pending && !matches_current {
            return;
        }
        if let Some(t) = &state.pending_open {
            if matches_pending {
                t.cancelled.store(true, Ordering::SeqCst);
            }
        }
        if let Some(t) = &state.current {
            if matches_current {
                t.cancelled.store(true, Ordering::SeqCst);
            }
        }
        if matches_pending {
            state.pending_open = None;
        }
        if matches_current {
            state.pending_close = true;
        }
        Self::drain_replaced_locked(&mut state);
        self.wake.notify_all();
    }

    fn run_loop(self: Arc<Self>) {
        let mut live_vm: Option<IntelligentUiSandbox> = None;

        loop {
            let (do_close, next_open, next_job) = {
                let mut state = self.inner.lock().unwrap();
                state.busy = false;
                self.wake.notify_all();

                loop {
                    if state.pending_close
                        || state.pending_open.is_some()
                        || !state.queue.is_empty()
                    {
                        break;
                    }
                    state = self.wake.wait(state).unwrap();
                }

                state.busy = true;
                let do_close = state.pending_close;
                if do_close {
                    state.pending_close = false;
                }
                let next_open = state.pending_open.take();
                let next_job = if do_close || next_open.is_some() {
                    None
                } else {
                    let job = state.queue.pop_front();
                    if let Some(ref j) = job {
                        state.queue_bytes = state.queue_bytes.saturating_sub(j.bytes);
                    }
                    job
                };
                (do_close, next_open, next_job)
            };

            // 1. Always physically destroy the old VM BEFORE constructing a new one.
            if do_close || next_open.is_some() {
                drop(live_vm.take());
                if do_close && next_open.is_none() {
                    let mut state = self.inner.lock().unwrap();
                    state.current = None;
                }
            }

            // 2. If a newer open arrived, create the single new sandbox now.
            if let Some(token) = next_open {
                let cancelled = token.cancelled.clone();
                let sid = token.sid.clone();
                let epoch = token.epoch.clone();
                let allow = token.allow.clone();
                {
                    let mut state = self.inner.lock().unwrap();
                    if state.pending_open.is_some() || cancelled.load(Ordering::SeqCst) {
                        continue;
                    }
                    state.current = Some(token);
                }
                if !cancelled.load(Ordering::SeqCst) {
                    match IntelligentUiSandbox::new(sid, epoch, allow, cancelled.clone()) {
                        Ok(vm) => {
                            if cancelled.load(Ordering::SeqCst) {
                                drop(vm);
                            } else {
                                live_vm = Some(vm);
                            }
                        }
                        Err(_) => {
                            live_vm = None;
                        }
                    }
                }
                continue;
            }

            // 3. Process queued step job on the sole live VM.
            if let Some(job) = next_job {
                let is_valid = {
                    let state = self.inner.lock().unwrap();
                    state.current.as_ref().is_some_and(|t| {
                        t.owner == job.owner
                            && t.sid == job.sid
                            && t.epoch == job.epoch
                            && !t.cancelled.load(Ordering::SeqCst)
                    })
                };
                if !is_valid {
                    let _ = job.reply.send(Err(UiFailure::new(
                        "ui.supervisor",
                        "E_REPLACED",
                        "session replaced before step execution",
                    )));
                    continue;
                }
                let Some(vm) = live_vm.as_mut() else {
                    let _ = job.reply.send(Err(UiFailure::new(
                        "ui.sandbox",
                        "E_NO_VM",
                        "sandbox VM failed to initialize or was closed",
                    )));
                    continue;
                };
                if vm.sid != job.sid || vm.epoch != job.epoch {
                    let _ = job.reply.send(Err(UiFailure::new(
                        "ui.supervisor",
                        "E_STALE_SESSION",
                        "step does not match live VM identity",
                    )));
                    continue;
                }

                let res = vm.handle_step(job.envelope.body);
                let poisoned = vm.is_poisoned();
                if poisoned {
                    drop(live_vm.take());
                }

                // Recheck epoch before returning.
                let still_valid = {
                    let state = self.inner.lock().unwrap();
                    state.current.as_ref().is_some_and(|t| {
                        t.owner == job.owner
                            && t.sid == job.sid
                            && t.epoch == job.epoch
                            && !t.cancelled.load(Ordering::SeqCst)
                    })
                };
                if !still_valid {
                    let _ = job.reply.send(Err(UiFailure::new(
                        "ui.supervisor",
                        "E_REPLACED",
                        "session replaced during step execution",
                    )));
                    continue;
                }

                match res {
                    Ok(val) => {
                        let _ = job.reply.send(Ok(ok_envelope_json(&val)));
                    }
                    Err(err) => {
                        let _ = job.reply.send(Err(err));
                    }
                }
            }
        }
    }

    #[cfg(test)]
    fn wait_until_idle(&self) {
        let mut state = self.inner.lock().unwrap();
        while state.busy
            || state.pending_close
            || state.pending_open.is_some()
            || !state.queue.is_empty()
        {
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

#[class]
impl IntelligentUiHost {
    pub fn new() -> Self {
        Self {
            owner: uuid::Uuid::new_v4().to_string(),
        }
    }

    /// Synchronously validates the Open header, revokes any prior session,
    /// enqueues creation on `looi-iui`, and returns `{v:1,sid,epoch}`.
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
}

#[cfg(test)]
pub(crate) fn test_wait_idle() {
    supervisor().wait_until_idle();
}
