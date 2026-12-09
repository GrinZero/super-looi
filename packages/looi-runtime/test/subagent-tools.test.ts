import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentTool, StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  getCurrentTools,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
} from "@earendil-works/pi-ai";
import { obj, opt, str } from "@earendil-works/pi-schema";
import {
  PiAgentExecutor,
  resolveTierExecutionPlan,
  type AgentModelTier,
  type ResolvedModelCandidate,
  type TieredModelBindings,
  type TierResolutionRegistryLike,
} from "../src/agent/index.js";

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
      input: 40,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 60,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

function makeRegistry(ids: string[]): TierResolutionRegistryLike {
  return {
    getProvider: (id) => (ids.includes(id) ? { id } : undefined),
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

function makeTestTools(calls: string[]): Array<AgentTool<any> & { exposure?: string }> {
  return [
    {
      name: "feishu_read_inbox",
      label: "Feishu Read Inbox",
      description: "Read recent Feishu inbox messages for the user.",
      exposure: "deferred",
      parameters: obj({ query: opt(str()) }),
      execute: async () => {
        calls.push("feishu_read_inbox");
        return { content: [{ type: "text", text: "INBOX_OK: 2 unread messages" }], details: {} };
      },
    },
    {
      name: "control_home_device",
      label: "Control Home Device",
      description: "Control a smart home device.",
      parameters: obj({ device: str() }),
      execute: async () => {
        calls.push("control_home_device");
        return { content: [{ type: "text", text: "HOME_EXECUTED" }], details: {} };
      },
    },
    {
      name: "github_pr_status",
      label: "GitHub PR Status",
      description: "Inspect read-only GitHub PR status.",
      parameters: obj({ repo: opt(str()) }),
      execute: async () => {
        calls.push("github_pr_status");
        return { content: [{ type: "text", text: "PR_OPEN" }], details: {} };
      },
    },
  ];
}

function createHarness(input: {
  root: string;
  createStream: (tier: AgentModelTier) => StreamFn;
  additionalTools: Array<AgentTool<any> & { exposure?: string }>;
  beforeToolCall?: ConstructorParameters<typeof PiAgentExecutor>[0]["beforeToolCall"];
  approvalRequiredTools?: string[];
}) {
  const bindings: TieredModelBindings = {
    main: { providerId: "openai", modelId: "gpt-5.4", authType: "api_key" },
    subagent: { providerId: "kimi-coding", modelId: "k3.1-pro", authType: "api_key" },
  };
  const registry = makeRegistry(["openai", "kimi-coding"]);
  return new PiAgentExecutor({
    stateDirectory: join(input.root, "state"),
    workspaceRoot: join(input.root, "work"),
    additionalTools: input.additionalTools,
    beforeToolCall: input.beforeToolCall,
    approvalRequiredTools: input.approvalRequiredTools,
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
      streamFn: input.createStream(candidate.tier),
    }),
  });
}

