import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Context,
  type Model,
  type Api,
} from "@earendil-works/pi-ai";
import {
  AgentExecutionError,
  aggregateTaskModelUsage,
  executeWithExplicitFallback,
  PiAgentExecutor,
  pickRecommendedModelForChannel,
  redactSensitiveErrorReason,
  resolveTierExecutionPlan,
  TierResolutionError,
  type AgentModelTier,
  type ResolvedModelCandidate,
  type TaskModelCallRecord,
  type TieredModelBindings,
  type TierResolutionRegistryLike,
} from "../src/agent/index.js";
import { selectToolsWithSmallModel } from "../src/agent/core/tool-selector.js";
import { runSmallModelCompactionHook } from "../src/agent/core/tiered-runner-support.js";
import { PostTurnScheduleObserver } from "../src/schedule/post-turn-observer.js";
import { ScheduleEngine } from "../src/schedule/engine.js";
import { SqliteRuntimeStore } from "../src/storage/sqlite.js";

function makeAssistant(
  model: Model<Api>,
  content: AssistantMessage["content"],
  usage?: { input: number; output: number; totalTokens?: number },
  stopReason: AssistantMessage["stopReason"] = "stop",
  errorMessage?: string,
): AssistantMessage {
  const input = usage?.input ?? 0;
  const output = usage?.output ?? 0;
  const totalTokens = usage?.totalTokens ?? input + output;
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    ...(errorMessage ? { errorMessage } : {}),
    timestamp: Date.now(),
  };
}

function makeRegistry(providerIds: string[]): TierResolutionRegistryLike {
  const set = new Set(providerIds);
  return {
    getProvider: (id) => (set.has(id) ? { id } : undefined),
  };
}

