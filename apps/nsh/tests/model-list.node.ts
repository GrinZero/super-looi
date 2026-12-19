import test from "node:test";
import assert from "node:assert/strict";
import { createRemoteRuntimeBridge } from "../runtime/client/remote-runtime-adapter.js";
import { chooseConnectedModelId, fetchOnlineModels } from "../runtime/model-list.js";
import { dispatchWorkerRpc } from "../runtime/worker/rpc-handlers.js";

test("reads the signed-in ChatGPT account catalog using visible slugs", async () => {
  const models = await fetchOnlineModels(
    "https://api.openai.com/v1/",
    { Authorization: "Bearer account-token" },
    { fetcher: async (url, options) => {
      assert.equal(url, "https://api.openai.com/v1/models");
      assert.deepEqual(options?.headers, { Authorization: "Bearer account-token" });
      return Response.json({ models: [
        { slug: "gpt-live", display_name: "GPT Live", visibility: "list" },
        { slug: "hidden", display_name: "Hidden", visibility: "hide" },
      ] });
    } },
  );
  assert.deepEqual(models, [{ id: "gpt-live", name: "GPT Live" }]);
});

test("reads an OpenAI-compatible API key catalog", async () => {
  const models = await fetchOnlineModels(
    "https://api.kimi.com/coding/v1",
    { Authorization: "Bearer key" },
    { knownChatIds: new Set(["k3.1-pro"]), fetcher: async (url) => {
      assert.equal(url, "https://api.kimi.com/coding/v1/models");
      return Response.json({ data: [
        { id: "k3.1-pro" }, { id: "image-model" }, { id: "k3.1-pro" },
      ] });
    } },
  );
  assert.deepEqual(models, [{ id: "k3.1-pro", name: "k3.1-pro" }]);
});

test("picks a model actually listed for the connected subscription", () => {
  const accountModels = [{ id: "gpt-6.1-sol", name: "GPT 6.1 Sol" }];
  assert.equal(
    chooseConnectedModelId(accountModels, "", "gpt-5.4", "gpt-5.4"),
    "gpt-6.1-sol",
  );
});

test("worker RPC models.refreshModels does not pass UserActionRef as AbortSignal", async () => {
  const received: {
    refreshArgs?: unknown[];
    setTierArgs?: unknown[];
    setFallbackArgs?: unknown[];
  } = {};

  const fakeServer = {
    makeAction: () => ({ id: "fallback_action", at: 1 }),
    runtime: {
      agent: {
        models: {
          refreshModels: async (...args: unknown[]) => {
            received.refreshArgs = args;
            return { brands: [], active: null };
          },
          setTierModel: async (...args: unknown[]) => {
            received.setTierArgs = args;
            return { brands: [], active: null };
          },
          setTierFallbackPolicy: async (...args: unknown[]) => {
            received.setFallbackArgs = args;
            return { brands: [], active: null };
          },
        },
      },
    },
    voice: {},
  } as any;

  const fakeClient = {
    call: (method: string, params: Record<string, unknown> = {}) =>
      dispatchWorkerRpc(fakeServer, method, params),
  } as any;

  const bridge = createRemoteRuntimeBridge(
    fakeClient,
    {
      uiSessionId: "ui_test",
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
      schedule: { rules: [], runs: [], settings: { quietHours: [] } },
      scheduleExactAlarm: null,
      pendingInteractions: [],
      homeConfiguration: {},
      homeConnection: null,
      homeDashboard: null,
      bodyConfiguration: {},
      bodyStatus: { connected: false },
      voiceState: { phase: "idle" },
      voiceConfig: {},
      cascadedConfig: {},
      cascadedModels: {},
      appUpdate: { status: "idle" },
      videoLogin: {},
      videoAuth: { authorized: false },
      systemPermissions: {},
      toolInventory: { voice: [], foreground: [], scheduled: [] },
    } as any,
    {},
  );

  await (bridge.runtime.agent.models as any).refreshModels("openai");
  assert.deepEqual(received.refreshArgs, ["openai"]);

  const uiAction = { id: "act_1", at: 42 };
  await (bridge.runtime.agent.models as any).setTierModel(
    { tier: "main", binding: { providerId: "openai", modelId: "gpt-5.4" } },
    uiAction,
  );
  assert.deepEqual(received.setTierArgs, [
    { tier: "main", binding: { providerId: "openai", modelId: "gpt-5.4" } },
    uiAction,
  ]);

  await (bridge.runtime.agent.models as any).setTierFallbackPolicy(
    { tier: "main", policy: { candidates: [], autoFallback: false } },
    uiAction,
  );
  assert.deepEqual(received.setFallbackArgs, [
    { tier: "main", policy: { candidates: [], autoFallback: false } },
    uiAction,
  ]);
});
