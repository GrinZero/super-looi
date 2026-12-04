import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { parseCron } from "./cron.js";
import {
  ScheduleError,
  type ScheduleExecutionPolicy,
  type ScheduleFailure,
  type ScheduleManifestError,
  type ScheduleOrigin,
  type SchedulePrecheck,
  type SchedulePrecheckRuntime,
  type ScheduleRule,
  type ScheduleTrigger,
} from "./types.js";

export const RULE_MANIFEST_FILENAME = "rule.json";
export const RULE_PROMPT_FILENAME = "prompt.md";
export const RULE_STATE_FILENAME = "state.json";
export const DEFAULT_PRECHECK_TIMEOUT_SECONDS = 30;
export const MAX_PRECHECK_TIMEOUT_SECONDS = 60;
export const MAX_PRECHECK_DESCRIPTION_CHARS = 240;

const RULE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface RuleManifestFile {
  schemaVersion: 1;
  id: string;
  title: string;
  prompt?: string;
  origin: ScheduleOrigin;
  dedupeKey?: string;
  trigger: ScheduleTrigger;
  executionPolicy: ScheduleExecutionPolicy;
  enabled: boolean;
  stopOnMatch?: boolean;
  precheck?: SchedulePrecheck;
  misfireGraceSeconds?: number;
  maxFollowUps?: number;
  rootRuleId?: string;
  followUpCount?: number;
  expiresAt?: string;
  sourceSessionId?: string;
  sourceTaskId?: string;
}

export interface RuleDefinitionFields {
  id: string;
  title: string;
  prompt: string;
  origin: ScheduleOrigin;
  dedupeKey?: string;
  trigger: ScheduleTrigger;
  executionPolicy: ScheduleExecutionPolicy;
  enabled: boolean;
  stopOnMatch: boolean;
  precheck?: SchedulePrecheck;
  misfireGraceSeconds: number;
  maxFollowUps: number;
  rootRuleId: string;
  followUpCount: number;
  expiresAt?: string;
  sourceSessionId?: string;
  sourceTaskId?: string;
}

export interface LoadedScheduleManifest extends RuleDefinitionFields {
  ruleDir: string;
  definitionHash: string;
}

type RuleHashInput = Omit<RuleDefinitionFields, "stopOnMatch" | "maxFollowUps" | "rootRuleId" | "followUpCount"> & {
  stopOnMatch?: boolean;
  chain?: ScheduleRule["chain"];
  maxFollowUps?: number;
  rootRuleId?: string;
  followUpCount?: number;
};

function fail(stage: string, code: string, reason: string): never {
  throw new ScheduleError({ stage, code, reason });
}

function trimOptionalString(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function nonNegInt(raw: unknown, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : fallback;
}

function writeFileAtomic(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tempPath = path.join(dir, `.tmp-${randomUUID()}`);
  writeFileSync(tempPath, content, "utf8");
  renameSync(tempPath, targetPath);
}

/** Validates and returns a directory-safe schedule rule identifier. */
export function normalizeRuleId(rawId: string, stage = "schedule.validate"): string {
  const trimmed = rawId.trim();
  if (!RULE_ID_PATTERN.test(trimmed)) {
    fail(stage, "ERR_INVALID_RULE_ID", `Rule ID "${rawId}" must match ${RULE_ID_PATTERN.source}`);
  }
  return trimmed;
}

/** Resolves explicit or extension-inferred precheck runtime (`python3` or `sh`). */
export function resolvePrecheckRuntime(
  precheck: SchedulePrecheck,
  stage = "schedule.precheck.validate",
): SchedulePrecheckRuntime {
  if (precheck.runtime !== undefined) {
    if (precheck.runtime !== "python3" && precheck.runtime !== "sh") {
      fail(stage, "ERR_INVALID_PRECHECK", `Unsupported precheck runtime "${String(precheck.runtime)}"`);
    }
    return precheck.runtime;
  }
  const ext = path.extname(precheck.entry.trim()).toLowerCase();
  if (ext === ".py") return "python3";
  if (ext === ".sh") return "sh";
  fail(stage, "ERR_INVALID_PRECHECK", `Cannot infer precheck runtime from entry "${precheck.entry}"; use .py/.sh or set runtime`);
}

/** Resolves a precheck script path and ensures it stays inside `ruleDir`. */
export function resolvePrecheckEntryPath(
  ruleDir: string,
  entry: string,
  stage = "schedule.precheck.validate",
): string {
  const trimmed = entry.trim();
  if (!trimmed) {
    fail(stage, "ERR_INVALID_PRECHECK", "Precheck entry path cannot be empty");
  }
  if (path.isAbsolute(trimmed)) {
    fail(stage, "ERR_INVALID_PRECHECK", `Precheck entry "${entry}" must be relative to the rule directory`);
  }
  const base = path.resolve(ruleDir);
  const resolved = path.resolve(base, trimmed);
  const rel = path.relative(base, resolved);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    fail(stage, "ERR_INVALID_PRECHECK", `Precheck entry "${entry}" escapes rule directory`);
  }
  return resolved;
}

