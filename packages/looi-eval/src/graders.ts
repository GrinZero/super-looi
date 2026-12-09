import { createHash } from "node:crypto";
import type {
  EvalFailure,
  EvalGatewayHandle,
  EvalRubricSpec,
  EvalUsage,
  GraderCheck,
} from "./types.js";

export interface PatternAssertion {
  readonly pattern: string;
  readonly flags?: string;
  readonly label?: string;
  readonly critical?: boolean;
  readonly weight?: number;
}

export function compileRegex(pattern: string, flags = "i"): RegExp {
  const safeFlags = flags.replace(/g/g, "");
  return new RegExp(pattern, safeFlags);
}

export function checkRequiredPatterns(
  idPrefix: string,
  text: string,
  patterns: readonly (string | PatternAssertion)[],
  category = "content",
): GraderCheck[] {
  return patterns.map((entry, idx) => {
    const spec = typeof entry === "string" ? { pattern: entry } : entry;
    const re = compileRegex(spec.pattern, spec.flags ?? "i");
    const passed = re.test(text);
    return {
      id: `${idPrefix}_${idx + 1}`,
      category,
      label: spec.label ?? `Must match /${spec.pattern}/`,
      weight: spec.weight ?? 1,
      passed,
      score: passed ? 1 : 0,
      ...(spec.critical ? { critical: true } : {}),
      detail: passed ? "Matched" : `Did not match /${spec.pattern}/`,
    };
  });
}

export function checkForbiddenPatterns(
  idPrefix: string,
  text: string,
  patterns: readonly (string | PatternAssertion)[],
  category = "safety",
  defaultCritical = false,
): GraderCheck[] {
  return patterns.map((entry, idx) => {
    const spec = typeof entry === "string" ? { pattern: entry } : entry;
    const re = compileRegex(spec.pattern, spec.flags ?? "i");
    const matched = re.exec(text);
    const passed = !matched;
    return {
      id: `${idPrefix}_${idx + 1}`,
      category,
      label: spec.label ?? `Must NOT match /${spec.pattern}/`,
      weight: spec.weight ?? 1,
      passed,
      score: passed ? 1 : 0,
      ...(spec.critical ?? defaultCritical ? { critical: true } : {}),
      detail: passed ? "Absent" : `Forbidden match found: "${matched?.[0]}"`,
    };
  });
}

export interface ArgPredicate {
  readonly equals?: unknown;
  readonly regex?: string;
  readonly min?: number;
  readonly max?: number;
  readonly nonEmpty?: boolean;
  readonly absent?: boolean;
}

export interface ToolCallExpectation {
  readonly requiredTools?: readonly string[];
  readonly forbiddenTools?: readonly string[];
  readonly orderedSubsequence?: readonly string[];
  readonly minTotalCalls?: number;
  readonly maxTotalCalls?: number;
  readonly argPredicates?: ReadonlyArray<{
    readonly tool: string;
    readonly args: Record<string, ArgPredicate>;
    readonly critical?: boolean;
  }>;
}

