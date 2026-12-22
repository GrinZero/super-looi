import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { compileHomeSemanticIndex, type HomeAppliance } from "@super-looi/home-devices";
import { DualLoopAiBus } from "../runtime/plugins/ai-bus.js";
import { PluginController } from "../runtime/plugins/controller.js";
import {
  HOST_PLUGIN_API_VERSION,
  type AiTurnDraft,
  type FastPathDomainPack,
  type FastPathEntitySpec,
  type PluginDefinition,
  type PluginManifest,
} from "../runtime/plugins/contracts.js";
import { createEffectScope } from "../runtime/plugins/effect-scope.js";
import { PluginKernelError } from "../runtime/plugins/errors.js";
import { PluginHost } from "../runtime/plugins/host.js";
import { IntentRouter } from "../runtime/voice/intent-router.js";

function makeManifest(
  id: string,
  overrides: Partial<PluginManifest> = {},
): PluginManifest {
  return {
    id,
    version: "1.0.0",
    minHostApiVersion: HOST_PLUGIN_API_VERSION,
    category: "utilities",
    icon: "wrench",
    name: { "zh-CN": id, "en-US": id },
    summary: { "zh-CN": `${id} summary`, "en-US": `${id} summary` },
    author: { name: "Test" },
    permissions: [],
    ...overrides,
  };
}

function makeCoreHomePack(
  execCalls: Array<{ entityId: string; controlId?: string; value?: unknown; utterance: string }>,
  executorOverride?: FastPathDomainPack["executeFastPath"],
): FastPathDomainPack {
  const entities: FastPathEntitySpec[] = [
    {
      entityId: "switch.living_room_light",
      applianceId: "app_living_light",
      name: "客厅灯",
      aliases: ["大厅灯", "客厅吸顶灯"],
      room: "大厅",
      roomAliases: ["大厅", "客厅"],
      domain: "switch",
      semanticCategory: "light",
      riskTier: "safe_fast",
      controls: [
        { id: "power", kind: "toggle", tier: "L1", label: "开关" },
        { id: "brightness", kind: "range", tier: "L1", label: "亮度", min: 1, max: 100, step: 1, unit: "%" },
      ],
    },
    {
      entityId: "climate.bedroom_ac",
      applianceId: "app_bedroom_ac",
      name: "卧室空调",
      aliases: ["空调"],
      room: "卧室",
      roomAliases: ["卧室", "主卧"],
      domain: "climate",
      semanticCategory: "climate",
      riskTier: "safe_fast",
      controls: [
        { id: "power", kind: "toggle", tier: "L1", label: "开关" },
        {
          id: "thermostat",
          kind: "range",
          tier: "L1",
          label: "目标温度",
          min: 16,
          max: 30,
          step: 0.5,
          unit: "℃",
        },
        {
          id: "mode",
          kind: "choice",
          tier: "L1",
          label: "工作模式",
          options: [
            { value: "cool", label: "制冷" },
            { value: "heat", label: "制热" },
          ],
        },
      ],
    },
    {
      entityId: "light.bedroom_desk_lamp",
      applianceId: "app_bedroom_desk_lamp",
      name: "台灯",
      aliases: ["卧室台灯", "台灯"],
      room: "卧室",
      roomAliases: ["卧室", "主卧"],
      domain: "light",
      semanticCategory: "light",
      riskTier: "safe_fast",
      controls: [{ id: "power", kind: "toggle", tier: "L1", label: "开关" }],
    },
    {
      entityId: "light.living_desk_lamp",
      applianceId: "app_living_desk_lamp",
      name: "台灯（大厅）",
      aliases: ["大厅台灯", "台灯"],
      room: "大厅",
      roomAliases: ["大厅", "客厅"],
      domain: "light",
      semanticCategory: "light",
      riskTier: "safe_fast",
      controls: [{ id: "power", kind: "toggle", tier: "L1", label: "开关" }],
    },
    {
      entityId: "switch.rooftop_fridge",
      applianceId: "app_rooftop_fridge",
      name: "天台冰箱",
      aliases: ["冰箱"],
      room: "天台",
      roomAliases: ["天台", "阳台"],
      domain: "switch",
      semanticCategory: "fridge",
      riskTier: "guard_cloud",
      controls: [{ id: "power", kind: "toggle", tier: "L1", label: "开关" }],
    },
    {
      entityId: "lock.front_door",
      applianceId: "app_front_lock",
      name: "智能门锁",
      aliases: ["门锁"],
      room: "玄关",
      roomAliases: ["玄关", "门口"],
      domain: "lock",
      semanticCategory: "lock",
      riskTier: "forbidden",
      controls: [{ id: "power", kind: "toggle", tier: "L1", label: "门锁" }],
    },
    {
      entityId: "sensor.fridge_temp",
      applianceId: "app_fridge_sensor",
      name: "冰箱温度计",
      aliases: ["温度计"],
      room: "天台",
      roomAliases: ["天台"],
      domain: "sensor",
      semanticCategory: "sensor",
      riskTier: "safe_fast",
      controls: [{ id: "metric:temperature", kind: "metric", tier: "L3", label: "当前温度", unit: "℃" }],
    },
  ];

  return {
    packId: "home",
    version: "1.0.0",
    domain: "home",
    entities: () => entities,
    executeFastPath:
      executorOverride ??
      (async (match) => {
        execCalls.push({
          entityId: match.entityId,
          controlId: match.controlId,
          value: match.value,
          utterance: match.utterance,
        });
        return {
          attemptedWrite: true,
          handled: true,
          spokenReply: "好的，已执行",
          receipt: { status: "succeeded", outcome: "applied" },
        };
      }),
  };
}