/** Validates and normalizes a declarative script precheck definition. */
export function normalizePrecheckConfig(
  precheck: SchedulePrecheck,
  stage = "schedule.precheck.validate",
): SchedulePrecheck {
  if (!precheck || typeof precheck !== "object" || precheck.kind !== "script") {
    fail(stage, "ERR_INVALID_PRECHECK", "Precheck kind must be 'script'");
  }
  const entry = typeof precheck.entry === "string" ? precheck.entry.trim() : "";
  resolvePrecheckEntryPath("/rule", entry, stage);
  const runtime = resolvePrecheckRuntime({ kind: "script", entry, runtime: precheck.runtime }, stage);
  const rawTimeout = precheck.timeoutSeconds;
  let timeoutSeconds = DEFAULT_PRECHECK_TIMEOUT_SECONDS;
  if (rawTimeout !== undefined) {
    if (
      typeof rawTimeout !== "number" ||
      !Number.isFinite(rawTimeout) ||
      !Number.isInteger(rawTimeout) ||
      rawTimeout < 1 ||
      rawTimeout > MAX_PRECHECK_TIMEOUT_SECONDS
    ) {
      fail(
        stage,
        "ERR_INVALID_PRECHECK",
        `precheck.timeoutSeconds must be an integer in [1, ${MAX_PRECHECK_TIMEOUT_SECONDS}], got ${String(rawTimeout)}`,
      );
    }
    timeoutSeconds = rawTimeout;
  }
  let description: string | undefined;
  if (precheck.description !== undefined) {
    if (typeof precheck.description !== "string") {
      fail(stage, "ERR_INVALID_PRECHECK", "precheck.description must be a string");
    }
    const normalized = precheck.description.trim().replace(/\s+/g, " ");
    if (normalized) {
      description =
        normalized.length > MAX_PRECHECK_DESCRIPTION_CHARS
          ? normalized.slice(0, MAX_PRECHECK_DESCRIPTION_CHARS).trimEnd()
          : normalized;
    }
  }
  return {
    kind: "script",
    entry,
    runtime,
    timeoutSeconds,
    ...(description ? { description } : {}),
  };
}

/** Validates and normalizes a trigger definition loaded from disk or API input. */
export function normalizeManifestTrigger(raw: unknown, stage = "schedule.manifest.parse"): ScheduleTrigger {
  if (!raw || typeof raw !== "object") {
    fail(stage, "ERR_INVALID_TRIGGER", "Schedule trigger must be an object");
  }
  const trigger = raw as Record<string, unknown>;
  if (trigger.kind === "once") {
    const runAt = typeof trigger.runAt === "string" ? trigger.runAt.trim() : "";
    const ms = Date.parse(runAt);
    if (!runAt || !Number.isFinite(ms)) {
      fail(stage, "ERR_INVALID_TRIGGER", `Invalid once runAt timestamp "${String(trigger.runAt ?? "")}"`);
    }
    return { kind: "once", runAt: new Date(ms).toISOString() };
  }
  if (trigger.kind === "interval") {
    const every = Number(trigger.everySeconds);
    if (!Number.isFinite(every) || every < 60) {
      fail(stage, "ERR_INVALID_TRIGGER", `Interval trigger everySeconds must be >= 60, got ${String(trigger.everySeconds)}`);
    }
    return { kind: "interval", everySeconds: Math.round(every) };
  }
  if (trigger.kind === "cron") {
    const expr = typeof trigger.expr === "string" ? trigger.expr.trim() : "";
    return { kind: "cron", expr: parseCron(expr).expr };
  }
  fail(stage, "ERR_INVALID_TRIGGER", `Unsupported trigger kind "${String(trigger.kind ?? "")}"`);
}

