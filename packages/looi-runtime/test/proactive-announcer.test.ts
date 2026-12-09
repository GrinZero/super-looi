import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  ProactiveAnnouncer,
  type ProactiveDeliveryPort,
  type ProactiveEvent,
  type ProactiveHostState,
  type ProactiveJudgePort,
  type ProactiveSpeakRequest,
} from "../src/proactive/index.js";
import { SqliteRuntimeStore } from "../src/storage/sqlite.js";

function makeHarness(overrides?: {
  host?: Partial<ProactiveHostState>;
  judge?: ProactiveJudgePort;
  coalesceWindowMs?: number;
  dedupeCooldownMs?: number;
  globalMaxUnsolicited?: number;
  sourceMaxUnsolicited?: number;
}) {
  let nowMs = Date.parse("2026-12-09T10:00:00.000Z");
  const host: ProactiveHostState = {
    foregroundActive: true,
    isQuietHoursNow: false,
    exclusiveStagePluginId: null,
    voicePhase: "standby",
    language: "zh-CN",
    ...overrides?.host,
  };
  const spoken: ProactiveSpeakRequest[] = [];
  const visuals: Array<{ title: string; body: string; expressionHint?: string }> = [];
  const osNotifications: Array<{ id: string; title: string; body: string; silent: boolean }> = [];
  const contextNotes: string[] = [];

  const delivery: ProactiveDeliveryPort = {
    speak: async (req) => {
      spoken.push(req);
      return {
        completed: true,
        channel: req.followUpExpected ? "standby_realtime" : "standby_tts",
      };
    },
    recordContext: (note) => {
      contextNotes.push(note);
    },
    showVisual: (v) => {
      visuals.push(v);
    },
    postOsNotification: async (n) => {
      osNotifications.push(n);
    },
  };

  const db = new DatabaseSync(":memory:");
  const store = new SqliteRuntimeStore(db);

  const announcer = new ProactiveAnnouncer({
    getHostState: () => host,
    delivery,
    judge: overrides?.judge,
    auditStore: store.proactive,
    coalesceWindowMs: overrides?.coalesceWindowMs ?? 30,
    hardGateConfig: {
      dedupeCooldownMs: overrides?.dedupeCooldownMs ?? 60_000,
      globalMaxUnsolicited: overrides?.globalMaxUnsolicited ?? 6,
      sourceMaxUnsolicited: overrides?.sourceMaxUnsolicited ?? 3,
    },
    now: () => nowMs,
  });

  return {
    announcer,
    store,
    host,
    spoken,
    visuals,
    osNotifications,
    contextNotes,
    advanceMs: (ms: number) => {
      nowMs += ms;
    },
    cleanup: () => {
      announcer.close();
      store.close();
    },
  };
}

