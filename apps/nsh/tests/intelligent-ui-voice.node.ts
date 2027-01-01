import assert from "node:assert/strict";
import test from "node:test";
import { IUI_GOAL_MAX_CHARS } from "../runtime/intelligent-ui/protocol.js";
import { VoiceContextLedger } from "../runtime/voice/context-brief.js";
import { formatVoiceChoiceNote } from "../runtime/intelligent-ui/controller.js";
import {
  createVoiceIntelligentUiTools,
  matchDeterministicPanelCommand,
  normalizeVoicePresentArgs,
  type IntelligentUiVoiceToolPort,
} from "../runtime/voice/tools/intelligent-ui.js";
import { createVoiceToolDefinitions } from "../runtime/voice/tools/definitions.js";
import { NativeRealtimeTransport } from "../runtime/voice/sdk-transport.js";
import { createVoiceProtocol } from "../runtime/voice/protocol.js";
import {
  createDoubaoDuplexV3Protocol,
  createMossLiveProtocol,
  createOpenAiRealtimeProtocol,
} from "@super-looi/runtime/voice";
import {
  formatVoiceChoiceSpokenText,
  PresentationController,
} from "../runtime/intelligent-ui/controller.js";
import { runCascadedLlmTurn } from "../runtime/voice/cascaded/llm-turn.js";

test("VoiceContextLedger deduplicates [UI choice <sid>] entries cleanly and records once", () => {
  const ledger = new VoiceContextLedger();
  const note1 = formatVoiceChoiceNote("iui_abc", { people: 2, tip: 10 });
  const note2 = formatVoiceChoiceNote("iui_abc", { people: 4, tip: 15 });
  const noteOther = formatVoiceChoiceNote("iui_def", { mode: "fast" });

  ledger.record(note1);
  assert.equal(ledger.size(), 1);
  ledger.record(note2);
  assert.equal(ledger.size(), 1);
  assert.match(ledger.render(), /people=4, tip=15/);
  assert.doesNotMatch(ledger.render(), /people=2/);
  ledger.record(noteOther);
  assert.equal(ledger.size(), 2);
});

test("matchDeterministicPanelCommand matches explicit close/open phrases only", () => {
  assert.deepEqual(matchDeterministicPanelCommand("收起面板"), { kind: "close" });
  assert.deepEqual(matchDeterministicPanelCommand("回到脸屏。"), { kind: "close" });
  assert.deepEqual(matchDeterministicPanelCommand("close panel"), { kind: "close" });
  assert.deepEqual(matchDeterministicPanelCommand("打开交互面板：AA分账"), {
    kind: "open",
    goal: "AA分账",
  });
  assert.deepEqual(matchDeterministicPanelCommand("show an interactive panel for tip calculator"), {
    kind: "open",
    goal: "tip calculator",
  });
  // Ambiguous or non-command utterances must NOT trigger panel actions
  assert.equal(matchDeterministicPanelCommand("今天天气怎么样"), null);
  assert.equal(matchDeterministicPanelCommand("帮我把灯关掉"), null);
});

test("voice intelligent-ui tools go through guardVoiceTool and enforce per-turn mutex", async () => {
  let presentCalls = 0;
  const claimed = new Set<string>();
  const port: IntelligentUiVoiceToolPort = {
    isFaceActive: () => true,
    present: async (_origin, _callId, _input) => {
      presentCalls += 1;
      return { status: "preparing", sid: "iui_v1", presentationSeq: 1 };
    },
    dismiss: () => ({ ok: true, dismissed: true }),
    cancelByConnection: () => {},
  };

  // Deny via guardVoiceTool blocks execution completely
  const deniedDefs = createVoiceToolDefinitions({
    intelligentUi: {
      port,
      conversationId: "conv_1",
      connectionId: "conn_1",
      locale: () => "zh-CN",
      turnId: () => "turn_1",
    },
    evaluateToolCall: async () => ({
      decision: "deny",
      code: "E_PLUGIN_DENY",
      reason: "blocked by policy",
    }),
  });
  const deniedPresent = deniedDefs.find((d) => d.schema.name === "present_intelligent_ui")!;
  await assert.rejects(() => deniedPresent.execute({ goal: "Test", facts: "x=1" }, "c1"), /blocked by policy/);
  assert.equal(presentCalls, 0);

  // Per-turn mutex stops duplicate tool + deterministic command on the same connectionId:turnId
  const rawTools = createVoiceIntelligentUiTools({
    port,
    conversationId: "conv_1",
    connectionId: "conn_1",
    locale: () => "zh-CN",
    turnId: () => "turn_1",
    claimTurn: (key) => {
      if (claimed.has(key)) return false;
      claimed.add(key);
      return true;
    },
  });
  const presentTool = rawTools.find((t) => t.schema.name === "present_intelligent_ui")!;
  const dismissTool = rawTools.find((t) => t.schema.name === "dismiss_intelligent_ui")!;
  const r1 = await presentTool.execute({ goal: "Bill split", facts: "total=100" }, "c1");
  const r2 = await presentTool.execute({ goal: "Bill split", facts: "total=100" }, "c2");
  // Same-turn duplicate present replays the cached first receipt without launching a second panel.
  assert.equal((r1 as any).status, "preparing");
  assert.equal((r2 as any).status, "preparing");
  assert.equal((r2 as any).sid, (r1 as any).sid);
  assert.equal(presentCalls, 1);

  await dismissTool.execute({ reason: "voice_command" }, "c3");
  const r3 = await presentTool.execute({ goal: "Bill split again", facts: "total=100" }, "c4");
  assert.equal((r3 as any).status, "failed");
  assert.equal((r3 as any).error?.code, "E_TURN_DISMISSED");
  assert.equal(presentCalls, 1);
});

