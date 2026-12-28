import type { EncryptedWireFrame } from "./crypto.js";
import { BridgeProtocolError, MAX_TERMINAL_READ_LINES, MAX_WORKSPACE_CHUNK_BYTES, MAX_WORKSPACE_PREVIEW_BYTES } from "./errors.js";
import {
  FORBIDDEN_MAC_METHODS,
  MAC_METHOD_RISK,
  MOBILE_MANAGEMENT_METHODS,
  type BridgeEnvelope,
  type MacControlMethod,
  type MacTaskNotification,
  type MobileManagementMethod,
} from "./messages.js";
import {
  validateScheduleCreateParams,
  validateScheduleRuleIdParams,
  validateScheduleRunsListParams,
  validateScheduleSetEnabledParams,
  validateScheduleUpdateParams,
} from "./schedule-validators.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function requireNonEmptyStr(
  params: Record<string, unknown>,
  key: string,
  stage: string,
  maxLen = 4096,
): string {
  const val = params[key];
  if (typeof val !== "string" || !val.trim() || val.length > maxLen) {
    throw new BridgeProtocolError({
      stage,
      code: "ERR_INVALID_PARAMS",
      reason: `Parameter "${key}" must be a non-empty string (<= ${maxLen} chars)`,
    });
  }
  return val.trim();
}

function optionalStr(
  params: Record<string, unknown>,
  key: string,
  stage: string,
  maxLen = 4096,
): string | undefined {
  const val = params[key];
  if (val === undefined) return undefined;
  if (typeof val !== "string" || val.length > maxLen) {
    throw new BridgeProtocolError({
      stage,
      code: "ERR_INVALID_PARAMS",
      reason: `Parameter "${key}" must be a string (<= ${maxLen} chars)`,
    });
  }
  return val;
}

export function isMacTaskNotification(raw: unknown): raw is MacTaskNotification {
  return isRecord(raw)
    && typeof raw.taskId === "string" && Boolean(raw.taskId.trim()) && raw.taskId.length <= 2048
    && typeof raw.title === "string" && Boolean(raw.title.trim()) && raw.title.length <= 160
    && (raw.status === "completed" || raw.status === "failed" || raw.status === "needs_input")
    && typeof raw.summary === "string" && raw.summary.length <= 1024
    && typeof raw.timestamp === "number" && Number.isFinite(raw.timestamp) && raw.timestamp > 0;
}

export function validateWireFrame(raw: unknown): EncryptedWireFrame {
  if (!isRecord(raw)) {
    throw new BridgeProtocolError({
      stage: "protocol.frame.validate",
      code: "ERR_INVALID_WIRE_FRAME",
      reason: "Wire frame must be an object",
    });
  }
  if (
    raw.v !== 1 ||
    (raw.phase !== "pair" && raw.phase !== "auth" && raw.phase !== "session") ||
    (raw.dir !== "m2d" && raw.dir !== "d2m") ||
    typeof raw.seq !== "number" ||
    !Number.isSafeInteger(raw.seq) ||
    raw.seq < 0 ||
    typeof raw.iv !== "string" ||
    !raw.iv ||
    typeof raw.ct !== "string" ||
    !raw.ct
  ) {
    throw new BridgeProtocolError({
      stage: "protocol.frame.validate",
      code: "ERR_INVALID_WIRE_FRAME",
      reason: "Wire frame is missing required encrypted envelope fields",
    });
  }
  if (raw.deviceId !== undefined && (typeof raw.deviceId !== "string" || !raw.deviceId.trim())) {
    throw new BridgeProtocolError({
      stage: "protocol.frame.validate",
      code: "ERR_INVALID_WIRE_FRAME",
      reason: "Wire frame deviceId must be a non-empty string",
    });
  }
  return raw as unknown as EncryptedWireFrame;
}