test("HOST_PLUGIN_API_VERSION remains 10 and optional plugins register, update, and unload FastPathDomainPack dynamically", async () => {
  assert.equal(HOST_PLUGIN_API_VERSION, 10);

  let packsChangedCount = 0;
  const bus = new DualLoopAiBus(() => null, {
    onFastPathPacksChanged: () => {
      packsChangedCount += 1;
    },
  });

  // Missing both ai.tools and ai.context must be rejected
  const deniedScope = createEffectScope("plugin:denied", "denied");
  const deniedCap = bus.createScopedCapability(
    makeManifest("denied-plugin", { permissions: ["ai.proactive"] }),
    deniedScope,
  )!;
  assert.throws(
    () =>
      deniedCap.useFastPathDomainPack?.({
        packId: "denied-pack",
        version: "1.0.0",
        domain: "utilities",
        entities: () => [],
      }),
    (err: unknown) => err instanceof PluginKernelError && err.code === "ERR_PLUGIN_PERMISSION_DENIED",
  );
  await deniedScope.dispose();

  // Plugin with only ai.context is allowed
  const contextScope = createEffectScope("plugin:ctx-only", "ctx-only");
  const ctxCap = bus.createScopedCapability(
    makeManifest("ctx-only", { permissions: ["ai.context"] }),
    contextScope,
  )!;
  let dynamicEntities: FastPathEntitySpec[] = [
    {
      entityId: "scene.morning",
      name: "早安模式",
      aliases: ["起床模式"],
      domain: "scene",
      riskTier: "safe_fast",
      controls: [{ id: "trigger", kind: "action", tier: "L1", label: "触发" }],
    },
  ];
  const handle = ctxCap.useFastPathDomainPack!({
    packId: "scene-pack",
    version: "1.0.0",
    domain: "scene",
    entities: () => dynamicEntities,
    intents: [
      {
        intentId: "activate_scene",
        actionKind: "trigger_action",
        phrases: ["早安模式", "白噪音"],
      },
    ],
    executeFastPath: async (match) => ({
      attemptedWrite: true,
      handled: true,
      spokenReply: `已开启${match.entityId}`,
    }),
  });

  assert.equal(packsChangedCount, 1);
  assert.equal(bus.fastPathDomainPacks().length, 1);
  assert.equal(bus.fastPathDomainPacks()[0]?.pack.entities()[0]?.name, "早安模式");

  // Update entities hot without rebuild
  handle.updateEntities([
    {
      entityId: "media.white_noise",
      name: "白噪音",
      aliases: ["助眠白噪音"],
      domain: "media",
      riskTier: "safe_fast",
      controls: [{ id: "play", kind: "action", tier: "L1", label: "播放" }],
    },
  ]);
  assert.equal(packsChangedCount, 2);
  assert.equal(bus.fastPathDomainPacks()[0]?.revision, 2);
  assert.equal(bus.fastPathDomainPacks()[0]?.pack.entities()[0]?.entityId, "media.white_noise");

  // Invalidate restores live entities() callback
  dynamicEntities = [
    {
      entityId: "scene.night",
      name: "晚安模式",
      domain: "scene",
      riskTier: "safe_fast",
      controls: [{ id: "trigger", kind: "action", tier: "L1", label: "触发" }],
    },
  ];
  handle.invalidateEntities();
  assert.equal(packsChangedCount, 3);
  assert.equal(bus.fastPathDomainPacks()[0]?.pack.entities()[0]?.entityId, "scene.night");

  // Scope disposal unloads pack automatically
  await contextScope.dispose();
  assert.equal(packsChangedCount, 4);
  assert.equal(bus.fastPathDomainPacks().length, 0);
});

