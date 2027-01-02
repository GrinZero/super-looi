import assert from "node:assert/strict";
import { test } from "node:test";
import { VoiceRuntime, type VoiceAudioPort, type VoiceSocket } from "../runtime/voice.js";
import type { VoiceConversationMessage, VoiceConversationSnapshot } from "../runtime/voice/types.js";
import { createRemoteRuntimeBridge } from "../runtime/client/remote-runtime-adapter.js";
import type { RuntimeHydrationPayload } from "../runtime/rpc/protocol.js";
import {
  buildVoiceTranscriptEntries,
  clearCopyFeedback,
  formatVoiceTranscriptForCopy,
  INITIAL_COPY_FEEDBACK_STATE,
  isAllCopied,
  isTurnCopied,
  markCopyAllFeedback,
  markCopyTurnFeedback,
  nextTranscriptPinState,
  repinTranscriptState,
  RESPONSE_COPY_FEEDBACK_MS,
  shouldResetCopyFeedback,
  shouldShowBackToBottom,
  shouldShowVoiceStageSubtitles,
} from "../ui/voice-transcript-model.js";
import { bindLocale, t, type AppLocale } from "../i18n/index.js";

const settle = (ms = 25) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function createFakeAudio(): VoiceAudioPort {
  let state = "idle";
  let captureMode = "idle";
  let playback = 0;
  return {
    beginWake: () => 0,
    startWake: async () => {
      state = "running";
      captureMode = "kws";
      return true;
    },
    requestPermission: () => "granted",
    start: () => {
      state = "running";
      captureMode = "conversation";
    },
    setCaptureMode: (mode) => {
      if (state !== "running") state = "running";
      captureMode = mode;
    },
    playReadyCue: () => {},
    stop: () => {
      state = "idle";
      captureMode = "idle";
    },
    enqueue: (pcm) => {
      playback += pcm.length;
    },
    clearPlayback: () => {
      playback = 0;
    },
    setMuted: () => {},
    drainCapture: () => [],
    status: () => ({
      state,
      permission: "granted",
      error: "",
      queuedPlaybackMs: playback > 0 ? 10 : 0,
      captureMode,
      wakeWord: "",
      kwsReady: true,
    }),
  };
}

function createFakeSocketQueue() {
  const incoming: string[] = [];
  let reader: ((value: string | null) => void) | undefined;
  let closed = false;
  const socket: VoiceSocket = {
    read: () =>
      incoming.length
        ? Promise.resolve(incoming.shift()!)
        : closed
          ? Promise.resolve(null)
          : new Promise((resolve) => {
              reader = resolve;
            }),
    write: async () => {},
    close: async () => {
      closed = true;
      reader?.(null);
      reader = undefined;
    },
  };
  const push = (payload: Record<string, unknown>) => {
    const raw = JSON.stringify(payload);
    if (reader) {
      const next = reader;
      reader = undefined;
      next(raw);
    } else {
      incoming.push(raw);
    }
  };
  return { socket, push };
}

function minimalHydration(
  voiceConversation?: VoiceConversationSnapshot,
): RuntimeHydrationPayload {
  return {
    uiSessionId: "ui_voice_test",
    watchesDevelopmentPackages: false,
    installedPluginUis: [],
    plugins: [],
    activeStage: null,
    resumableStage: null,
    llmCatalog: {},
    decision: { mode: "auto" },
    memoryDream: {},
    activeTasks: [],
    taskPage: { items: [], total: 0, offset: 0, limit: 20 },
    workItems: [],
    schedule: {
      rules: [],
      runs: [],
      settings: { quietHours: [] },
      permissionStatus: {
        notification: "granted",
        exactAlarmAllowed: true,
        exactAlarmDegraded: false,
      },
    },
    scheduleExactAlarm: null,
    pendingInteractions: [],
    homeConfiguration: {},
    homeConnection: null,
    homeDashboard: null,
    bodyConfiguration: {},
    bodyStatus: { connected: false },
    voiceState: {
      phase: "idle",
      muted: false,
      wakeEnabled: true,
      transcript: "",
      error: "",
    },
    voiceConversation,
    voiceConfig: {},
    cascadedConfig: {},
    cascadedModels: {},
    appUpdate: { status: "idle" },
    videoLogin: {},
    videoAuth: { authorized: false },
    systemPermissions: {
      calendar: "undetermined",
      notification: "granted",
      camera: "undetermined",
    },
    toolInventory: {
      voice: [],
      foreground: [],
      background: [],
    },
  };
}

