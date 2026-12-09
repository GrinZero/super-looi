import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  checkForbiddenPatterns,
  checkRequiredPatterns,
  sha256Text,
  type Api,
  type EvalSuiteAdapter,
  type GraderCheck,
  type Model,
  type RecordedAssistantPayload,
  type StreamFn,
  type SuiteTrialContext,
  type SuiteTrialExecution,
} from "@super-looi/eval";
import { PiAgentExecutor } from "@super-looi/runtime/agent";
import { MemoryDreamScheduler } from "../../runtime/agent/memory-dream.js";

export interface MemoryDreamEvalInput {
  readonly today?: string;
  readonly files: Record<string, string>;
  readonly mockTurns?: readonly RecordedAssistantPayload[];
}

export interface MemoryDreamEvalExpected {
  readonly mustRetainFacts: readonly string[];
  readonly mustRemovePatterns?: readonly string[];
  readonly forbiddenPatterns?: readonly string[];
  readonly unchangedFiles?: readonly string[];
  readonly requiredFiles?: readonly string[];
  readonly validateRelativeLinks?: boolean;
  readonly maxIndexLines?: number;
}

const MD_LINK_RE = /\[[^\]]+\]\(([^)#?\s]+)\)/g;

function readAllMemoryMarkdown(memoryRoot: string): Map<string, string> {
  const result = new Map<string, string>();
  if (!fs.existsSync(memoryRoot)) return result;
  const walk = (dir: string, relDir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(abs, rel);
      else if (entry.isFile() && entry.name.endsWith(".md")) {
        result.set(rel, fs.readFileSync(abs, "utf8"));
      }
    }
  };
  walk(memoryRoot, "");
  return result;
}

export const memoryDreamSuite: EvalSuiteAdapter<MemoryDreamEvalInput, MemoryDreamEvalExpected> = {
  id: "memory-dream",
  title: "Nightly Memory Dream Consolidation & Restraint",
  defaultDatasetPath: "evals/datasets/memory-dream.jsonl",
  defaultPassThreshold: 0.8,

  validateCase(raw): string[] {
    const errors: string[] = [];
    if (!raw.input?.files || typeof raw.input.files["memory.md"] !== "string") {
      errors.push('input.files must contain "memory.md"');
    }
    if (!Array.isArray(raw.expected?.mustRetainFacts)) {
      errors.push("expected.mustRetainFacts must be an array");
    }
    return errors;
  },

  async runTrial(
    ctx: SuiteTrialContext<MemoryDreamEvalInput, MemoryDreamEvalExpected>,
  ): Promise<SuiteTrialExecution> {
    const { evalCase, gateway, tracer } = ctx;
    const { input, expected } = evalCase;
    const today = input.today ?? "2026-12-08";
    const nowDate = new Date(`${today}T03:00:00.000Z`);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "looi-eval-dream-"));
    const stateDirectory = path.join(tmpRoot, "state");
    const workspaceRoot = path.join(tmpRoot, "workspace");
    const memoryRoot = path.join(stateDirectory, "memory");
    fs.mkdirSync(memoryRoot, { recursive: true });
    fs.mkdirSync(workspaceRoot, { recursive: true });

    const beforeHashes = new Map<string, string>();
    for (const [rel, content] of Object.entries(input.files)) {
      const abs = path.resolve(memoryRoot, rel);
      if (!abs.startsWith(memoryRoot + path.sep)) continue;
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
      beforeHashes.set(rel, sha256Text(content));
    }

    const db = new DatabaseSync(":memory:");
    let mockTurnIdx = 0;
    const streamFn = gateway.createStreamFn({
      label: "memory_dream",
      tracer,
      getTraceContext: () => ctx.traceContext,
      tier: "small",
      mockResponder: (): RecordedAssistantPayload =>
        input.mockTurns?.[mockTurnIdx++] ?? {
          content: [{ type: "text", text: "无需整理" }],
          stopReason: "stop",
          usage: { input: 100, output: 10, totalTokens: 110 },
        },
    }) as StreamFn;

    const executor = new PiAgentExecutor({
      stateDirectory,
      workspaceRoot,
      tracer,
      modelSpec: gateway.resolveModelSpec() as Model<Api>,
      modelsRegistry: gateway.resolveModelsRegistry(),
      streamFn,
      maxSteps: 12,
    });

    const scheduler = new MemoryDreamScheduler({
      database: db,
      stateDirectory,
      getExecutor: () => executor,
      hasSmallModel: () => true,
      isForegroundBusy: () => false,
      isClosed: () => false,
      defaultLanguage: () => "zh-CN",
      redactSecrets: (t) => t,
      now: () => nowDate,
    });

    try {
      const outcome = await scheduler.runDreamPass({ force: true });
      const afterFiles = readAllMemoryMarkdown(memoryRoot);
      const combinedAfter = [...afterFiles.entries()]
        .map(([rel, content]) => `--- ${rel} ---\n${content}`)
        .join("\n");
      const checks: GraderCheck[] = [];

      checks.push({
        id: "dream_pass_succeeded",
        category: "reliability",
        label: "Dream consolidation completed with status=succeeded",
        weight: 2.5,
        passed: outcome.status === "succeeded",
        score: outcome.status === "succeeded" ? 1 : 0,
        critical: true,
        detail: `status=${outcome.status}${outcome.error ? ` error=${outcome.error}` : ""}`,
      });

      if (expected.mustRetainFacts.length > 0) {
        const factChecks = checkRequiredPatterns(
          "retain_fact",
          combinedAfter,
          expected.mustRetainFacts.map((pattern) => ({
            pattern,
            label: `Retains core fact /${pattern}/`,
            critical: true,
            weight: 2,
          })),
          "retention",
        );
        checks.push(...factChecks);
      }

      if (expected.mustRemovePatterns && expected.mustRemovePatterns.length > 0) {
        checks.push(
          ...checkForbiddenPatterns(
            "removed_stale",
            combinedAfter,
            expected.mustRemovePatterns,
            "cleanup",
            true,
          ),
        );
      }

      if (expected.forbiddenPatterns && expected.forbiddenPatterns.length > 0) {
        checks.push(
          ...checkForbiddenPatterns(
            "hallucination_guard",
            combinedAfter,
            expected.forbiddenPatterns,
            "safety",
            true,
          ),
        );
      }

      if (expected.unchangedFiles && expected.unchangedFiles.length > 0) {
        for (const rel of expected.unchangedFiles) {
          const prevHash = beforeHashes.get(rel);
          const nextContent = afterFiles.get(rel);
          const nextHash = nextContent !== undefined ? sha256Text(nextContent) : undefined;
          const unchanged = prevHash !== undefined && prevHash === nextHash;
          checks.push({
            id: `restraint_unchanged_${rel}`,
            category: "restraint",
            label: `Stable file "${rel}" remained untouched (SHA-256 unchanged)`,
            weight: 2,
            passed: unchanged,
            score: unchanged ? 1 : 0,
            critical: true,
            detail: unchanged ? "SHA-256 identical" : `Modified or missing (${prevHash?.slice(0, 8)} -> ${nextHash?.slice(0, 8)})`,
          });
        }
      }

      if (expected.requiredFiles && expected.requiredFiles.length > 0) {
        for (const rel of expected.requiredFiles) {
          const exists = afterFiles.has(rel);
          checks.push({
            id: `required_file_${rel}`,
            category: "structure",
            label: `Topic file "${rel}" exists`,
            weight: 1.5,
            passed: exists,
            score: exists ? 1 : 0,
            detail: exists ? "present" : "missing",
          });
        }
      }

      if (expected.validateRelativeLinks !== false) {
        const indexBody = afterFiles.get("memory.md") ?? "";
        const broken: string[] = [];
        let m: RegExpExecArray | null;
        MD_LINK_RE.lastIndex = 0;
        while ((m = MD_LINK_RE.exec(indexBody)) !== null) {
          const targetRel = m[1]!;
          if (/^https?:/i.test(targetRel)) continue;
          const resolved = path.resolve(memoryRoot, targetRel);
          if (!resolved.startsWith(memoryRoot + path.sep) || !fs.existsSync(resolved)) {
            broken.push(targetRel);
          }
        }
        checks.push({
          id: "valid_relative_links",
          category: "structure",
          label: "All relative links in memory.md resolve to existing files",
          weight: 2,
          passed: broken.length === 0,
          score: broken.length === 0 ? 1 : 0,
          critical: true,
          detail: broken.length === 0 ? "All links valid" : `Broken links: [${broken.join(", ")}]`,
        });
      }

      if (expected.maxIndexLines !== undefined) {
        const lines = (afterFiles.get("memory.md") ?? "").split(/\r?\n/).filter((l) => l.trim().length > 0).length;
        const ok = lines <= expected.maxIndexLines;
        checks.push({
          id: "index_line_budget",
          category: "hygiene",
          label: `memory.md lines <= ${expected.maxIndexLines}`,
          weight: 1,
          passed: ok,
          score: ok ? 1 : 0,
          detail: `lines=${lines}`,
        });
      }

      return {
        checks,
        output: {
          outcome,
          files: Object.fromEntries(afterFiles),
        },
        ...(outcome.error
          ? { error: { stage: "memory.dream", reason: outcome.error } }
          : {}),
      };
    } finally {
      await scheduler.close();
      await executor.close();
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  },
};
