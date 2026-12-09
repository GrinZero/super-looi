import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { AgentExecutionError, type PiAgentExecutor } from "@super-looi/runtime/agent";
import { createMemoryTool } from "./memory-tool.js";
import { formatLocalDate, isMemoryIndexPath, parseMemoryIndex } from "./memory.js";

export const DEFAULT_MEMORY_DREAM_HOUR = 3;
export const DEFAULT_MEMORY_DREAM_MINUTE = 0;
export const DREAM_WINDOW_GRACE_MS = 10 * 60_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export type MemoryDreamStatus =
  | "succeeded"
  | "failed"
  | "cancelled"
  | "skipped_unchanged"
  | "skipped_empty";

export interface MemoryDreamSettingsSnapshot {
  enabled: boolean;
  hour: number;
  minute: number;
  lastDreamDate?: string;
  lastRunAt?: string;
  lastTaskId?: string;
  lastStatus?: MemoryDreamStatus;
  lastError?: string;
}

export interface MemoryDreamRunOutcome {
  status: MemoryDreamStatus | "skipped_disabled" | "skipped_busy" | "skipped_already_ran" | "skipped_no_model";
  taskId?: string;
  error?: string;
}

export interface MemoryDreamSchedulerOptions {
  database: DatabaseSync;
  stateDirectory: string;
  getExecutor: () => PiAgentExecutor | undefined;
  hasSmallModel?: () => boolean;
  isForegroundBusy: () => boolean;
  isClosed: () => boolean;
  defaultLanguage: () => "zh-CN" | "en-US";
  redactSecrets: (text: string) => string;
  now?: () => Date;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

function buildMemoryDreamSystemPrompt(memoryRoot: string): string {
  return `你是 LOOI 的夜间个人记忆整理助手。本次任务只允许使用 memory 工具整理 ${memoryRoot} 下的 Markdown 记忆，严禁假定或虚构未读取到的事实。`;
}

export function buildMemoryDreamPrompt(today: string): string {
  return [
    `当前日期：${today}。请执行例行夜间个人记忆整理（仅限个人长期记忆目录）。`,
    "整理步骤与原则：",
    "1. 先用 memory 的 view 查看顶层目录 `.` 与分类子目录，对照上方已载入的 memory.md 索引正文与相关主题文件。",
    "2. 精简与合并 memory.md：合并高度重复或同主题的多行零散记录，保持「每行一条、最新在前」；较长或需记录背景原因的内容整理进分类子目录 <分类>/<主题>.md，并在 memory.md 保留简洁相对链接条目（[主题](分类/文件.md) — 何时需要查阅）。",
    "3. 清理失效信息：移除已明确过期且无长期价值的临时事项、修复断链；对目录中存在但未在 memory.md 登记的主题文件，补录索引或删除无价值的孤儿文件。",
    "4. 克制修改：不要无故重写已清晰稳定的老主题文件（以免不必要地刷新其 updated 日期）。",
    "5. 工具会自动维护所有文件的日期头与 memory.md 行首日期，你无需手写 YAML frontmatter 或日期前缀。若当前记忆已整洁无需修改，直接回复「无需整理」。",
  ].join("\n");
}

export function nextScheduledDreamAt(
  now: Date,
  hour = DEFAULT_MEMORY_DREAM_HOUR,
  minute = DEFAULT_MEMORY_DREAM_MINUTE,
): Date {
  const target = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    hour,
    minute,
    0,
    0,
  );
  if (target.getTime() <= now.getTime()) {
    target.setDate(target.getDate() + 1);
  }
  return target;
}

function collectMarkdownFiles(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const results: string[] = [];
  const walk = (dir: string, relDir: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (fs.lstatSync(abs).isSymbolicLink()) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(abs, rel);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        results.push(rel);
      }
    }
  };
  walk(root, "");
  return results.sort();
}