test("VoiceRuntime exposes read-only conversationSnapshot, retains turns across reconnect in same window, and clears subtitles on standby & preview end", async () => {
  const slots = new Map<string, string>();
  const vault = {
    get: (key: string) => slots.get(key) ?? "",
    set: (key: string, value: string) => {
      slots.set(key, value);
    },
    remove: (key: string) => {
      slots.delete(key);
    },
  };
  const audio = createFakeAudio();
  let currentConvId = "conv_window_1";
  const updates: Array<{ id: string; messages: VoiceConversationMessage[] }> = [];
  let activeQueue = createFakeSocketQueue();

  const runtime = new VoiceRuntime({
    vault,
    audio,
    conversationId: () => currentConvId,
    connect: async () => {
      activeQueue = createFakeSocketQueue();
      return activeQueue.socket;
    },
    onState: () => {},
    onConversationUpdated: (id, messages) => {
      updates.push({
        id,
        messages: messages.map((m) => ({ role: m.role, content: m.content })),
      });
    },
  });

  try {
    runtime.configure("sk-test-voice-key");
    assert.deepEqual(runtime.conversationSnapshot(), {
      conversationId: "",
      messages: [],
    });

    await runtime.start();
    activeQueue.push({ type: "session.created" });
    await settle();

    // Turn 1: user + long multi-line assistant reply
    activeQueue.push({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "u1",
      text: "帮我总结一下今天的主要安排",
    });
    activeQueue.push({
      type: "response.output_text.delta",
      delta: "今天上午十点有架构评审，下午两点有语音模块联调，",
    });
    activeQueue.push({
      type: "response.output_text.done",
      text: "今天上午十点有架构评审，下午两点有语音模块联调，晚上七点记得给植物浇水并复盘今天的测试结果。",
    });
    await settle();

    const snap1 = runtime.conversationSnapshot();
    assert.equal(snap1.conversationId, "conv_window_1");
    assert.equal(snap1.messages.length, 2);
    assert.equal(snap1.messages[0]?.role, "user");
    assert.equal(snap1.messages[0]?.content, "帮我总结一下今天的主要安排");
    assert.equal(snap1.messages[1]?.role, "assistant");
    assert.match(snap1.messages[1]?.content ?? "", /架构评审.*植物浇水/);

    // Snapshot must be a defensive read-only copy
    (snap1.messages as VoiceConversationMessage[]).push({
      role: "user",
      content: "mutated",
    });
    assert.equal(runtime.conversationSnapshot().messages.length, 2);

    // End active session and return to standby: live subtitles must clear, while retained conversation stays intact
    runtime.endSession();
    await settle();
    assert.equal(runtime.snapshot().phase, "standby");
    assert.equal(runtime.snapshot().transcript, "");
    assert.equal(runtime.snapshot().userTranscript, "");
    assert.equal(runtime.conversationSnapshot().messages.length, 2);

    // Reconnect within the same conversation window: open() clears live subtitles, preserves prior turns
    await runtime.start();
    assert.equal(runtime.snapshot().transcript, "");
    assert.equal(runtime.snapshot().userTranscript, "");
    assert.equal(runtime.conversationSnapshot().conversationId, "conv_window_1");
    assert.equal(runtime.conversationSnapshot().messages.length, 2);

    activeQueue.push({ type: "session.created" });
    await settle();

    // Turn 2 appends chronologically
    activeQueue.push({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "u2",
      text: "下午两点那个会议要带什么？",
    });
    activeQueue.push({
      type: "response.output_text.done",
      text: "带上最新的测试报告和性能数据即可。",
    });
    await settle();

    const snap2 = runtime.conversationSnapshot();
    assert.equal(snap2.messages.length, 4);
    assert.equal(snap2.messages[2]?.content, "下午两点那个会议要带什么？");
    assert.equal(snap2.messages[3]?.content, "带上最新的测试报告和性能数据即可。");

    // Preview voice then end preview: stale subtitles must not linger
    runtime.setWakeEnabled(false, { autoStandby: false });
    await runtime.preview({ sampleText: "你好，我是 LOOI。" });
    activeQueue.push({ type: "session.created" });
    await settle();
    activeQueue.push({ type: "response.output_audio.delta", delta: "AAAAAA==" });
    activeQueue.push({ type: "response.output_audio.done" });
    await settle();
    audio.clearPlayback();
    await settle(40);
    assert.equal(runtime.snapshot().phase, "idle");
    assert.equal(runtime.snapshot().transcript, "");
    assert.equal(runtime.snapshot().userTranscript, "");
    // Conversation turns are still preserved in memory
    assert.equal(runtime.conversationSnapshot().messages.length, 4);

    // Switching to a new conversation window resets turns and notifies onConversationUpdated
    currentConvId = "conv_window_2";
    await runtime.start();
    assert.equal(runtime.conversationSnapshot().conversationId, "conv_window_2");
    assert.deepEqual(runtime.conversationSnapshot().messages, []);
    const lastUpdate = updates[updates.length - 1];
    assert.equal(lastUpdate?.id, "conv_window_2");
    assert.deepEqual(lastUpdate?.messages, []);
  } finally {
    runtime.close();
  }
});