export function validateBridgeEnvelope(raw: unknown): BridgeEnvelope {
  if (!isRecord(raw) || typeof raw.kind !== "string" || typeof raw.sentAt !== "number") {
    throw new BridgeProtocolError({
      stage: "protocol.envelope.validate",
      code: "ERR_INVALID_ENVELOPE",
      reason: "Bridge envelope must include valid kind and sentAt",
    });
  }
  if (raw.kind === "request") {
    if (typeof raw.id !== "string" || !raw.id || typeof raw.method !== "string" || !raw.method) {
      throw new BridgeProtocolError({
        stage: "protocol.envelope.validate",
        code: "ERR_INVALID_ENVELOPE",
        reason: "Request envelope requires id and method",
      });
    }
    if (raw.params !== undefined && !isRecord(raw.params)) {
      throw new BridgeProtocolError({
        stage: "protocol.envelope.validate",
        code: "ERR_INVALID_ENVELOPE",
        reason: "Request params must be an object",
      });
    }
    return raw as unknown as BridgeEnvelope;
  }
  if (raw.kind === "response") {
    if (typeof raw.id !== "string" || !raw.id || typeof raw.ok !== "boolean") {
      throw new BridgeProtocolError({
        stage: "protocol.envelope.validate",
        code: "ERR_INVALID_ENVELOPE",
        reason: "Response envelope requires id and boolean ok",
      });
    }
    return raw as unknown as BridgeEnvelope;
  }
  if (raw.kind === "event") {
    if (typeof raw.event !== "string" || !raw.event || !isRecord(raw.payload)) {
      throw new BridgeProtocolError({
        stage: "protocol.envelope.validate",
        code: "ERR_INVALID_ENVELOPE",
        reason: "Event envelope requires event and payload object",
      });
    }
    return raw as unknown as BridgeEnvelope;
  }
  if (raw.kind === "heartbeat") {
    if ((raw.role !== "ping" && raw.role !== "pong") || typeof raw.id !== "string" || !raw.id) {
      throw new BridgeProtocolError({
        stage: "protocol.envelope.validate",
        code: "ERR_INVALID_ENVELOPE",
        reason: "Heartbeat envelope requires role and id",
      });
    }
    return raw as unknown as BridgeEnvelope;
  }
  if (raw.kind === "disconnect") {
    if (typeof raw.reason !== "string" || !raw.reason) {
      throw new BridgeProtocolError({
        stage: "protocol.envelope.validate",
        code: "ERR_INVALID_ENVELOPE",
        reason: "Disconnect envelope requires reason",
      });
    }
    return raw as unknown as BridgeEnvelope;
  }
  throw new BridgeProtocolError({
    stage: "protocol.envelope.validate",
    code: "ERR_INVALID_ENVELOPE",
    reason: `Unsupported envelope kind: ${String(raw.kind)}`,
  });
}

const SAFE_SELECTOR_RE = /^[a-zA-Z0-9._:/@-]{1,256}$/;

