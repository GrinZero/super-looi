import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { UserActionRef } from "@super-looi/contracts";
import { assertFreshUiAction } from "@super-looi/runtime/agent";
import { ModelProviderCatalogRegistry } from "@super-looi/runtime/agent/llm-providers";
import { SqliteRuntimeStore } from "@super-looi/runtime/storage";
import { createLangfuseTracer } from "@super-looi/runtime/telemetry";
import {
  KIMI_CODING_MODELS,
  MOONSHOT_CN_MODELS,
  MOONSHOT_GLOBAL_MODELS,
} from "../plugins/provider-kimi/runtime/models.js";
import {
  MINIMAX_CN_MODELS,
  MINIMAX_GLOBAL_MODELS,
} from "../plugins/provider-minimax/runtime/models.js";
import { OPENAI_MODELS } from "../plugins/provider-openai/runtime/models.js";
import {
  XIAOMI_MODELS,
  XIAOMI_TOKEN_PLAN_AMS_MODELS,
  XIAOMI_TOKEN_PLAN_CN_MODELS,
  XIAOMI_TOKEN_PLAN_SGP_MODELS,
} from "../plugins/provider-xiaomi/runtime/models.js";
import {
  ZAI_CODING_CN_MODELS,
  ZAI_MODELS,
} from "../plugins/provider-zai/runtime/models.js";
import { createProviderKimiDefinition } from "../plugins/provider-kimi/runtime/index.js";
import { createProviderMinimaxDefinition } from "../plugins/provider-minimax/runtime/index.js";
import { createProviderOpenAiDefinition } from "../plugins/provider-openai/runtime/index.js";
import { createProviderXiaomiDefinition } from "../plugins/provider-xiaomi/runtime/index.js";
import { createProviderZaiDefinition } from "../plugins/provider-zai/runtime/index.js";
import { AgentRuntime, type LlmCatalogSnapshot } from "../runtime/agent.js";
import type { LanHttpRequest, LanHttpResponse, PluginContext, PluginDefinition, PluginLanRoomCapability, PluginRuntime } from "../runtime/plugins/contracts.js";
import { createEffectScope, type EffectScope } from "../runtime/plugins/effect-scope.js";
import { HostModelProviderBroker } from "../runtime/plugins/model-provider-registry.js";
import { VOICE_TTS_BASE_URLS } from "../runtime/voice/cascaded/tts.js";

function makeAction(uiSessionId: string): UserActionRef {
  const now = Date.now();
  return {
    event_id: `evt_${randomUUID()}`,
    ui_session_id: uiSessionId,
    kind: "tap",
    captured_at: new Date(now).toISOString(),
    expires_at: new Date(now + 60_000).toISOString(),
  };
}