test("Layer 0 hard gates: explicit contract fast-tracks, background routes to OS, quiet hours & exclusive stage downgrade to visual", async () => {
  const h = makeHarness({
    judge: {
      completeSmallLlm: async () => {
        throw new Error("should not call LLM on explicit contract or hard-gated events");
      },
    },
  });

  try {
    // 1. User explicit reminder bypasses LLM and speaks immediately.
    const r1 = await h.announcer.submit({
      id: "ev_explicit_1",
      source: "schedule",
      category: "reminder",
      contract: "user_explicit",
      title: "喝水提醒",
      rawSummary: "到时间喝水啦",
    });
    assert.equal(r1.spoken, true);
    assert.equal(r1.channel, "standby_tts");
    assert.equal(h.spoken.length, 1);
    assert.equal(h.contextNotes.length, 0, "Spoken delivery owns contextNote write (no duplicate)");

    // Duplicate event id must not overwrite persisted spoken=1 audit record or pollute context.
    const r1Dup = await h.announcer.submit({
      id: "ev_explicit_1",
      source: "schedule",
      category: "reminder",
      contract: "user_explicit",
      title: "喝水提醒",
      rawSummary: "到时间喝水啦",
    });
    assert.equal(r1Dup.spoken, false);
    assert.equal(r1Dup.suppressedReason, "duplicate_event_id");
    assert.equal(h.contextNotes.length, 0);
    assert.equal(h.store.proactive.listRecent(10).find((x) => x.eventId === "ev_explicit_1")?.spoken, true);

    // 2. Exclusive stage (e.g. werewolf-judge) downgrades non-critical external push to visual_only.
    (h.host as { exclusiveStagePluginId: string | null }).exclusiveStagePluginId = "werewolf-judge";
    const r2 = await h.announcer.submit({
      id: "ev_stage_1",
      source: "plugin:feishu",
      category: "incoming_message",
      contract: "external_push",
      title: "飞书消息",
      rawSummary: "老板在群里发了文档",
    });
    assert.equal(r2.spoken, false);
    assert.equal(r2.action, "visual_only");
    assert.equal(r2.suppressedReason, "exclusive_stage_active");
    (h.host as { exclusiveStagePluginId: string | null }).exclusiveStagePluginId = null;

    // 3. Quiet hours downgrades normal reminder to visual_only, but allows critical override.
    (h.host as { isQuietHoursNow: boolean }).isQuietHoursNow = true;
    const r3 = await h.announcer.submit({
      id: "ev_quiet_1",
      source: "schedule",
      category: "reminder",
      contract: "user_explicit",
      title: "普通提醒",
      rawSummary: "整理桌面",
    });
    assert.equal(r3.spoken, false);
    assert.equal(r3.suppressedReason, "quiet_hours_suppressed");

    const r4 = await h.announcer.submit({
      id: "ev_crit_1",
      source: "plugin:feishu",
      category: "alert",
      contract: "external_push",
      urgencyHint: "critical",
      title: "线上报警",
      rawSummary: "支付服务错误率飙升",
      followUpExpected: true,
    });
    assert.equal(r4.spoken, true);
    assert.equal(r4.channel, "standby_realtime");
    assert.equal(h.spoken.at(-1)?.delivery, "interrupt");
    assert.equal(h.spoken.at(-1)?.followUpExpected, true);
    (h.host as { isQuietHoursNow: boolean }).isQuietHoursNow = false;

    // 4. App in background routes to OS notification, never foreground speech.
    (h.host as { foregroundActive: boolean }).foregroundActive = false;
    const r5 = await h.announcer.submit({
      id: "ev_bg_1",
      source: "schedule",
      category: "reminder",
      contract: "user_explicit",
      title: "开会提醒",
      rawSummary: "5 分钟后产品评审",
    });
    assert.equal(r5.spoken, false);
    assert.equal(r5.action, "os_notification");
    assert.equal(r5.channel, "os_notification");
    assert.equal(h.osNotifications.length, 1);

    // Audit records persisted to SQLite.
    const persisted = h.store.proactive.listRecent(10);
    assert.equal(persisted.length, 5);
  } finally {
    h.cleanup();
  }
});

