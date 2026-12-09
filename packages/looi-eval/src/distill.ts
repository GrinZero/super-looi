import type { MobileTaskTraceExport } from "@super-looi/orca-bridge-protocol";
import type { EvalCaseBase } from "./types.js";

export interface PrivacyRiskFinding {
  readonly path: string;
  readonly kind: "email" | "phone" | "ipv4" | "host_path" | "secret_token";
  readonly sample: string;
}

export interface DistillResult {
  readonly cases: readonly EvalCaseBase[];
  readonly warnings: readonly PrivacyRiskFinding[];
  readonly skippedReasons: readonly string[];
}

const PRIVACY_RULES: ReadonlyArray<{
  readonly kind: PrivacyRiskFinding["kind"];
  readonly regex: RegExp;
}> = [
  { kind: "secret_token", regex: /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9._~+/=-]{8,}|eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{10,})/g },
  { kind: "email", regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  { kind: "phone", regex: /(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/g },
  { kind: "ipv4", regex: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g },
  { kind: "host_path", regex: /(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^\s"'`]+/g },
];

/**
 * Scans datasets or distilled drafts for potential PII/secret leakage before committing to Git.
 */
export function scanForPrivacyRisks(value: unknown, currentPath = "$"): PrivacyRiskFinding[] {
  const findings: PrivacyRiskFinding[] = [];
  if (typeof value === "string") {
    for (const rule of PRIVACY_RULES) {
      rule.regex.lastIndex = 0;
      const match = rule.regex.exec(value);
      if (match) {
        const sample = match[0].length > 24 ? `${match[0].slice(0, 12)}…${match[0].slice(-6)}` : match[0];
        findings.push({ path: currentPath, kind: rule.kind, sample });
      }
    }
    return findings;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => {
      findings.push(...scanForPrivacyRisks(item, `${currentPath}[${idx}]`));
    });
    return findings;
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) {
        findings.push(...scanForPrivacyRisks(item, `${currentPath}.${key}`));
      }
    }
  }
  return findings;
}

function safeCaseSlug(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48) || "trace";
}

