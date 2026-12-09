import { BridgeProtocolError } from "./errors.js";
import type {
  MobileScheduleCreateInput,
  MobileScheduleExecutionPolicy,
  MobileSchedulePrecheck,
  MobileScheduleTrigger,
  MobileScheduleUpdatePatch,
} from "./schedule-messages.js";

const RULE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_PROMPT_CHARS = 32_768;
const MAX_SCRIPT_CHARS = 256 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function invalidParams(stage: string, reason: string): never {
  throw new BridgeProtocolError({
    stage,
    code: "ERR_INVALID_PARAMS",
    reason,
  });
}

function requireRuleId(raw: unknown, key: string, stage: string): string {
  if (typeof raw !== "string" || !RULE_ID_RE.test(raw.trim())) {
    invalidParams(stage, `Parameter "${key}" must match ${RULE_ID_RE.source}`);
  }
  return raw.trim();
}

function requireText(raw: unknown, key: string, stage: string, maxLen: number): string {
  if (typeof raw !== "string" || !raw.trim() || raw.length > maxLen) {
    invalidParams(stage, `Parameter "${key}" must be a non-empty string (<= ${maxLen} chars)`);
  }
  return raw.trim();
}

function validatePolicy(raw: unknown, stage: string): MobileScheduleExecutionPolicy {
  if (raw !== "check_only" && raw !== "authorized_action") {
    invalidParams(stage, `Unsupported executionPolicy "${String(raw)}"`);
  }
  return raw;
}

export function validateScheduleTrigger(raw: unknown, stage: string): MobileScheduleTrigger {
  if (!isRecord(raw)) {
    invalidParams(stage, 'Parameter "trigger" must be an object');
  }
  if (raw.kind === "once") {
    const runAt = requireText(raw.runAt, "trigger.runAt", stage, 128);
    const ms = Date.parse(runAt);
    if (!Number.isFinite(ms)) {
      invalidParams(stage, `Invalid once trigger timestamp "${runAt}"`);
    }
    return { kind: "once", runAt: new Date(ms).toISOString() };
  }
  if (raw.kind === "interval") {
    const every = Number(raw.everySeconds);
    if (!Number.isFinite(every) || every < 60 || every > 31_536_000) {
      invalidParams(stage, `trigger.everySeconds must be in [60, 31536000], got ${String(raw.everySeconds)}`);
    }
    return { kind: "interval", everySeconds: Math.round(every) };
  }
  if (raw.kind === "cron") {
    const expr = requireText(raw.expr, "trigger.expr", stage, 128);
    return { kind: "cron", expr };
  }
  invalidParams(stage, `Unsupported trigger.kind "${String(raw.kind)}"`);
}

export function validateSchedulePrecheck(raw: unknown, stage: string): MobileSchedulePrecheck {
  if (!isRecord(raw) || raw.kind !== "script") {
    invalidParams(stage, 'Parameter "precheck" must be an object with kind="script"');
  }
  const entry = requireText(raw.entry, "precheck.entry", stage, 256);
  if (entry.startsWith("/") || entry.includes("..") || entry.includes("\\") || entry.includes("\0")) {
    invalidParams(stage, `Invalid precheck.entry "${entry}"`);
  }
  let runtime: "python3" | "sh" | undefined;
  if (raw.runtime !== undefined) {
    if (raw.runtime !== "python3" && raw.runtime !== "sh") {
      invalidParams(stage, `Unsupported precheck.runtime "${String(raw.runtime)}"`);
    }
    runtime = raw.runtime;
  }
  let timeoutSeconds: number | undefined;
  if (raw.timeoutSeconds !== undefined) {
    const t = Number(raw.timeoutSeconds);
    if (!Number.isInteger(t) || t < 1 || t > 60) {
      invalidParams(stage, `precheck.timeoutSeconds must be an integer in [1, 60]`);
    }
    timeoutSeconds = t;
  }
  let description: string | undefined;
  if (raw.description !== undefined) {
    if (typeof raw.description !== "string" || raw.description.length > 512) {
      invalidParams(stage, "precheck.description must be a string (<= 512 chars)");
    }
    if (raw.description.trim()) description = raw.description.trim();
  }
  return {
    kind: "script",
    entry,
    ...(runtime ? { runtime } : {}),
    ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
    ...(description ? { description } : {}),
  };
}