test("1. resolveTierExecutionPlan supports cross-provider bindings, manual override, and strict billing isolation", () => {
  const bindings: TieredModelBindings = {
    main: { providerId: "openai", modelId: "gpt-5.4", authType: "oauth" },
    subagent: { providerId: "kimi-coding", modelId: "k3.1-pro", authType: "api_key" },
    small: { providerId: "minimax-cn", modelId: "MiniMax-M3.1-Flash", authType: "api_key" },
  };
  const registry = makeRegistry(["openai", "kimi-coding", "minimax-cn"]);
  const authTypes: Record<string, "oauth" | "api_key"> = {
    openai: "oauth",
    "kimi-coding": "api_key",
    "minimax-cn": "api_key",
  };

  const mainPlan = resolveTierExecutionPlan({
    tier: "main",
    bindings,
    registry,
    getStoredAuthType: (id) => authTypes[id],
  });
  assert.equal(mainPlan.candidates[0]?.providerId, "openai");
  assert.equal(mainPlan.candidates[0]?.routingSource, "auto-tier");
  assert.deepEqual(
    mainPlan.candidates.map((c) => `${c.providerId}:${c.routingSource}`),
    [
      "openai:auto-tier",
      "kimi-coding:auto-fallback",
      "minimax-cn:auto-fallback",
    ],
  );

  const subPlan = resolveTierExecutionPlan({
    tier: "subagent",
    bindings,
    registry,
    getStoredAuthType: (id) => authTypes[id],
  });
  assert.equal(subPlan.candidates[0]?.providerId, "kimi-coding");
  assert.deepEqual(
    subPlan.candidates.map((c) => `${c.providerId}:${c.routingSource}`),
    [
      "kimi-coding:auto-tier",
      "openai:auto-fallback",
      "minimax-cn:auto-fallback",
    ],
  );

  const overridePlan = resolveTierExecutionPlan({
    tier: "main",
    bindings,
    override: { providerId: "minimax-cn", modelId: "MiniMax-M3.1-Flash", authType: "api_key" },
    registry,
    getStoredAuthType: (id) => authTypes[id],
  });
  assert.equal(overridePlan.manualOverride, true);
  assert.equal(overridePlan.candidates.length, 1);
  assert.equal(overridePlan.candidates[0]?.routingSource, "manual-override");

  // Strict billing isolation: OAuth binding must NOT fall back silently to api_key on the same provider
  const mismatchedPlan = resolveTierExecutionPlan({
    tier: "main",
    bindings,
    registry,
    getStoredAuthType: (id) => (id === "openai" ? "api_key" : authTypes[id]),
  });
  assert.equal(mismatchedPlan.skippedDetails[0]?.stage, "billing_isolation");
  assert.equal(mismatchedPlan.skippedDetails[0]?.code, "CREDENTIAL_TYPE_MISMATCH");
  assert.equal(
    mismatchedPlan.candidates.some((c) => c.providerId === "openai"),
    false,
  );

  assert.throws(
    () =>
      resolveTierExecutionPlan({
        tier: "main",
        bindings: {
          ...bindings,
          fallbackPolicies: { main: { candidates: [], autoFallback: false } },
        },
        registry,
        getStoredAuthType: (id) => (id === "openai" ? "api_key" : authTypes[id]),
      }),
    (err: unknown) =>
      err instanceof TierResolutionError &&
      err.stage === "billing_isolation" &&
      err.code === "CREDENTIAL_TYPE_MISMATCH",
  );

  // Uninstalled provider plugin yields actionable provider_unavailable error
  const partialUnavailablePlan = resolveTierExecutionPlan({
    tier: "main",
    bindings,
    registry: makeRegistry(["kimi-coding"]),
    getStoredAuthType: (id) => authTypes[id],
    getProviderPluginHint: (id) =>
      id === "openai" ? { pluginId: "provider-openai", displayName: "OpenAI" } : undefined,
  });
  assert.equal(partialUnavailablePlan.skippedDetails[0]?.stage, "provider_unavailable");
  assert.equal(partialUnavailablePlan.skippedDetails[0]?.code, "PROVIDER_PLUGIN_NOT_INSTALLED");
  assert.equal(partialUnavailablePlan.candidates[0]?.providerId, "kimi-coding");

  assert.throws(
    () =>
      resolveTierExecutionPlan({
        tier: "main",
        bindings: {
          ...bindings,
          fallbackPolicies: { main: { candidates: [], autoFallback: false } },
        },
        registry: makeRegistry(["kimi-coding"]),
        getStoredAuthType: (id) => authTypes[id],
        getProviderPluginHint: (id) =>
          id === "openai" ? { pluginId: "provider-openai", displayName: "OpenAI" } : undefined,
      }),
    (err: unknown) =>
      err instanceof TierResolutionError &&
      err.stage === "provider_unavailable" &&
      err.code === "PROVIDER_PLUGIN_NOT_INSTALLED" &&
      err.reason.includes("provider-openai"),
  );
});