test("PluginHost & PluginController expose fastPathDomainPacks and sync IntentRouter on plugin enable/disable", async () => {
  const db = new DatabaseSync(":memory:");
  let capturedHandle: ReturnType<NonNullable<PluginDefinition["create"]> extends (...args: any) => any ? any : never> | undefined;

  const optionalPlugin: PluginDefinition = {
    manifest: makeManifest("ambient-audio", {
      permissions: ["ai.tools"],
      activation: "startup",
    }),
    initialState: () => ({}),
    create: (ctx) => ({
      async start() {
        capturedHandle = ctx.ai?.useFastPathDomainPack?.({
          packId: "ambient-audio-pack",
          version: "1.0.0",
          domain: "audio",
          entities: () => [
            {
              entityId: "audio.rain",
              name: "雨声白噪音",
              aliases: ["雨声", "白噪音"],
              domain: "audio",
              riskTier: "safe_fast",
              controls: [{ id: "play", kind: "action", tier: "L1", label: "播放" }],
            },
          ],
          intents: [{ intentId: "play_rain", actionKind: "trigger_action", phrases: ["播放雨声", "播放白噪音"] }],
          executeFastPath: async () => ({
            attemptedWrite: false,
            handled: true,
            spokenReply: "正在播放雨声",
          }),
        });
      },
    }),
  };

  const host = new PluginHost(db, [optionalPlugin]);
  const router = new IntentRouter();
  try {
    host.ai.setBridge({
      onFastPathPacksChanged: () => {
        router.syncPluginPacks(host.fastPathDomainPacks());
      },
    });
    await host.startStartupPlugins();

    assert.equal(host.fastPathDomainPacks().length, 1);
    const nativeJsonBefore = JSON.parse(router.compileFastPathNativeIndexJson()) as {
      entities: Array<{ entityId: string; packId: string }>;
    };
    assert.ok(nativeJsonBefore.entities.some((e) => e.entityId === "audio.rain"));

    const handledRes = await router.routeTurn({ utterance: "播放白噪音" });
    assert.equal(handledRes.mode, "handled");
    if (handledRes.mode === "handled") {
      assert.equal(handledRes.entityId, "audio.rain");
      assert.equal(handledRes.spokenReply, "正在播放雨声");
    }

    // Disabling plugin unloads its FastPathDomainPack automatically via EffectScope
    await host.setEnabled("ambient-audio", false);
    assert.equal(host.fastPathDomainPacks().length, 0);
    const passRes = await router.routeTurn({ utterance: "播放白噪音" });
    assert.equal(passRes.mode, "pass");
    assert.ok(capturedHandle);
  } finally {
    await host.close();
    db.close();
  }

  // Also verify PluginController facade exposes fastPathDomainPacks()
  const ctrlDb = new DatabaseSync(":memory:");
  const tempPkgDir = fs.mkdtempSync(path.join(os.tmpdir(), "looi-intent-router-test-"));
  const controller = new PluginController({
    database: ctrlDb,
    packagesDirectory: tempPkgDir,
    body: {} as any,
    tracer: { registerSecret: () => {} } as any,
    traceContext: () => undefined,
    runBackgroundTask: async () => ({
      taskId: "t1",
      status: "completed",
      summary: "",
    }),
    assertUiAction: () => {},
    isClosed: () => false,
  });
  try {
    assert.deepEqual(controller.fastPathDomainPacks(), []);
  } finally {
    await controller.close();
    ctrlDb.close();
    fs.rmSync(tempPkgDir, { recursive: true, force: true });
  }
});