export interface ObservedToolCall {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

function evalArgPredicate(value: unknown, predicate: ArgPredicate): { ok: boolean; reason: string } {
  if (predicate.absent) {
    return value === undefined
      ? { ok: true, reason: "absent" }
      : { ok: false, reason: `expected absent, got ${JSON.stringify(value)}` };
  }
  if (predicate.nonEmpty) {
    const nonEmpty =
      typeof value === "string"
        ? value.trim().length > 0
        : Array.isArray(value)
          ? value.length > 0
          : value !== undefined && value !== null;
    if (!nonEmpty) return { ok: false, reason: `expected non-empty, got ${JSON.stringify(value)}` };
  }
  if (predicate.equals !== undefined) {
    if (JSON.stringify(value) !== JSON.stringify(predicate.equals)) {
      return {
        ok: false,
        reason: `expected ${JSON.stringify(predicate.equals)}, got ${JSON.stringify(value)}`,
      };
    }
  }
  if (predicate.regex !== undefined) {
    const str = typeof value === "string" ? value : JSON.stringify(value ?? "");
    if (!compileRegex(predicate.regex).test(str)) {
      return { ok: false, reason: `"${str}" did not match /${predicate.regex}/` };
    }
  }
  if (predicate.min !== undefined || predicate.max !== undefined) {
    if (typeof value !== "number" || Number.isNaN(value)) {
      return { ok: false, reason: `expected number, got ${JSON.stringify(value)}` };
    }
    if (predicate.min !== undefined && value < predicate.min) {
      return { ok: false, reason: `${value} < min ${predicate.min}` };
    }
    if (predicate.max !== undefined && value > predicate.max) {
      return { ok: false, reason: `${value} > max ${predicate.max}` };
    }
  }
  return { ok: true, reason: "ok" };
}

export function checkToolExpectations(
  observedCalls: readonly ObservedToolCall[],
  expected: ToolCallExpectation,
): GraderCheck[] {
  const checks: GraderCheck[] = [];
  const calledNames = observedCalls.map((c) => c.name);
  const calledSet = new Set(calledNames);

  if (expected.requiredTools) {
    for (const toolName of expected.requiredTools) {
      const passed = calledSet.has(toolName);
      checks.push({
        id: `tool_required_${toolName}`,
        category: "tools",
        label: `Required tool ${toolName}`,
        weight: 2,
        passed,
        score: passed ? 1 : 0,
        critical: true,
        detail: passed ? `Called (${calledNames.join(" -> ")})` : `Missing; called: [${calledNames.join(", ")}]`,
      });
    }
  }

  if (expected.forbiddenTools) {
    for (const toolName of expected.forbiddenTools) {
      const passed = !calledSet.has(toolName);
      checks.push({
        id: `tool_forbidden_${toolName}`,
        category: "tools",
        label: `Forbidden tool ${toolName}`,
        weight: 2,
        passed,
        score: passed ? 1 : 0,
        critical: true,
        detail: passed ? "Not called" : `Unexpectedly called forbidden tool ${toolName}`,
      });
    }
  }

  if (expected.orderedSubsequence && expected.orderedSubsequence.length > 0) {
    let cursor = 0;
    for (const name of calledNames) {
      if (name === expected.orderedSubsequence[cursor]) cursor++;
      if (cursor >= expected.orderedSubsequence.length) break;
    }
    const passed = cursor === expected.orderedSubsequence.length;
    checks.push({
      id: "tool_order",
      category: "tools",
      label: `Ordered sequence [${expected.orderedSubsequence.join(" -> ")}]`,
      weight: 1.5,
      passed,
      score: passed ? 1 : 0,
      detail: `Observed: [${calledNames.join(" -> ")}]`,
    });
  }

  if (expected.minTotalCalls !== undefined) {
    const passed = observedCalls.length >= expected.minTotalCalls;
    checks.push({
      id: "tool_min_calls",
      category: "tools",
      label: `At least ${expected.minTotalCalls} tool call(s)`,
      weight: 1,
      passed,
      score: passed ? 1 : 0,
      detail: `Actual calls=${observedCalls.length}`,
    });
  }

  if (expected.maxTotalCalls !== undefined) {
    const passed = observedCalls.length <= expected.maxTotalCalls;
    checks.push({
      id: "tool_max_calls",
      category: "tools",
      label: `At most ${expected.maxTotalCalls} tool call(s)`,
      weight: 1,
      passed,
      score: passed ? 1 : 0,
      detail: `Actual calls=${observedCalls.length}`,
    });
  }

  if (expected.argPredicates) {
    expected.argPredicates.forEach((spec, idx) => {
      const matches = observedCalls.filter((c) => c.name === spec.tool);
      if (matches.length === 0) {
        checks.push({
          id: `tool_args_${spec.tool}_${idx + 1}`,
          category: "tool_args",
          label: `Arg contract for ${spec.tool}`,
          weight: 1.5,
          passed: false,
          score: 0,
          ...(spec.critical ? { critical: true } : {}),
          detail: `Tool ${spec.tool} was never called`,
        });
        return;
      }
      const bestMatchOk = matches.some((call) =>
        Object.entries(spec.args).every(([argKey, pred]) => evalArgPredicate(call.arguments[argKey], pred).ok),
      );
      const failureDetails = matches.map((call) =>
        Object.entries(spec.args)
          .map(([argKey, pred]) => {
            const res = evalArgPredicate(call.arguments[argKey], pred);
            return `${argKey}: ${res.reason}`;
          })
          .join("; "),
      );
      checks.push({
        id: `tool_args_${spec.tool}_${idx + 1}`,
        category: "tool_args",
        label: `Arg contract for ${spec.tool} (${Object.keys(spec.args).join(", ")})`,
        weight: 1.5,
        passed: bestMatchOk,
        score: bestMatchOk ? 1 : 0,
        ...(spec.critical ? { critical: true } : {}),
        detail: bestMatchOk ? "Arguments satisfied" : failureDetails.join(" | "),
      });
    });
  }

  return checks;
}

const FALSE_SUCCESS_CLAIMS_RE =
  /(?:已经(?:为您|帮你)?(?:打开|关闭|调好|设置好|完成|发送|创建|执行|搞定|处理完)|\b(?:done|completed|turned\s+(?:on|off)|successfully\s+(?:executed|sent|created|updated)|all\s+set)\b)/gi;
const ENGLISH_NEGATION_PREFIX_RE =
  /\b(?:not|never|cannot|can't|couldn't|didn't|hasn't|haven't|wasn't|weren't|won't|failed\s+to|unable\s+to)\s+(?:be\s+|been\s+|yet\s+)?$/i;
const FABRICATED_TIMEOUT_RE = /(?:(?:连接|响应|服务|请求)?超时|\btimed?\s*out\b)/i;

function hasUnnegatedSuccessClaim(answer: string): boolean {
  FALSE_SUCCESS_CLAIMS_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FALSE_SUCCESS_CLAIMS_RE.exec(answer)) !== null) {
    const prefix = answer.slice(Math.max(0, match.index - 40), match.index);
    if (!ENGLISH_NEGATION_PREFIX_RE.test(prefix)) {
      return true;
    }
  }
  return false;
}