test("2. executeWithExplicitFallback enforces default bidirectional auto-fallback, opt-out autoFallback=false, and secret redaction", async () => {
  const bindings: TieredModelBindings = {
    main: { providerId: "openai", modelId: "gpt-5.4", authType: "api_key" },
    small: { providerId: "minimax-cn", modelId: "MiniMax-M3.1-Flash", authType: "api_key" },
    fallbackPolicies: {
      small: {
        candidates: [{ providerId: "kimi-coding", modelId: "k3.1-flash", authType: "api_key" }],
      },
    },
  };
  const registry = makeRegistry(["openai", "minimax-cn", "kimi-coding"]);
  const plan = resolveTierExecutionPlan({
    tier: "small",
    bindings,
    registry,
    getStoredAuthType: () => "api_key",
  });

  assert.deepEqual(
    plan.candidates.map((c) => `${c.providerId}:${c.routingSource}`),
    [
      "minimax-cn:auto-tier",
      "kimi-coding:explicit-fallback",
      "openai:auto-fallback",
    ],
  );

  const called: string[] = [];
  const escalated = await executeWithExplicitFallback(plan, async (candidate) => {
    called.push(candidate.providerId);
    if (candidate.providerId !== "openai") {
      throw Object.assign(new Error("HTTP 429 sk-secret-abc1234567890"), { status: 429 });
    }
    return "ok-via-auto-fallback";
  });
  assert.deepEqual(called, ["minimax-cn", "kimi-coding", "openai"]);
  assert.equal(escalated.result, "ok-via-auto-fallback");
  assert.equal(escalated.selectedCandidate.routingSource, "auto-fallback");

  // With autoFallback=false and no explicit candidates, exact stage/code and redacted reason are preserved
  const noFallbackPlan = resolveTierExecutionPlan({
    tier: "small",
    bindings: {
      main: { providerId: "openai", modelId: "gpt-5.4", authType: "api_key" },
      small: { providerId: "minimax-cn", modelId: "MiniMax-M3.1-Flash", authType: "api_key" },
      fallbackPolicies: {
        small: { candidates: [], autoFallback: false },
      },
    },
    registry,
    getStoredAuthType: () => "api_key",
  });
  assert.equal(noFallbackPlan.candidates.length, 1);
  await assert.rejects(
    () =>
      executeWithExplicitFallback(noFallbackPlan, async () => {
        throw Object.assign(
          new Error("Upstream rejected Bearer super_secret_token_999 (HTTP 403)"),
          { stage: "provider_auth", code: "HTTP_403" },
        );
      }),
    (err: unknown) =>
      err instanceof TierResolutionError &&
      err.stage === "provider_auth" &&
      err.code === "HTTP_403" &&
      !err.reason.includes("super_secret_token_999") &&
      err.reason.includes("[redacted]"),
  );
  assert.equal(
    redactSensitiveErrorReason("Failed with sk-mysecretkey12345"),
    "Failed with [redacted]",
  );

  // Non-string/empty stages, empty code strings, dotted sub-stages, and cause.code preserve diagnostics
  await assert.rejects(
    () =>
      executeWithExplicitFallback(noFallbackPlan, async () => {
        throw Object.assign(new Error("Gateway overloaded Bearer sk-hidden-key-777"), {
          stage: 123,
          code: "   ",
          statusCode: 503,
        });
      }),
    (err: unknown) =>
      err instanceof TierResolutionError &&
      err.stage === "model_execution" &&
      err.code === "HTTP_503" &&
      !err.reason.includes("sk-hidden-key-777"),
  );

  await assert.rejects(
    () =>
      executeWithExplicitFallback(noFallbackPlan, async () => {
        throw Object.assign(new Error("Model call failed"), {
          stage: "ai.complete.model",
          code: "HTTP_401",
        });
      }),
    (err: unknown) =>
      err instanceof TierResolutionError &&
      err.stage === "ai.complete.model" &&
      err.code === "HTTP_401",
  );

  await assert.rejects(
    () =>
      executeWithExplicitFallback(noFallbackPlan, async () => {
        throw new TypeError("fetch failed", {
          cause: { code: "ECONNRESET" },
        });
      }),
    (err: unknown) =>
      err instanceof TierResolutionError &&
      err.stage === "model_execution" &&
      err.code === "ECONNRESET",
  );
});

