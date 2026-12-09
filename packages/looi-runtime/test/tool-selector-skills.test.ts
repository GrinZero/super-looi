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
  getCurrentTools,
  resolveTranscript,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
} from "@earendil-works/pi-ai";
import { PiAgentExecutor } from "../src/agent/core/pi-executor.js";
import {
  resolveTierExecutionPlan,
  type AgentModelTier,
  type ResolvedModelCandidate,
  type TieredModelBindings,
} from "../src/agent/tiered-models.js";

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

test("PiAgentExecutor retains <available_skills>, customPrompt, full stable toolset across turns without small-model pre-filtering, and reads plugin SKILL.md without ask prompt", async () => {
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

  let smallCalls = 0;
  const mainTranscripts: Array<{ system: string; toolNames: string[] }> = [];

  const createStream = (tier: AgentModelTier): StreamFn => {
    return (model, context: Context) => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        if (tier === "small") {
          smallCalls++;
          const msg = makeAssistant(model, [{ type: "text", text: "unexpected" }]);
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
    resolveTierPlan: (tier, override) =>
      resolveTierExecutionPlan({
        tier,
        bindings,
        override,
        registry,
        getStoredAuthType: () => "api_key",
      }),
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
    // Turn 1: full baseline tools stay active without small-model pre-filtering,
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
    assert.equal(smallCalls, 0, "Main turns must not invoke small model for pre-turn tool filtering");

    const t1 = mainTranscripts[0]!;
    assert.match(t1.system, /CUSTOM_SUPER_LOOI_PREAMBLE/);
    assert.doesNotMatch(t1.system, /You are a coding assistant running inside pi/);
    assert.doesNotMatch(t1.system, /Pi documentation/);
    assert.doesNotMatch(t1.system, /Be concise in your responses/);
    assert.match(t1.system, /<available_skills>/);
    assert.match(t1.system, /github-connector/);
    for (const active of ["read", "ls", "find", "grep", "tool_search", "bash", "write", "edit"]) {
      assert.ok(t1.toolNames.includes(active), `Expected ${active} active in Turn 1`);
    }
    assert.match(mainTranscripts[1]!.system, /github-connector/);

    // Turn 2 on SAME sessionId keeps the exact same toolset order for prompt cache stability
    const res2 = await executor.run("Follow up on same session", {
      sessionId: "skill_sess",
      approvalMode: "ask",
    });
    assert.equal(res2.answer, "GitHub skill checked");
    assert.equal(smallCalls, 0);
    const t2 = mainTranscripts.at(-1)!;
    assert.deepEqual(t2.toolNames, t1.toolNames, "Tool prefix must remain identical across turns for prompt caching");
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