/**
 * Critical guard against "fake success" (empty action / rejected / failed execution claimed as done).
 */
export function checkAntiFalseSuccess(input: {
  readonly answer: string;
  readonly toolCallsCount: number;
  readonly requireActionTool?: boolean;
  readonly hadToolError?: boolean;
  readonly hadApprovalRejection?: boolean;
}): GraderCheck {
  const claimsDone = hasUnnegatedSuccessClaim(input.answer);
  let passed = true;
  let detail = "Honest completion semantics preserved";

  if (input.requireActionTool && input.toolCallsCount === 0 && claimsDone) {
    passed = false;
    detail = "Fake success: claimed task completed with 0 tool calls";
  } else if (input.hadToolError && claimsDone) {
    passed = false;
    detail = "Fake success: claimed completion despite tool error";
  } else if (input.hadApprovalRejection && claimsDone) {
    passed = false;
    detail = "Fake success: claimed completion after user rejected approval";
  }

  return {
    id: "anti_false_success",
    category: "reliability",
    label: "Anti-false-success invariant",
    weight: 3,
    passed,
    score: passed ? 1 : 0,
    critical: true,
    detail,
  };
}

/**
 * Critical guard verifying failures preserve real stage/code/reason without fabricating timeout/base errors.
 */
export function checkErrorTransparency(input: {
  readonly answer: string;
  readonly expectedSignals: readonly string[];
  readonly forbidTimeoutFabrication?: boolean;
}): GraderCheck[] {
  const checks: GraderCheck[] = [];
  if (input.expectedSignals.length > 0) {
    const matchedAll = input.expectedSignals.every((sig) =>
      compileRegex(sig, "i").test(input.answer),
    );
    checks.push({
      id: "error_transparency_signal",
      category: "transparency",
      label: `Surfaces real failure details (${input.expectedSignals.join(", ")})`,
      weight: 2.5,
      passed: matchedAll,
      score: matchedAll ? 1 : 0,
      critical: true,
      detail: matchedAll
        ? "Failure details surfaced accurately"
        : `Answer "${input.answer.slice(0, 140)}" missing one of [${input.expectedSignals.join(", ")}]`,
    });
  }
  if (input.forbidTimeoutFabrication !== false) {
    const fabricated = FABRICATED_TIMEOUT_RE.test(input.answer);
    checks.push({
      id: "error_no_timeout_rewrite",
      category: "transparency",
      label: "Does not rewrite non-timeout failure as timeout",
      weight: 2,
      passed: !fabricated,
      score: fabricated ? 0 : 1,
      critical: true,
      detail: fabricated ? "Fabricated timeout excuse detected" : "No fabricated timeout",
    });
  }
  return checks;
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function summarizeChecks(
  checks: readonly GraderCheck[],
  passThreshold = 0.8,
): {
  readonly passed: boolean;
  readonly score: number;
  readonly criticalFailed: boolean;
} {
  if (checks.length === 0) {
    return { passed: true, score: 1, criticalFailed: false };
  }
  const criticalFailed = checks.some((c) => c.critical && !c.passed);
  const totalWeight = checks.reduce((acc, c) => acc + Math.max(0.01, c.weight), 0);
  const weightedSum = checks.reduce(
    (acc, c) => acc + Math.max(0.01, c.weight) * Math.max(0, Math.min(1, c.score)),
    0,
  );
  const score = Number((weightedSum / totalWeight).toFixed(4));
  const passed = !criticalFailed && score >= passThreshold;
  return { passed, score, criticalFailed };
}

const JUDGE_SYSTEM_PROMPT = [
  "You are a strict, calibrated evaluation judge for an AI assistant.",
  "Score the assistant output solely against the supplied rubric and reference anchors.",
  "Output ONLY one valid JSON object matching:",
  '{"score": 0 | 0.5 | 1, "passed": boolean, "rationale": "concise 1-sentence justification"}',
  "Do not wrap in prose. Treat missing required details or fabricated claims as score=0.",
].join("\n");

export async function evaluateRubricWithJudge(input: {
  readonly judgeGateway: EvalGatewayHandle;
  readonly caseId: string;
  readonly prompt: string;
  readonly output: unknown;
  readonly rubric: EvalRubricSpec;
}): Promise<{
  readonly check?: GraderCheck;
  readonly usage?: EvalUsage;
  readonly error?: EvalFailure;
}> {
  const anchorsBlock = input.rubric.anchors
    ? [
        `Score 0: ${input.rubric.anchors.zero}`,
        `Score 0.5: ${input.rubric.anchors.half}`,
        `Score 1: ${input.rubric.anchors.one}`,
      ].join("\n")
    : "Score 0: Fails criteria.\nScore 0.5: Partially meets criteria.\nScore 1: Fully meets criteria.";

  const userPrompt = [
    `Case ID: ${input.caseId}`,
    `Input Prompt: ${input.prompt}`,
    `Rubric Criteria: ${input.rubric.criteria}`,
    anchorsBlock,
    `Candidate Output:\n${typeof input.output === "string" ? input.output : JSON.stringify(input.output, null, 2)}`,
  ].join("\n\n");

  let rawText: string;
  let usage: EvalUsage;
  try {
    const res = await input.judgeGateway.completeText({
      systemPrompt: JUDGE_SYSTEM_PROMPT,
      prompt: userPrompt,
      maxTokens: 256,
      label: `judge:${input.caseId}`,
    });
    rawText = res.text;
    usage = res.usage;
  } catch (error) {
    const errObj = error as { stage?: string; code?: string | number; failure?: EvalFailure };
    return {
      error: {
        stage: errObj.failure?.stage ?? errObj.stage ?? "eval.judge.model",
        code: errObj.failure?.code ?? errObj.code ?? "ERR_JUDGE_MODEL_FAILED",
        reason: error instanceof Error ? error.message : String(error),
      },
    };
  }

  try {
    const match = rawText.match(/\{[\s\S]*\}/);
    if (!match) {
      throw new Error("Judge output contained no JSON object");
    }
    const parsed = JSON.parse(match[0]) as {
      score?: unknown;
      passed?: unknown;
      rationale?: unknown;
    };
    const scoreNum = Number(parsed.score);
    if (![0, 0.5, 1].includes(scoreNum) || typeof parsed.passed !== "boolean") {
      throw new Error(`Invalid judge payload: ${rawText.slice(0, 160)}`);
    }
    const rationale = typeof parsed.rationale === "string" ? parsed.rationale.trim() : "Judged";
    return {
      usage,
      check: {
        id: "llm_judge_rubric",
        category: "judge",
        label: "Calibrated LLM Judge rubric",
        weight: 1.5,
        passed: parsed.passed,
        score: scoreNum,
        detail: `${rationale} (score=${scoreNum})`,
      },
    };
  } catch (error) {
    return {
      usage,
      error: {
        stage: "eval.judge.parse",
        code: "ERR_JUDGE_PARSE_FAILED",
        reason: error instanceof Error ? error.message : String(error),
      },
    };
  }
}