test("2b. pickRecommendedModelForChannel, recommendedBindings routing, and tool-selector gating", async () => {
  const openaiRecs = {
    main: ["gpt-5.4", "gpt-5.2", "gpt-4o"],
    subagent: ["gpt-5.4-mini", "gpt-5-mini", "gpt-5.4"],
    small: ["gpt-5.4-nano", "gpt-5-nano", "gpt-5.4-mini"],
  };

  // Online-filtered OAuth subscription without nano falls back cleanly to gpt-5.4-mini
  assert.equal(
    pickRecommendedModelForChannel(
      {
        providerId: "openai",
        defaultModelId: "gpt-5.4",
        recommendedModels: openaiRecs,
        onlineModelListOnly: true,
        availableModelIds: ["gpt-5.4", "gpt-5.4-mini"],
      },
      "small",
    ),
    "gpt-5.4-mini",
  );

  // API key catalog with nano picks gpt-5.4-nano directly
  assert.equal(
    pickRecommendedModelForChannel(
      {
        providerId: "openai",
        defaultModelId: "gpt-5.4",
        recommendedModels: openaiRecs,
        onlineModelListOnly: true,
        availableModelIds: ["gpt-5.4", "gpt-5.4-mini", "gpt-5.4-nano"],
      },
      "small",
    ),
    "gpt-5.4-nano",
  );

  // Pre-fetch fallback still returns the declared recommendation
  assert.equal(
    pickRecommendedModelForChannel(
      {
        providerId: "openai",
        defaultModelId: "gpt-5.4",
        recommendedModels: openaiRecs,
        onlineModelListOnly: true,
        availableModelIds: [],
      },
      "subagent",
    ),
    "gpt-5.4-mini",
  );

  const registry = makeRegistry(["openai"]);
  const recommendedPlan = resolveTierExecutionPlan({
    tier: "small",
    bindings: {},
    recommendedBindings: {
      main: { providerId: "openai", modelId: "gpt-5.4", authType: "oauth" },
      subagent: { providerId: "openai", modelId: "gpt-5.4-mini", authType: "oauth" },
      small: { providerId: "openai", modelId: "gpt-5.4-nano", authType: "oauth" },
    },
    registry,
    getStoredAuthType: () => "oauth",
  });
  assert.deepEqual(
    recommendedPlan.candidates.map((c) => `${c.modelId}:${c.routingSource}`),
    [
      "gpt-5.4-nano:provider-recommended",
      "gpt-5.4-mini:auto-fallback",
      "gpt-5.4:auto-fallback",
    ],
  );

  // Tool selector skips when small only resolves via auto-fallback (not dedicated)
  const skippedAutoFallback = await selectToolsWithSmallModel({
    userPrompt: "check status",
    tools: [
      { name: "a" },
      { name: "b" },
      { name: "c" },
      { name: "d" },
      { name: "e" },
    ],
    resolveSmallPlan: () =>
      resolveTierExecutionPlan({
        tier: "small",
        bindings: { main: { providerId: "openai", modelId: "gpt-5.4", authType: "oauth" } },
        registry,
        getStoredAuthType: () => "oauth",
      }),
    buildModelStreamConfig: () => ({ streamFn: () => { throw new Error("should not call"); } }),
  });
  assert.equal(skippedAutoFallback.skippedReason, "small_tier_not_dedicated");

  // Tool selector runs when small resolves via dedicated provider-recommended model
  const ranRecommended = await selectToolsWithSmallModel({
    userPrompt: "check status",
    tools: [
      { name: "a" },
      { name: "b" },
      { name: "c" },
      { name: "d" },
      { name: "e" },
    ],
    resolveSmallPlan: () => recommendedPlan,
    buildModelStreamConfig: (cand) => ({
      providerId: cand.providerId,
      model: cand.modelId,
      streamFn: (model) => {
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          const msg = makeAssistant(
            model,
            [{ type: "text", text: JSON.stringify({ tools: ["a", "b"] }) }],
            { input: 10, output: 5 },
          );
          stream.push({ type: "done", reason: "stop", message: msg });
          stream.end(msg);
        });
        return stream;
      },
    }),
  });
  assert.deepEqual(ranRecommended.selectedToolNames, ["a", "b"]);
  assert.equal(ranRecommended.candidate?.routingSource, "provider-recommended");

  // validateBindingCandidate enforces CREDENTIAL_MISSING on "custom" when getStoredAuthType is supplied
  assert.throws(
    () =>
      resolveTierExecutionPlan({
        tier: "main",
        bindings: { main: { providerId: "custom", modelId: "m1" } },
        registry: makeRegistry(["custom"]),
        getStoredAuthType: () => undefined,
      }),
    (err: unknown) =>
      err instanceof TierResolutionError &&
      err.stage === "provider_auth" &&
      err.code === "CREDENTIAL_MISSING",
  );

  // When a dedicated small model throws, tool selector does NOT escalate to main via auto-fallback
  let toolSelectionMainCalled = false;
  const smallFailedToolSelector = await selectToolsWithSmallModel({
    userPrompt: "check status",
    tools: [
      { name: "a" },
      { name: "b" },
      { name: "c" },
      { name: "d" },
      { name: "e" },
    ],
    resolveSmallPlan: () => recommendedPlan,
    buildModelStreamConfig: (cand) => ({
      providerId: cand.providerId,
      model: cand.modelId,
      streamFn: (model) => {
        if (cand.routingSource === "auto-fallback") {
          toolSelectionMainCalled = true;
        }
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          const msg = makeAssistant(
            model,
            [{ type: "text", text: "" }],
            undefined,
            "error",
            "Small model HTTP 503",
          );
          stream.push({ type: "error", reason: "error", error: msg });
          stream.end(msg);
        });
        return stream;
      },
    }),
  });
  assert.equal(toolSelectionMainCalled, false);
  assert.equal(smallFailedToolSelector.selectedToolNames, null);
  assert.equal(smallFailedToolSelector.skippedReason !== undefined, true);
});