test("IntentRouter executes handled fast-path vs enrich Top-K AiTurnDraft injection and Fail-Closed bounds/risk", async () => {
  const execCalls: Array<{ entityId: string; controlId?: string; value?: unknown; utterance: string }> = [];
  const router = new IntentRouter();
  router.registerCorePack(makeCoreHomePack(execCalls));

  // 1. Safe unambiguous toggle -> handled
  const lightRes = await router.routeTurn({ utterance: "打开客厅灯" });
  assert.equal(lightRes.mode, "handled");
  if (lightRes.mode === "handled") {
    assert.equal(lightRes.entityId, "switch.living_room_light");
    assert.equal(lightRes.value, true);
    assert.equal(lightRes.attemptedWrite, true);
  }
  assert.equal(execCalls.length, 1);

  // 2. Spoken Chinese decimal numeral -> quantized 26.5 -> handled
  const acRes = await router.routeTurn({ utterance: "把卧室空调调到二十六度半" });
  assert.equal(acRes.mode, "handled");
  if (acRes.mode === "handled") {
    assert.equal(acRes.entityId, "climate.bedroom_ac");
    assert.equal(acRes.controlId, "thermostat");
    assert.equal(acRes.value, 26.5);
  }
  assert.equal(execCalls.length, 2);

  // 3. Cross-room ambiguity ("打开台灯") -> enrich Top-K into AiTurnDraft.contextBlocks (never handled)
  const ambigRes = await router.routeTurn({ utterance: "打开台灯" });
  assert.equal(ambigRes.mode, "enrich");
  if (ambigRes.mode === "enrich") {
    assert.equal(ambigRes.code, "ERR_FASTPATH_AMBIGUOUS");
    assert.equal(ambigRes.candidates.length, 2);
    const draft: AiTurnDraft = {
      channel: "voice",
      userText: "打开台灯",
      contextBlocks: [...ambigRes.contextBlocks],
      ephemeralImages: [],
    };
    assert.equal(draft.contextBlocks.length, 2);
    assert.ok(draft.contextBlocks.some((b) => b.text.includes("room=卧室") && b.text.includes("riskTier=safe_fast")));
    assert.ok(draft.contextBlocks.some((b) => b.text.includes("room=大厅") && b.text.includes("applianceId=app_living_desk_lamp")));
  }
  assert.equal(execCalls.length, 2);

  // 4. Out-of-range Fail-Closed ("把空调调到5度") -> enrich (never clamp or execute)
  const oorRes = await router.routeTurn({ utterance: "把空调调到5度" });
  assert.equal(oorRes.mode, "enrich");
  if (oorRes.mode === "enrich") {
    assert.equal(oorRes.code, "ERR_VALUE_OUT_OF_RANGE");
    assert.ok(oorRes.contextBlocks[0]?.text.includes("range=[16..30 step=0.5℃]"));
  }
  assert.equal(execCalls.length, 2);

  // 5. Read-only metric -> enrich with ERR_READONLY_METRIC (never execute)
  const metricRes = await router.routeTurn({ utterance: "把冰箱温度计调到2度" });
  assert.equal(metricRes.mode, "enrich");
  assert.equal(execCalls.length, 2);

  // 6. High-risk guard_cloud & forbidden targets NEVER execute in handled mode
  const fridgeRoute = await router.routeTurn({ utterance: "关闭天台冰箱" });
  assert.equal(fridgeRoute.mode, "enrich");
  if (fridgeRoute.mode === "enrich") {
    assert.equal(fridgeRoute.code, "ERR_FASTPATH_GUARD_CLOUD");
    assert.ok(fridgeRoute.contextBlocks[0]?.text.includes("riskTier=guard_cloud"));
  }
  const lockNative = await router.executeNativeMatch({
    utterance: "打开门锁",
    entityId: "lock.front_door",
    value: true,
    generation: 1,
  });
  assert.equal(lockNative.mode, "enrich");
  if (lockNative.mode === "enrich") {
    assert.equal(lockNative.code, "ERR_FASTPATH_FORBIDDEN");
    assert.ok(lockNative.contextBlocks[0]?.text.includes("riskTier=forbidden"));
  }
  assert.equal(execCalls.length, 2);

  // 7. Negative guards (negation, question, media isolation, chitchat) never execute
  for (const negUtterance of [
    "算了别开客厅灯",
    "客厅灯开了吗",
    "如果太暗就打开客厅灯",
    "把屏幕亮度调到50",
    "明天北京天气怎么样",
  ]) {
    const res = await router.routeTurn({ utterance: negUtterance });
    assert.notEqual(res.mode, "handled", `Expected "${negUtterance}" not to execute handled`);
  }
  assert.equal(execCalls.length, 2);

  // 8. Regression: mid-sentence negations must strictly return mode="pass" with 0 device writes,
  // while benign compounds like "特别" must still execute cleanly.
  for (const midSentenceNeg of [
    "客厅灯别打开了",
    "客厅灯不要打开了",
    "客厅灯别关闭了",
    "客厅灯不要关掉了",
    "卧室空调别调到26度",
  ]) {
    const res = await router.routeTurn({ utterance: midSentenceNeg });
    assert.equal(res.mode, "pass", `Expected mid-sentence negation "${midSentenceNeg}" to return pass`);
  }
  assert.equal(execCalls.length, 2);

  const benignRes = await router.routeTurn({ utterance: "把特别亮的客厅灯打开" });
  assert.equal(benignRes.mode, "handled");
  if (benignRes.mode === "handled") {
    assert.equal(benignRes.entityId, "switch.living_room_light");
    assert.equal(benignRes.value, true);
  }
  assert.equal(execCalls.length, 3);
});