test("NativeRealtimeTransport deduplicates MOSS arguments.done + response.done.output for same callId and clears on shutdown", async () => {
  const protocol = createVoiceProtocol({ providerId: "moss", model: "moss-voice-v1" });
  const emittedCalls: string[] = [];
  const transport = new NativeRealtimeTransport({
    protocol,
    voiceId: "default",
    purpose: "conversation",
    sessionId: "sess_moss",
    fromWakeWord: false,
    connect: async () => {
      throw new Error("unused");
    },
    stage: () => {},
    onEvent: async () => true,
    onInterrupt: () => {},
    onMute: () => {},
  });
  transport.on("function_call", (call) => {
    emittedCalls.push(call.callId);
  });

  const pub = (transport as any).publishEvent.bind(transport);
  pub({
    kind: "tool_calls",
    responseId: "resp_1",
    calls: [{ callId: "call_dup_1", name: "present_intelligent_ui", argumentsJson: '{"goal":"hi","facts":"1"}' }],
  });
  pub({
    kind: "tool_calls",
    responseId: "resp_1",
    calls: [{ callId: "call_dup_1", name: "present_intelligent_ui", argumentsJson: '{"goal":"hi","facts":"1"}' }],
  });

  assert.deepEqual(emittedCalls, ["call_dup_1"]);
  assert.equal(transport.hasPendingContinuation, true);
  transport.shutdown("immediate");
  assert.equal(transport.hasPendingContinuation, false);
});