function createHarness(
  t: { after: (fn: () => void | Promise<void>) => void },
  initialModelVault?: string,
) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "looi-provider-plugins-"));
  const stateDirectory = path.join(tempRoot, "agent");
  const workspaceRoot = path.join(tempRoot, "workspace");
  fs.mkdirSync(stateDirectory, { recursive: true });
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const slots = new Map<string, string>();
  if (initialModelVault !== undefined) slots.set("model", initialModelVault);

  const database = new DatabaseSync(":memory:");
  database.exec(
    "CREATE TABLE IF NOT EXISTS home_action_evidence (request_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, evidence TEXT NOT NULL)",
  );
  database.exec(
    "CREATE TABLE IF NOT EXISTS body_action_evidence (request_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, evidence TEXT NOT NULL)",
  );
  const storage = new SqliteRuntimeStore(database);
  const tracer = createLangfuseTracer({});
  const uiSessionId = `ui_${randomUUID()}`;
  const catalog = new ModelProviderCatalogRegistry();
  const broker = new HostModelProviderBroker(catalog);

  let closed = false;
  const agent = new AgentRuntime({
    vault: {
      get: (key: string) => slots.get(key) ?? "",
      set: (key: string, value: string) => slots.set(key, value),
      remove: (key: string) => slots.delete(key),
    },
    database,
    storage,
    tracer,
    catalog,
    uiSessionId,
    stateDirectory,
    workspaceRoot,
    assertUiAction: (action) => {
      assertFreshUiAction(action);
      if (action.ui_session_id !== uiSessionId) {
        throw new Error("@looi:runtimeThisPageExpiredOpenItAgain");
      }
    },
    redactSecrets: (text) => text,
    isClosed: () => closed,
  });

  t.after(async () => {
    closed = true;
    await agent.close();
    await tracer.shutdown();
    storage.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const activeScopes = new Map<string, { scope: EffectScope; runtime: PluginRuntime }>();
  async function mountPlugin(def: PluginDefinition, lan?: PluginLanRoomCapability) {
    const scope = createEffectScope(`test:${def.manifest.id}`, def.manifest.id);
    const runtime = def.create({
      pluginId: def.manifest.id,
      manifest: def.manifest,
      stateDirectory: tempRoot,
      modelProviders: broker.createScopedCapability(def.manifest, scope),
      lan,
      env: async () => undefined,
      vault: { get: () => "", set: () => {}, remove: () => {} },
    } as unknown as PluginContext);
    await runtime.start?.();
    activeScopes.set(def.manifest.id, { scope, runtime });
  }

  async function unmountPlugin(pluginId: string) {
    const entry = activeScopes.get(pluginId);
    if (!entry) return;
    await entry.runtime.stop?.();
    entry.scope.dispose();
    activeScopes.delete(pluginId);
  }

  return {
    agent,
    storage,
    catalog,
    slots,
    mountPlugin,
    unmountPlugin,
    action: () => makeAction(uiSessionId),
  };
}

test("OpenAI browser callback connects the account without manual submission and closes on cancel", async (t) => {
  const { agent, mountPlugin, action } = createHarness(t);
  const baseUrl = "http://127.0.0.1:54321";
  let handleRequest!: (request: LanHttpRequest) => LanHttpResponse;
  let closedRooms = 0;
  await mountPlugin(createProviderOpenAiDefinition(), {
    openRoom: async () => assert.fail("OAuth should use a loopback room"),
    async openLoopbackRoom(handler) {
      handleRequest = handler;
      return {
        roomId: "oauth",
        port: 54321,
        baseUrl,
        lanIpv4: null,
        notifyRevision() {},
        refreshAddresses: () => ({ baseUrl, lanIpv4: null }),
        async close() { closedRooms++; },
      };
    },
  });
  let exchanges = 0;
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    if (input === "https://auth.openai.com/api/accounts/oauth/token") {
      exchanges++;
      const form = new URLSearchParams(String(init?.body));
      assert.equal(form.get("redirect_uri"), `${baseUrl}/auth/callback`);
      assert.equal(form.get("client_id"), "issued-client");
      assert.equal(form.get("code"), "authorization-code");
      assert.ok(form.get("code_verifier"));
      return Response.json({
        access_token: "test-token", refresh_token: "test-refresh", id_token: "test-id",
        expires_in: 3600, scope: "chatgpt.tokens.use.direct",
      });
    }
    assert.equal(input, "https://api.openai.com/v1/models");
    return Response.json({ data: [{ id: "gpt-5.4" }] });
  });

  let ready!: (url: URL) => void;
  const authorization = new Promise<URL>((resolve) => { ready = resolve; });
  const result = agent.models.startOAuth("openai", action(), (event) => {
    if (event.kind === "auth_url") ready(new URL(event.url));
  });
  const url = await authorization;
  assert.equal(url.searchParams.get("redirect_uri"), `${baseUrl}/auth/callback`);
  const state = url.searchParams.get("state")!;
  assert.throws(() => agent.models.submitOAuthCallback(
    `http://127.0.0.1:1455/auth/callback?code=stale&state=${state}&client_id=issued-client`,
  ), /runtimePasteFullChatgptCallbackUrl/);
  const callback = (receivedState: string) => handleRequest({
    path: "/auth/callback", method: "GET", headers: {}, bodyText: "", remoteAddr: "127.0.0.1",
    query: { state: receivedState, code: "authorization-code", client_id: "issued-client" },
  });
  assert.equal(callback("wrong-state").status, 400);
  assert.equal(exchanges, 0);
  assert.equal(callback(state).status, 200);
  assert.equal(callback(state).status, 409);
  assert.equal((await result).active?.authType, "oauth");
  assert.equal(exchanges, 1);
  assert.equal(closedRooms, 1);

  const listening = new Promise<URL>((resolve) => { ready = resolve; });
  const retry = agent.models.startOAuth("openai", action(), (event) => {
    if (event.kind === "auth_url") ready(new URL(event.url));
  });
  await listening;
  agent.models.cancelOAuth();
  await assert.rejects(retry, (error: Error) =>
    error.name === "AbortError" || error.message === "@looi:runtimeSigninCancelled");
  assert.equal(closedRooms, 2);
});