test("IntentRouter pre-write exceptions and timeouts strictly Fail-Open to pass", async () => {
  const router = new IntentRouter({ defaultBudgetMs: 25 });

  // Case A: Pack entities() throws synchronously
  router.registerCorePack({
    packId: "broken-entities",
    version: "1.0.0",
    domain: "broken",
    entities: () => {
      throw Object.assign(new Error("Index corrupted"), {
        stage: "broken.entities",
        code: "ERR_BROKEN_INDEX",
      });
    },
  });
  const errRes = await router.routeTurn({ utterance: "打开任何东西" });
  assert.equal(errRes.mode, "pass");
  if (errRes.mode === "pass") {
    assert.equal(errRes.stage, "broken.entities");
    assert.equal(errRes.code, "ERR_BROKEN_INDEX");
  }

  // Case B: executeFastPath throws BEFORE attempting write -> Fail-Open to pass
  const execRouter = new IntentRouter();
  execRouter.registerCorePack(
    makeCoreHomePack([], async () => {
      throw Object.assign(new Error("Gateway disconnected prior to write"), {
        stage: "home.pre_dispatch",
        code: "ERR_HOME_NOT_READY",
      });
    }),
  );
  const preThrowRes = await execRouter.executeNativeMatch({
    utterance: "打开客厅灯",
    entityId: "switch.living_room_light",
    controlId: "power",
    value: true,
    generation: 1,
  });
  assert.equal(preThrowRes.mode, "pass");
  if (preThrowRes.mode === "pass") {
    assert.equal(preThrowRes.stage, "home.pre_dispatch");
    assert.equal(preThrowRes.code, "ERR_HOME_NOT_READY");
  }

  // Case C: Pre-execution timeout (> budgetMs) -> strictly Fail-Open to pass
  const timeoutRes = await execRouter.routeTurn({
    utterance: "打开客厅灯",
    budgetMs: 8,
    preCheck: async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    },
  });
  assert.equal(timeoutRes.mode, "pass");
  if (timeoutRes.mode === "pass") {
    assert.equal(timeoutRes.stage, "intent_router.timeout");
    assert.equal(timeoutRes.code, "ERR_FASTPATH_TIMEOUT");
  }

  // Case D: Invalid native valueJson -> strictly Fail-Open to pass
  const badPayloadRes = await execRouter.executeNativeMatch({
    utterance: "打开客厅灯",
    entityId: "switch.living_room_light",
    valueJson: "{invalid-json",
    generation: 1,
  });
  assert.equal(badPayloadRes.mode, "pass");
  if (badPayloadRes.mode === "pass") {
    assert.equal(badPayloadRes.code, "ERR_FASTPATH_INVALID_PAYLOAD");
  }
});