test("remote-runtime-adapter hydrates and streams voice.conversation updates", () => {
  const received: VoiceConversationSnapshot[] = [];
  const fakeClient = {
    call: async () => ({}),
    detach: () => {},
  } as any;

  const initialTurns: VoiceConversationSnapshot = {
    conversationId: "conv_hydrated",
    messages: [
      { role: "user", content: "第一轮问题" },
      { role: "assistant", content: "第一轮回答" },
    ],
  };

  const bridge = createRemoteRuntimeBridge(
    fakeClient,
    minimalHydration(initialTurns),
    {
      onVoiceConversation: (snapshot) => {
        received.push(snapshot);
      },
    },
  );

  // Initial hydration snapshot available immediately via voice.conversationSnapshot()
  assert.deepEqual(bridge.voice.conversationSnapshot(), initialTurns);

  // Delta event updates projection and invokes callback
  bridge.applyDelta({
    type: "voice.conversation",
    conversationId: "conv_hydrated",
    messages: [
      ...initialTurns.messages,
      { role: "user", content: "第二轮问题" },
      { role: "assistant", content: "第二轮较长的回答内容" },
    ],
  });
  assert.equal(bridge.voice.conversationSnapshot().messages.length, 4);
  assert.equal(received.length, 1);
  assert.equal(received[0]?.messages[3]?.content, "第二轮较长的回答内容");

  // Re-hydration (e.g., runtime.hydrate after reconnect/reload) restores current server snapshot
  const rehydratedTurns: VoiceConversationSnapshot = {
    conversationId: "conv_rehydrated",
    messages: [{ role: "user", content: "水合恢复的消息" }],
  };
  bridge.applyHydration(minimalHydration(rehydratedTurns));
  assert.deepEqual(bridge.voice.conversationSnapshot(), rehydratedTurns);
  assert.equal(received.length, 2);
  assert.equal(received[1]?.conversationId, "conv_rehydrated");
});