function openAiStreamResponse(content: string, usage?: { prompt_tokens: number; completion_tokens: number }) {
  const chunks: unknown[] = [
    {
      id: "chat_tiered_1",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
    },
    {
      id: "chat_tiered_1",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      ...(usage ? { usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens } } : {}),
    },
    "[DONE]",
  ];
  const body = chunks.map((item) => (item === "[DONE]" ? "data: [DONE]\n\n" : `data: ${JSON.stringify(item)}\n\n`)).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("provider plugins: clean install starts with custom only, mounts 5 optional providers via broker, and notifies subscribeCatalog", async (t) => {
  const { agent, mountPlugin, unmountPlugin } = createHarness(t);

  const initial = agent.models.snapshot();
  assert.deepEqual(initial.brands.map((b) => b.brandId), ["custom"]);

  const snapshots: LlmCatalogSnapshot[] = [];
  const unsubscribe = agent.models.subscribeCatalog((snap) => snapshots.push(snap));

  await mountPlugin(createProviderOpenAiDefinition());
  await mountPlugin(createProviderKimiDefinition());
  await mountPlugin(createProviderMinimaxDefinition());
  await mountPlugin(createProviderXiaomiDefinition());
  await mountPlugin(createProviderZaiDefinition());

  const mounted = agent.models.snapshot();
  assert.deepEqual(mounted.brands.map((b) => b.brandId), ["openai", "kimi", "minimax", "xiaomi", "zai", "custom"]);
  assert.ok(snapshots.length >= 5);

  await unmountPlugin("provider-minimax");
  const afterUnmount = agent.models.snapshot();
  assert.equal(afterUnmount.brands.some((b) => b.brandId === "minimax"), false);
  unsubscribe();
});