export function computeMemoryFingerprint(memoryRoot: string): {
  hasContent: boolean;
  fingerprint: string;
} {
  const files = collectMarkdownFiles(memoryRoot);
  if (files.length === 0) {
    return { hasContent: false, fingerprint: "" };
  }
  const hash = createHash("sha256");
  let hasContent = false;
  for (const rel of files) {
    const raw = fs.readFileSync(path.join(memoryRoot, rel), "utf8");
    const content = isMemoryIndexPath(rel) ? parseMemoryIndex(raw).body : raw.trim();
    if (content.length > 0 || !isMemoryIndexPath(rel)) {
      hasContent = true;
    }
    hash.update(`${rel}\0${content}\0`);
  }
  return {
    hasContent,
    fingerprint: hasContent ? hash.digest("hex") : "",
  };
}

function formatDreamError(error: unknown, redactSecrets: (text: string) => string): string {
  const stage =
    error instanceof AgentExecutionError && error.failure?.stage
      ? error.failure.stage
      : error && typeof error === "object" && typeof (error as { stage?: unknown }).stage === "string"
        ? (error as { stage: string }).stage
        : "memory.dream";
  const code =
    error instanceof AgentExecutionError && error.failure?.code !== undefined
      ? error.failure.code
      : error &&
          typeof error === "object" &&
          (typeof (error as { code?: unknown }).code === "string" ||
            typeof (error as { code?: unknown }).code === "number")
        ? (error as { code: string | number }).code
        : undefined;
  const rawMessage =
    error instanceof AgentExecutionError && error.failure?.reason
      ? error.failure.reason
      : error instanceof Error
        ? error.message
        : String(error);
  const clean = redactSecrets(rawMessage).trim();
  const prefix = code !== undefined ? `${stage} [${code}]` : stage;
  return `${prefix}: ${clean}`;
}

/**
 * Schedules and executes silent nightly memory consolidation at 03:00 local time.
 * Missed runs are never caught up; foreground user turns cancel any active dream pass.
 */
export class MemoryDreamScheduler {
  private readonly now: () => Date;
  private readonly setTimer: (callback: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private timerHandle?: unknown;
  private activeTaskIdValue?: string;
  private activeRunPromise?: Promise<MemoryDreamRunOutcome>;
  private closed = false;

  constructor(private readonly options: MemoryDreamSchedulerOptions) {
    this.now = options.now ?? (() => new Date());
    this.setTimer =
      options.setTimer ??
      ((cb, ms) => {
        const handle = setTimeout(cb, ms);
        handle.unref?.();
        return handle;
      });
    this.clearTimer =
      options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));