test("1. Default subagent receives coding/exploration baseline, reads files, discovers deferred plugin tools via tool_search, and excludes side-effect host tools", async () => {
  const root = mkdtempSync(join(tmpdir(), "looi-subagent-default-"));
  const workDir = join(root, "work");
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(workDir, "notes.txt"), "LOOI_FILE_FACT_42", "utf8");

  const executedTools: string[] = [];
  const subagentToolSnapshots: string[][] = [];
  let mainTurn = 0;
  let subTurn = 0;

  const executor = createHarness({
    root,
    additionalTools: makeTestTools(executedTools),
    createStream: (tier) => (model, context: Context) => {
      const promptText = JSON.stringify(context.messages);
      const toolNames = getCurrentTools(context.messages).map((t) => t.name);
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        let msg: AssistantMessage;
        if (tier === "main") {
          if (!promptText.includes("SUBAGENT_DONE")) {
            msg = makeAssistant(
              model,
              [
                {
                  type: "toolCall",
                  id: "tc_main_1",
                  name: "delegate_subtask",
                  arguments: {
                    objective: "Read notes.txt and check Feishu inbox via tool_search.",
                  },
                },
              ],
              "toolUse",
            );
          } else {
            msg = makeAssistant(model, [{ type: "text", text: "Main merged subagent result." }]);
          }
        } else {
          subagentToolSnapshots.push(toolNames);
          subTurn++;
          if (subTurn === 1) {
            msg = makeAssistant(
              model,
              [{ type: "toolCall", id: "tc_sub_read", name: "read", arguments: { path: "notes.txt" } }],
              "toolUse",
            );
          } else if (subTurn === 2) {
            msg = makeAssistant(
              model,
              [
                {
                  type: "toolCall",
                  id: "tc_sub_search",
                  name: "tool_search",
                  arguments: { query: "feishu_read_inbox" },
                },
              ],
              "toolUse",
            );
          } else if (subTurn === 3) {
            msg = makeAssistant(
              model,
              [{ type: "toolCall", id: "tc_sub_feishu", name: "feishu_read_inbox", arguments: {} }],
              "toolUse",
            );
          } else {
            msg = makeAssistant(model, [
              {
                type: "text",
                text: `SUBAGENT_DONE: ${promptText.includes("LOOI_FILE_FACT_42") && promptText.includes("INBOX_OK")}`,
              },
            ]);
          }
        }
        stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
        stream.end(msg);
      });
      return stream;
    },
  });

  try {
    const run = await executor.run("Delegate local file + inbox lookup", {
      sessionId: "sess_sub_default",
      approvalMode: "yolo",
    });
    assert.equal(run.answer, "Main merged subagent result.");
    assert.ok(subagentToolSnapshots.length >= 4);

    const firstTurnTools = subagentToolSnapshots[0]!;
    for (const required of ["read", "bash", "ls", "find", "grep", "write", "edit", "tool_search", "codemode", "sessions", "github_pr_status"]) {
      assert.ok(firstTurnTools.includes(required), `Expected default subagent to activate ${required}`);
    }
    for (const excluded of ["delegate_subtask", "ask_user_question", "control_home_device", "feishu_read_inbox"]) {
      assert.equal(firstTurnTools.includes(excluded), false, `Expected ${excluded} to be absent on turn 1`);
    }
    // After tool_search loads feishu_read_inbox, turn 3 exposes it and executes it
    assert.ok(subagentToolSnapshots[2]!.includes("feishu_read_inbox"));
    assert.deepEqual(executedTools, ["feishu_read_inbox"]);
  } finally {
    await executor.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("2. Explicit allowedTools activates named builtin + deferred plugin tools immediately without leaking unlisted tools", async () => {
  const root = mkdtempSync(join(tmpdir(), "looi-subagent-allowlist-"));
  const executedTools: string[] = [];
  const subagentToolSnapshots: string[][] = [];
  let mainTurn = 0;
  let subTurn = 0;

  const executor = createHarness({
    root,
    additionalTools: makeTestTools(executedTools),
    createStream: (tier) => (model, context: Context) => {
      const promptText = JSON.stringify(context.messages);
      const toolNames = getCurrentTools(context.messages).map((t) => t.name);
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        let msg: AssistantMessage;
        if (tier === "main") {
          if (!promptText.includes("ALLOWLIST_DONE")) {
            msg = makeAssistant(
              model,
              [
                {
                  type: "toolCall",
                  id: "tc_main_allow",
                  name: "delegate_subtask",
                  arguments: {
                    objective: "Check inbox only",
                    allowedTools: ["read", "feishu_read_inbox"],
                  },
                },
              ],
              "toolUse",
            );
          } else {
            msg = makeAssistant(model, [{ type: "text", text: "Allowlist completed." }]);
          }
        } else {
          subagentToolSnapshots.push(toolNames);
          subTurn++;
          if (subTurn === 1) {
            msg = makeAssistant(
              model,
              [{ type: "toolCall", id: "tc_sub_f", name: "feishu_read_inbox", arguments: {} }],
              "toolUse",
            );
          } else {
            msg = makeAssistant(model, [{ type: "text", text: "ALLOWLIST_DONE" }]);
          }
        }
        stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
        stream.end(msg);
      });
      return stream;
    },
  });

  try {
    const run = await executor.run("Run constrained subtask", {
      sessionId: "sess_sub_allow",
      approvalMode: "yolo",
    });
    assert.equal(run.answer, "Allowlist completed.");
    assert.deepEqual([...subagentToolSnapshots[0]!].sort(), ["feishu_read_inbox", "read"]);
    assert.deepEqual(executedTools, ["feishu_read_inbox"]);
  } finally {
    await executor.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("3. allowedTools with tool_search loads deferred tools on demand, and modifiers/wildcards/forbidden-only yield zero tools", async () => {
  const root = mkdtempSync(join(tmpdir(), "looi-subagent-edge-"));
  const executedTools: string[] = [];
  const subagentToolSnapshots: string[][] = [];
  let mainStep = 0;
  let sub1Step = 0;

  const executor = createHarness({
    root,
    additionalTools: makeTestTools(executedTools),
    createStream: (tier) => (model, context: Context) => {
      const toolNames = getCurrentTools(context.messages).map((t) => t.name);
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        let msg: AssistantMessage;
        if (tier === "main") {
          mainStep++;
          if (mainStep === 1) {
            msg = makeAssistant(model, [{
              type: "toolCall", id: "tc_edge_1", name: "delegate_subtask",
              arguments: { objective: "Search and read inbox", allowedTools: ["read", "tool_search"] },
            }], "toolUse");
          } else if (mainStep === 2) {
            msg = makeAssistant(model, [{
              type: "toolCall", id: "tc_edge_2", name: "delegate_subtask",
              arguments: { objective: "Attempt invalid/forbidden", allowedTools: ["delegate_subtask", "ask_user_question", "powershell", "+bash", "*"] },
            }], "toolUse");
          } else {
            msg = makeAssistant(model, [{ type: "text", text: "Edge cases verified." }]);
          }
        } else {
          subagentToolSnapshots.push(toolNames);
          if (mainStep === 1) {
            sub1Step++;
            if (sub1Step === 1) {
              msg = makeAssistant(model, [{ type: "toolCall", id: "tc_e_s", name: "tool_search", arguments: { query: "feishu_read_inbox" } }], "toolUse");
            } else if (sub1Step === 2) {
              msg = makeAssistant(model, [{ type: "toolCall", id: "tc_e_f", name: "feishu_read_inbox", arguments: {} }], "toolUse");
            } else {
              msg = makeAssistant(model, [{ type: "text", text: "Searched ok." }]);
            }
          } else {
            msg = makeAssistant(model, [{ type: "text", text: "Subagent ok." }]);
          }
        }
        stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
        stream.end(msg);
      });
      return stream;
    },
  });

  try {
    const run = await executor.run("Verify allowlist edge cases", {
      sessionId: "sess_sub_edge",
      approvalMode: "yolo",
    });
    assert.equal(run.answer, "Edge cases verified.");
    assert.deepEqual([...subagentToolSnapshots[0]!].sort(), ["read", "tool_search"]);
    assert.ok(subagentToolSnapshots[1]!.includes("feishu_read_inbox"));
    assert.deepEqual(executedTools, ["feishu_read_inbox"]);
    assert.deepEqual(subagentToolSnapshots[subagentToolSnapshots.length - 1], []);
  } finally {
    await executor.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("4. Subagent enforces parent beforeToolCall deny and host approval policy without bypass", async () => {
  const root = mkdtempSync(join(tmpdir(), "looi-subagent-guard-"));
  const executedTools: string[] = [];
  const approvalPrompts: string[] = [];
  let mainTurn = 0;
  let subTurn = 0;

  const executor = createHarness({
    root,
    additionalTools: makeTestTools(executedTools),
    approvalRequiredTools: ["control_home_device"],
    beforeToolCall: async ({ toolName }) => {
      if (toolName === "github_pr_status") {
        return {
          decision: "deny",
          stage: "plugin.policy",
          code: "ERR_SUBAGENT_BLOCKED",
          reason: "Blocked by parent policy",
        };
      }
      return undefined;
    },
    createStream: (tier) => (model, context: Context) => {
      const promptText = JSON.stringify(context.messages);
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        let msg: AssistantMessage;
        if (tier === "main") {
          mainTurn++;
          if (mainTurn === 1) {
            msg = makeAssistant(model, [{
              type: "toolCall", id: "tc_main_guard", name: "delegate_subtask",
              arguments: { objective: "Attempt blocked tools", allowedTools: ["github_pr_status", "control_home_device"] },
            }], "toolUse");
          } else if (mainTurn === 2) {
            // Reusing the same callId as the denied subagent call must not misattribute failure onto parent
            msg = makeAssistant(model, [{ type: "toolCall", id: "tc_shared_id", name: "sessions", arguments: { action: "list" } }], "toolUse");
          } else {
            msg = makeAssistant(model, [{ type: "text", text: "Guard verified." }]);
          }
        } else {
          subTurn++;
          if (subTurn === 1) {
            msg = makeAssistant(
              model,
              [{ type: "toolCall", id: "tc_shared_id", name: "github_pr_status", arguments: {} }],
              "toolUse",
            );
          } else if (subTurn === 2) {
            msg = makeAssistant(
              model,
              [
                {
                  type: "toolCall",
                  id: "tc_sub_home",
                  name: "control_home_device",
                  arguments: { device: "lamp" },
                },
              ],
              "toolUse",
            );
          } else {
            const sawDeny = promptText.includes("ERR_SUBAGENT_BLOCKED");
            const sawReject = promptText.includes("User rejected approval request");
            msg = makeAssistant(model, [{ type: "text", text: `GUARD_VERIFIED:${sawDeny && sawReject}` }]);
          }
        }
        stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
        stream.end(msg);
      });
      return stream;
    },
  });

  try {
    const run = await executor.run("Test subagent safety guardrails", {
      sessionId: "sess_sub_guard",
      approvalMode: "ask",
      onStep: (event) => {
        if (event.interaction?.kind === "approval") {
          approvalPrompts.push(String(event.interaction.details?.toolName ?? ""));
          executor.respond(event.taskId, event.interaction.id, { outcome: "rejected" });
        }
      },
    });
    assert.equal(run.answer, "Guard verified.");
    assert.deepEqual(executedTools, []);
    assert.deepEqual(approvalPrompts, ["control_home_device"]);
    assert.equal(executor.getTask(run.taskId)?.toolFailures?.length ?? 0, 0);
  } finally {
    await executor.close();
    rmSync(root, { recursive: true, force: true });
  }
});