test("voice-transcript-model merges live partial turns without duplicates, formats clipboard text, and tracks auto-scroll pinning", () => {
  const committed: VoiceConversationMessage[] = [
    { role: "user", content: "你好" },
    { role: "assistant", content: "你好！请问有什么可以帮你的？" },
  ];

  // When voiceState still holds the just-committed turn, do not duplicate it
  const deduped = buildVoiceTranscriptEntries(committed, {
    phase: "listening",
    purpose: "conversation",
    userTranscript: "你好",
    transcript: "你好！请问有什么可以帮你的？",
  });
  assert.equal(deduped.length, 2);
  assert.equal(deduped[0]?.live, false);
  assert.equal(deduped[1]?.live, false);

  // New live partial user + assistant text appends at the bottom
  const streaming = buildVoiceTranscriptEntries(committed, {
    phase: "speaking",
    purpose: "conversation",
    userTranscript: "给我讲个很长的故事",
    transcript: "从前有一座山，山里有一座庙，庙里有个机器人正在流式输出很长的回复...",
  });
  assert.equal(streaming.length, 4);
  assert.deepEqual(
    streaming.map((e) => ({ role: e.role, live: e.live })),
    [
      { role: "user", live: false },
      { role: "assistant", live: false },
      { role: "user", live: true },
      { role: "assistant", live: true },
    ],
  );

  // In standby / preview, live partials are ignored while committed turns remain readable
  const standbyEntries = buildVoiceTranscriptEntries(committed, {
    phase: "standby",
    purpose: undefined,
    userTranscript: "残留用户字幕",
    transcript: "残留助手字幕",
  });
  assert.equal(standbyEntries.length, 2);

  // Copy formatting
  const formatted = formatVoiceTranscriptForCopy(streaming, {
    user: "你：",
    assistant: "LOOI：",
  });
  assert.equal(
    formatted,
    "你：你好\n\nLOOI：你好！请问有什么可以帮你的？\n\n你：给我讲个很长的故事\n\nLOOI：从前有一座山，山里有一座庙，庙里有个机器人正在流式输出很长的回复...",
  );

  // VoiceStagePane subtitle visibility
  assert.equal(
    shouldShowVoiceStageSubtitles({
      phase: "listening",
      purpose: "conversation",
      userTranscript: "测试",
      transcript: "",
    }),
    true,
  );
  assert.equal(
    shouldShowVoiceStageSubtitles({
      phase: "standby",
      purpose: undefined,
      userTranscript: "旧字幕",
      transcript: "旧回复",
    }),
    false,
  );
  assert.equal(
    shouldShowVoiceStageSubtitles({
      phase: "speaking",
      purpose: "preview",
      userTranscript: "",
      transcript: "你好，我是 LOOI。",
    }),
    false,
  );

  // Auto-scroll pin state: stays pinned on programmatic scroll down, unpins on scroll up, re-pins near bottom
  let pin = { pinnedToBottom: true, lastScrollY: 300 };
  pin = nextTranscriptPinState(pin, {
    offset: { y: 340 },
    size: { height: 300 },
    contentSize: { height: 700 },
  });
  assert.equal(pin.pinnedToBottom, true);

  // User scrolls up away from bottom
  pin = nextTranscriptPinState(pin, {
    offset: { y: 200 },
    size: { height: 300 },
    contentSize: { height: 700 },
  });
  assert.equal(pin.pinnedToBottom, false);

  // User scrolls back down near bottom (within 24pt)
  pin = nextTranscriptPinState(pin, {
    offset: { y: 385 },
    size: { height: 300 },
    contentSize: { height: 700 },
  });
  assert.equal(pin.pinnedToBottom, true);
});

test("voice-transcript-model decouples copy feedback lifecycle from streaming updates", () => {
  assert.equal(RESPONSE_COPY_FEEDBACK_MS, 2000);

  // Staying open in voice transcript mode while streaming updates arrive must NOT reset copy feedback
  assert.equal(
    shouldResetCopyFeedback(
      { open: true, showingTranscript: true },
      { open: true, showingTranscript: true },
    ),
    false,
  );
  // Staying open in single-reply mode must NOT reset copy feedback
  assert.equal(
    shouldResetCopyFeedback(
      { open: true, showingTranscript: false },
      { open: true, showingTranscript: false },
    ),
    false,
  );
  // Closing, opening, or switching display mode MUST reset copy feedback
  assert.equal(
    shouldResetCopyFeedback(
      { open: true, showingTranscript: true },
      { open: false, showingTranscript: true },
    ),
    true,
  );
  assert.equal(
    shouldResetCopyFeedback(
      { open: false, showingTranscript: true },
      { open: true, showingTranscript: true },
    ),
    true,
  );
  assert.equal(
    shouldResetCopyFeedback(
      { open: true, showingTranscript: true },
      { open: true, showingTranscript: false },
    ),
    true,
  );

  // Consecutive copy clicks switch active target and monotonically bump seq so timers restart
  let feedback = INITIAL_COPY_FEEDBACK_STATE;
  assert.equal(isAllCopied(feedback), false);
  assert.equal(isTurnCopied(feedback, "turn-0-user"), false);

  feedback = markCopyTurnFeedback(feedback, "turn-0-user");
  assert.equal(isTurnCopied(feedback, "turn-0-user"), true);
  assert.equal(isAllCopied(feedback), false);
  const seq1 = feedback.seq;

  // Clicking another turn switches active turn and bumps seq
  feedback = markCopyTurnFeedback(feedback, "turn-1-assistant");
  assert.equal(isTurnCopied(feedback, "turn-0-user"), false);
  assert.equal(isTurnCopied(feedback, "turn-1-assistant"), true);
  assert.ok(feedback.seq > seq1);
  const seq2 = feedback.seq;

  // Clicking copy-all clears turn highlight and bumps seq
  feedback = markCopyAllFeedback(feedback);
  assert.equal(isTurnCopied(feedback, "turn-1-assistant"), false);
  assert.equal(isAllCopied(feedback), true);
  assert.ok(feedback.seq > seq2);
  const seq3 = feedback.seq;

  // Clearing resets to none while preserving seq; clearing again is a no-op
  feedback = clearCopyFeedback(feedback);
  assert.equal(feedback.kind, "none");
  assert.equal(feedback.seq, seq3);
  assert.equal(clearCopyFeedback(feedback), feedback);
});

