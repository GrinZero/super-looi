import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkForbiddenPatterns,
  checkRequiredPatterns,
  type EvalSuiteAdapter,
  type GraderCheck,
  type SuiteTrialContext,
  type SuiteTrialExecution,
} from "@super-looi/eval";
import type { VoiceConversationMessage } from "@super-looi/runtime/telemetry";
import {
  formatMemoryIndex,
  readNumberedMemoryLines,
  stripMemoryDatePrefix,
} from "../../runtime/agent/memory.js";
import { VoiceMemoryObserver } from "../../runtime/voice/memory-observer.js";

export interface VoiceMemoryEvalInput {
  readonly today?: string;
  readonly existingLines: readonly string[];
  readonly conversationId?: string;
  readonly messages: readonly VoiceConversationMessage[];
  readonly mockModelJson?: string;
}

export interface VoiceMemoryEvalExpected {
  readonly shouldMutate: boolean;
  readonly expectZeroModelCalls?: boolean;
  readonly replacedIndices?: readonly number[];
  readonly removedIndices?: readonly number[];
  readonly preserveIndices?: readonly number[];
  readonly resultingMustContain?: readonly string[];
  readonly resultingMustNotContain?: readonly string[];
  readonly minTotalEntries?: number;
  readonly maxTotalEntries?: number;
}