test("IntentRouter Post-Write No-Retry: attemptedWrite=true failure strictly returns mode=handled with authentic receipt", async () => {
  const router = new IntentRouter();
  const realReceipt = {
    schema_version: "0.2",
    receipt_id: "rcpt_1",
    action_id: "act_1",
    task_id: null,
    receipt_seq: 1,
    executor_id: "home",
    recorded_at: "2026-12-19T00:00:00.000Z",
    status: "unknown",
    reason_code: "ERR_MIOT_READBACK_TIMEOUT",
    diagnostics: {
      stage: "home.readback",
      code: "ERR_MIOT_READBACK_TIMEOUT",
      reason: "Readback verification timed out after MIoT write",
    },
    readbacks: [],
  };

  router.registerCorePack(
    makeCoreHomePack([], async () => ({
      attemptedWrite: true,
      handled: false,
      spokenReply: "已发送控制指令，正在确认客厅灯状态",
      receipt: realReceipt,
    })),
  );

  // Via routeTurn
  const routeRes = await router.routeTurn({ utterance: "打开客厅灯" });
  assert.equal(routeRes.mode, "handled");
  if (routeRes.mode === "handled") {
    assert.equal(routeRes.attemptedWrite, true);
    assert.equal(routeRes.handled, false);
    assert.equal(routeRes.stage, "home.readback");
    assert.equal(routeRes.code, "ERR_MIOT_READBACK_TIMEOUT");
    assert.equal(routeRes.reason, "Readback verification timed out after MIoT write");
    assert.deepEqual(routeRes.receipt, realReceipt);
    assert.equal(routeRes.spokenReply, "已发送控制指令，正在确认客厅灯状态");
  }

  // Via executeNativeMatch
  const nativeRes = await router.executeNativeMatch({
    utterance: "打开客厅灯",
    entityId: "switch.living_room_light",
    controlId: "power",
    value: true,
    generation: 2,
  });
  assert.equal(nativeRes.mode, "handled");
  if (nativeRes.mode === "handled") {
    assert.equal(nativeRes.attemptedWrite, true);
    assert.equal(nativeRes.handled, false);
    assert.equal(nativeRes.code, "ERR_MIOT_READBACK_TIMEOUT");
    assert.deepEqual(nativeRes.receipt, realReceipt);
  }
});

test("compileFastPathNativeIndexJson and buildNativeEnrichBlocks integrate HomeSemanticIndex and plugin packs", () => {
  const appliances: HomeAppliance[] = [
    {
      id: "ha_tv",
      name: "客厅的Redmi 智能电视 X 55英寸 2025款",
      room: "大厅",
      icon: "tv",
      archetype: "tv",
      source: "direct_miot",
      online: true,
      entityIds: ["media_player.living_tv"],
      primaryEntityId: "media_player.living_tv",
      capabilities: {
        controls: [
          {
            id: "power",
            kind: "toggle",
            role: "primary_power",
            label: "电源",
            entityId: "media_player.living_tv",
            domain: "media_player",
            controllable: true,
            isOn: false,
          },
        ],
      },
    } as unknown as HomeAppliance,
  ];
  const homeIndex = compileHomeSemanticIndex(appliances);
  const router = new IntentRouter({ homeSemanticIndex: homeIndex });

  const json = router.compileFastPathNativeIndexJson();
  const parsed = JSON.parse(json) as {
    version: number;
    packs: Array<{ packId: string }>;
    entities: Array<{ entityId: string; aliases: string[]; phonemeKeys: string[] }>;
  };
  assert.equal(parsed.version, 1);
  assert.ok(parsed.packs.some((p) => p.packId === "home"));
  const tvEntity = parsed.entities.find((e) => e.entityId === "media_player.living_tv");
  assert.ok(tvEntity);
  assert.ok(tvEntity.aliases.includes("电视"));
  assert.ok(tvEntity.phonemeKeys.length > 0);

  const blocks = router.buildNativeEnrichBlocks(
    JSON.stringify([{ entityId: "media_player.living_tv", controlId: "power", score: 0.91 }]),
  );
  assert.equal(blocks.length, 1);
  assert.ok(blocks[0]?.text.includes("applianceId=ha_tv"));
  assert.ok(blocks[0]?.text.includes("room=客厅"));
  assert.ok(blocks[0]?.text.includes("controlId=power"));
  assert.ok(blocks[0]?.text.includes("riskTier=safe_fast"));

  // Malformed JSON fails open to empty context blocks
  assert.deepEqual(router.buildNativeEnrichBlocks("{not-json"), []);
});
