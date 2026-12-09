//! Per-VM, zero-global-state Web/Node timers (`setTimeout`, `setInterval`, `setImmediate`,
//! `clearTimeout`, `clearInterval`, `queueMicrotask`) backed by the worker's tokio `LocalSet`.
//!
//! All JS callbacks live exclusively inside a JS-owned `Map` on the VM context—Rust never stores
//! `Persistent<Function>` in any process-global static—so `JS_FreeRuntime` is guaranteed free of
//! dangling GC objects across VM restarts and parallel/sequential tests.

use rquickjs::{Ctx, Function, prelude::Func};
use std::{cell::RefCell, collections::HashMap, rc::Rc, time::Duration};
use tokio::task::JoinHandle;

#[derive(Clone, Default)]
pub(crate) struct VmTimers {
    tasks: Rc<RefCell<HashMap<u64, JoinHandle<()>>>>,
}

impl VmTimers {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Cancels and drops every pending tokio timer task owned by this VM.
    pub(crate) fn cancel_all(&self) {
        let mut tasks = self.tasks.borrow_mut();
        for (_, handle) in tasks.drain() {
            handle.abort();
        }
    }
}

pub(crate) fn install(
    ctx: &Ctx<'_>,
    timers: VmTimers,
    fire_tx: tokio::sync::mpsc::UnboundedSender<u64>,
) -> rquickjs::Result<()> {
    let schedule_tasks = timers.tasks.clone();
    let schedule_tx = fire_tx.clone();
    ctx.globals().set(
        "__looi_timer_schedule",
        Func::from(move |id: f64, delay_ms: f64, repeat: bool| {
            let id = id as u64;
            let delay = Duration::from_millis(delay_ms.max(0.0).min(2_147_483_647.0) as u64);
            let tx = schedule_tx.clone();
            let tasks_ref = schedule_tasks.clone();
            let handle = tokio::task::spawn_local(async move {
                if repeat {
                    let period = delay.max(Duration::from_millis(1));
                    let mut interval =
                        tokio::time::interval_at(tokio::time::Instant::now() + period, period);
                    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                    loop {
                        interval.tick().await;
                        if tx.send(id).is_err() {
                            break;
                        }
                    }
                } else {
                    if !delay.is_zero() {
                        tokio::time::sleep(delay).await;
                    } else {
                        tokio::task::yield_now().await;
                    }
                    let _ = tx.send(id);
                }
                tasks_ref.borrow_mut().remove(&id);
            });
            if let Some(prev) = schedule_tasks.borrow_mut().insert(id, handle) {
                prev.abort();
            }
        }),
    )?;

    let cancel_tasks = timers.tasks.clone();
    ctx.globals().set(
        "__looi_timer_cancel",
        Func::from(move |id: f64| {
            if let Some(handle) = cancel_tasks.borrow_mut().remove(&(id as u64)) {
                handle.abort();
            }
        }),
    )?;

    ctx.eval::<(), _>(
        r#"
        (() => {
          let nextId = 1;
          const entries = new Map();
          let shuttingDown = false;

          function schedule(fn, delay, repeat, args) {
            if (shuttingDown) return 0;
            const id = nextId++;
            const ms = Number.isFinite(Number(delay)) ? Math.max(0, Number(delay)) : 0;
            entries.set(id, { fn, repeat, args });
            globalThis.__looi_timer_schedule(id, ms, repeat);
            return id;
          }

          function clear(id) {
            const num = Number(id);
            if (!Number.isFinite(num)) return;
            if (entries.delete(num)) {
              globalThis.__looi_timer_cancel(num);
            }
          }

          globalThis.setTimeout = function(fn, delay, ...args) {
            return schedule(fn, delay, false, args);
          };
          globalThis.setInterval = function(fn, delay, ...args) {
            return schedule(fn, delay, true, args);
          };
          globalThis.setImmediate = function(fn, ...args) {
            return schedule(fn, 0, false, args);
          };
          globalThis.clearTimeout = clear;
          globalThis.clearInterval = clear;
          globalThis.clearImmediate = clear;
          globalThis.queueMicrotask = function(fn) {
            if (typeof fn !== "function") return;
            Promise.resolve().then(() => fn());
          };

          if (typeof globalThis.AbortSignal === "function" && typeof globalThis.AbortController === "function") {
            globalThis.AbortSignal.timeout = function(ms) {
              const controller = new globalThis.AbortController();
              schedule(() => {
                const err = new Error("The operation timed out.");
                err.name = "TimeoutError";
                controller.abort(err);
              }, ms, false, []);
              return controller.signal;
            };
          }

          globalThis.__looi_timer_fire = function(id) {
            if (shuttingDown) return;
            const entry = entries.get(id);
            if (!entry) return;
            if (!entry.repeat) entries.delete(id);
            try {
              if (typeof entry.fn === "function") {
                entry.fn(...entry.args);
              }
            } catch (err) {
              try {
                console.error("[looi-timer]", err && err.stack ? err.stack : String(err));
              } catch {}
            }
          };

          globalThis.__looi_clear_all_timers = function() {
            shuttingDown = true;
            for (const id of entries.keys()) {
              try { globalThis.__looi_timer_cancel(id); } catch {}
            }
            entries.clear();
          };
        })();
        "#,
    )?;

    Ok(())
}

pub(crate) fn fire_in_ctx(ctx: &Ctx<'_>, id: u64) {
    if let Ok(fire_fn) = ctx.globals().get::<_, Function>("__looi_timer_fire") {
        let _ = fire_fn.call::<_, ()>((id as f64,));
    }
    while ctx.execute_pending_job() {}
}
