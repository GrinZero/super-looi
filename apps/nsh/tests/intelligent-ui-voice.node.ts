import assert from "node:assert/strict";
import test from "node:test";
import { VoiceContextLedger } from "../runtime/voice/context-brief.js";
import { formatVoiceChoiceNote } from "../runtime/intelligent-ui/controller.js";
import {
  createVoiceIntelligentUiTools,
  matchDeterministicPanelCommand,
  type IntelligentUiVoiceToolPort,
} from "../runtime/voice/tools/intelligent-ui.js";
import { createVoiceToolDefinitions } from "../runtime/voice/tools/definitions.js";
import { NativeRealtimeTransport } from "../runtime/voice/sdk-transport.js";
import { createVoiceProtocol } from "../runtime/voice/protocol.js";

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
  const r1 = await presentTool.execute({ goal: "Bill split", facts: "total=100" }, "c1");
  const r2 = await presentTool.execute({ goal: "Bill split", facts: "total=100" }, "c2");
  assert.equal((r1 as any).status, "preparing");
  assert.equal((r2 as any).status, "failed");
  assert.equal((r2 as any).error?.code, "E_DUPLICATE_TURN_COMMAND");
  assert.equal(presentCalls, 1);
});

test("NativeRealtimeTransport deduplicates MOSS arguments.done + response.done.output for same callId", async () => {
  const protocol = createVoiceProtocol("moss", "moss-voice-v1");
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

  // Trigger internal publishEvent path via duplicate MOSS events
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
  assert.equal(transport.hasPendingContinuation, false);
});