function buildCanonicalDefinitionPayload(input: RuleDefinitionFields): string {
  return JSON.stringify({
    schemaVersion: 1,
    id: input.id,
    title: input.title.trim(),
    prompt: input.prompt.trim(),
    origin: input.origin,
    dedupeKey: input.dedupeKey ?? null,
    trigger: input.trigger,
    executionPolicy: input.executionPolicy,
    enabled: input.enabled,
    stopOnMatch: input.stopOnMatch,
    precheck: input.precheck ?? null,
    misfireGraceSeconds: input.misfireGraceSeconds,
    maxFollowUps: input.maxFollowUps,
    rootRuleId: input.rootRuleId,
    followUpCount: input.followUpCount,
    expiresAt: input.expiresAt ?? null,
    sourceSessionId: input.sourceSessionId ?? null,
    sourceTaskId: input.sourceTaskId ?? null,
  });
}

/** Computes a deterministic SHA-256 hash of a rule's static declaration. */
export function computeRuleDefinitionHash(input: RuleHashInput): string {
  const payload = buildCanonicalDefinitionPayload({
    id: input.id,
    title: input.title,
    prompt: input.prompt,
    origin: input.origin,
    dedupeKey: input.dedupeKey,
    trigger: input.trigger,
    executionPolicy: input.executionPolicy,
    enabled: input.enabled,
    stopOnMatch: Boolean(input.stopOnMatch),
    precheck: input.precheck ? normalizePrecheckConfig(input.precheck) : undefined,
    misfireGraceSeconds: input.misfireGraceSeconds,
    maxFollowUps: input.chain?.maxFollowUps ?? input.maxFollowUps ?? 3,
    rootRuleId: input.chain?.rootRuleId ?? input.rootRuleId ?? input.id,
    followUpCount: input.chain?.followUpCount ?? input.followUpCount ?? 0,
    expiresAt: input.expiresAt,
    sourceSessionId: input.sourceSessionId,
    sourceTaskId: input.sourceTaskId,
  });
  return createHash("sha256").update(payload).digest("hex");
}

