import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentTools,
  resolveTranscript,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
} from "@earendil-works/pi-ai";
import { PiAgentExecutor } from "../src/agent/core/pi-executor.js";
import { selectToolsWithSmallModel } from "../src/agent/core/tool-selector.js";
import {
  resolveTierExecutionPlan,
  TierResolutionError,
  type AgentModelTier,
  type ResolvedModelCandidate,
  type TieredModelBindings,
} from "../src/agent/tiered-models.js";
import { createLangfuseTracer, type TraceObservation } from "../src/telemetry/langfuse.js";

function makeAssistant(
  model: Model<Api>,
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 20,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 30,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

function makeModelSpec(providerId: string, modelId: string): Model<Api> {
  return {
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
  };
}

test("selectToolsWithSmallModel exposes skills to selector and emits agent.tool_selection trace span", async () => {
  const observations: TraceObservation[] = [];
  const tracer = createLangfuseTracer({ onObservation: (obs) => observations.push(obs) });
  let capturedSelectorPrompt = "";

  const result = await selectToolsWithSmallModel({
    userPrompt: "Check my GitHub pull requests",
    tools: [
      { name: "read", description: "Read file" },
      { name: "bash", description: "Run bash" },
      { name: "ls", description: "List dir" },
      { name: "find", description: "Find files" },
      { name: "grep", description: "Search text" },
      { name: "write", description: "Write file" },
    ],
    skills: [
      { name: "github-connector", description: "Interact with GitHub via gh CLI in bash" },
    ],
    alwaysIncludeTools: ["read", "ls", "find", "grep", "tool_search"],
    resolveSmallPlan: () =>
      resolveTierExecutionPlan({
        tier: "small",
        bindings: { small: { providerId: "minimax-cn", modelId: "MiniMax-M3.1-Flash", authType: "api_key" } },
        registry: { getProvider: (id) => (id === "minimax-cn" ? { id } : undefined) },
        getStoredAuthType: () => "api_key",
      }),
    buildModelStreamConfig: (cand) => ({
      providerId: cand.providerId,
      model: cand.modelId,
      apiKey: "small-key",
      modelSpec: makeModelSpec(cand.providerId, cand.modelId),
      streamFn: (model, ctx) => {
        capturedSelectorPrompt = JSON.stringify(ctx.messages);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          const msg = makeAssistant(model, [{ type: "text", text: JSON.stringify({ tools: ["bash"] }) }]);
          stream.push({ type: "done", reason: "stop", message: msg });
          stream.end(msg);
        });
        return stream;
      },
    }),
    tracer,
  });

  await tracer.shutdown();

  assert.match(capturedSelectorPrompt, /github-connector/);
  assert.match(capturedSelectorPrompt, /Available skills/);
  assert.ok(result.selectedToolNames?.includes("bash"));
  assert.ok(result.selectedToolNames?.includes("read"));
  assert.ok(result.selectedToolNames?.includes("ls"));
  assert.ok(!result.selectedToolNames?.includes("write"));

  const endedSpan = observations.find((o) => o.name === "agent.tool_selection" && o.endedAt !== undefined);
  assert.ok(endedSpan, "Expected completed agent.tool_selection observation");
  assert.deepEqual(endedSpan.attributes["langfuse.observation.metadata.candidateTools"], [
    "read", "bash", "ls", "find", "grep", "write",
  ]);
  assert.deepEqual(endedSpan.attributes["langfuse.observation.metadata.droppedTools"], ["write"]);
  assert.equal(endedSpan.attributes["langfuse.observation.metadata.reason"], "selected");
});