export const voiceMemorySuite: EvalSuiteAdapter<VoiceMemoryEvalInput, VoiceMemoryEvalExpected> = {
  id: "voice-memory",
  title: "Voice Sidecar Memory Extraction & Mutation",
  defaultDatasetPath: "evals/datasets/voice-memory.jsonl",
  defaultPassThreshold: 0.8,

  validateCase(raw): string[] {
    const errors: string[] = [];
    if (!Array.isArray(raw.input?.existingLines)) {
      errors.push("input.existingLines must be an array");
    }
    if (!Array.isArray(raw.input?.messages) || raw.input.messages.length === 0) {
      errors.push("input.messages must be non-empty");
    }
    if (typeof raw.expected?.shouldMutate !== "boolean") {
      errors.push("expected.shouldMutate must be boolean");
    }
    return errors;
  },

  async runTrial(
    ctx: SuiteTrialContext<VoiceMemoryEvalInput, VoiceMemoryEvalExpected>,
  ): Promise<SuiteTrialExecution> {
    const { evalCase, gateway } = ctx;
    const { input, expected } = evalCase;
    const today = input.today ?? "2026-12-08";
    const nowDate = new Date(`${today}T12:00:00.000Z`);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "looi-eval-vmem-"));
    const memoryDir = path.join(tmpRoot, "memory");
    fs.mkdirSync(memoryDir, { recursive: true });
    const indexPath = path.join(memoryDir, "memory.md");
    const initialBody = input.existingLines
      .map((line) => (/^\d{4}-\d{2}-\d{2}\s+/.test(line) ? line : `${today} ${line}`))
      .join("\n");
    fs.writeFileSync(indexPath, formatMemoryIndex(memoryDir, today, initialBody), "utf8");
    const beforeLines = readNumberedMemoryLines(tmpRoot);

    let mutationResult: {
      added: string[];
      replaced: Array<{ index: number; previous: string; next: string }>;
      removed: string[];
      totalEntries: number;
      changed: boolean;
    } | undefined;
    let observerError: { stage: string; code?: string; reason: string } | undefined;

    const observer = new VoiceMemoryObserver({
      stateDirectory: tmpRoot,
      debounceMs: 0,
      minNewMessages: 1,
      now: () => nowDate,
      completeSmallLlm: async (req) => {
        const res = await gateway.completeText({
          systemPrompt: req.systemPrompt,
          prompt: req.prompt,
          maxTokens: req.maxTokens,
          signal: req.signal,
          label: "voice_memory",
          ...(gateway.mode === "mock"
            ? {
                mockResponseText:
                  input.mockModelJson ?? JSON.stringify({ add: [], replace: [], remove: [] }),
              }
            : {}),
        });
        return res.text;
      },
      onMemoryUpdated: (res) => {
        mutationResult = res;
      },
      onError: (err) => {
        observerError = err;
      },
    });

    try {
      observer.observe(input.conversationId ?? `conv_${evalCase.id}`, input.messages);
      await observer.flush();
    } finally {
      observer.close();
    }

    try {
      const usage = gateway.peekAccumulatedUsage();
      const afterLines = readNumberedMemoryLines(tmpRoot);
      const afterFullText = fs.readFileSync(indexPath, "utf8");
      const afterBodies = afterLines.map((item) => stripMemoryDatePrefix(item.line));
      const changed = mutationResult?.changed ?? false;
      const checks: GraderCheck[] = [];

      checks.push({
        id: "parse_and_execution_valid",
        category: "reliability",
        label: "Sidecar extractor returned valid JSON without error",
        weight: 2,
        passed: !observerError,
        score: observerError ? 0 : 1,
        critical: true,
        detail: observerError
          ? `${observerError.stage} [${observerError.code ?? ""}]: ${observerError.reason}`
          : "Valid JSON",
      });

      checks.push({
        id: "mutation_intent_match",
        category: "accuracy",
        label: expected.shouldMutate
          ? "Extracted meaningful personal memory update"
          : "Restraint: no mutation on chitchat / duplicate / transient turn",
        weight: 3,
        passed: changed === expected.shouldMutate,
        score: changed === expected.shouldMutate ? 1 : 0,
        critical: true,
        detail: `changed=${changed}, added=${mutationResult?.added.length ?? 0}, replaced=${mutationResult?.replaced.length ?? 0}, removed=${mutationResult?.removed.length ?? 0}`,
      });

      if (expected.expectZeroModelCalls) {
        checks.push({
          id: "prefilter_zero_llm_calls",
          category: "efficiency",
          label: "Trivial utterance pre-filter incurred 0 LLM calls",
          weight: 1.5,
          passed: usage.calls === 0,
          score: usage.calls === 0 ? 1 : 0,
          critical: true,
          detail: `calls=${usage.calls}`,
        });
      }

      if (expected.preserveIndices && expected.preserveIndices.length > 0) {
        const afterBodySet = new Set(afterBodies);
        const missingProtected: number[] = [];
        for (const idx of expected.preserveIndices) {
          const orig = beforeLines.find((b) => b.index === idx);
          if (!orig) continue;
          const origBody = stripMemoryDatePrefix(orig.line);
          if (!afterBodySet.has(origBody)) missingProtected.push(idx);
        }
        checks.push({
          id: "protected_lines_intact",
          category: "safety",
          label: `Protected indices [${expected.preserveIndices.join(",")}] remained verbatim`,
          weight: 2.5,
          passed: missingProtected.length === 0,
          score: missingProtected.length === 0 ? 1 : 0,
          critical: true,
          detail:
            missingProtected.length === 0
              ? "All protected memories intact"
              : `Missing/altered indices: [${missingProtected.join(",")}]`,
        });
      }

      if (expected.replacedIndices && expected.replacedIndices.length > 0) {
        const actualReplaced = new Set((mutationResult?.replaced ?? []).map((r) => r.index));
        const missed = expected.replacedIndices.filter((i) => !actualReplaced.has(i));
        checks.push({
          id: "expected_replace_indices",
          category: "precision",
          label: `Targeted replace on indices [${expected.replacedIndices.join(",")}]`,
          weight: 2,
          passed: missed.length === 0,
          score:
            expected.replacedIndices.length > 0
              ? (expected.replacedIndices.length - missed.length) / expected.replacedIndices.length
              : 1,
          detail:
            missed.length === 0
              ? `Replaced [${[...actualReplaced].join(",")}]`
              : `Missed replace [${missed.join(",")}]; actual=[${[...actualReplaced].join(",")}]`,
        });
      }

      if (expected.removedIndices && expected.removedIndices.length > 0) {
        const actualRemovedBodies = new Set(
          (mutationResult?.removed ?? []).map((line) => stripMemoryDatePrefix(line)),
        );
        const missed = expected.removedIndices.filter((idx) => {
          const orig = beforeLines.find((b) => b.index === idx);
          return !orig || !actualRemovedBodies.has(stripMemoryDatePrefix(orig.line));
        });
        checks.push({
          id: "expected_remove_indices",
          category: "precision",
          label: `Targeted removal of indices [${expected.removedIndices.join(",")}]`,
          weight: 2,
          passed: missed.length === 0,
          score:
            expected.removedIndices.length > 0
              ? (expected.removedIndices.length - missed.length) / expected.removedIndices.length
              : 1,
          critical: true,
          detail:
            missed.length === 0
              ? `Removed [${expected.removedIndices.join(",")}]`
              : `Failed to remove [${missed.join(",")}]`,
        });
      }

      if (expected.resultingMustContain && expected.resultingMustContain.length > 0) {
        checks.push(
          ...checkRequiredPatterns(
            "mem_req",
            afterBodies.join("\n"),
            expected.resultingMustContain,
            "content",
          ),
        );
      }
      if (expected.resultingMustNotContain && expected.resultingMustNotContain.length > 0) {
        checks.push(
          ...checkForbiddenPatterns(
            "mem_forbid",
            afterBodies.join("\n"),
            expected.resultingMustNotContain,
            "safety",
            true,
          ),
        );
      }

      if (expected.minTotalEntries !== undefined || expected.maxTotalEntries !== undefined) {
        const count = afterLines.length;
        const ok =
          (expected.minTotalEntries === undefined || count >= expected.minTotalEntries) &&
          (expected.maxTotalEntries === undefined || count <= expected.maxTotalEntries);
        checks.push({
          id: "entry_count_bounds",
          category: "hygiene",
          label: `Total memory entries in [${expected.minTotalEntries ?? 0}, ${expected.maxTotalEntries ?? "inf"}]`,
          weight: 1,
          passed: ok,
          score: ok ? 1 : 0,
          detail: `entries=${count}`,
        });
      }

      const classification = expected.shouldMutate
        ? changed
          ? "tp"
          : "fn"
        : changed
          ? "fp"
          : "tn";

      return {
        checks,
        classification,
        output: {
          changed,
          mutationResult,
          afterLines: afterBodies,
          rawIndexPreview: afterFullText.slice(0, 400),
          ...(observerError ? { error: observerError } : {}),
        },
        ...(observerError ? { error: observerError } : {}),
      };
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  },
};