function distillPostTurn(
  bundle: MobileTaskTraceExport,
  nowIso: string,
): EvalCaseBase | undefined {
  const obs = bundle.observations.find((o) => o.name === "schedule.post_turn_observe");
  if (!obs) return undefined;
  const attrs = (obs.attributes ?? {}) as Record<string, unknown>;
  const output = (attrs["langfuse.observation.output"] ?? {}) as Record<string, unknown>;
  const task = bundle.task;
  const result = (task.result ?? {}) as Record<string, unknown>;
  const created = Boolean(output.created);

  return {
    id: `distilled_post_turn_${safeCaseSlug(bundle.meta.taskId)}`,
    suite: "post-turn-followup",
    title: `Distilled from task ${bundle.meta.taskId}`,
    description: "Distilled from real TaskTraceExporter bundle; verify expected fields before committing.",
    tags: ["distilled", bundle.meta.platform],
    priority: "p1",
    input: {
      nowIso,
      autoFollowUpEnabled: true,
      userPrompt: String(task.prompt ?? ""),
      task: {
        id: String(task.id ?? bundle.meta.taskId),
        sessionId: String(task.sessionId ?? bundle.meta.sessionId ?? "distilled_sess"),
        lane: (task.lane as string) ?? "foreground",
        state: (task.state as string) ?? "succeeded",
        steps: Array.isArray(task.steps) ? task.steps : [],
      },
      result: {
        answer: String(result.answer ?? ""),
        steps: Array.isArray(result.steps) ? result.steps : [],
        toolCallsCount: Number(result.toolCallsCount ?? 0),
        executions: Array.isArray(result.executions) ? result.executions : undefined,
      },
    },
    expected: {
      observed: true,
      shouldFollowUp: created,
      ...(typeof output.dedupeKey === "string"
        ? { dedupeKeyRegex: output.dedupeKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") }
        : {}),
    },
    sourceTrace: {
      ...(bundle.meta.traceId ? { traceId: bundle.meta.traceId } : {}),
      taskId: bundle.meta.taskId,
      appVersion: bundle.meta.version,
      distilledAt: nowIso,
    },
  };
}

function distillVoiceIntent(
  bundle: MobileTaskTraceExport,
  nowIso: string,
): EvalCaseBase | undefined {
  const voiceRoot = bundle.observations.find((o) => o.name === "voice.session");
  if (!voiceRoot) return undefined;
  const attrs = (voiceRoot.attributes ?? {}) as Record<string, unknown>;
  const userTranscripts = (attrs["langfuse.observation.metadata.userTranscripts"] ?? []) as string[];
  const assistantTranscripts = (attrs["langfuse.observation.metadata.assistantTranscripts"] ?? []) as string[];
  const toolObs = bundle.observations.filter((o) => o.name === "realtime.tool_call");
  const calledTools = toolObs
    .map((o) => {
      const a = (o.attributes ?? {}) as Record<string, unknown>;
      const input = (a["langfuse.observation.input"] ?? {}) as Record<string, unknown>;
      return typeof input.name === "string" ? input.name : "";
    })
    .filter(Boolean);

  if (userTranscripts.length === 0) return undefined;

  return {
    id: `distilled_voice_${safeCaseSlug(bundle.meta.taskId)}`,
    suite: "voice-intent",
    title: `Distilled voice turn: ${userTranscripts[0]!.slice(0, 32)}`,
    description: `Original assistant transcript: ${assistantTranscripts.join(" | ").slice(0, 120)}`,
    tags: ["distilled", "voice", bundle.meta.platform],
    priority: "p1",
    input: {
      language: /[\u4e00-\u9fff]/.test(userTranscripts[0]!) ? "zh-CN" : "en-US",
      utterance: userTranscripts.at(-1)!,
    },
    expected: {
      tools: {
        requiredTools: [...new Set(calledTools)],
      },
      maxSpokenChars: 220,
    },
    sourceTrace: {
      ...(bundle.meta.traceId ? { traceId: bundle.meta.traceId } : {}),
      taskId: bundle.meta.taskId,
      appVersion: bundle.meta.version,
      distilledAt: nowIso,
    },
  };
}

function distillAgentTrajectory(
  bundle: MobileTaskTraceExport,
  nowIso: string,
): EvalCaseBase | undefined {
  const prompt = String(bundle.task.prompt ?? "").trim();
  if (!prompt) return undefined;
  const result = (bundle.task.result ?? {}) as Record<string, unknown>;
  const toolSpans = bundle.observations.filter((o) => o.type === "tool" && o.name !== "realtime.tool_call");

  const stubsByName = new Map<
    string,
    { name: string; description: string; responses: Array<{ matchArgs?: Record<string, unknown>; output?: unknown }> }
  >();
  const requiredTools: string[] = [];

  for (const span of toolSpans) {
    const attrs = (span.attributes ?? {}) as Record<string, unknown>;
    const toolName = String(
      attrs["langfuse.observation.metadata.toolName"] ?? String(span.name ?? "").replace(/^tool\./, ""),
    );
    if (!toolName) continue;
    requiredTools.push(toolName);
    const inputRaw = attrs["langfuse.observation.input"];
    const args =
      inputRaw && typeof inputRaw === "object" && !Array.isArray(inputRaw)
        ? (inputRaw as Record<string, unknown>)
        : undefined;
    const existing = stubsByName.get(toolName) ?? {
      name: toolName,
      description: `Stubbed tool distilled from ${toolName}`,
      responses: [],
    };
    existing.responses.push({
      ...(args ? { matchArgs: args } : {}),
      output: attrs["langfuse.observation.output"] ?? { ok: true },
    });
    stubsByName.set(toolName, existing);
  }

  return {
    id: `distilled_agent_${safeCaseSlug(bundle.meta.taskId)}`,
    suite: "agent-trajectory",
    title: `Distilled agent task: ${prompt.slice(0, 36)}`,
    description: `Original finishReason=${String(result.finishReason ?? "unknown")}, toolCallsCount=${String(result.toolCallsCount ?? 0)}`,
    tags: ["distilled", bundle.meta.platform],
    priority: "p1",
    input: {
      turns: [prompt],
      approvalMode: "yolo",
      stubTools: [...stubsByName.values()],
      restrictToStubTools: stubsByName.size > 0,
    },
    expected: {
      ...(requiredTools.length > 0 ? { tools: { requiredTools: [...new Set(requiredTools)] } } : {}),
      requireActionTool: Number(result.toolCallsCount ?? 0) > 0,
    },
    sourceTrace: {
      ...(bundle.meta.traceId ? { traceId: bundle.meta.traceId } : {}),
      taskId: bundle.meta.taskId,
      appVersion: bundle.meta.version,
      distilledAt: nowIso,
    },
  };
}

/**
 * Distills a redacted `TaskTraceExporter` JSON bundle into candidate offline eval dataset case(s)
 * and scans the resulting cases for any remaining PII or secret tokens before Git commit.
 */
export function distillTraceBundle(
  bundle: unknown,
  options?: { readonly suite?: string; readonly nowIso?: string },
): DistillResult {
  if (!bundle || typeof bundle !== "object") {
    throw Object.assign(new Error("Trace bundle must be a JSON object"), {
      stage: "eval.distill.validate",
      code: "ERR_INVALID_TRACE_BUNDLE",
    });
  }
  const typed = bundle as Partial<MobileTaskTraceExport>;
  if (typed.schemaVersion !== 1 || !typed.meta?.taskId || !typed.task || !Array.isArray(typed.observations)) {
    throw Object.assign(
      new Error("Trace bundle missing schemaVersion=1, meta.taskId, task, or observations array"),
      { stage: "eval.distill.validate", code: "ERR_INVALID_TRACE_BUNDLE" },
    );
  }

  const nowIso = options?.nowIso ?? new Date().toISOString();
  const candidates: EvalCaseBase[] = [];
  const skippedReasons: string[] = [];

  const targetSuite = options?.suite;
  if (!targetSuite || targetSuite === "post-turn-followup") {
    const c = distillPostTurn(typed as MobileTaskTraceExport, nowIso);
    if (c) candidates.push(c);
    else if (targetSuite === "post-turn-followup") skippedReasons.push("No schedule.post_turn_observe span found");
  }
  if (!targetSuite || targetSuite === "voice-intent") {
    const c = distillVoiceIntent(typed as MobileTaskTraceExport, nowIso);
    if (c) candidates.push(c);
    else if (targetSuite === "voice-intent") skippedReasons.push("No voice.session user transcripts found");
  }
  if (!targetSuite || targetSuite === "agent-trajectory") {
    const c = distillAgentTrajectory(typed as MobileTaskTraceExport, nowIso);
    if (c) candidates.push(c);
    else if (targetSuite === "agent-trajectory") skippedReasons.push("Task prompt is empty");
  }

  const warnings = candidates.flatMap((item, idx) =>
    scanForPrivacyRisks(item, `$.cases[${idx}]`),
  );

  return { cases: candidates, warnings, skippedReasons };
}