test("tiered bindings: cross-provider main/subagent/small, affectedTiersForPlugin, clearTierModel, and explicit fallback policy", async (t) => {
  const { agent, mountPlugin, unmountPlugin, action } = createHarness(t);
  await mountPlugin(createProviderOpenAiDefinition());
  await mountPlugin(createProviderKimiDefinition());
  await mountPlugin(createProviderZaiDefinition());

  await agent.models.saveApiKey({ providerId: "openai", apiKey: "sk-openai-1", modelId: "gpt-5.4", setActive: false }, action());
  await agent.models.saveApiKey({ providerId: "kimi-coding", apiKey: "sk-kimi-1", modelId: "k3.1-pro", setActive: false }, action());
  await agent.models.saveApiKey({ providerId: "zai-cn", apiKey: "sk-zai-1", modelId: "glm-5.3-flash", setActive: false }, action());

  await agent.models.setTierModel({ tier: "main", binding: { providerId: "openai", modelId: "gpt-5.4", authType: "api_key" } }, action());
  await agent.models.setTierModel({ tier: "subagent", binding: { providerId: "kimi-coding", modelId: "k3.1-pro", authType: "api_key" } }, action());
  let snap = await agent.models.setTierModel({ tier: "small", binding: { providerId: "zai-cn", modelId: "glm-5.3-flash", authType: "api_key" } }, action());

  assert.equal(snap.tiers.main?.providerId, "openai");
  assert.equal(snap.tiers.subagent?.providerId, "kimi-coding");
  assert.equal(snap.tiers.small?.providerId, "zai-cn");

  // Explicit fallback policy persistence
  snap = await agent.models.setTierFallbackPolicy(
    {
      tier: "subagent",
      policy: {
        autoFallback: false,
        candidates: [{ providerId: "zai-cn", modelId: "glm-5.3-flash", authType: "api_key" }],
      },
    },
    action(),
  );
  assert.equal(snap.tiers.fallbackPolicies?.subagent?.autoFallback, false);
  assert.equal(snap.tiers.fallbackPolicies?.subagent?.candidates[0]?.providerId, "zai-cn");

  // Disabling/uninstalling warns with affected tiers; disabling removes from catalog while keeping vault credentials
  const impactKimi = agent.models.getAffectedTiersForPlugin("provider-kimi");
  assert.deepEqual(impactKimi.affectedTiers, ["subagent"]);
  const impactOpenAi = agent.models.getAffectedTiersForPlugin("provider-openai");
  assert.deepEqual(impactOpenAi.affectedTiers, ["main"]);

  await unmountPlugin("provider-kimi");
  const afterDisable = agent.models.snapshot();
  assert.equal(afterDisable.brands.some((b) => b.brandId === "kimi"), false);
  assert.equal(afterDisable.tiers.subagent?.providerId, "kimi-coding");
  const subPlanWithFallback = agent.models.resolveTierPlan("subagent");
  assert.equal(subPlanWithFallback.candidates[0]?.providerId, "zai-cn");
  assert.equal(subPlanWithFallback.skippedDetails[0]?.code, "PROVIDER_PLUGIN_NOT_INSTALLED");
  assert.ok(subPlanWithFallback.skippedDetails[0]?.reason.includes("provider-kimi"));

  // With default autoFallback enabled on main, unmounting provider-openai auto-falls back to zai-cn while preserving skippedDetails
  await unmountPlugin("provider-openai");
  const mainAutoFallbackPlan = agent.models.resolveTierPlan("main");
  assert.equal(mainAutoFallbackPlan.candidates[0]?.providerId, "zai-cn");
  assert.equal(mainAutoFallbackPlan.candidates[0]?.routingSource, "auto-fallback");
  assert.equal(mainAutoFallbackPlan.skippedDetails[0]?.code, "PROVIDER_PLUGIN_NOT_INSTALLED");
  assert.ok(mainAutoFallbackPlan.skippedDetails[0]?.reason.includes("provider-openai"));

  // Opting out of autoFallback surfaces exact PROVIDER_PLUGIN_NOT_INSTALLED error
  await agent.models.setTierFallbackPolicy(
    { tier: "main", policy: { candidates: [], autoFallback: false } },
    action(),
  );
  assert.throws(
    () => agent.models.resolveTierPlan("main"),
    (err: any) =>
      err?.code === "PROVIDER_PLUGIN_NOT_INSTALLED" &&
      String(err?.message).includes("provider-openai"),
  );
  await agent.models.setTierFallbackPolicy({ tier: "main", policy: undefined }, action());

  // Re-mounting restores availability automatically
  await mountPlugin(createProviderOpenAiDefinition());
  await mountPlugin(createProviderKimiDefinition());
  assert.equal(agent.models.resolveTierPlan("main").candidates[0]?.providerId, "openai");
  assert.equal(agent.models.resolveTierPlan("subagent").candidates[0]?.providerId, "kimi-coding");

  snap = await agent.models.clearTierModel("small", action());
  assert.equal(snap.tiers.small, undefined);
});