export function validateMacMethodCall(
  method: string,
  rawParams: Record<string, unknown> = {},
): { readonly method: MacControlMethod; readonly params: Record<string, unknown> } {
  const stage = `protocol.mac.validate(${method})`;
  if (FORBIDDEN_MAC_METHODS.has(method)) {
    throw new BridgeProtocolError({
      stage,
      code: "ERR_RISK_TIER_DENIED",
      reason: `Method "${method}" is forbidden in P0 (L3/L4 policy)`,
    });
  }
  if (!(method in MAC_METHOD_RISK)) {
    throw new BridgeProtocolError({
      stage,
      code: "ERR_RISK_TIER_DENIED",
      reason: `Unknown or unauthorized Mac method "${method}"`,
    });
  }
  const params: Record<string, unknown> = {};
  switch (method as MacControlMethod) {
    case "mac.project.list":
    case "mac.workspace.readContext":
    case "mac.cli.status":
    case "mac.cli.agent.installed":
      break;
    case "mac.workspace.list":
      if (rawParams.includeStatus !== undefined) params.includeStatus = Boolean(rawParams.includeStatus);
      break;
    case "mac.terminal.list":
    case "mac.workspace.open":
      params.workspaceId = requireNonEmptyStr(rawParams, "workspaceId", stage, 256);
      break;
    case "mac.agents.list": {
      const workspaceId = optionalStr(rawParams, "workspaceId", stage, 256);
      if (workspaceId?.trim()) params.workspaceId = workspaceId.trim();
      break;
    }
    case "mac.terminal.read": {
      params.terminalId = requireNonEmptyStr(rawParams, "terminalId", stage, 256);
      const rawMax = rawParams.maxLines;
      const parsed = typeof rawMax === "number" && Number.isFinite(rawMax) ? Math.floor(rawMax) : 80;
      params.maxLines = Math.max(1, Math.min(MAX_TERMINAL_READ_LINES, parsed));
      break;
    }
    case "mac.cli.worktree.show": {
      const worktree = requireNonEmptyStr(rawParams, "worktree", stage, 256);
      if (!SAFE_SELECTOR_RE.test(worktree)) {
        throw new BridgeProtocolError({ stage, code: "ERR_INVALID_PARAMS", reason: "Invalid worktree selector" });
      }
      params.worktree = worktree;
      break;
    }
    case "mac.cli.worktree.ps": {
      const since = optionalStr(rawParams, "since", stage, 32);
      if (since) params.since = since.trim();
      if (rawParams.limit !== undefined) {
        const limit = Math.max(1, Math.min(50, Math.floor(Number(rawParams.limit) || 20)));
        params.limit = limit;
      }
      break;
    }
    case "mac.cli.ports": {
      const worktree = optionalStr(rawParams, "worktree", stage, 256);
      if (worktree?.trim()) {
        if (!SAFE_SELECTOR_RE.test(worktree.trim())) {
          throw new BridgeProtocolError({ stage, code: "ERR_INVALID_PARAMS", reason: "Invalid worktree selector" });
        }
        params.worktree = worktree.trim();
      }
      if (rawParams.all !== undefined) params.all = Boolean(rawParams.all);
      break;
    }
    case "mac.cli.agent.list": {
      const worktree = optionalStr(rawParams, "worktree", stage, 256);
      if (worktree?.trim()) params.worktree = worktree.trim();
      const state = optionalStr(rawParams, "state", stage, 32);
      if (state) {
        if (!["working", "blocked", "waiting", "done"].includes(state)) {
          throw new BridgeProtocolError({ stage, code: "ERR_INVALID_PARAMS", reason: `Invalid agent state: ${state}` });
        }
        params.state = state;
      }
      break;
    }
    case "mac.agent.launch": {
      params.workspaceId = requireNonEmptyStr(rawParams, "workspaceId", stage, 256);
      params.agent = requireNonEmptyStr(rawParams, "agent", stage, 64);
      const prompt = optionalStr(rawParams, "prompt", stage, 8192);
      if (prompt?.trim()) params.prompt = prompt;
      break;
    }
    case "mac.agent.resume": {
      params.workspaceId = requireNonEmptyStr(rawParams, "workspaceId", stage, 256);
      params.agent = requireNonEmptyStr(rawParams, "agent", stage, 64);
      params.sessionId = requireNonEmptyStr(rawParams, "sessionId", stage, 256);
      break;
    }
    case "mac.cli.agent.send": {
      const sessionId = requireNonEmptyStr(rawParams, "sessionId", stage, 256);
      if (!SAFE_SELECTOR_RE.test(sessionId)) {
        throw new BridgeProtocolError({ stage, code: "ERR_INVALID_PARAMS", reason: "Invalid Orca session ID" });
      }
      params.sessionId = sessionId;
      params.text = requireNonEmptyStr(rawParams, "text", stage, 8192);
      if (rawParams.now !== undefined) params.now = Boolean(rawParams.now);
      break;
    }
  }
  return { method: method as MacControlMethod, params };
}