export function validateScheduleRunsListParams(
  rawParams: Record<string, unknown>,
  stage: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (rawParams.ruleId !== undefined && rawParams.ruleId !== null && rawParams.ruleId !== "") {
    out.ruleId = requireRuleId(rawParams.ruleId, "ruleId", stage);
  }
  const rawLimit = rawParams.limit;
  const parsed = typeof rawLimit === "number" && Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 40;
  out.limit = Math.max(1, Math.min(200, parsed));
  return out;
}

export function validateScheduleRuleIdParams(
  rawParams: Record<string, unknown>,
  stage: string,
): Record<string, unknown> {
  return { ruleId: requireRuleId(rawParams.ruleId, "ruleId", stage) };
}

export function validateScheduleSetEnabledParams(
  rawParams: Record<string, unknown>,
  stage: string,
): Record<string, unknown> {
  const ruleId = requireRuleId(rawParams.ruleId, "ruleId", stage);
  if (typeof rawParams.enabled !== "boolean") {
    invalidParams(stage, 'Parameter "enabled" must be a boolean');
  }
  return { ruleId, enabled: rawParams.enabled };
}

export function validateScheduleCreateParams(
  rawParams: Record<string, unknown>,
  stage: string,
): Record<string, unknown> {
  const title = requireText(rawParams.title, "title", stage, 200);
  const prompt = requireText(rawParams.prompt, "prompt", stage, MAX_PROMPT_CHARS);
  const trigger = validateScheduleTrigger(rawParams.trigger, stage);
  const out: {
    id?: string;
    title: string;
    prompt: string;
    trigger: MobileScheduleTrigger;
    executionPolicy?: MobileScheduleExecutionPolicy;
    enabled?: boolean;
    dedupeKey?: string;
    misfireGraceSeconds?: number;
    maxFollowUps?: number;
    expiresAt?: string;
    precheck?: MobileSchedulePrecheck;
    precheckScript?: string;
    stopOnMatch?: boolean;
  } = { title, prompt, trigger };
  if (rawParams.id !== undefined && rawParams.id !== "") {
    out.id = requireRuleId(rawParams.id, "id", stage);
  }
  if (rawParams.executionPolicy !== undefined) {
    out.executionPolicy = validatePolicy(rawParams.executionPolicy, stage);
  }
  if (rawParams.enabled !== undefined) {
    if (typeof rawParams.enabled !== "boolean") invalidParams(stage, 'Parameter "enabled" must be a boolean');
    out.enabled = rawParams.enabled;
  }
  if (rawParams.dedupeKey !== undefined && rawParams.dedupeKey !== "") {
    out.dedupeKey = requireText(rawParams.dedupeKey, "dedupeKey", stage, 256);
  }
  if (rawParams.misfireGraceSeconds !== undefined) {
    const v = Number(rawParams.misfireGraceSeconds);
    if (!Number.isFinite(v) || v < 0 || v > 604_800) {
      invalidParams(stage, "misfireGraceSeconds must be in [0, 604800]");
    }
    out.misfireGraceSeconds = Math.round(v);
  }
  if (rawParams.maxFollowUps !== undefined) {
    const v = Number(rawParams.maxFollowUps);
    if (!Number.isInteger(v) || v < 0 || v > 20) {
      invalidParams(stage, "maxFollowUps must be an integer in [0, 20]");
    }
    out.maxFollowUps = v;
  }
  if (rawParams.expiresAt !== undefined && rawParams.expiresAt !== "") {
    const expiresAt = requireText(rawParams.expiresAt, "expiresAt", stage, 128);
    if (!Number.isFinite(Date.parse(expiresAt))) invalidParams(stage, `Invalid expiresAt "${expiresAt}"`);
    out.expiresAt = new Date(Date.parse(expiresAt)).toISOString();
  }
  if (rawParams.precheck !== undefined) {
    out.precheck = validateSchedulePrecheck(rawParams.precheck, stage);
  }
  if (rawParams.precheckScript !== undefined) {
    if (typeof rawParams.precheckScript !== "string" || rawParams.precheckScript.length > MAX_SCRIPT_CHARS) {
      invalidParams(stage, `precheckScript must be a string (<= ${MAX_SCRIPT_CHARS} chars)`);
    }
    if (!out.precheck) {
      invalidParams(stage, 'Parameter "precheckScript" requires "precheck" metadata');
    }
    out.precheckScript = rawParams.precheckScript;
  }
  if (rawParams.stopOnMatch !== undefined) {
    if (typeof rawParams.stopOnMatch !== "boolean") invalidParams(stage, 'Parameter "stopOnMatch" must be a boolean');
    out.stopOnMatch = rawParams.stopOnMatch;
  }
  return out satisfies MobileScheduleCreateInput as unknown as Record<string, unknown>;
}