test("single-provider zero-config: installed preview, dynamic per-tier recommendations, online refresh adaptation, and plugin catalog consistency", async (t) => {
  const { agent, mountPlugin, action } = createHarness(t);

  // Install all 5 plugins first and verify every declared recommended model ID exists in that channel's static model catalog
  await mountPlugin(createProviderOpenAiDefinition());
  await mountPlugin(createProviderKimiDefinition());
  await mountPlugin(createProviderMinimaxDefinition());
  await mountPlugin(createProviderXiaomiDefinition());
  await mountPlugin(createProviderZaiDefinition());

  const staticCatalogs: Record<string, ReadonlyArray<{ id: string }>> = {
    openai: OPENAI_MODELS,
    "kimi-coding": KIMI_CODING_MODELS,
    "moonshotai-cn": MOONSHOT_CN_MODELS,
    moonshotai: MOONSHOT_GLOBAL_MODELS,
    "minimax-cn": MINIMAX_CN_MODELS,
    minimax: MINIMAX_GLOBAL_MODELS,
    xiaomi: XIAOMI_MODELS,
    "xiaomi-token-plan-cn": XIAOMI_TOKEN_PLAN_CN_MODELS,
    "xiaomi-token-plan-sgp": XIAOMI_TOKEN_PLAN_SGP_MODELS,
    "xiaomi-token-plan-ams": XIAOMI_TOKEN_PLAN_AMS_MODELS,
    "zai-cn": ZAI_CODING_CN_MODELS,
    "zai-intl": ZAI_MODELS,
    "zai-coding-cn": ZAI_CODING_CN_MODELS,
    zai: ZAI_MODELS,
  };
  for (const spec of agent.models.catalog.getAllProviderSpecs()) {
    const channelModels = staticCatalogs[spec.channel.providerId];
    assert.ok(channelModels, `missing static catalog mapping for ${spec.channel.providerId}`);
    const ids = new Set(channelModels.map((m) => m.id));
    assert.ok(spec.channel.recommendedModels, `${spec.channel.providerId} must declare recommendedModels`);
    for (const tier of ["main", "subagent", "small"] as const) {
      const recList = spec.channel.recommendedModels?.[tier];
      assert.ok(recList && recList.length > 0, `${spec.channel.providerId} missing recommendedModels.${tier}`);
      for (const recId of recList) {
        assert.ok(ids.has(recId), `${spec.channel.providerId}.recommendedModels.${tier} includes unknown model '${recId}'`);
      }
    }
  }

  // Now isolate a fresh harness with ONLY OpenAI installed
  const single = createHarness(t);
  await single.mountPlugin(createProviderOpenAiDefinition());

  // 1. Before login: resolvedTiers exposes recommendedPreview for all 3 slots instead of blank
  const previewSnap = single.agent.models.snapshot();
  assert.equal(previewSnap.active, null);
  assert.equal(previewSnap.resolvedTiers.main.recommendedPreview?.modelId, "gpt-5.4");
  assert.equal(previewSnap.resolvedTiers.subagent.recommendedPreview?.modelId, "gpt-5.4-mini");
  assert.equal(previewSnap.resolvedTiers.small.recommendedPreview?.modelId, "gpt-5.4-nano");

  // 2. Connect OpenAI (without manually setting subagent or small)
  await single.agent.models.saveApiKey(
    { providerId: "openai", apiKey: "sk-openai-single", modelId: "gpt-5.4", setActive: true },
    single.action(),
  );
  const connectedSnap = single.agent.models.snapshot();
  assert.equal(connectedSnap.tiers.subagent, undefined);
  assert.equal(connectedSnap.tiers.small, undefined);
  assert.equal(connectedSnap.resolvedTiers.main.binding?.modelId, "gpt-5.4");
  assert.equal(connectedSnap.resolvedTiers.main.source, "explicit");
  assert.equal(connectedSnap.resolvedTiers.subagent.binding?.modelId, "gpt-5.4-mini");
  assert.equal(connectedSnap.resolvedTiers.subagent.source, "recommended");
  assert.equal(connectedSnap.resolvedTiers.small.binding?.modelId, "gpt-5.4-nano");
  assert.equal(connectedSnap.resolvedTiers.small.source, "recommended");

  const smallPlan = single.agent.models.resolveTierPlan("small");
  assert.deepEqual(
    smallPlan.candidates.map((c) => `${c.modelId}:${c.routingSource}`),
    [
      "gpt-5.4-nano:provider-recommended",
      "gpt-5.4-mini:auto-fallback",
      "gpt-5.4:auto-fallback",
    ],
  );
  assert.equal(single.agent.models.getAffectedTiersForPlugin("provider-openai").affectedTiers.length, 3);

  // 3. Refresh online models without nano -> small dynamically adapts to gpt-5.4-mini
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    Response.json({
      data: [{ id: "gpt-5.4" }, { id: "gpt-5.4-mini" }],
    })) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const refreshedSnap = await single.agent.models.refreshModels("openai");
  assert.equal(refreshedSnap.resolvedTiers.small.binding?.modelId, "gpt-5.4-mini");

  // 4. Disabling autoFallback on small restricts candidates to small only
  await single.agent.models.setTierFallbackPolicy(
    { tier: "small", policy: { candidates: [], autoFallback: false } },
    single.action(),
  );
  const restrictedSmallPlan = single.agent.models.resolveTierPlan("small");
  assert.deepEqual(
    restrictedSmallPlan.candidates.map((c) => `${c.modelId}:${c.routingSource}`),
    ["gpt-5.4-mini:provider-recommended"],
  );

  // 5. Adding Kimi & switching main to kimi-coding dynamically updates unbound subagent/small to Kimi's recommendations
  await single.mountPlugin(createProviderKimiDefinition());
  await single.agent.models.saveApiKey(
    { providerId: "kimi-coding", apiKey: "sk-kimi-1", setActive: true },
    single.action(),
  );
  const kimiSnap = single.agent.models.snapshot();
  assert.equal(kimiSnap.active?.providerId, "kimi-coding");
  assert.equal(kimiSnap.active?.modelId, "k3.1-pro");
  assert.equal(kimiSnap.resolvedTiers.subagent.binding?.providerId, "kimi-coding");
  assert.equal(kimiSnap.resolvedTiers.subagent.binding?.modelId, "kimi-for-coding");
  assert.equal(kimiSnap.resolvedTiers.small.binding?.providerId, "kimi-coding");
  assert.equal(kimiSnap.resolvedTiers.small.binding?.modelId, "kimi-for-coding-highspeed");

  // 6. Transient refreshModels error preserves previously cached online models
  globalThis.fetch = (async () => {
    throw new Error("network hiccup");
  }) as typeof fetch;
  const failedRefreshSnap = await single.agent.models.refreshModels("openai");
  const openAiChannelAfterErr = failedRefreshSnap.brands
    .find((b) => b.brandId === "openai")!
    .channels.find((c) => c.providerId === "openai")!;
  assert.equal(openAiChannelAfterErr.modelsFetched, true);
  assert.deepEqual(
    openAiChannelAfterErr.models.map((m) => m.id),
    ["gpt-5.4", "gpt-5.4-mini"],
  );
  assert.match(openAiChannelAfterErr.modelsError ?? "", /network hiccup/);

  // 7. Removing a credential prunes its candidates and preserves the explicit auto-fallback setting.
  await single.agent.models.setTierFallbackPolicy(
    {
      tier: "main",
      policy: {
        candidates: [{ providerId: "openai", modelId: "gpt-5.4", authType: "api_key" }],
        autoFallback: false,
      },
    },
    single.action(),
  );
  const afterRemoveOpenAi = await single.agent.models.removeCredential("openai", single.action());
  assert.deepEqual(afterRemoveOpenAi.tiers.fallbackPolicies?.main, { candidates: [], autoFallback: false });

  // 8. saveApiKey(..., { setActive: false }) on a single connected provider activates recommended main
  await single.agent.models.removeCredential("kimi-coding", single.action());
  const passiveSnap = await single.agent.models.saveApiKey(
    { providerId: "kimi-coding", apiKey: "sk-kimi-passive", setActive: false },
    single.action(),
  );
  assert.equal(passiveSnap.tiers.main, undefined);
  assert.equal(passiveSnap.active?.providerId, "kimi-coding");
  assert.equal(passiveSnap.active?.modelId, "k3.1-pro");
  assert.equal(passiveSnap.resolvedTiers.main.source, "recommended");
});