export function validateMobileManagementCall(
  method: string,
  rawParams: Record<string, unknown> = {},
): { readonly method: MobileManagementMethod; readonly params: Record<string, unknown> } {
  const stage = `protocol.mobile.validate(${method})`;
  if (!MOBILE_MANAGEMENT_METHODS.has(method)) {
    throw new BridgeProtocolError({
      stage,
      code: "ERR_UNKNOWN_METHOD",
      reason: `Unsupported mobile management method "${method}"`,
    });
  }
  const params: Record<string, unknown> = {};
  switch (method as MobileManagementMethod) {
    case "mobile.phone.status":
    case "mobile.phone.cancel":
    case "mobile.phone.run":
    case "mobile.phone.schedule": {
      params.mobileDeviceId = requireNonEmptyStr(rawParams, "mobileDeviceId", stage, 160);
      if (method === "mobile.phone.status") break;
      params.taskId = requireNonEmptyStr(rawParams, "taskId", stage, 160);
      params.runId = requireNonEmptyStr(rawParams, "runId", stage, 160);
      if (method === "mobile.phone.cancel") break;
      const invalid = (key: string) => new BridgeProtocolError({
        stage, code: "ERR_INVALID_PARAMS", reason: `Invalid phone ${key}`,
      });
      const goal = rawParams.goal as Record<string, unknown> | undefined;
      if (goal?.kind === "timer" && Number.isInteger(goal.minutes) && Number(goal.minutes) >= 1 && Number(goal.minutes) <= 99) {
        params.goal = { kind: "timer", minutes: goal.minutes };
      } else if (goal?.kind === "rain" && typeof goal.city === "string" && /^[\p{L} .-]{1,40}$/u.test(goal.city.trim())) {
        params.goal = { kind: "rain", city: goal.city.trim() };
      } else throw invalid("goal");
      if (rawParams.display !== "virtual" && rawParams.display !== "foreground") throw invalid("display");
      params.display = rawParams.display;
      if (rawParams.app !== undefined) {
        if (typeof rawParams.app !== "string" || !/^[\w.]{1,200}$/.test(rawParams.app)) throw invalid("app");
        params.app = rawParams.app;
      }
      if (method === "mobile.phone.schedule") {
        const schedule = rawParams.schedule as Record<string, unknown> | undefined;
        if (typeof schedule?.daily === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(schedule.daily)) {
          params.schedule = { daily: schedule.daily };
        } else if (Number.isSafeInteger(schedule?.once) && Number(schedule?.once) > 0 && Number(schedule?.once) < 8.64e15) {
          params.schedule = { once: schedule?.once };
        } else throw invalid("schedule");
      }
      break;
    }
    case "mobile.overview.get":
      break;
    case "mobile.tasks.list": {
      const offset = typeof rawParams.offset === "number" ? Math.max(0, Math.floor(rawParams.offset)) : 0;
      const limit = typeof rawParams.limit === "number" ? Math.max(1, Math.min(50, Math.floor(rawParams.limit))) : 20;
      params.offset = offset;
      params.limit = limit;
      break;
    }
    case "mobile.tasks.get":
    case "mobile.tasks.exportTrace":
    case "mobile.tasks.cancel":
      params.taskId = requireNonEmptyStr(rawParams, "taskId", stage, 160);
      break;
    case "mobile.memory.list":
    case "mobile.workspace.list":
      params.dir = optionalStr(rawParams, "dir", stage, 512)?.trim() || ".";
      if (rawParams.maxEntries !== undefined) {
        params.maxEntries = Math.max(1, Math.min(1000, Math.floor(Number(rawParams.maxEntries) || 500)));
      }
      break;
    case "mobile.memory.read":
      params.path = requireNonEmptyStr(rawParams, "path", stage, 512);
      break;
    case "mobile.workspace.read": {
      params.path = requireNonEmptyStr(rawParams, "path", stage, 512);
      if (rawParams.maxBytes !== undefined) {
        const rawMax = typeof rawParams.maxBytes === "number" && Number.isFinite(rawParams.maxBytes)
          ? Math.floor(rawParams.maxBytes)
          : MAX_WORKSPACE_PREVIEW_BYTES;
        params.maxBytes = Math.max(1, Math.min(MAX_WORKSPACE_PREVIEW_BYTES, rawMax));
      }
      break;
    }
    case "mobile.workspace.readChunk": {
      params.path = requireNonEmptyStr(rawParams, "path", stage, 512);
      const rawOffset = typeof rawParams.offset === "number" && Number.isSafeInteger(rawParams.offset) ? rawParams.offset : 0;
      const rawLen = typeof rawParams.length === "number" && Number.isFinite(rawParams.length) ? Math.floor(rawParams.length) : 1_048_576;
      params.offset = Math.max(0, rawOffset);
      params.length = Math.max(1, Math.min(MAX_WORKSPACE_CHUNK_BYTES, rawLen));
      if (rawParams.mode !== undefined) {
        if (rawParams.mode !== "raw" && rawParams.mode !== "preview") {
          throw new BridgeProtocolError({
            stage,
            code: "ERR_INVALID_PARAMS",
            reason: `Invalid workspace readChunk mode: ${String(rawParams.mode)}`,
          });
        }
        params.mode = rawParams.mode;
      }
      break;
    }
    case "mobile.memory.search":
      params.query = requireNonEmptyStr(rawParams, "query", stage, 200);
      params.limit = typeof rawParams.limit === "number" ? Math.max(1, Math.min(50, Math.floor(rawParams.limit))) : 20;
      break;
    case "mobile.schedules.snapshot":
    case "mobile.schedules.sync":
      break;
    case "mobile.schedules.runs.list":
      Object.assign(params, validateScheduleRunsListParams(rawParams, stage));
      break;
    case "mobile.schedules.create":
      Object.assign(params, validateScheduleCreateParams(rawParams, stage));
      break;
    case "mobile.schedules.update":
      Object.assign(params, validateScheduleUpdateParams(rawParams, stage));
      break;
    case "mobile.schedules.setEnabled":
      Object.assign(params, validateScheduleSetEnabledParams(rawParams, stage));
      break;
    case "mobile.schedules.runNow":
    case "mobile.schedules.delete":
      Object.assign(params, validateScheduleRuleIdParams(rawParams, stage));
      break;
  }
  return { method: method as MobileManagementMethod, params };
}
