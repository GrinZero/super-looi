import type { DatabaseSync } from "node:sqlite";
import type { AgentTask } from "@super-looi/runtime/agent";
import type { SqliteRuntimeStore } from "@super-looi/runtime/storage";
import type { TraceObservation } from "@super-looi/runtime/telemetry";
import { rankDocuments } from "@super-looi/search";
import { directVoiceToolName, voiceToolTask, voiceToolTaskPrefix } from "../voice-tool-history.js";

export type TaskHistoryStatusFilter =
  | "all"
  | "active"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "needs_selection"
  | "unknown";

export interface TaskHistoryFilter {
  readonly query?: string;
  readonly status?: TaskHistoryStatusFilter | string;
}

const TASK_HISTORY_SCAN_LIMIT = 1000;

const ACTIVE_TASK_STATES = new Set([
  "queued",
  "running",
  "awaiting_approval",
  "awaiting_input",
  "cancelling",
]);

const KNOWN_TASK_STATES = new Set([
  ...ACTIVE_TASK_STATES,
  "succeeded",
  "failed",
  "cancelled",
  "needs_selection",
  "unknown",
]);

function matchesTaskStatusFilter(state: string, status: string): boolean {
  if (!status || status === "all") return true;
  if (status === "active") return ACTIVE_TASK_STATES.has(state);
  if (status === "unknown") return state === "unknown" || !KNOWN_TASK_STATES.has(state);
  return state === status;
}

type NormalizedTaskHistoryEntry =
  | Pick<AgentTask, "id" | "prompt" | "state" | "updatedAt" | "lane">
  | {
      readonly id: string;
      readonly voiceToolName: string;
      readonly prompt: string;
      readonly state: string;
      readonly updatedAt: string;
      readonly lane?: undefined;
    };

function normalizeHistoryEntry(
  entry: Pick<AgentTask, "id" | "prompt" | "state" | "updatedAt" | "lane"> | TraceObservation,
): NormalizedTaskHistoryEntry {
  if (!("spanId" in entry)) return entry;
  const { id, voiceToolName, prompt, state, updatedAt } = voiceToolTask(
    entry,
    directVoiceToolName(entry)!,
  );
  return { id, voiceToolName, prompt, state, updatedAt };
}

/**
 * Read model and activity broadcaster for task history, voice tool executions,
 * and durable home/body action evidence stored in SQLite.
 */
export class TaskHistoryStore {
  private readonly listeners = new Set<(historyChanged: boolean) => void>();
  private pendingUpdate?: { historyChanged: boolean };

  constructor(
    private readonly options: {
      database: DatabaseSync;
      storage: SqliteRuntimeStore;
      getTask: (id: string) => AgentTask | undefined;
      isClosed: () => boolean;
    },
  ) {}

  page(offset = 0, limit = 10, filter?: TaskHistoryFilter) {
    if (this.options.isClosed()) throw new Error("@looi:runtimeRuntimeClosed");
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new Error("@looi:runtimeInvalidTaskPage");
    }
    const clampedLimit = Math.max(1, Math.min(50, Math.floor(limit) || 10));
    const query = typeof filter?.query === "string" ? filter.query.trim() : "";
    const rawStatus = typeof filter?.status === "string" ? filter.status.trim() : "";
    const status = rawStatus && rawStatus !== "all" ? rawStatus : "";

    if (!query && !status) {
      const { total, entries } = this.options.storage.taskHistoryPage(offset, clampedLimit);
      return {
        total,
        offset,
        limit: clampedLimit,
        items: entries.map(normalizeHistoryEntry),
      };
    }

    const normalized = this.options.storage
      .taskHistoryRecent(TASK_HISTORY_SCAN_LIMIT)
      .map(normalizeHistoryEntry);
    let filtered = status
      ? normalized.filter((item) => matchesTaskStatusFilter(item.state, status))
      : normalized;

    if (query) {
      const byId = new Map(filtered.map((item) => [item.id, item]));
      const matches = rankDocuments(
        query,
        filtered.map((item) => ({
          id: item.id,
          name: "voiceToolName" in item && item.voiceToolName ? item.voiceToolName : "",
          text: item.prompt,
          context: item.lane ?? "",
        })),
      );
      filtered = matches
        .map((match) => byId.get(match.id))
        .filter((item): item is NormalizedTaskHistoryEntry => item !== undefined);
    }

    return {
      total: filtered.length,
      offset,
      limit: clampedLimit,
      items: filtered.slice(offset, offset + clampedLimit),
    };
  }

  details(id: string) {
    if (this.options.isClosed()) throw new Error("@looi:runtimeRuntimeClosed");
    if (id.startsWith(voiceToolTaskPrefix)) {
      const observation = this.options.storage.observation(
        id.slice(voiceToolTaskPrefix.length),
      );
      const name = observation && directVoiceToolName(observation);
      if (!observation || !name) throw new Error("@looi:runtimeTaskNotFound");
      return {
        ...voiceToolTask(observation, name),
        sessionId: String(observation.attributes["session.id"] ?? ""),
        steps: [],
        homeActions: [],
        observations: this.options.storage.traceObservations(observation.traceId),
      };
    }
    const task = this.options.getTask(id) ?? this.options.storage.task(id);
    if (!task) throw new Error("@looi:runtimeTaskNotFound");
    const homeActions = this.options.database
      .prepare(
        "SELECT evidence FROM home_action_evidence WHERE task_id = ? ORDER BY rowid",
      )
      .all(task.id)
      .map((row) => JSON.parse(String(row.evidence)));
    const bodyActions = this.options.database
      .prepare(
        "SELECT evidence FROM body_action_evidence WHERE task_id = ? ORDER BY rowid",
      )
      .all(task.id)
      .map((row) => JSON.parse(String(row.evidence)));
    return {
      ...task,
      homeActions,
      bodyActions,
      observations: task.trace
        ? this.options.storage.traceObservations(task.trace.traceId)
        : [],
    };
  }

  subscribe(listener: (historyChanged: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(historyChanged: boolean): void {
    if (this.listeners.size === 0) return;
    if (this.pendingUpdate) {
      this.pendingUpdate.historyChanged ||= historyChanged;
      return;
    }
    const update = { historyChanged };
    this.pendingUpdate = update;
    // Publish after the executor updates its in-memory snapshot following persistence.
    void Promise.resolve().then(() => {
      this.pendingUpdate = undefined;
      for (const listener of this.listeners) listener(update.historyChanged);
    });
  }

  clearListeners(): void {
    this.listeners.clear();
  }
}