test("voice-transcript-model computes back-to-bottom visibility and keeps animated repin stable", () => {
  // Hidden when pinned, when content does not overflow, or outside transcript mode
  assert.equal(
    shouldShowBackToBottom({
      showingTranscript: true,
      contentHeight: 700,
      viewportHeight: 300,
      pinState: { pinnedToBottom: true, lastScrollY: 400 },
    }),
    false,
  );
  assert.equal(
    shouldShowBackToBottom({
      showingTranscript: true,
      contentHeight: 280,
      viewportHeight: 300,
      pinState: { pinnedToBottom: false, lastScrollY: 0 },
    }),
    false,
  );
  assert.equal(
    shouldShowBackToBottom({
      showingTranscript: false,
      contentHeight: 700,
      viewportHeight: 300,
      pinState: { pinnedToBottom: false, lastScrollY: 100 },
    }),
    false,
  );

  // Visible when in transcript mode, content overflows viewport, and user scrolled up
  let pin = nextTranscriptPinState(
    { pinnedToBottom: true, lastScrollY: 400 },
    { offset: { y: 120 }, size: { height: 300 }, contentSize: { height: 700 } },
  );
  assert.equal(pin.pinnedToBottom, false);
  assert.equal(
    shouldShowBackToBottom({
      showingTranscript: true,
      contentHeight: 700,
      viewportHeight: 300,
      pinState: pin,
    }),
    true,
  );

  // Clicking "Back to bottom" re-pins immediately and survives intermediate animated scroll frames
  pin = repinTranscriptState(pin, 400);
  assert.equal(pin.pinnedToBottom, true);
  assert.equal(
    shouldShowBackToBottom({
      showingTranscript: true,
      contentHeight: 700,
      viewportHeight: 300,
      pinState: pin,
    }),
    false,
  );

  // Intermediate downward animation frames toward y=400 must NOT re-unpin
  pin = nextTranscriptPinState(pin, {
    offset: { y: 220 },
    size: { height: 300 },
    contentSize: { height: 700 },
  });
  assert.equal(pin.pinnedToBottom, true);
  pin = nextTranscriptPinState(pin, {
    offset: { y: 390 },
    size: { height: 300 },
    contentSize: { height: 700 },
  });
  assert.equal(pin.pinnedToBottom, true);
});

test("voice transcript panel i18n keys provide localized back-to-bottom and turn copy labels", () => {
  let locale: AppLocale = "zh-CN";
  bindLocale(() => locale);
  try {
    locale = "zh-CN";
    assert.equal(t("voiceBackToBottom"), "回到底部");
    assert.equal(
      t("voiceCopyTurnLabel", { turn: "2", role: "LOOI" }),
      "复制第 2 轮 LOOI 的字幕",
    );
    assert.equal(
      t("voiceCopiedTurnLabel", { turn: "2", role: "LOOI" }),
      "已复制第 2 轮 LOOI 的字幕",
    );

    locale = "en-US";
    assert.equal(t("voiceBackToBottom"), "Back to bottom");
    assert.equal(
      t("voiceCopyTurnLabel", { turn: "2", role: "LOOI" }),
      "Copy turn 2 from LOOI",
    );
    assert.equal(
      t("voiceCopiedTurnLabel", { turn: "2", role: "LOOI" }),
      "Copied turn 2 from LOOI",
    );
  } finally {
    bindLocale(() => "zh-CN");
  }
});
