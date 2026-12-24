import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { PhoneFailure } from "@super-looi/contracts";
import type { PhoneRecord, PhoneRequest, PhoneStatus } from "@super-looi/orca-bridge-protocol";
import { call, PhoneError, PhoneSession, type PhoneDriver } from "./driver.js";
import { delay, executeGoal } from "./recipes.js";

interface Job {
  source: string;
  grant: string;
  request: PhoneRequest;
  record: PhoneRecord;
}

const key = (source: string, taskId: string, runId: string) => JSON.stringify([source, taskId, runId]);
const live = (record: PhoneRecord) => ["running", "authorizing", "waiting"].includes(record.state);

function nextDaily(time: string, now: number) {
  const date = new Date(now);
  const [hour, minute] = time.split(":").map(Number);
  date.setHours(hour, minute, 0, 0);
  if (date.getTime() <= now) {
    date.setDate(date.getDate() + 1);
    // A spring-forward gap can normalize today's requested hour (02:30 -> 03:30).
    date.setHours(hour, minute, 0, 0);
  }
  return date.getTime();
}

function failure(error: unknown): PhoneFailure {
  if (error instanceof PhoneError) return error.failure;
  if (error instanceof Error) {
    const { stage, code, reason } = error as Error & Partial<PhoneFailure>;
    return { stage: stage ?? "phone.driver", code: code ?? "driver_error", reason: reason ?? error.message };
  }
  return { stage: "phone.driver", code: "driver_error", reason: String(error) };
}

export class PhoneController {
  private listeners = new Set<(actorId: string, updatedAt: number) => void>();
  private active?: { job: Job; session: PhoneSession };
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(private db: DatabaseSync, readonly driver: PhoneDriver, private now = Date.now) {
    db.exec("CREATE TABLE IF NOT EXISTS phone_jobs (id TEXT PRIMARY KEY, source TEXT, updated INTEGER, data TEXT)");
    for (const job of this.jobs()) {
      if (live(job.record)) {
        this.save(job, { state: "outcome_unknown", error: { stage: "restore", code: "interrupted", reason: "上次执行中断，请核对手机" } });
      }
    }
    this.arm();
  }

  private jobs(source?: string): Job[] {
    const rows = source === undefined
      ? this.db.prepare("SELECT data FROM phone_jobs ORDER BY updated DESC").all()
      : this.db.prepare("SELECT data FROM phone_jobs WHERE source = ? ORDER BY updated DESC").all(source);
    return rows.map(row => JSON.parse(String(row.data)) as Job);
  }

  private save(job: Job, patch: Partial<PhoneRecord>) {
    Object.assign(job.record, patch, { updatedAt: this.now() });
    const { taskId, runId } = job.request;
    this.db.prepare("INSERT OR REPLACE INTO phone_jobs VALUES (?, ?, ?, ?)").run(
      key(job.source, taskId, runId), job.source, job.record.updatedAt, JSON.stringify(job),
    );
    if (job.source.startsWith("orca:") && patch.state && patch.state !== "running") {
      const actorId = job.source.slice(5);
      for (const listener of this.listeners) listener(actorId, job.record.updatedAt);
    }
  }