test("legacy v1/v2 vault payloads are ignored cleanly without legacy migration", async (t) => {
  const legacyV2Vault = JSON.stringify({
    version: 2,
    deviceId: "11111111-1111-4111-8111-111111111111",
    conversationId: "sess_v2",
    active: { providerId: "zai-coding-cn", modelId: "glm-5.3-flash", authType: "api_key" },
    credentials: {
      "zai-coding-cn": { type: "api_key", key: "sk-v2-preserved" },
    },
  });

  const { agent } = createHarness(t, legacyV2Vault);
  const snap = agent.models.snapshot();
  assert.deepEqual(snap.brands.map((b) => b.brandId), ["custom"]);
  assert.deepEqual(snap.tiers, {});
  assert.equal(snap.active, null);
});

test("#41 boundary: voice cascaded TTS endpoints work without any Chat provider plugin installed", () => {
  assert.equal(VOICE_TTS_BASE_URLS["openai"], "https://api.openai.com/v1");
  assert.equal(VOICE_TTS_BASE_URLS["xiaomi"], "https://api.xiaomimimo.com/v1");
  assert.equal(VOICE_TTS_BASE_URLS["xiaomi-token-plan-cn"], "https://token-plan-cn.xiaomimimo.com/v1");
});

test("tiered runtime run persists per-tier modelUsage (including unreported telemetry) into SQLite TaskHistoryStore", async (t) => {
  const { agent, action, storage } = createHarness(t);
  await agent.models.saveApiKey(
    {
      providerId: "custom",
      apiKey: "sk-mock-tier",
      modelId: "mock-main-model",
      custom: {
        api: "openai-completions",
        baseUrl: "https://mock-tier.local/v1",
        modelId: "mock-main-model",
      },
      setActive: true,
    },
    action(),
  );
  await agent.models.setTierModel(
    { tier: "subagent", binding: { providerId: "custom", modelId: "mock-sub-model", authType: "api_key" } },
    action(),
  );
  await agent.models.setTierModel(
    { tier: "small", binding: { providerId: "custom", modelId: "mock-small-model", authType: "api_key" } },
    action(),
  );

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
    // Simulate small model tool selector not reporting token usage, while main model reports tokens
    if (body.model === "mock-small-model") {
      return new Response(
        JSON.stringify({
          id: "chat_sel",
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "[]" }, finish_reason: "stop" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return openAiStreamResponse("TIER_RUN_OK", { prompt_tokens: 18, completion_tokens: 7 });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const result = await agent.run("Say hello cleanly", action(), () => {});
  assert.equal(result.answer, "TIER_RUN_OK");

  const details = agent.history.details(result.taskId);
  assert.ok(details.modelUsage, "Task details should carry modelUsage");
  assert.ok(details.modelUsage.totalCalls >= 1);
  assert.equal(details.modelUsage.byTier.main.calls, 1);
  assert.equal(details.modelUsage.byTier.main.reportedCalls, 1);
  assert.equal(details.modelUsage.byTier.main.totalTokens, 25);
  assert.equal(details.modelUsage.byTier.main.primaryModelId, "mock-main-model");

  // Reopen task from SQLite to confirm persistence
  const reopenedTask = storage.task(result.taskId);
  assert.equal(reopenedTask?.modelUsage?.byTier.main.totalTokens, 25);
});