export function validateScheduleUpdateParams(
  rawParams: Record<string, unknown>,
  stage: string,
): Record<string, unknown> {
  const ruleId = requireRuleId(rawParams.ruleId, "ruleId", stage);
  if (!isRecord(rawParams.patch)) {
    invalidParams(stage, 'Parameter "patch" must be an object');
  }
  const rawPatch = rawParams.patch;
  const patch: {
    title?: string;
    prompt?: string;
    trigger?: MobileScheduleTrigger;
    executionPolicy?: MobileScheduleExecutionPolicy;
    enabled?: boolean;
    dedupeKey?: string | null;
    misfireGraceSeconds?: number;
    maxFollowUps?: number;
    expiresAt?: string | null;
    precheck?: MobileSchedulePrecheck | null;
    precheckScript?: string;
    stopOnMatch?: boolean;
  } = {};
  if (rawPatch.title !== undefined) patch.title = requireText(rawPatch.title, "patch.title", stage, 200);
  if (rawPatch.prompt !== undefined) patch.prompt = requireText(rawPatch.prompt, "patch.prompt", stage, MAX_PROMPT_CHARS);
  if (rawPatch.trigger !== undefined) patch.trigger = validateScheduleTrigger(rawPatch.trigger, stage);
  if (rawPatch.executionPolicy !== undefined) patch.executionPolicy = validatePolicy(rawPatch.executionPolicy, stage);
  if (rawPatch.enabled !== undefined) {
    if (typeof rawPatch.enabled !== "boolean") invalidParams(stage, 'Parameter "patch.enabled" must be a boolean');
    patch.enabled = rawPatch.enabled;
  }
  if (rawPatch.dedupeKey !== undefined) {
    patch.dedupeKey = rawPatch.dedupeKey === null ? null : requireText(rawPatch.dedupeKey, "patch.dedupeKey", stage, 256);
  }
  if (rawPatch.misfireGraceSeconds !== undefined) {
    const v = Number(rawPatch.misfireGraceSeconds);
    if (!Number.isFinite(v) || v < 0 || v > 604_800) {
      invalidParams(stage, "patch.misfireGraceSeconds must be in [0, 604800]");
    }
    patch.misfireGraceSeconds = Math.round(v);
  }
  if (rawPatch.maxFollowUps !== undefined) {
    const v = Number(rawPatch.maxFollowUps);
    if (!Number.isInteger(v) || v < 0 || v > 20) {
      invalidParams(stage, "patch.maxFollowUps must be an integer in [0, 20]");
    }
    patch.maxFollowUps = v;
  }
  if (rawPatch.expiresAt !== undefined) {
    if (rawPatch.expiresAt === null || rawPatch.expiresAt === "") {
      patch.expiresAt = null;
    } else {
      const ts = requireText(rawPatch.expiresAt, "patch.expiresAt", stage, 128);
      if (!Number.isFinite(Date.parse(ts))) invalidParams(stage, `Invalid patch.expiresAt "${ts}"`);
      patch.expiresAt = new Date(Date.parse(ts)).toISOString();
    }
  }
  if (rawPatch.precheck !== undefined) {
    patch.precheck = rawPatch.precheck === null ? null : validateSchedulePrecheck(rawPatch.precheck, stage);
  }
  if (rawPatch.precheckScript !== undefined) {
    if (typeof rawPatch.precheckScript !== "string" || rawPatch.precheckScript.length > MAX_SCRIPT_CHARS) {
      invalidParams(stage, `patch.precheckScript must be a string (<= ${MAX_SCRIPT_CHARS} chars)`);
    }
    patch.precheckScript = rawPatch.precheckScript;
  }
  if (rawPatch.stopOnMatch !== undefined) {
    if (typeof rawPatch.stopOnMatch !== "boolean") invalidParams(stage, 'Parameter "patch.stopOnMatch" must be a boolean');
    patch.stopOnMatch = rawPatch.stopOnMatch;
  }
  return { ruleId, patch: patch satisfies MobileScheduleUpdatePatch };
}
