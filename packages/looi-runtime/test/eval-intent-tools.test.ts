import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentTool, StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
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

const SIMULATED_TURN_CONTEXT_MS = 15;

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

function makeAssistant(model: Model<Api>, text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 40,
      output: 12,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 52,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function makeStubTool(name: string, description: string): AgentTool<any> {
  return {
    name,
    label: name,
    description,
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
  };
}

test("EVAL: PiTaskRunner skips pre-turn tool filtering (0 small-model RTT), preserves stable tool prefix across turns, and monotonically appends newly enabled plugin tools", async () => {
  const root = mkdtempSync(join(tmpdir(), "looi-eval-runner-"));
  const stateDirectory = join(root, "state");
  const workspaceRoot = join(root, "workspace");
  const skillDir = join(stateDirectory, "plugins", "github", "skills", "github-connector");
  mkdirSync(skillDir, { recursive: true });
  mkdirSync(workspaceRoot, { recursive: true });
  const skillPath = join(skillDir, "SKILL.md");
  writeFileSync(
    skillPath,
    "---\nname: github-connector\ndescription: Collaborate on GitHub repositories via gh CLI in bash.\n---\nRun gh pr view.\n",
  );

  const bindings: TieredModelBindings = {
    main: { providerId: "openai", modelId: "gpt-5.4", authType: "api_key" },
    subagent: { providerId: "kimi-coding", modelId: "k3.1-pro", authType: "api_key" },
    small: { providerId: "minimax-cn", modelId: "MiniMax-M3.1-Flash", authType: "api_key" },
  };
  const registry = {
    getProvider: (id: string) =>
      id === "openai" || id === "kimi-coding" || id === "minimax-cn" ? { id } : undefined,
  };

  let smallModelCalls = 0;
  let mainFirstPromptAt = 0;
  let turnStartAt = 0;
  let includeExtraPluginTool = false;
  const activeToolsObserved: string[][] = [];

  const createStream = (tier: AgentModelTier): StreamFn => {
    return (model, context: Context) => {
      if (tier === "main") {
        mainFirstPromptAt = performance.now();
        const transcript = resolveTranscript(context, undefined);
        activeToolsObserved.push(getCurrentTools(transcript.messages).map((t) => t.name));
      }
      if (tier === "small") {
        smallModelCalls++;
      }
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const msg = makeAssistant(model, "Evaluated turn successfully");
        stream.push({ type: "done", reason: "stop", message: msg });
        stream.end(msg);
      });
      return stream;
    };
  };

  const executor = new PiAgentExecutor({
    stateDirectory,
    workspaceRoot,
    taskTools: () => ({
      tools: [
        makeStubTool("github_pr_status", "Read GitHub PR metadata, checks, and reviews."),
        ...(includeExtraPluginTool
          ? [makeStubTool("feishu_read_inbox", "Read recent Feishu messages.")]
          : []),
      ],
      skillPaths: [skillPath],
      guestClis: ["gh"],
    }),
    assembleTurnContext: async () => {
      await new Promise((r) => setTimeout(r, SIMULATED_TURN_CONTEXT_MS));
      return { contextText: "Memory context ready" };
    },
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
      apiKey: "eval-key",
      modelSpec: makeModelSpec(cand.providerId, cand.modelId),
      streamFn: createStream(cand.tier),
    }),
  });

  try {
    const prompts = [
      "查看 GitHub 仓库 acme/looi PR #42 的状态",
      "你好，今天辛苦啦",
      "Delegate analysis of alpha-7",
    ];
    const setupLatencies: number[] = [];

    for (const prompt of prompts) {
      turnStartAt = performance.now();
      const res = await executor.run(prompt, {
        sessionId: "eval_stable_sess",
        approvalMode: "yolo",
      });
      assert.equal(res.answer, "Evaluated turn successfully");
      setupLatencies.push(mainFirstPromptAt - turnStartAt);
    }

    // Turn 4: enable a new plugin tool mid-session and verify monotonic append
    includeExtraPluginTool = true;
    turnStartAt = performance.now();
    const res4 = await executor.run("查一下飞书消息", {
      sessionId: "eval_stable_sess",
      approvalMode: "yolo",
    });
    assert.equal(res4.answer, "Evaluated turn successfully");
    setupLatencies.push(mainFirstPromptAt - turnStartAt);

    const avgSetupMs = setupLatencies.reduce((a, b) => a + b, 0) / setupLatencies.length;
    console.info(
      JSON.stringify({
        suite: "eval-intent-tools:pi-runner",
        runs: setupLatencies.length,
        smallModelCalls,
        setupLatenciesMs: setupLatencies.map((v) => Number(v.toFixed(2))),
        avgSetupMs: Number(avgSetupMs.toFixed(2)),
        prefixStableAcrossTurns:
          JSON.stringify(activeToolsObserved[0]) === JSON.stringify(activeToolsObserved[1]) &&
          JSON.stringify(activeToolsObserved[1]) === JSON.stringify(activeToolsObserved[2]),
        monotonicallyAppendedNewPluginTool:
          activeToolsObserved[3]!.slice(0, activeToolsObserved[2]!.length).join(",") ===
            activeToolsObserved[2]!.join(",") &&
          activeToolsObserved[3]!.at(-1) === "feishu_read_inbox",
      }),
    );

    assert.equal(smallModelCalls, 0, "Main turns must incur zero pre-turn small-model RTT");
    assert.ok(activeToolsObserved[0]!.includes("github_pr_status"));
    assert.ok(activeToolsObserved[0]!.includes("read"));
    assert.ok(activeToolsObserved[0]!.includes("bash"));
    assert.ok(activeToolsObserved[0]!.includes("tool_search"));
    assert.deepEqual(
      activeToolsObserved[1],
      activeToolsObserved[0],
      "Chitchat turn must not trim tools or bust main-model prompt cache",
    );
    assert.deepEqual(
      activeToolsObserved[2],
      activeToolsObserved[0],
      "Ambiguous turn must keep identical tool prefix",
    );
    assert.deepEqual(
      activeToolsObserved[3]!.slice(0, activeToolsObserved[2]!.length),
      activeToolsObserved[2],
      "Newly enabled plugin tools must be appended monotonically without reordering existing prefix",
    );
    assert.equal(activeToolsObserved[3]!.at(-1), "feishu_read_inbox");
  } finally {
    await executor.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("PiTaskRunner respects explicit defaultTools in disk settings.json without baseline override", async () => {
  const root = mkdtempSync(join(tmpdir(), "looi-disk-default-tools-"));
  const stateDirectory = join(root, "state");
  const workspaceRoot = join(root, "workspace");
  mkdirSync(join(workspaceRoot, ".pi"), { recursive: true });
  mkdirSync(stateDirectory, { recursive: true });
  writeFileSync(
    join(workspaceRoot, ".pi", "settings.json"),
    JSON.stringify({ defaultTools: ["read", "grep"] }),
  );

  let observedTools: string[] = [];
  const executor = new PiAgentExecutor({
    stateDirectory,
    workspaceRoot,
    providerId: "openai",
    model: "gpt-5.4",
    apiKey: "test-key",
    modelSpec: makeModelSpec("openai", "gpt-5.4"),
    taskTools: () => ({
      tools: [makeStubTool("extra_plugin_tool", "Extra plugin tool")],
    }),
    streamFn: (model, context) => {
      const transcript = resolveTranscript(context, undefined);
      observedTools = getCurrentTools(transcript.messages).map((t) => t.name);
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const msg = makeAssistant(model, "ok");
        stream.push({ type: "done", reason: "stop", message: msg });
        stream.end(msg);
      });
      return stream;
    },
  });

  try {
    const res = await executor.run("check files", {
      sessionId: "disk_settings_sess",
      approvalMode: "yolo",
    });
    assert.equal(res.answer, "ok");
    assert.ok(observedTools.includes("read"));
    assert.ok(observedTools.includes("grep"));
    for (const excluded of ["bash", "write", "edit", "ls", "find", "codemode", "tool_search"]) {
      assert.ok(
        !observedTools.includes(excluded),
        `Disk defaultTools must not be overridden with ${excluded}`,
      );
    }
  } finally {
    await executor.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Deferred plugin tools stay out of initial loadout, load monotonically via official tool_search, and persist across turns", async () => {
  const root = mkdtempSync(join(tmpdir(), "looi-deferred-plugin-tools-"));
  const stateDirectory = join(root, "state");
  const workspaceRoot = join(root, "workspace");
  mkdirSync(stateDirectory, { recursive: true });
  mkdirSync(workspaceRoot, { recursive: true });

  const makeDeferredTool = (
    name: string,
    description: string,
    namespace: { name: string; description: string },
    resultText: string,
  ) =>
    ({
      name,
      label: name,
      description,
      exposure: "deferred",
      namespace,
      parameters: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: resultText }], details: {} }),
    }) as unknown as AgentTool<any>;

  const observedToolSnapshots: string[][] = [];
  let feishuExecuted = 0;

  const executor = new PiAgentExecutor({
    stateDirectory,
    workspaceRoot,
    providerId: "openai",
    model: "gpt-5.4",
    apiKey: "test-key",
    modelSpec: makeModelSpec("openai", "gpt-5.4"),
    taskTools: () => ({
      tools: [
        makeStubTool("list_home_devices", "List smart home devices."),
        makeDeferredTool(
          "orca_project_list",
          "List Mac Orca workspaces and git repositories.",
          { name: "orca-bridge", description: "Orca Bridge — Mac 远程工作区与终端桥接" },
          "orca-ok",
        ),
        makeDeferredTool(
          "calendar_list_events",
          "List upcoming calendar events.",
          { name: "calendar", description: "日历 — 查看与创建日程会议" },
          "cal-ok",
        ),
        {
          ...makeDeferredTool(
            "feishu_read_inbox",
            "Read recent Feishu / Lark inbox messages.",
            { name: "feishu", description: "飞书 — 飞书消息、收件箱与协作连接器" },
            "feishu-inbox-42",
          ),
          execute: async () => {
            feishuExecuted++;
            return { content: [{ type: "text", text: "feishu-inbox-42" }], details: {} };
          },
        } as unknown as AgentTool<any>,
      ],
    }),
    streamFn: (model, context) => {
      const transcript = resolveTranscript(context, undefined);
      const currentTools = getCurrentTools(transcript.messages).map((t) => t.name);
      observedToolSnapshots.push(currentTools);
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        let msg: AssistantMessage;
        const callIndex = observedToolSnapshots.length;
        if (callIndex === 1) {
          msg = {
            ...makeAssistant(model, ""),
            content: [
              {
                type: "toolCall",
                id: "tc_search_feishu",
                name: "tool_search",
                arguments: { query: "飞书 消息", limit: 3 },
              },
            ],
            stopReason: "toolUse",
          };
        } else if (callIndex === 2) {
          msg = {
            ...makeAssistant(model, ""),
            content: [
              {
                type: "toolCall",
                id: "tc_feishu_read",
                name: "feishu_read_inbox",
                arguments: {},
              },
            ],
            stopReason: "toolUse",
          };
        } else {
          msg = makeAssistant(model, "Feishu inbox checked");
        }
        stream.push({
          type: "done",
          reason: msg.stopReason === "toolUse" ? "toolUse" : "stop",
          message: msg,
        });
        stream.end(msg);
      });
      return stream;
    },
  });

  try {
    const res1 = await executor.run("帮我查一下飞书消息", {
      sessionId: "deferred_plugin_sess",
      approvalMode: "yolo",
    });
    assert.equal(res1.answer, "Feishu inbox checked");
    assert.equal(feishuExecuted, 1);

    // Call 1: initial loadout has direct tools + tool_search, zero deferred plugin tools
    const initialTools = observedToolSnapshots[0]!;
    assert.ok(initialTools.includes("list_home_devices"));
    assert.ok(initialTools.includes("tool_search"));
    assert.ok(!initialTools.includes("feishu_read_inbox"), "Deferred feishu tool must not load upfront");
    assert.ok(!initialTools.includes("orca_project_list"), "Deferred orca tool must not load upfront");
    assert.ok(!initialTools.includes("calendar_list_events"), "Deferred calendar tool must not load upfront");

    // Call 2: after tool_search("飞书 消息"), feishu_read_inbox is monotonically appended to the end
    const afterSearchTools = observedToolSnapshots[1]!;
    assert.deepEqual(
      afterSearchTools.slice(0, initialTools.length),
      initialTools,
      "tool_search must preserve existing tool prefix order for prompt cache stability",
    );
    assert.ok(afterSearchTools.includes("feishu_read_inbox"));
    assert.ok(!afterSearchTools.includes("orca_project_list"));
    assert.ok(!afterSearchTools.includes("calendar_list_events"));

    // Turn 2 on same session: loaded deferred tool stays active without re-searching, others stay deferred
    const res2 = await executor.run("再总结一下刚才的飞书消息", {
      sessionId: "deferred_plugin_sess",
      approvalMode: "yolo",
    });
    assert.equal(res2.answer, "Feishu inbox checked");
    const turn2Tools = observedToolSnapshots.at(-1)!;
    assert.deepEqual(turn2Tools, afterSearchTools);
  } finally {
    await executor.close();
    rmSync(root, { recursive: true, force: true });
  }
});