test("P0: disallowTools blocks forged write tools in voice tool wrapper and cascaded LLM notice turn", async () => {
  let bodyCalls = 0;
  const defs = createVoiceToolDefinitions({
    controlBody: async () => {
      bodyCalls += 1;
      return { ok: true };
    },
    isToolCallBlocked: () => ({
      code: "ERR_TOOL_DISALLOWED_IN_NOTICE",
      reason: "Tools are disabled during panel choice acknowledgement turns",
    }),
  });
  const bodyTool = defs.find((d) => d.schema.name === "control_looi_body")!;
  await assert.rejects(
    () => bodyTool.execute({ action: "nod" }, "forged_call_1"),
    /disabled during panel choice acknowledgement/,
  );
  assert.equal(bodyCalls, 0);

  const store = new Map<string, string>();
  const vault = {
    get: (k: string) => store.get(k) ?? null,
    set: (k: string, v: string) => {
      store.set(k, v);
    },
    delete: (k: string) => {
      store.delete(k);
    },
  } as any;
  let executed = 0;
  const res = await runCascadedLlmTurn({
    userText: "[Proactive Notification] ack",
    language: "zh-CN",
    llmOverride: { providerId: "mock", modelId: "m1" },
    vault,
    tools: [
      {
        schema: {
          type: "function",
          name: "control_looi_body",
          description: "body",
          parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
        },
        execute: async () => {
          executed += 1;
          return { ok: true };
        },
        formatError: (e) => String(e),
      },
    ],
    disallowTools: true,
    signal: new AbortController().signal,
    onTextDelta: () => {},
    modelsRegistry: {
      getModel: () => ({ id: "m1", provider: "mock", api: "openai-completions", maxTokens: 1024 }),
      getAuth: async () => ({ type: "apiKey", apiKey: "k" }),
      streamSimple: () => ({
        async *[Symbol.asyncIterator]() {
          yield {
            type: "done",
            message: {
              role: "assistant",
              content: [{ type: "toolCall", id: "tc_1", name: "control_looi_body", arguments: {} }],
              stopReason: "toolUse",
              usage: {
                input: 1,
                output: 1,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 2,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              timestamp: Date.now(),
            },
          };
        },
      }),
    } as any,
  });
  assert.equal(executed, 0);
  assert.equal(res.toolCallsExecuted, 0);
});

test("P1-1: OpenAI, Doubao, and MOSS encoders emit session.update and never read internal [UI choice ...] tags", () => {
  const spoken = formatVoiceChoiceSpokenText("zh-CN");
  const contextNote = formatVoiceChoiceNote("iui_secret_1", { people: 4, tip: 15 });
  assert.doesNotMatch(spoken, /\[UI choice|iui_secret_1|people=/);

  const openaiFrames = createOpenAiRealtimeProtocol({ instructions: "base" }).encodeProactiveSpeech({
    spokenText: spoken,
    instructions: `base\n\n${contextNote}`,
    verbatim: false,
  });
  assert.equal(openaiFrames.some((f) => f.type === "session.update"), true);

  const doubaoFrames = createDoubaoDuplexV3Protocol({ instructions: "base" }).encodeProactiveSpeech({
    spokenText: spoken,
    instructions: `base\n\n${contextNote}`,
    verbatim: false,
  });
  assert.equal(doubaoFrames.some((f) => f.type === "session.update"), true);
  const doubaoSpeech = doubaoFrames.find((f) => f.type === "speech_text_buffer.commit") as { text?: string };
  assert.equal(doubaoSpeech?.text, spoken);
  assert.doesNotMatch(String(doubaoSpeech?.text ?? ""), /\[UI choice|iui_secret_1|people=/);

  const mossFrames = createMossLiveProtocol({ instructions: "base" }).encodeProactiveSpeech({
    spokenText: spoken,
    instructions: `base\n\n${contextNote}`,
    verbatim: false,
  });
  assert.equal(mossFrames.some((f) => f.action === "session.update"), true);
});

test("P1-3: same-turn dismiss blocks present resurrection and stale ingressSeq is hard-rejected", async () => {
  let presentCalls = 0;
  const controller = new PresentationController({
    getUiSessionId: () => "uis_1",
    getActiveSpace: () => "face",
    getLifecycle: () => "active",
    getLocale: () => "zh-CN",
    isPluginStageActive: () => false,
    canResolveModel: () => true,
    streamRunner: async () => ({
      providerId: "mock",
      model: "m1",
      events: (async function* () {
        presentCalls += 1;
        yield {
          type: "done",
          message: {
            content: [{ type: "text", text: 'export default () => <Panel title="T"><Text>Hi</Text></Panel>;' }],
            stopReason: "stop",
          },
        };
      })(),
    }),
    emitAvailable: () => {},
    assertUserAction: () => {},
  });
  controller.attachSurface({ uiSessionId: "uis_1", surfaceId: "surf_1" });

  const originNew = { kind: "voice" as const, conversationId: "c1", connectionId: "conn_1", turnId: "u_2", providerId: "openai", ingressSeq: 2 };
  const originOld = { kind: "voice" as const, conversationId: "c1", connectionId: "conn_1", turnId: "u_1", providerId: "openai", ingressSeq: 1 };

  const rNew = await controller.present(originNew, "call_new", { goal: "New panel", facts: "a=1" });
  assert.equal(rNew.status, "preparing");
  const rStale = await controller.present(originOld, "call_old", { goal: "Stale panel", facts: "a=1" });
  assert.equal(rStale.status, "failed");
  if (rStale.status === "failed") assert.equal(rStale.error.code, "E_STALE_TURN");

  const origin3 = { kind: "voice" as const, conversationId: "c1", connectionId: "conn_1", turnId: "u_3", providerId: "openai", ingressSeq: 3 };
  controller.dismissForOrigin(origin3, "voice_command");
  const rAfterDismiss = await controller.present(origin3, "call_3", { goal: "Resurrect", facts: "" });
  assert.equal(rAfterDismiss.status, "failed");
  if (rAfterDismiss.status === "failed") assert.equal(rAfterDismiss.error.code, "E_TURN_DISMISSED");

  assert.ok(presentCalls <= 1);
  controller.closeAll("done");
});

test("Step 0 P0 & P1-3: secondary response r2 cannot bypass blocked continuation and late u1 dismiss cannot close u2 panel", async () => {
  // P0: transport suppresses response.create continuation once blocked for r1
  const sentFrames: unknown[] = [];
  const protocol = createVoiceProtocol({ providerId: "openai", model: "gpt-4o-realtime-preview" });
  const transport = new NativeRealtimeTransport({
    protocol,
    voiceId: "alloy",
    purpose: "conversation",
    sessionId: "sess_r2",
    fromWakeWord: false,
    connect: async () => {
      throw new Error("unused");
    },
    stage: () => {},
    onEvent: async () => true,
    onInterrupt: () => {},
    onMute: () => {},
  });
  (transport as any).socket = {
    write: async (frame: unknown) => {
      sentFrames.push(frame);
    },
    close: () => {},
    recordToolOutput: () => undefined,
    takeContinuationContext: () => undefined,
    setResponseTraceContext: () => undefined,
  };
  transport.blockContinuationForResponse("resp_r1");
  transport.sendFunctionCallOutput(
    { callId: "c_r1", responseId: "resp_r1", name: "control_looi_body" } as any,
    JSON.stringify({ error: { code: "ERR_TOOL_DISALLOWED_IN_NOTICE" } }),
    true,
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(
    sentFrames.some((f) => typeof f === "object" && f !== null && (f as { type?: string }).type === "response.create"),
    false,
  );
  transport.shutdown("immediate");

  // P1-3: late u1 dismiss after u2 present must NOT close u2 panel, and empty dismiss advances watermark
  const controller = new PresentationController({
    getUiSessionId: () => "uis_1",
    getActiveSpace: () => "face",
    getLifecycle: () => "active",
    getLocale: () => "zh-CN",
    isPluginStageActive: () => false,
    canResolveModel: () => true,
    streamRunner: async () => ({
      providerId: "moss",
      model: "m1",
      events: (async function* () {
        yield {
          type: "done",
          message: {
            content: [{ type: "text", text: 'export default () => <Panel title="T"><Text>Hi</Text></Panel>;' }],
            stopReason: "stop",
          },
        };
      })(),
    }),
    emitAvailable: () => {},
    assertUserAction: () => {},
  });
  controller.attachSurface({ uiSessionId: "uis_1", surfaceId: "surf_1" });

  const u2 = { kind: "voice" as const, conversationId: "c1", connectionId: "conn_m", turnId: "u_2", providerId: "moss", ingressSeq: 2 };
  const u1 = { kind: "voice" as const, conversationId: "c1", connectionId: "conn_m", turnId: "u_1", providerId: "moss", ingressSeq: 1 };
  const r2 = await controller.present(u2, "call_u2", { goal: "U2 panel", facts: "a=1" });
  assert.equal(r2.status, "preparing");
  const lateDismiss = controller.dismissForOrigin(u1, "late_dismiss");
  assert.equal(lateDismiss.dismissed, false);
  assert.equal(controller.getActiveInfo()?.origin.turnId, "u_2");

  // Empty dismiss at ingressSeq=5 advances watermark so stale u4 present is rejected
  const u5 = { kind: "voice" as const, conversationId: "c1", connectionId: "conn_empty", turnId: "u_5", providerId: "moss", ingressSeq: 5 };
  const u4 = { kind: "voice" as const, conversationId: "c1", connectionId: "conn_empty", turnId: "u_4", providerId: "moss", ingressSeq: 4 };
  controller.dismissForOrigin(u5, "empty_close");
  const staleU4 = await controller.present(u4, "call_u4", { goal: "Stale U4", facts: "" });
  assert.equal(staleU4.status, "failed");
  if (staleU4.status === "failed") assert.equal(staleU4.error.code, "E_STALE_TURN");
  controller.closeAll("done");
});

test("voice present_intelligent_ui normalizes structured facts, extra fields, overlong goal, and merges turnFacts without loss", async () => {
  const normalized = normalizeVoicePresentArgs(
    {
      goal: "展示明天多城市天气数据并让我选择出差目的地",
      facts: ["北京: 12度 | 降雨概率10%", "上海: 18度 | 降雨概率75%"],
      items: [{ city: "深圳", temp: "26度", rain: "20%" }],
    },
    "北京: 12度 | 降雨概率10%\n备注: 优先晴天",
  );
  assert.equal(normalized.goal, "展示明天多城市天气数据并让我选择出差目的地");
  assert.match(normalized.facts, /北京: 12度/);
  assert.match(normalized.facts, /上海: 18度/);
  assert.match(normalized.facts, /深圳/);
  assert.match(normalized.facts, /优先晴天/);
  // Deduplicates repeated fact line from fallback.
  assert.equal(normalized.facts.split("\n").filter((l) => l.includes("北京: 12度")).length, 1);

  // Overlong goal (>IUI_GOAL_MAX_CHARS) is preserved inside facts before truncating goal.
  const longGoal = `${"请展示全屋智能设备多维度控制面板并同步各房间状态参数".repeat(12)} 23:00-07:00`;
  const fromLongGoal = normalizeVoicePresentArgs({ goal: longGoal, facts: "客厅台灯: 60%\\n空调: 25度" });
  assert.ok(Array.from(longGoal).length > IUI_GOAL_MAX_CHARS);
  assert.equal(Array.from(fromLongGoal.goal).length, IUI_GOAL_MAX_CHARS);
  assert.match(fromLongGoal.facts, /23:00-07:00/);
  assert.match(fromLongGoal.facts, /客厅台灯: 60%\n空调: 25度/);

  // Tool execute forwards normalized { goal, facts } with zero extra keys to port.present.
  let forwarded: unknown;
  const tools = createVoiceIntelligentUiTools({
    port: {
      isFaceActive: () => true,
      present: async (_origin, _callId, input) => {
        forwarded = input;
        return { status: "preparing", sid: "iui_vf", presentationSeq: 1 };
      },
      dismiss: () => ({ ok: true, dismissed: true }),
      cancelByConnection: () => {},
    },
    conversationId: "conv_f",
    connectionId: "conn_f",
    locale: () => "zh-CN",
    turnId: () => "turn_f",
    turnFacts: () => "16:30 Q3预算复核 | 线上飞书会议",
  });
  const presentTool = tools.find((t) => t.schema.name === "present_intelligent_ui")!;
  const receipt = await presentTool.execute(
    { goal: "明日日程", facts: ["10:00 产品评审会"], extraNote: "14:00 硬件打样对齐" },
    "call_vf",
  );
  assert.equal((receipt as { status?: string }).status, "preparing");
  assert.deepEqual(Object.keys(forwarded as Record<string, unknown>).sort(), ["facts", "goal"]);
  assert.match((forwarded as { facts: string }).facts, /10:00 产品评审会/);
  assert.match((forwarded as { facts: string }).facts, /14:00 硬件打样对齐/);
  assert.match((forwarded as { facts: string }).facts, /16:30 Q3预算复核/);
});

test("normalizeVoicePresentArgs preserves case-sensitive URLs/IDs and guards against deep nesting, huge arrays, and circular refs", () => {
  // Case-sensitive URLs and IDs must not be collapsed by deduplication, while whitespace-only duplicates are merged.
  const caseRes = normalizeVoicePresentArgs({
    goal: "扫码授权与编号核对",
    facts: [
      "https://open.example.com/Auth/TokenA",
      "https://open.example.com/auth/tokena",
      "工单编号: AbC-1024",
      "工单编号: abc-1024",
      "工单编号:   AbC-1024",
    ],
  });
  const lines = caseRes.facts.split("\n");
  assert.equal(lines.includes("https://open.example.com/Auth/TokenA"), true);
  assert.equal(lines.includes("https://open.example.com/auth/tokena"), true);
  assert.equal(lines.includes("工单编号: AbC-1024"), true);
  assert.equal(lines.includes("工单编号: abc-1024"), true);
  assert.equal(lines.length, 4);

  // Circular reference + deeply nested object + huge array must never throw RangeError/TypeError.
  const circular: Record<string, unknown> = { label: "ok" };
  circular.self = circular;
  let deep: Record<string, unknown> = { leaf: "deep-value" };
  for (let i = 0; i < 40; i += 1) {
    deep = { next: deep };
  }
  const huge = Array.from({ length: 5000 }, (_, i) => `item-${i}`);
  const safeRes = normalizeVoicePresentArgs({
    goal: "防崩测试",
    facts: circular,
    details: deep,
    items: huge,
  });
  assert.equal(safeRes.goal, "防崩测试");
  assert.match(safeRes.facts, /label: ok/);
  assert.ok(safeRes.facts.split("\n").length <= 64);
});