    options.database.exec(`
      CREATE TABLE IF NOT EXISTS memory_dream_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enabled INTEGER NOT NULL DEFAULT 1,
        hour INTEGER NOT NULL DEFAULT ${DEFAULT_MEMORY_DREAM_HOUR},
        minute INTEGER NOT NULL DEFAULT ${DEFAULT_MEMORY_DREAM_MINUTE},
        last_dream_date TEXT,
        last_run_at TEXT,
        last_task_id TEXT,
        last_status TEXT,
        last_error TEXT,
        last_memory_fingerprint TEXT,
        updated_at TEXT NOT NULL
      );
    `);
    const existing = options.database
      .prepare("SELECT id FROM memory_dream_settings WHERE id = 1")
      .get();
    if (!existing) {
      options.database
        .prepare(
          "INSERT INTO memory_dream_settings(id, enabled, hour, minute, updated_at) VALUES(1, 1, ?, ?, ?)",
        )
        .run(
          DEFAULT_MEMORY_DREAM_HOUR,
          DEFAULT_MEMORY_DREAM_MINUTE,
          this.now().toISOString(),
        );
    }
  }

  activeTaskId(): string | undefined {
    return this.activeTaskIdValue;
  }

  private readRow(): Record<string, unknown> {
    const row = this.options.database
      .prepare("SELECT * FROM memory_dream_settings WHERE id = 1")
      .get();
    if (!row) throw new Error("memory_dream_settings row missing");
    return row;
  }

  settings(): MemoryDreamSettingsSnapshot {
    if (this.closed || this.options.isClosed()) {
      throw new Error("@looi:runtimeRuntimeClosed");
    }
    const row = this.readRow();
    return {
      enabled: Number(row.enabled) !== 0,
      hour: Number(row.hour ?? DEFAULT_MEMORY_DREAM_HOUR),
      minute: Number(row.minute ?? DEFAULT_MEMORY_DREAM_MINUTE),
      ...(typeof row.last_dream_date === "string" && row.last_dream_date
        ? { lastDreamDate: row.last_dream_date }
        : {}),
      ...(typeof row.last_run_at === "string" && row.last_run_at
        ? { lastRunAt: row.last_run_at }
        : {}),
      ...(typeof row.last_task_id === "string" && row.last_task_id
        ? { lastTaskId: row.last_task_id }
        : {}),
      ...(typeof row.last_status === "string" && row.last_status
        ? { lastStatus: row.last_status as MemoryDreamStatus }
        : {}),
      ...(typeof row.last_error === "string" && row.last_error
        ? { lastError: row.last_error }
        : {}),
    };
  }

  setEnabled(enabled: boolean): MemoryDreamSettingsSnapshot {
    if (this.closed || this.options.isClosed()) {
      throw new Error("@looi:runtimeRuntimeClosed");
    }
    this.options.database
      .prepare("UPDATE memory_dream_settings SET enabled = ?, updated_at = ? WHERE id = 1")
      .run(enabled ? 1 : 0, this.now().toISOString());
    if (!enabled) {
      this.clearArmedTimer();
      void this.cancelActiveRun().catch(() => {});
    } else {
      this.armTimer();
    }
    return this.settings();
  }

  private clearArmedTimer(): void {
    if (this.timerHandle !== undefined) {
      this.clearTimer(this.timerHandle);
      this.timerHandle = undefined;
    }
  }

  armTimer(minReferenceTimeMs?: number): void {
    this.clearArmedTimer();
    if (this.closed || this.options.isClosed()) return;
    const row = this.readRow();
    if (Number(row.enabled) === 0) return;

    const hour = Number(row.hour ?? DEFAULT_MEMORY_DREAM_HOUR);
    const minute = Number(row.minute ?? DEFAULT_MEMORY_DREAM_MINUTE);
    const current = this.now();
    const reference =
      minReferenceTimeMs !== undefined && minReferenceTimeMs > current.getTime()
        ? new Date(minReferenceTimeMs)
        : current;
    const target = nextScheduledDreamAt(reference, hour, minute);
    const delayMs = Math.min(Math.max(1, target.getTime() - current.getTime()), MAX_TIMER_DELAY_MS);

    this.timerHandle = this.setTimer(() => {
      this.timerHandle = undefined;
      if (this.closed || this.options.isClosed()) return;
      const firedAt = this.now();
      const driftMs = firedAt.getTime() - target.getTime();
      if (driftMs < -1_000) {
        // Woke early before the scheduled target: wait for the same target without executing.
        this.armTimer();
        return;
      }
      if (driftMs > DREAM_WINDOW_GRACE_MS) {
        // Missed scheduled window: never catch up; advance past this target.
        this.armTimer(target.getTime() + 1_000);
        return;
      }
      void this.runDreamPass().finally(() => {
        this.armTimer(target.getTime() + 1_000);
      });
    }, delayMs);
  }

  async cancelActiveRun(graceMs = 5_000): Promise<void> {
    const taskId = this.activeTaskIdValue;
    const executor = this.options.getExecutor();
    if (taskId && executor) {
      await executor.cancel(taskId).catch(() => {});
    }
    const active = this.activeRunPromise;
    if (active) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      active.catch(() => {});
      try {
        await Promise.race([
          active.catch(() => {}),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.max(200, graceMs));
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
  }

  private recordOutcome(patch: {
    lastDreamDate?: string;
    lastRunAt?: string;
    lastTaskId?: string | null;
    lastStatus: MemoryDreamStatus;
    lastError?: string | null;
    lastMemoryFingerprint?: string;
  }): void {
    if (this.closed || this.options.isClosed()) return;
    const nowIso = this.now().toISOString();
    this.options.database
      .prepare(
        `UPDATE memory_dream_settings
         SET last_dream_date = COALESCE(?, last_dream_date),
             last_run_at = COALESCE(?, last_run_at),
             last_task_id = ?,
             last_status = ?,
             last_error = ?,
             last_memory_fingerprint = COALESCE(?, last_memory_fingerprint),
             updated_at = ?
         WHERE id = 1`,
      )
      .run(
        patch.lastDreamDate ?? null,
        patch.lastRunAt ?? nowIso,
        patch.lastTaskId ?? null,
        patch.lastStatus,
        patch.lastError ?? null,
        patch.lastMemoryFingerprint ?? null,
        nowIso,
      );
  }

  async runDreamPass(runOptions?: { force?: boolean }): Promise<MemoryDreamRunOutcome> {
    if (this.activeRunPromise) return this.activeRunPromise;
    if (this.closed || this.options.isClosed()) {
      return { status: "skipped_disabled" };
    }
    const row = this.readRow();
    if (Number(row.enabled) === 0 && !runOptions?.force) {
      return { status: "skipped_disabled" };
    }
    const executor = this.options.getExecutor();
    if (!executor || (this.options.hasSmallModel && !this.options.hasSmallModel())) {
      return { status: "skipped_no_model" };
    }
    if (this.options.isForegroundBusy()) {
      return { status: "skipped_busy" };
    }

    const today = formatLocalDate(this.now());
    if (!runOptions?.force && row.last_dream_date === today) {
      return { status: "skipped_already_ran" };
    }

    const memoryRoot = path.join(this.options.stateDirectory, "memory");
    const { hasContent, fingerprint } = computeMemoryFingerprint(memoryRoot);
    if (!hasContent) {
      this.recordOutcome({
        lastStatus: "skipped_empty",
        lastTaskId: null,
        lastError: null,
      });
      return { status: "skipped_empty" };
    }
    if (!runOptions?.force && row.last_memory_fingerprint === fingerprint) {
      this.recordOutcome({
        lastDreamDate: today,
        lastStatus: "skipped_unchanged",
        lastTaskId: null,
        lastError: null,
      });
      return { status: "skipped_unchanged" };
    }

    const taskId = `task_dream_${randomUUID()}`;
    const sessionId = `dream_${today}_${randomUUID().slice(0, 8)}`;
    this.activeTaskIdValue = taskId;

    const executePromise = (async (): Promise<MemoryDreamRunOutcome> => {
      try {
        await executor.run(buildMemoryDreamPrompt(today), {
          taskId,
          sessionId,
          lane: "schedule",
          modelTier: "small",
          mode: "text",
          approvalMode: "yolo",
          defaultLanguage: this.options.defaultLanguage(),
          customTools: [createMemoryTool(this.options.stateDirectory, { now: this.now })],
          systemPrompt: buildMemoryDreamSystemPrompt(memoryRoot),
        });
        const after = computeMemoryFingerprint(memoryRoot);
        this.recordOutcome({
          lastDreamDate: today,
          lastTaskId: taskId,
          lastStatus: "succeeded",
          lastError: null,
          lastMemoryFingerprint: after.fingerprint,
        });
        return { status: "succeeded", taskId };
      } catch (error) {
        const isAdmissionBusy =
          error instanceof AgentExecutionError &&
          error.failure?.stage === "agent.admission" &&
          (error.failure.code === "ERR_AGENT_LANE_BUSY" ||
            error.failure.code === "ERR_AGENT_CAPACITY_REACHED");
        if (isAdmissionBusy) {
          return { status: "skipped_busy" };
        }
        const isCancelled =
          error instanceof AgentExecutionError && error.failure?.code === "ERR_AGENT_CANCELLED";
        const status: MemoryDreamStatus = isCancelled ? "cancelled" : "failed";
        const reason = formatDreamError(error, this.options.redactSecrets);
        this.recordOutcome({
          lastTaskId: taskId,
          lastStatus: status,
          lastError: reason,
        });
        return { status, taskId, error: reason };
      } finally {
        if (this.activeTaskIdValue === taskId) {
          this.activeTaskIdValue = undefined;
          this.activeRunPromise = undefined;
        }
      }
    })();

    this.activeRunPromise = executePromise;
    return executePromise;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.clearArmedTimer();
    await this.cancelActiveRun();
  }
}