  subscribe(listener: (actorId: string, updatedAt: number) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  stopActive() {
    const job = this.active?.job;
    if (job) this.cancel(job.source, job.record.taskId, job.record.runId);
  }

  status(source: string): PhoneStatus {
    const capability = call(this.driver, { op: "status" }).capability!;
    return { ...capability, records: this.jobs(source).map(j => j.record) };
  }

  remote(method: string, params: Record<string, unknown>, actorId: string) {
    const source = "orca:" + actorId;
    const request = params as unknown as PhoneRequest;
    if (method === "mobile.phone.cancel") this.cancel(source, request.taskId, request.runId);
    if (method === "mobile.phone.run" || method === "mobile.phone.schedule") {
      this.submit(source, request);
    }
    return this.status(source);
  }

  private reserve(source: string, request: PhoneRequest, grant: string): Job {
    const { taskId, runId, goal } = request;
    const title = goal.kind === "timer" ? `填写 ${goal.minutes} 分钟计时器，不启动` : `读取${goal.city}今日降雨概率`;
    const record: PhoneRecord = { taskId, runId, state: "authorizing", title, updatedAt: this.now() };
    const job = { source, request, grant, record };
    this.save(job, {});
    return job;
  }

  submit(source: string, request: PhoneRequest): PhoneRecord {
    if (this.closed) throw new PhoneError({ stage: "phone.start", code: "closed", reason: "手机操控已退出" });
    const { taskId, runId } = request;
    const active = this.active?.job;
    if (active?.source === source && active.record.taskId === taskId && active.record.runId === runId) return active.record;
    const existing = this.db.prepare("SELECT data FROM phone_jobs WHERE id = ?").get(key(source, taskId, runId));
    if (existing) return (JSON.parse(String(existing.data)) as Job).record;
    const job = this.reserve(source, request, randomUUID());
    if (this.active) {
      this.save(job, { state: "failed", error: { stage: "phone.start", code: "busy", reason: "手机正在执行其他任务" } });
    } else {
      this.start(job, false);
    }
    return job.record;
  }

  private start(job: Job, occurrence: boolean) {
    const session = new PhoneSession(this.driver, randomUUID());
    this.active = { job, session };
    void this.run(job, session, occurrence);
  }

  private async run(job: Job, session: PhoneSession, occurrence: boolean) {
    const { token } = session;
    const { request, grant, source, record } = job;
    try {
      const deadline = this.now() + 60000;
      let approval = session.send({ op: "authorize", token, grant, source, request, title: record.title, occurrence });
      while (approval.pending) {
        await delay(250);
        if (this.now() >= deadline) throw new PhoneError({ stage: "authorize", code: "timeout", reason: "手机确认超时" });
        approval = session.send({ op: "approval", token });
      }
      if (occurrence && approval.remaining !== undefined) {
        const plan = this.jobs(source).find(j => j.grant === grant && j.record.state === "scheduled");
        if (plan && (approval.remaining === 0 || (approval.expires !== undefined && plan.record.nextAt! >= approval.expires))) {
          this.save(plan, { state: "succeeded", nextAt: undefined, result: "授权范围内的计划已全部触发" });
        }
      }
      if (request.schedule) {
        const nextAt = "once" in request.schedule ? request.schedule.once : nextDaily(request.schedule.daily, this.now());
        this.save(job, { state: "scheduled", nextAt });
      } else {
        this.save(job, { state: "running" });
        const result = await executeGoal(session, request.goal);
        session.send({ op: "check", token });
        this.save(job, { state: "succeeded", result });
      }
    } catch (err) {
      if (this.active?.session !== session) return;
      const error = failure(err);
      if (occurrence && ["expired", "disabled"].includes(error.code)) {
        const plan = this.jobs(source).find(j => j.grant === grant && j.record.state === "scheduled");
        if (plan) this.save(plan, { state: "failed", error, nextAt: undefined });
      }
      if (["needs_user", "locked", "stale_snapshot"].includes(error.code)) {
        this.save(job, { state: "waiting", error });
        const until = this.now() + 60000;
        try {
          session.send({ op: "handoff", token, reason: error.reason });
          while (this.now() < until) {
            await delay(500);
            session.send({ op: "check", token });
          }
          this.save(job, { state: "failed", error });
        } catch (end) {
          if (this.active?.session === session) {
            const cancelled = failure(end).code === "cancelled";
            this.save(job, { state: cancelled ? "cancelled" : "failed", error });
          }
        }
      } else {
        const state = error.code === "outcome_unknown" || error.code === "unsupported" || error.code === "cancelled"
          ? error.code : "failed";
        this.save(job, { state, error });
      }
    } finally {
      if (this.active?.session === session) {
        this.active = undefined;
        try {
          session.stop();
        } finally {
          this.arm();
        }
      }
    }
  }

  // One overdue occurrence per plan, even after a multi-day outage. Advance the cursor
  // and reserve the run in the same transaction before a side effect can escape.
  tick() {
    if (this.closed || this.active) return;
    const now = this.now();
    const job = this.jobs().find(j => j.record.state === "scheduled" && j.record.nextAt! <= now);
    if (job) {
      const { request, grant, source } = job;
      const schedule = request.schedule!;
      if ("once" in schedule) {
        // The caller's runId remains the cancellation handle until this single run finishes.
        job.request = { ...request, schedule: undefined };
        this.save(job, { state: "authorizing", nextAt: undefined });
        this.start(job, true);
      } else {
        let occurrence: Job;
        this.db.exec("BEGIN IMMEDIATE");
        try {
          this.save(job, { nextAt: nextDaily(schedule.daily, now) });
          occurrence = this.reserve(source, { ...request, runId: randomUUID(), schedule: undefined }, grant);
          this.db.exec("COMMIT");
        } catch (err) {
          this.db.exec("ROLLBACK");
          throw err;
        }
        this.start(occurrence, true);
      }
    }
    this.arm();
  }

  private arm() {
    clearTimeout(this.timer);
    if (this.closed || this.active) return;
    const next = Math.min(...this.jobs().map(j => j.record.nextAt ?? Infinity));
    if (Number.isFinite(next)) this.timer = setTimeout(() => this.tick(), Math.max(0, Math.min(next - this.now(), 60000)));
  }

  cancel(source: string, taskId: string, runId: string) {
    const job = this.jobs(source).find(j => j.record.taskId === taskId && j.record.runId === runId);
    if (!job || !(live(job.record) || job.record.state === "scheduled")) return;
    const active = this.active;
    try {
      if (active?.job.grant === job.grant) {
        this.active = undefined;
        this.save(active.job, { state: "cancelled" });
        active.session.stop();
      }
    } finally {
      if (active?.job.record.runId !== runId || active.job.grant !== job.grant) {
        this.save(job, { state: "cancelled", nextAt: undefined });
      }
      this.arm();
      if (job.request.schedule) call(this.driver, { op: "revoke", grant: job.grant });
    }
  }

  revoke(actorId: string) {
    const source = "orca:" + actorId;
    for (const { record } of this.jobs(source)) this.cancel(source, record.taskId, record.runId);
  }

  close() {
    this.closed = true;
    this.listeners.clear();
    clearTimeout(this.timer);
    const active = this.active;
    this.active = undefined;
    if (active) {
      this.save(active.job, { state: "outcome_unknown", error: { stage: "close", code: "interrupted", reason: "执行中断，请核对手机" } });
      active.session.stop();
    }
  }
}