/** Writes `rule.json`, `prompt.md`, and optional precheck script atomically into `<schedulesDir>/<id>/`. */
export function writeScheduleRuleFiles(
  schedulesDir: string,
  rule: ScheduleRule,
  options?: { precheckScript?: string },
): { ruleDir: string; definitionHash: string } {
  const id = normalizeRuleId(rule.id, "schedule.manifest.write");
  const ruleDir = path.join(schedulesDir, id);
  mkdirSync(ruleDir, { recursive: true });

  const normalizedPrecheck = rule.precheck
    ? normalizePrecheckConfig(rule.precheck, "schedule.manifest.write")
    : undefined;

  const manifest: RuleManifestFile = {
    schemaVersion: 1,
    id,
    title: rule.title.trim(),
    origin: rule.origin,
    ...(rule.dedupeKey ? { dedupeKey: rule.dedupeKey } : {}),
    trigger: rule.trigger,
    executionPolicy: rule.executionPolicy,
    enabled: rule.enabled,
    ...(rule.stopOnMatch ? { stopOnMatch: true } : {}),
    ...(normalizedPrecheck ? { precheck: normalizedPrecheck } : {}),
    misfireGraceSeconds: rule.misfireGraceSeconds,
    ...(rule.chain.maxFollowUps !== 3 ? { maxFollowUps: rule.chain.maxFollowUps } : {}),
    ...(rule.chain.rootRuleId !== id ? { rootRuleId: rule.chain.rootRuleId } : {}),
    ...(rule.chain.followUpCount !== 0 ? { followUpCount: rule.chain.followUpCount } : {}),
    ...(rule.expiresAt ? { expiresAt: rule.expiresAt } : {}),
    ...(rule.sourceSessionId ? { sourceSessionId: rule.sourceSessionId } : {}),
    ...(rule.sourceTaskId ? { sourceTaskId: rule.sourceTaskId } : {}),
  };

  writeFileAtomic(path.join(ruleDir, RULE_MANIFEST_FILENAME), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileAtomic(path.join(ruleDir, RULE_PROMPT_FILENAME), `${rule.prompt.trimEnd()}\n`);

  if (options?.precheckScript !== undefined && normalizedPrecheck) {
    const scriptPath = resolvePrecheckEntryPath(ruleDir, normalizedPrecheck.entry, "schedule.manifest.write");
    writeFileAtomic(scriptPath, options.precheckScript);
  }

  return {
    ruleDir,
    definitionHash: computeRuleDefinitionHash({
      ...rule,
      id,
      ...(normalizedPrecheck ? { precheck: normalizedPrecheck } : {}),
    }),
  };
}

/** Removes a schedule rule's declarative directory from disk if present. */
export function removeScheduleRuleDir(schedulesDir: string, ruleId: string): void {
  const id = normalizeRuleId(ruleId, "schedule.manifest.remove");
  rmSync(path.join(schedulesDir, id), { recursive: true, force: true });
}

function toManifestError(ruleId: string, dirPath: string, error: unknown, fallbackStage: string): ScheduleManifestError {
  if (error instanceof ScheduleError) {
    return {
      ruleId,
      dirPath,
      error: {
        stage: error.stage,
        ...(error.code !== undefined ? { code: error.code } : {}),
        reason: error.reason,
      },
    };
  }
  const objErr = error as { code?: unknown } | undefined;
  const code = typeof objErr?.code === "string" || typeof objErr?.code === "number" ? objErr.code : "ERR_INVALID_MANIFEST";
  return {
    ruleId,
    dirPath,
    error: { stage: fallbackStage, code, reason: error instanceof Error ? error.message : String(error) },
  };
}

function loadSingleManifest(dirName: string, ruleDir: string): LoadedScheduleManifest {
  const id = normalizeRuleId(dirName, "schedule.manifest.parse");
  const manifestPath = path.join(ruleDir, RULE_MANIFEST_FILENAME);
  if (!existsSync(manifestPath)) {
    fail("schedule.manifest.parse", "ERR_MANIFEST_MISSING", `Missing ${RULE_MANIFEST_FILENAME} in ${ruleDir}`);
  }
  const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail("schedule.manifest.parse", "ERR_INVALID_MANIFEST", `${RULE_MANIFEST_FILENAME} must be a JSON object`);
  }
  if (raw.id !== undefined && (typeof raw.id !== "string" || raw.id.trim() !== id)) {
    fail("schedule.manifest.parse", "ERR_MANIFEST_ID_MISMATCH", `${RULE_MANIFEST_FILENAME} id "${String(raw.id)}" must match directory "${id}"`);
  }
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  const promptPath = path.join(ruleDir, RULE_PROMPT_FILENAME);
  const promptFromFile = existsSync(promptPath) ? readFileSync(promptPath, "utf8").trim() : "";
  const prompt = promptFromFile || (typeof raw.prompt === "string" ? raw.prompt.trim() : "");
  if (!title || !prompt) {
    fail("schedule.manifest.parse", "ERR_INVALID_RULE", `Rule "${id}" requires non-empty title and prompt (${RULE_PROMPT_FILENAME} or rule.json.prompt)`);
  }

  const origin: ScheduleOrigin = raw.origin === "agent_inferred" ? "agent_inferred" : "user";
  const rawPolicy = raw.executionPolicy;
  if (rawPolicy !== undefined && rawPolicy !== "check_only" && rawPolicy !== "authorized_action") {
    fail("schedule.manifest.parse", "ERR_INVALID_MANIFEST", `Unsupported executionPolicy "${String(rawPolicy)}"`);
  }
  const executionPolicy: ScheduleExecutionPolicy = origin === "agent_inferred" ? "check_only" : (rawPolicy ?? "check_only");
  const trigger = normalizeManifestTrigger(raw.trigger, "schedule.manifest.parse");
  const enabled = raw.enabled === undefined ? true : Boolean(raw.enabled);
  const stopOnMatch = Boolean(raw.stopOnMatch);
  const precheck =
    raw.precheck !== undefined && raw.precheck !== null
      ? normalizePrecheckConfig(raw.precheck as SchedulePrecheck, "schedule.manifest.parse")
      : undefined;
  const dedupeKey = trimOptionalString(raw.dedupeKey);
  const defaultGrace = trigger.kind === "once" ? 86_400 : 3_600;
  const misfireGraceSeconds =
    typeof raw.misfireGraceSeconds === "number" && Number.isFinite(raw.misfireGraceSeconds) && raw.misfireGraceSeconds >= 1
      ? Math.round(raw.misfireGraceSeconds)
      : defaultGrace;
  const maxFollowUps = nonNegInt(raw.maxFollowUps, 3);
  const followUpCount = nonNegInt(raw.followUpCount, 0);
  const rootRuleId = trimOptionalString(raw.rootRuleId) ?? id;

  let expiresAt: string | undefined;
  if (typeof raw.expiresAt === "string" && raw.expiresAt.trim()) {
    const expMs = Date.parse(raw.expiresAt.trim());
    if (!Number.isFinite(expMs)) {
      fail("schedule.manifest.parse", "ERR_INVALID_TRIGGER", `Invalid expiresAt "${raw.expiresAt}"`);
    }
    expiresAt = new Date(expMs).toISOString();
  }

  const sourceSessionId = trimOptionalString(raw.sourceSessionId);
  const sourceTaskId = trimOptionalString(raw.sourceTaskId);
  const fields: RuleDefinitionFields = {
    id,
    title,
    prompt,
    origin,
    ...(dedupeKey ? { dedupeKey } : {}),
    trigger,
    executionPolicy,
    enabled,
    stopOnMatch,
    ...(precheck ? { precheck } : {}),
    misfireGraceSeconds,
    maxFollowUps,
    rootRuleId,
    followUpCount,
    ...(expiresAt ? { expiresAt } : {}),
    ...(sourceSessionId ? { sourceSessionId } : {}),
    ...(sourceTaskId ? { sourceTaskId } : {}),
  };

  return {
    ...fields,
    ruleDir,
    definitionHash: computeRuleDefinitionHash(fields),
  };
}

/** Scans rule subdirectories under `schedulesDir` and returns parsed manifests alongside per-directory errors. */
export function scanScheduleDirectory(schedulesDir: string): {
  manifests: LoadedScheduleManifest[];
  errors: ScheduleManifestError[];
} {
  if (!existsSync(schedulesDir)) {
    return { manifests: [], errors: [] };
  }
  const entries = readdirSync(schedulesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const manifests: LoadedScheduleManifest[] = [];
  const errors: ScheduleManifestError[] = [];

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const ruleDir = path.join(schedulesDir, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir) {
      try {
        isDir = statSync(ruleDir).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;
    try {
      manifests.push(loadSingleManifest(entry.name, ruleDir));
    } catch (error) {
      errors.push(toManifestError(entry.name, ruleDir, error, "schedule.manifest.parse"));
    }
  }

  return { manifests, errors };
}

/** Builds a clean ScheduleFailure for malformed manifest directories. */
export function summarizeManifestError(err: ScheduleManifestError): ScheduleFailure {
  return err.error;
}