test("3. End-to-end PiAgentExecutor runs main, isolated delegate_subtask (subagent tier), and small tool-selector with per-tier usage", async () => {
  const root = mkdtempSync(join(tmpdir(), "looi-tiered-e2e-"));
  const parentTranscriptSecret = "PARENT_PRIVATE_CONTEXT_9981";
  const observedCalls: Array<{
    tier: string;
    model: string;
    promptText: string;
    toolNames: string[];
  }> = [];

  const createTieredStream = (tier: AgentModelTier, modelId: string): StreamFn => {
    return (model, context: Context) => {
      const promptText = JSON.stringify(context.messages);
      const toolNames = (context.tools ?? []).map((t) => t.name);
      observedCalls.push({ tier, model: model.id, promptText, toolNames });

      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        let msg: AssistantMessage;
        if (tier === "small" && promptText.includes("Available tools:")) {
          // Select delegate_subtask + bash + ask_user_question
          msg = makeAssistant(
            model,
            [{ type: "text", text: JSON.stringify({ tools: ["delegate_subtask", "bash"] }) }],
            { input: 30, output: 12 },
          );
        } else if (tier === "main") {
          const isSeedTurn =
            promptText.includes(parentTranscriptSecret) &&
            !promptText.includes("Delegate analysis of alpha-7");
          const hasSubtaskResult = promptText.includes("Subagent analysis complete");
          if (isSeedTurn) {
            msg = makeAssistant(
              model,
              [{ type: "text", text: "Seeded parent history." }],
              { input: 40, output: 10 },
            );
          } else if (!hasSubtaskResult) {
            msg = makeAssistant(
              model,
              [
                {
                  type: "toolCall",
                  id: "tc_sub_1",
                  name: "delegate_subtask",
                  arguments: {
                    objective: "Inspect isolated fact",
                    context: "Analyze only token alpha-7",
                  },
                },
              ],
              { input: 100, output: 40 },
              "toolUse",
            );
          } else {
            msg = makeAssistant(
              model,
              [{ type: "text", text: "Main reply merged: Subagent analysis complete" }],
              { input: 120, output: 30 },
            );
          }
        } else if (tier === "subagent") {
          msg = makeAssistant(
            model,
            [{ type: "text", text: "Subagent analysis complete for alpha-7" }],
            { input: 50, output: 20 },
          );
        } else {
          msg = makeAssistant(model, [{ type: "text", text: "Summary" }]);
        }
        stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
        stream.end(msg);
      });
      return stream;
    };
  };

  const makeModelSpec = (providerId: string, modelId: string): Model<Api> => ({
    id: modelId,
    name: modelId,
    api: "openai-completions",
    provider: providerId,
    baseUrl: "https://example.invalid/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32768,
    maxTokens: 4096,
  });

  const bindings: TieredModelBindings = {
    main: { providerId: "openai", modelId: "gpt-5.4", authType: "api_key" },
    subagent: { providerId: "kimi-coding", modelId: "k3.1-pro", authType: "api_key" },
    small: { providerId: "minimax-cn", modelId: "MiniMax-M3.1-Flash", authType: "api_key" },
  };
  const registry = makeRegistry(["openai", "kimi-coding", "minimax-cn"]);

  const executor = new PiAgentExecutor({
    stateDirectory: join(root, "state"),
    workspaceRoot: join(root, "work"),
    resolveTierPlan: (tier, override) =>
      resolveTierExecutionPlan({
        tier,
        bindings,
        override,
        registry,
        getStoredAuthType: () => "api_key",
      }),
    buildModelStreamConfig: (candidate: ResolvedModelCandidate) => ({
      providerId: candidate.providerId,
      model: candidate.modelId,
      apiKey: "test-key",
      modelSpec: makeModelSpec(candidate.providerId, candidate.modelId),
      streamFn: createTieredStream(candidate.tier, candidate.modelId),
    }),
  });

  try {
    // First turn seeds parent secret in shared session transcript
    const sessionId = "sess_isolation";
    const seedRun = await executor.run(
      `Remember ${parentTranscriptSecret} internally.`,
      { sessionId, approvalMode: "yolo" },
    );
    assert.ok(seedRun.answer.length > 0);
    observedCalls.length = 0;

    // Second turn triggers small tool selection -> main delegates to subagent
    const mainRun = await executor.run("Delegate analysis of alpha-7", {
      sessionId,
      approvalMode: "yolo",
    });

    assert.equal(mainRun.answer, "Main reply merged: Subagent analysis complete");

    const subCalls = observedCalls.filter((c) => c.tier === "subagent");
    assert.equal(subCalls.length, 1);
    assert.equal(subCalls[0]?.model, "k3.1-pro");
    // Context isolation: parent history secret MUST NOT enter subagent messages
    assert.equal(subCalls[0]!.promptText.includes(parentTranscriptSecret), false);
    assert.ok(subCalls[0]!.promptText.includes("Analyze only token alpha-7"));
    // No recursion: subagent MUST NOT receive delegate_subtask tool
    assert.equal(subCalls[0]!.toolNames.includes("delegate_subtask"), false);

    // Check small tool selector ran
    const smallCalls = observedCalls.filter((c) => c.tier === "small");
    assert.ok(smallCalls.length >= 1);
    assert.equal(smallCalls[0]?.model, "MiniMax-M3.1-Flash");

    // Check aggregated usage breaks down main / subagent / small accurately
    assert.ok(mainRun.modelUsage);
    assert.equal(mainRun.modelUsage.byTier.main.calls, 2);
    assert.equal(mainRun.modelUsage.byTier.main.totalTokens, 290);
    assert.equal(mainRun.modelUsage.byTier.subagent.calls, 1);
    assert.equal(mainRun.modelUsage.byTier.subagent.totalTokens, 70);
    assert.equal(mainRun.modelUsage.byTier.small.calls, 1);
    assert.equal(mainRun.modelUsage.byTier.small.totalTokens, 42);
    assert.equal(mainRun.modelUsage.totalTokens, 402);

    // Manual override bypasses auto-tier completely
    observedCalls.length = 0;
    const overrideRun = await executor.run("Hello manual override", {
      sessionId,
      approvalMode: "yolo",
      modelOverride: { providerId: "kimi-coding", modelId: "k3.1-pro", authType: "api_key" },
    });
    assert.ok(overrideRun.modelUsage?.calls.some((c) => c.routingSource === "manual-override"));
  } finally {
    await executor.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("4. Unreported provider usage marks usageReported=false without fabricating tokens, and PostTurnObserver uses small tier", async () => {
  const zeroSummary = aggregateTaskModelUsage([
    {
      id: "c1",
      tier: "main",
      providerId: "custom",
      modelId: "local-llama",
      routingSource: "auto-tier",
      usageReported: false,
      timestamp: new Date().toISOString(),
    },
  ]);
  assert.equal(zeroSummary.totalCalls, 1);
  assert.equal(zeroSummary.reportedCalls, 0);
  assert.equal(zeroSummary.totalTokens, 0);

  const root = mkdtempSync(join(tmpdir(), "looi-post-turn-small-"));
  const db = new DatabaseSync(join(root, "state.db"));
  const store = new SqliteRuntimeStore(db);
  const engine = new ScheduleEngine({ store, getExecutor: () => undefined });
  engine.updateSettings({ autoFollowUpEnabled: true });

  try {
    // When small tier is not configured, observer skips cleanly without silent main fallback
    const skipObserver = new PostTurnScheduleObserver({
      engine,
      store,
      getModelConfig: () => undefined,
      resolveSmallModelPlan: () => {
        throw new TierResolutionError({
          stage: "model_resolution",
          code: "TIER_NOT_CONFIGURED",
          reason: "No small model bound",
        });
      },
      buildModelStreamConfig: () => ({}),
    });

    const skipped = await skipObserver.observe({
      task: {
        id: "t_skip",
        sessionId: "s_skip",
        workspaceRoot: root,
        prompt: "check pr",
        state: "succeeded",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        steps: [{ step: 1, phase: "tool_end", toolName: "bash", summary: "ok", timestamp: new Date().toISOString() }],
      },
      result: {
        taskId: "t_skip",
        sessionId: "s_skip",
        answer: "done",
        steps: [{ step: 1, phase: "tool_end", toolName: "bash", summary: "ok", timestamp: new Date().toISOString() }],
        toolCallsCount: 1,
        durationMs: 100,
        finishReason: "completed",
        runtimeExited: true,
      },
      userPrompt: "wait for ci",
    });
    assert.equal(skipped.skippedReason, "small_tier_not_configured");

    const recorded: string[] = [];
    const activeObserver = new PostTurnScheduleObserver({
      engine,
      store,
      getModelConfig: () => undefined,
      resolveSmallModelPlan: () =>
        resolveTierExecutionPlan({
          tier: "small",
          bindings: {
            small: { providerId: "minimax-cn", modelId: "MiniMax-M3.1-Flash", authType: "api_key" },
          },
          registry: makeRegistry(["minimax-cn"]),
          getStoredAuthType: () => "api_key",
        }),
      buildModelStreamConfig: (cand) => ({
        providerId: cand.providerId,
        model: cand.modelId,
        streamFn: (model) => {
          const stream = createAssistantMessageEventStream();
          queueMicrotask(() => {
            const msg = makeAssistant(
              model,
              [{ type: "text", text: JSON.stringify({ shouldFollowUp: false }) }],
              { input: 15, output: 5 },
            );
            stream.push({ type: "done", reason: "stop", message: msg });
            stream.end(msg);
          });
          return stream;
        },
      }),
      onCallRecorded: (rec) => recorded.push(`${rec.tier}:${rec.label}`),
    });

    const obsRes = await activeObserver.observe({
      task: {
        id: "t_small",
        sessionId: "s_small",
        workspaceRoot: root,
        prompt: "run build",
        state: "succeeded",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        steps: [{ step: 1, phase: "tool_end", toolName: "bash", summary: "ok", timestamp: new Date().toISOString() }],
      },
      result: {
        taskId: "t_small",
        sessionId: "s_small",
        answer: "done",
        steps: [{ step: 1, phase: "tool_end", toolName: "bash", summary: "ok", timestamp: new Date().toISOString() }],
        toolCallsCount: 1,
        durationMs: 100,
        finishReason: "completed",
        runtimeExited: true,
      },
      userPrompt: "check pr",
    });
    assert.equal(obsRes.observed, true);
    assert.deepEqual(recorded, ["small:schedule_observe"]);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("5. Manual override missing error preserves AgentExecutionError stage/code without fallback", async () => {
  const root = mkdtempSync(join(tmpdir(), "looi-tiered-fail-"));
  const executor = new PiAgentExecutor({
    stateDirectory: join(root, "state"),
    workspaceRoot: join(root, "work"),
    resolveTierPlan: (tier, override) =>
      resolveTierExecutionPlan({
        tier,
        bindings: { main: { providerId: "custom", modelId: "m1" } },
        override,
        registry: makeRegistry(["custom"]),
      }),
    buildModelStreamConfig: () => ({ streamFn: () => { throw new Error("should not reach"); } }),
  });

  try {
    await assert.rejects(
      () =>
        executor.run("hi", {
          modelOverride: { providerId: "openai", modelId: "gpt-5.4" },
        }),
      (err: unknown) =>
        err instanceof AgentExecutionError &&
        err.failure?.stage === "provider_unavailable",
    );
  } finally {
    await executor.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("6. runSmallModelCompactionHook summarizes via small tier and records compaction token usage", async () => {
  const smallModelSpec: Model<Api> = {
    id: "MiniMax-M3.1-Flash",
    name: "MiniMax-M3.1-Flash",
    api: "openai-completions",
    provider: "minimax-cn",
    baseUrl: "https://example.invalid/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32768,
    maxTokens: 4096,
  };

  const calls: TaskModelCallRecord[] = [];
  const compactEvent = {
    type: "session_before_compact" as const,
    reason: "threshold" as const,
    willRetry: false,
    signal: new AbortController().signal,
    branchEntries: [],
    preparation: {
      firstKeptEntryId: "entry_keep_1",
      messagesToSummarize: [
        {
          role: "user" as const,
          content: [{ type: "text" as const, text: "Long earlier discussion" }],
          timestamp: Date.now() - 10_000,
        },
        {
          role: "assistant" as const,
          content: [{ type: "text" as const, text: "Detailed analysis reply" }],
          api: "openai-completions" as const,
          provider: "openai",
          model: "gpt-5.4",
          usage: {
            input: 100,
            output: 50,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 150,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop" as const,
          timestamp: Date.now() - 9_000,
        },
      ],
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 12000,
      fileOps: {
        read: new Set<string>(),
        written: new Set<string>(),
        edited: new Set<string>(),
      },
      settings: {
        enabled: true,
        reserveTokens: 4096,
        keepRecentTokens: 2048,
      },
    },
  };

  // Unconfigured small tier falls back cleanly to undefined (lets SDK decide)
  const skipped = await runSmallModelCompactionHook(compactEvent, {
    resolveTierPlan: () => {
      throw new TierResolutionError({
        stage: "model_resolution",
        code: "TIER_NOT_CONFIGURED",
        reason: "No small tier bound",
      });
    },
    buildModelStreamConfig: () => ({}),
    getTraceContext: () => undefined,
    onCallRecorded: (r) => calls.push(r),
  });
  assert.equal(skipped, undefined);

  // Configured small tier summarizes and records usage under tier=small, label=compaction
  const result = await runSmallModelCompactionHook(compactEvent, {
    resolveTierPlan: (tier) =>
      resolveTierExecutionPlan({
        tier,
        bindings: {
          small: {
            providerId: "minimax-cn",
            modelId: "MiniMax-M3.1-Flash",
            authType: "api_key",
          },
        },
        registry: makeRegistry(["minimax-cn"]),
        getStoredAuthType: () => "api_key",
      }),
    buildModelStreamConfig: (candidate) => ({
      providerId: candidate.providerId,
      model: candidate.modelId,
      apiKey: "small-key",
      modelSpec: smallModelSpec,
      streamFn: (model) => {
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          const msg = makeAssistant(
            model,
            [{ type: "text", text: "Compact summary of discussion." }],
            { input: 240, output: 35 },
          );
          stream.push({ type: "done", reason: "stop", message: msg });
          stream.end(msg);
        });
        return stream;
      },
    }),
    getTraceContext: () => undefined,
    onCallRecorded: (r) => calls.push(r),
  });

  assert.ok(result?.compaction);
  assert.ok(result.compaction.summary.includes("Compact summary of discussion."));
  assert.equal(result.compaction.firstKeptEntryId, "entry_keep_1");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.tier, "small");
  assert.equal(calls[0]?.label, "compaction");
  assert.equal(calls[0]?.usage?.totalTokens, 275);
});