test("Layer 1 salience judge: DecisionModel filters noise, SmallLLM synthesizes oral text with preferences & recent history", async () => {
  let decisionCalls = 0;
  let llmCalls = 0;
  let lastLlmPrompt = "";

  const h = makeHarness({
    host: { userPreferenceContext: "只关注老板消息和线上报警，忽略群内寒暄" },
    judge: {
      decide: async (req) => {
        decisionCalls++;
        const summary = String((req.state as { summary?: string }).summary ?? "");
        if (summary.includes("哈哈")) {
          return {
            model: "jev-test",
            answers: {
              action: { type: "choice", choice: "silent_record", confidence: 0.94 },
              followUpExpected: { type: "noul", noul: 0.05 },
            },
          };
        }
        return {
          model: "jev-test",
          answers: {
            action: { type: "choice", choice: "speak_now", confidence: 0.91 },
            followUpExpected: { type: "noul", noul: 0.85 },
          },
        };
      },
      completeSmallLlm: async (req) => {
        llmCalls++;
        lastLlmPrompt = `${req.systemPrompt}\n---\n${req.prompt}`;
        return {
          text: JSON.stringify({
            action: "speak_now",
            spokenText: "飞书上王总刚刚艾特你，问下午发版是否准时。",
            followUpExpected: true,
            expression: "curious",
            reason: "老板直接艾特询问发版时间",
          }),
        };
      },
    },
  });

  try {
    // Chitchat short-circuited by fast DecisionModel in Tier 1 (0 LLM calls).
    const noise = await h.announcer.submit({
      id: "ev_noise_1",
      source: "plugin:feishu",
      category: "incoming_message",
      contract: "external_push",
      title: "群消息",
      rawSummary: "哈哈哈收到谢谢",
    });
    assert.equal(noise.spoken, false);
    assert.equal(noise.action, "silent_record");
    assert.equal(decisionCalls, 1);
    assert.equal(llmCalls, 0);

    // Important message with no pre-written spokenCandidate uses SmallLLM to craft natural oral summary.
    const urgent = await h.announcer.submit({
      id: "ev_boss_1",
      source: "plugin:feishu",
      category: "incoming_message",
      contract: "external_push",
      title: "飞书私聊",
      rawSummary: "@王加博 今天下午 4 点的发版能准时吗？ https://example.com/release/123",
    });
    assert.equal(urgent.spoken, true);
    assert.equal(urgent.followUpExpected, true);
    assert.equal(urgent.channel, "standby_realtime");
    assert.match(urgent.spokenText ?? "", /王总/);
    assert.match(lastLlmPrompt, /只关注老板消息和线上报警/);
    assert.equal(llmCalls, 1);
  } finally {
    h.cleanup();
  }
});

test("Layer 2 burst coalescing merges rapid events into one spoken announcement & dedupe cooldown prevents repeats", async () => {
  const h = makeHarness({
    coalesceWindowMs: 40,
    dedupeCooldownMs: 60_000,
    judge: {
      completeSmallLlm: async (req) => {
        if (req.traceName === "proactive.coalesce.llm") {
          return { text: "飞书上老王连发了两条消息，催你确认下午发版名单。" };
        }
        return {
          text: JSON.stringify({
            action: "speak_coalesced",
            spokenText: req.prompt.includes("名单") ? "老王发来发版名单" : "老王催你确认",
            followUpExpected: true,
            expression: "curious",
            reason: "需要确认的连续来信",
          }),
        };
      },
    },
  });

  try {
    const p1 = h.announcer.submit({
      id: "ev_burst_1",
      source: "plugin:feishu",
      category: "incoming_message",
      contract: "external_push",
      threadKey: "feishu:chat_wang",
      dedupeKey: "feishu:chat_wang:release",
      title: "老王",
      rawSummary: "这是今天下午的发版名单",
    });
    const p2 = h.announcer.submit({
      id: "ev_burst_2",
      source: "plugin:feishu",
      category: "incoming_message",
      contract: "external_push",
      threadKey: "feishu:chat_wang",
      title: "老王",
      rawSummary: "麻烦尽快确认一下",
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(h.spoken.length, 1);
    assert.equal(r1.spoken, true);
    assert.equal(r2.spoken, true);
    assert.deepEqual(r1.mergedEventIds, ["ev_burst_1", "ev_burst_2"]);
    assert.match(h.spoken[0]!.spokenText, /两条消息/);

    // Same dedupeKey within cooldown is suppressed at Layer 0.
    const repeat = await h.announcer.submit({
      id: "ev_burst_3",
      source: "plugin:feishu",
      category: "incoming_message",
      contract: "external_push",
      dedupeKey: "feishu:chat_wang:release",
      title: "老王",
      rawSummary: "重复提醒",
    });
    assert.equal(repeat.spoken, false);
    assert.equal(repeat.suppressedReason, "dedupe_cooldown");
  } finally {
    h.cleanup();
  }
});