test("PiAgentExecutor retains <available_skills>, customPrompt, core exploration tools, recovers from cross-turn lockout, and reads plugin SKILL.md without ask prompt", async () => {
  const root = mkdtempSync(join(tmpdir(), "looi-skills-e2e-"));
  const stateDirectory = join(root, "agent");
  const workspaceRoot = join(root, "workspace");
  const pluginSkillDir = join(stateDirectory, "plugins", "github", "skills", "github-connector");
  mkdirSync(pluginSkillDir, { recursive: true });
  mkdirSync(workspaceRoot, { recursive: true });
  const pluginSkillPath = join(pluginSkillDir, "SKILL.md");
  writeFileSync(
    pluginSkillPath,
    "---\nname: github-connector\ndescription: Collaborate on GitHub repositories using gh.\n---\nPLUGIN_SKILL_SECRET_BODY: run gh pr view.\n",
  );

  let smallShouldFail = false;
  const mainTranscripts: Array<{ system: string; toolNames: string[] }> = [];

  const createStream = (tier: AgentModelTier): StreamFn => {
    return (model, context: Context) => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        if (tier === "small") {
          if (smallShouldFail) {
            const errMsg = makeAssistant(model, [{ type: "text", text: "" }], "error");
            errMsg.errorMessage = "small model down";
            stream.push({ type: "error", reason: "error", error: errMsg });
            stream.end(errMsg);
            return;
          }
          // Intentionally return empty tools [] to test alwaysIncludeTools pinning!
          const msg = makeAssistant(model, [{ type: "text", text: JSON.stringify({ tools: [] }) }]);
          stream.push({ type: "done", reason: "stop", message: msg });
          stream.end(msg);
          return;
        }

        const transcript = resolveTranscript(context, undefined);
        const systemMsg = transcript.messages.find((m) => m.role === "system");
        const system = JSON.stringify(systemMsg ?? "");
        const toolNames = getCurrentTools(transcript.messages).map((t) => t.name);
        mainTranscripts.push({ system, toolNames });

        const lastMsg = transcript.messages.at(-1);
        const alreadyReadSkill = lastMsg?.role === "toolResult" && JSON.stringify(lastMsg).includes("PLUGIN_SKILL_SECRET_BODY");
        if (!alreadyReadSkill && mainTranscripts.length === 1) {
          const msg = makeAssistant(
            model,
            [
              {
                type: "toolCall",
                id: "call_read_skill",
                name: "read",
                arguments: { path: pluginSkillPath },
              },
            ],
            "toolUse",
          );
          stream.push({ type: "done", reason: "toolUse", message: msg });
          stream.end(msg);
          return;
        }

        const msg = makeAssistant(model, [{ type: "text", text: "GitHub skill checked" }]);
        stream.push({ type: "done", reason: "stop", message: msg });
        stream.end(msg);
      });
      return stream;
    };
  };

  const bindings: TieredModelBindings = {
    main: { providerId: "openai", modelId: "gpt-5.4", authType: "api_key" },
    small: { providerId: "minimax-cn", modelId: "MiniMax-M3.1-Flash", authType: "api_key" },
  };
  const registry = { getProvider: (id: string) => (id === "openai" || id === "minimax-cn" ? { id } : undefined) };

  const executor = new PiAgentExecutor({
    stateDirectory,
    workspaceRoot,
    customPrompt: "CUSTOM_SUPER_LOOI_PREAMBLE",
    requireApprovalForAllWrites: true,
    taskTools: () => ({ tools: [], skillPaths: [pluginSkillPath], guestClis: ["gh"] }),
    resolveTierPlan: (tier, override) => {
      if (tier === "small" && smallShouldFail) {
        throw new TierResolutionError({
          stage: "model_resolution",
          code: "TIER_NOT_CONFIGURED",
          reason: "Small tier disabled for turn 2",
        });
      }
      return resolveTierExecutionPlan({
        tier,
        bindings,
        override,
        registry,
        getStoredAuthType: () => "api_key",
      });
    },
    buildModelStreamConfig: (cand: ResolvedModelCandidate) => ({
      providerId: cand.providerId,
      model: cand.modelId,
      apiKey: "test-key",
      modelSpec: makeModelSpec(cand.providerId, cand.modelId),
      streamFn: createStream(cand.tier),
    }),
  });

  const approvalPrompts: string[] = [];
  try {
    // Turn 1: small selector returns [], alwaysIncludeTools keeps read/ls/find/grep/tool_search/bash,
    // <available_skills> stays intact, and reading plugin SKILL.md under ask mode triggers ZERO approval prompts!
    const res1 = await executor.run("Check GitHub skill", {
      sessionId: "skill_sess",
      approvalMode: "ask",
      onStep(event) {
        if (event.interaction?.kind === "approval") {
          approvalPrompts.push(String(event.interaction.details?.path ?? event.interaction.details?.toolName));
          executor.respond(event.taskId!, event.interaction.id, { outcome: "rejected" });
        }
      },
    });
    assert.equal(res1.answer, "GitHub skill checked");
    assert.deepEqual(approvalPrompts, [], "Reading installed plugin SKILL.md in ask mode must not prompt");

    const t1 = mainTranscripts[0]!;
    assert.match(t1.system, /CUSTOM_SUPER_LOOI_PREAMBLE/);
    assert.doesNotMatch(t1.system, /You are a coding assistant running inside pi/);
    assert.doesNotMatch(t1.system, /Pi documentation/);
    assert.doesNotMatch(t1.system, /Be concise in your responses/);
    assert.match(t1.system, /<available_skills>/);
    assert.match(t1.system, /github-connector/);
    for (const pinned of ["read", "ls", "find", "grep", "tool_search", "bash"]) {
      assert.ok(t1.toolNames.includes(pinned), `Expected ${pinned} active in Turn 1`);
    }
    assert.ok(!t1.toolNames.includes("write"), "Non-pinned write tool trimmed in Turn 1");
    assert.match(mainTranscripts[1]!.system, /github-connector/);

    // Turn 2 on SAME sessionId with small tier disabled -> _restoreToolsFromTranscript must NOT keep write/edit locked out
    smallShouldFail = true;
    const res2 = await executor.run("Follow up on same session", {
      sessionId: "skill_sess",
      approvalMode: "ask",
    });
    assert.equal(res2.answer, "GitHub skill checked");
    const t2 = mainTranscripts.at(-1)!;
    for (const restored of ["read", "ls", "find", "grep", "tool_search", "bash", "write", "edit"]) {
      assert.ok(t2.toolNames.includes(restored), `Expected ${restored} restored in Turn 2 without cross-turn lockout`);
    }
    assert.match(t2.system, /<available_skills>/);
    assert.match(t2.system, /github-connector/);
  } finally {
    await executor.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("fauxProvider baseline still supports simple isolated customPrompt override", async () => {
  const root = mkdtempSync(join(tmpdir(), "looi-isolated-custom-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const executor = new PiAgentExecutor({
    stateDirectory: join(root, "state"),
    workspaceRoot: join(root, "work"),
    modelsRegistry: models,
    modelSpec: faux.getModel(),
    streamFn: models.streamSimple.bind(models),
    customPrompt: "OUTER_CUSTOM_PROMPT",
  });
  try {
    faux.setResponses([
      (ctx) => {
        const text = JSON.stringify(resolveTranscript(ctx, undefined));
        assert.doesNotMatch(text, /OUTER_CUSTOM_PROMPT/);
        assert.match(text, /ISOLATED_SUB_PROMPT/);
        return fauxAssistantMessage("ok");
      },
    ]);
    const res = await executor.run("hi", {
      approvalMode: "yolo",
      customTools: [
        {
          name: "ping",
          label: "Ping",
          description: "Ping",
          parameters: { type: "object", properties: {} },
          execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
        },
      ],
      systemPrompt: "ISOLATED_SUB_PROMPT",
    });
    assert.equal(res.answer, "ok");
  } finally {
    await executor.close();
    rmSync(root, { recursive: true, force: true });
  }
});
