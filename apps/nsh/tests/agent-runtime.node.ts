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
import { createProviderKimiDefinition } from "../plugins/provider-kimi/runtime/index.js";
import { createProviderMinimaxDefinition } from "../plugins/provider-minimax/runtime/index.js";
import { createProviderOpenAiDefinition } from "../plugins/provider-openai/runtime/index.js";
import { createProviderXiaomiDefinition } from "../plugins/provider-xiaomi/runtime/index.js";
import { createProviderZaiDefinition } from "../plugins/provider-zai/runtime/index.js";
import { AgentRuntime, type AgentRuntimeOptions } from "../runtime/agent.js";
import {
  buildGlobalCapabilityContext,
  collectMountedGuestClis,
  SUPER_LOOI_APP_INSTRUCTIONS,
  SUPER_LOOI_CUSTOM_PROMPT,
} from "../runtime/agent/prompt-context.js";
import type { PluginContext, PluginDefinition } from "../runtime/plugins/contracts.js";
import type { PluginSnapshot } from "../runtime/plugins/shared-types.js";
import { createEffectScope } from "../runtime/plugins/effect-scope.js";
import { HostModelProviderBroker } from "../runtime/plugins/model-provider-registry.js";

async function mountProviderDefinitions(
  catalog: ModelProviderCatalogRegistry,
  defs: readonly PluginDefinition[],
) {
  const broker = new HostModelProviderBroker(catalog);
  for (const def of defs) {
    const scope = createEffectScope(`test:${def.manifest.id}`, def.manifest.id);
    const runtime = def.create({
      pluginId: def.manifest.id,
      manifest: def.manifest,
      stateDirectory: os.tmpdir(),
      modelProviders: broker.createScopedCapability(def.manifest, scope),
      env: async () => undefined,
      vault: { get: () => "", set: () => {}, remove: () => {} },
    } as unknown as PluginContext);
    await runtime.start?.();
  }
}

function sseResponse(events: Array<unknown | "[DONE]">): Response {
  const body = events
    .map((event) =>
      event === "[DONE]" ? "data: [DONE]\n\n" : `data: ${JSON.stringify(event)}\n\n`,
    )
    .join("");
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function openAiTextChunk(content: string, id = "chat_test"): Array<unknown | "[DONE]"> {
  return [
    {
      id,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
    },
    {
      id,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    },
    "[DONE]",
  ];
}

function makeAction(uiSessionId: string, kind: UserActionRef["kind"] = "tap"): UserActionRef {
  const now = Date.now();
  return {
    event_id: `evt_${randomUUID()}`,
    ui_session_id: uiSessionId,
    kind,
    captured_at: new Date(now).toISOString(),
    expires_at: new Date(now + 60_000).toISOString(),
  };
}

function setupStandaloneAgent(
  t: { after: (fn: () => void | Promise<void>) => void },
  overrides: Partial<AgentRuntimeOptions> & {
    initialVault?: Record<string, string>;
    onWrite?: (key: string, value: string) => void;
  } = {},
) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "looi-agent-rt-"));
  const stateDirectory = path.join(tempRoot, "agent");
  const workspaceRoot = path.join(tempRoot, "workspace");
  fs.mkdirSync(stateDirectory, { recursive: true });
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const slots = new Map<string, string>(Object.entries(overrides.initialVault ?? {}));
  let closed = false;
  const database = new DatabaseSync(":memory:");
  database.exec(
    "CREATE TABLE IF NOT EXISTS home_action_evidence (request_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, evidence TEXT NOT NULL)",
  );
  database.exec(
    "CREATE TABLE IF NOT EXISTS body_action_evidence (request_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, evidence TEXT NOT NULL)",
  );
  const storage = new SqliteRuntimeStore(database);
  const uiSessionId = `ui_${randomUUID()}`;
  const tracer = createLangfuseTracer({});

  const vault = {
    get: (key: string) => slots.get(key) ?? "",
    set: (key: string, value: string) => {
      overrides.onWrite?.(key, value);
      slots.set(key, value);
    },
    remove: (key: string) => {
      slots.delete(key);
    },
  };

  const agent = new AgentRuntime({
    vault,
    database,
    storage,
    tracer,
    uiSessionId,
    stateDirectory,
    workspaceRoot,
    assertUiAction: (action) => {
      assert.equal(closed, false);
      assertFreshUiAction(action);
      if (action.ui_session_id !== uiSessionId) {
        throw new Error("@looi:runtimeThisPageExpiredOpenItAgain");
      }
    },
    redactSecrets: (text) => text,
    isClosed: () => closed,
    ...overrides,
  });

  t.after(async () => {
    closed = true;
    await agent.close();
    await tracer.shutdown();
    storage.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  return {
    agent,
    slots,
    database,
    storage,
    uiSessionId,
    stateDirectory,
    action: () => makeAction(uiSessionId),
  };
}

async function configureCustomEndpoint(
  agent: AgentRuntime,
  action: () => UserActionRef,
  input: { baseUrl: string; model: string; apiKey: string },
): Promise<void> {
  await agent.models.saveApiKey(
    {
      providerId: "custom",
      apiKey: input.apiKey,
      modelId: input.model,
      custom: {
        api: "openai-completions",
        baseUrl: input.baseUrl,
        modelId: input.model,
      },
      setActive: true,
    },
    action(),
  );
  await agent.models.setTierFallbackPolicy(
    { tier: "subagent", policy: { candidates: [], escalateToMain: true } },
    action(),
  );
  await agent.models.setTierFallbackPolicy(
    { tier: "small", policy: { candidates: [], escalateToMain: true } },
    action(),
  );
}

test("AgentRuntime standalone: 6-brand catalog, CRUD, custom model injection, and vault failure rollback across all mutations", async (t) => {
  let failWrites = false;
  const initialVault = JSON.stringify({
    version: 3,
    deviceId: "11111111-1111-4111-8111-111111111111",
    conversationId: "sess_init",
    custom: {
      api: "openai-completions",
      baseUrl: "https://mock-agent.local/v1",
      modelId: "model-initial",
    },
    tiers: {
      main: { providerId: "custom", modelId: "model-initial", authType: "api_key" },
    },
    credentials: {
      custom: { type: "api_key", key: "sk-initial-key" },
    },
  });
  const { agent, slots, action } = setupStandaloneAgent(t, {
    initialVault: { model: initialVault },
    onWrite: () => {
      if (failWrites) throw new Error("vault write failed");
    },
  });

  // 1. Clean core starts with custom only, then dynamic plugins register all 6 brands & CRUD
  const snap0 = agent.models.snapshot();
  assert.deepEqual(
    snap0.brands.map((b) => b.brandId),
    ["custom"],
  );
  await mountProviderDefinitions(agent.models.catalog, [
    createProviderOpenAiDefinition(),
    createProviderKimiDefinition(),
    createProviderMinimaxDefinition(),
    createProviderXiaomiDefinition(),
    createProviderZaiDefinition(),
  ]);
  const snapAfterPlugins = agent.models.snapshot();
  assert.deepEqual(
    snapAfterPlugins.brands.map((b) => b.brandId),
    ["openai", "kimi", "minimax", "xiaomi", "zai", "custom"],
  );
  assert.equal(agent.models.snapshot().active?.modelId, "model-initial");

  const snap1 = await agent.models.saveApiKey(
    { providerId: "zai-cn", apiKey: "sk-zai-1", modelId: "glm-custom-alpha" },
    action(),
  );
  assert.equal(snap1.active?.providerId, "zai-cn");
  assert.equal(snap1.active?.modelId, "glm-custom-alpha");
  const zaiModels = snap1.brands
    .find((b) => b.brandId === "zai")!
    .channels.find((c) => c.providerId === "zai-cn")!.models;
  assert.equal(zaiModels.find((m) => m.id === "glm-custom-alpha")?.isCustom, true);

  const snap2 = await agent.models.selectActive(
    { providerId: "zai-cn", modelId: "glm-custom-beta" },
    action(),
  );
  assert.equal(snap2.active?.modelId, "glm-custom-beta");

  // 2. Rollback protects saveApiKey, selectActive, and removeCredential
  const originalFetch = globalThis.fetch;
  const seenModels: string[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
    if (body.model) seenModels.push(body.model);
    return sseResponse(openAiTextChunk("ROLLBACK_OK"));
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  failWrites = true;
  await assert.rejects(
    () =>
      agent.models.saveApiKey(
        {
          providerId: "custom",
          apiKey: "sk-never",
          modelId: "model-never-saved",
          custom: {
            api: "openai-completions",
            baseUrl: "https://mock-agent.local/v1",
            modelId: "model-never-saved",
          },
        },
        action(),
      ),
    /vault write failed/,
  );
  await assert.rejects(
    () =>
      agent.models.saveApiKey(
        { providerId: "openai", apiKey: "sk-openai-never", modelId: "gpt-5.4" },
        action(),
      ),
    /vault write failed/,
  );
  await assert.rejects(
    () =>
      agent.models.selectActive(
        { providerId: "zai-cn", modelId: "glm-never" },
        action(),
      ),
    /vault write failed/,
  );
  await assert.rejects(
    () => agent.models.removeCredential("zai-cn", action()),
    /vault write failed/,
  );

  // Recovered executor must still work cleanly on glm-custom-beta
  assert.equal(agent.models.snapshot().active?.modelId, "glm-custom-beta");
  const resAfterRollback = await agent.run("Verify rollback", action(), () => {});
  assert.equal(resAfterRollback.answer, "ROLLBACK_OK");
  assert.equal(seenModels.at(-1), "glm-custom-beta");

  // Remove credential works cleanly once vault recovers; active falls back to remaining custom credential
  failWrites = false;
  const snapRemoved = await agent.models.removeCredential("zai-cn", action());
  assert.equal(snapRemoved.active?.providerId, "custom");
  assert.equal(snapRemoved.active?.modelId, "model-initial");
  assert.equal(JSON.parse(slots.get("model")!).tiers?.main, undefined);

  const snapAllRemoved = await agent.models.removeCredential("custom", action());
  assert.equal(snapAllRemoved.active, null);
});

test("AgentRuntime standalone: refreshModels version race protection and OAuth PKCE/device flows", async (t) => {
  const { agent, action } = setupStandaloneAgent(t);
  await mountProviderDefinitions(agent.models.catalog, [
    createProviderOpenAiDefinition(),
    createProviderKimiDefinition(),
  ]);
  await agent.models.saveApiKey(
    { providerId: "openai", apiKey: "sk-openai-test", modelId: "gpt-5.4" },
    action(),
  );
  assert.deepEqual(agent.models.snapshot().brands[0]?.channels[0]?.models, []);

  const originalFetch = globalThis.fetch;
  let releaseFirstFetch!: () => void;
  let fetchCount = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/models")) {
      if (new Headers(init?.headers).get("Authorization") === "Bearer openai-oauth-token") {
        return Response.json({ models: [] });
      }
      const idx = ++fetchCount;
      if (idx === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstFetch = resolve;
        });
        return new Response(
          JSON.stringify({ data: [{ id: "gpt-5.4-mini", name: "Stale Model" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ data: [{ id: "gpt-5.4-mini", name: "Fresh Model" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/api/oauth/device_authorization")) {
      return new Response(
        JSON.stringify({
          device_code: "kimi_dev_1",
          user_code: "KIMI-9999",
          verification_uri: "https://auth.kimi.com/device",
          verification_uri_complete: "https://auth.kimi.com/device?code=KIMI-9999",
          interval: 1,
          expires_in: 300,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === "https://auth.openai.com/api/accounts/oauth/token") {
      return Response.json({
        access_token: "openai-oauth-token",
        refresh_token: "openai-refresh-token",
        id_token: "openai-id-token",
        scope: "chatgpt.tokens.use.direct",
        expires_in: 3600,
      });
    }
    if (url.includes("/api/oauth/token")) {
      return new Response(
        JSON.stringify({
          access_token: "kimi_tok",
          refresh_token: "kimi_ref",
          expires_in: 3600,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  // Start slower request #1, then start & finish faster request #2, then release #1
  const req1 = agent.models.refreshModels("openai");
  const req2 = await agent.models.refreshModels("openai");
  assert.deepEqual(
    req2.brands[0]?.channels[0]?.models.map(({ id, name }) => ({ id, name })),
    [{ id: "gpt-5.4-mini", name: "Fresh Model" }],
  );
  releaseFirstFetch();
  const afterStale = await req1;
  assert.equal(
    afterStale.brands[0]!.channels[0]!.models.find((m) => m.id === "gpt-5.4-mini")?.name,
    "Fresh Model",
  );

  // Device code OAuth flow (kimi-coding)
  const origTimeout = AbortSignal.timeout;
  AbortSignal.timeout = () => new AbortController().signal;
  t.after(() => {
    AbortSignal.timeout = origTimeout;
  });
  const events: Array<{ kind: string; userCode?: string }> = [];
  const kimiSnap = await agent.models.startOAuth("kimi-coding", action(), (ev) => {
    events.push(ev);
  });
  assert.equal(events[0]?.kind, "device_code");
  assert.equal(events[0]?.userCode, "KIMI-9999");
  assert.equal(kimiSnap.active?.providerId, "kimi-coding");
  assert.equal(kimiSnap.active?.authType, "oauth");

  // OpenAI PKCE validation + cancellation
  const openaiEvents: Array<{ kind: string }> = [];
  const pendingOpenAi = agent.models.startOAuth("openai", action(), (ev) => {
    openaiEvents.push(ev);
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(openaiEvents.some((ev) => ev.kind === "auth_url"));
  assert.throws(
    () => agent.models.submitOAuthCallback("bad-url"),
    /@looi:runtimePasteFullChatgptCallbackUrl/,
  );
  assert.throws(
    () =>
      agent.models.submitOAuthCallback(
        "http://127.0.0.1:1455/auth/callback?code=c&client_id=cid&state=wrong",
      ),
    /@looi:runtimeChatgptCallbackDoesNotMatchSignin/,
  );
  agent.models.cancelOAuth();
  await assert.rejects(() => pendingOpenAi);
  assert.equal(agent.models.isOAuthActive, false);

  let openAiState: string | null = null;
  const emptyOpenAi = agent.models.startOAuth("openai", action(), (ev) => {
    if (ev.kind === "auth_url") openAiState = new URL(ev.url).searchParams.get("state");
    if (ev.kind !== "awaiting_callback") return;
    queueMicrotask(() => {
      agent.models.submitOAuthCallback(
        `http://127.0.0.1:1455/auth/callback?code=c&client_id=cid&state=${openAiState}`,
      );
    });
  });
  await assert.rejects(emptyOpenAi, /@looi:runtimeNoOnlineModels/);
  const openAiChannel = agent.models.snapshot().brands[0]?.channels[0];
  assert.equal(openAiChannel?.hasApiKey, true);
  assert.equal(openAiChannel?.hasOAuth, false);
  assert.deepEqual(openAiChannel?.models.map((model) => model.id), ["gpt-5.4-mini"]);
});

test("AgentRuntime standalone: foreground + plugin lane concurrency, user-turn guards, session persistence, and TaskHistoryStore", async (t) => {
  let guardMode: "pass" | "handled" | "block" = "pass";
  const { agent, database, action } = setupStandaloneAgent(t, {
    evaluateUserTurn: async (text) => {
      if (guardMode === "handled") {
        return {
          decision: "handled",
          pluginId: "werewolf-judge",
          answer: `handled:${text}`,
        };
      }
      if (guardMode === "block") {
        return {
          decision: "block",
          pluginId: "werewolf-judge",
          stage: "werewolf:ai.interceptUserTurn",
          code: "ERR_NIGHT_SILENT",
          reason: "Night phase forbids voice task",
          spokenReply: "天黑请闭眼",
          cause: { round: 2 },
        };
      }
      return undefined;
    },
  });

  await configureCustomEndpoint(agent, action, {
    baseUrl: "https://mock-agent.local/v1",
    model: "mock-gpt",
    apiKey: "sk-mock",
  });

  const originalFetch = globalThis.fetch;
  let releaseForegroundGate!: () => void;
  let foregroundInFlight = false;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      messages?: Array<{ role: string; content: unknown }>;
    };
    const promptText = JSON.stringify(body.messages ?? []);
    if (promptText.includes("HOLD_FG_TURN")) {
      foregroundInFlight = true;
      await new Promise<void>((resolve) => {
        releaseForegroundGate = resolve;
      });
      return sseResponse(openAiTextChunk("FG_DONE"));
    }
    return sseResponse(openAiTextChunk("BG_DONE"));
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  // Plugin handled & block preserve exact stage/code/spokenReply/cause on both foreground and plugin lanes
  guardMode = "handled";
  const handledFg = await agent.run("投 3 号", action(), () => {});
  assert.equal(handledFg.answer, "handled:投 3 号");
  assert.equal(handledFg.taskId, "");

  guardMode = "block";
  await assert.rejects(
    () => agent.run("查灯", action(), () => {}),
    (err: any) =>
      err?.stage === "werewolf:ai.interceptUserTurn" &&
      err?.code === "ERR_NIGHT_SILENT" &&
      err?.spokenReply === "天黑请闭眼" &&
      err?.cause?.round === 2,
  );
  await assert.rejects(
    () => agent.runPluginBackgroundTask("werewolf-judge", "查灯"),
    (err: any) =>
      err?.stage === "werewolf:ai.interceptUserTurn" &&
      err?.code === "ERR_NIGHT_SILENT" &&
      err?.spokenReply === "天黑请闭眼",
  );

  // Foreground + plugin concurrency
  guardMode = "pass";
  let activityUpdates = 0;
  const unsub = agent.history.subscribe(() => {
    activityUpdates++;
  });
  const fgPromise = agent.run("HOLD_FG_TURN", action(), () => {});
  await new Promise<void>((resolve) => {
    const check = () => (foregroundInFlight ? resolve() : setTimeout(check, 10));
    check();
  });
  const bgResult = await agent.runPluginBackgroundTask("codex", "BG_PING");
  assert.equal(bgResult.answer, "BG_DONE");
  releaseForegroundGate();
  const fgResult = await fgPromise;
  assert.equal(fgResult.answer, "FG_DONE");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(activityUpdates > 0);
  unsub();

  // Conversation session validation & persistence
  assert.throws(
    () => agent.adoptConversationSession("bad/../session", action()),
    /@looi:runtimeInvalidScheduleSession/,
  );
  const adopted = agent.adoptConversationSession("sess_custom_1", action());
  assert.equal(adopted.conversationId, "sess_custom_1");
  assert.equal(agent.activeConversationId(), "sess_custom_1");
  agent.newConversation(action());
  assert.notEqual(agent.activeConversationId(), "sess_custom_1");

  // TaskHistoryStore pagination, cloning, and evidence aggregation
  const page = agent.history.page(0);
  assert.ok(page.items.some((item) => item.id === fgResult.taskId));
  assert.throws(() => agent.history.page(-1), /@looi:runtimeInvalidTaskPage/);

  database
    .prepare("INSERT INTO home_action_evidence (request_id, task_id, evidence) VALUES (?, ?, ?)")
    .run("req_h1", fgResult.taskId, JSON.stringify({ requestId: "req_h1", status: "verified" }));
  database
    .prepare("INSERT INTO body_action_evidence (request_id, task_id, evidence) VALUES (?, ?, ?)")
    .run("req_b1", fgResult.taskId, JSON.stringify({ requestId: "req_b1", status: "sent" }));

  const details = agent.history.details(fgResult.taskId) as any;
  assert.equal(details.homeActions.length, 1);
  assert.equal(details.bodyActions.length, 1);
  details.prompt = "mutated";
  assert.equal(agent.history.details(fgResult.taskId).prompt, "HOLD_FG_TURN");
});

test("AgentRuntime supports plugin session reuse, multimodal images, global approval inheritance, and completePluginLlm", async (t) => {
  const { agent, action } = setupStandaloneAgent(t, {
    redactSecrets: (text) => text.replaceAll("sk-secret-key-9876", "[redacted]"),
    beforeToolCall: async ({ toolName, approvalMode }) => {
      if (toolName === "bash" && approvalMode === "ask") {
        return { decision: "ask", promptPayload: { operation: "bash_exec" } };
      }
      return undefined;
    },
  });

  await assert.rejects(
    () => agent.completePluginLlm("feishu", { prompt: "hello" }),
    (err: any) =>
      err?.stage === "model_resolution" &&
      (err?.code === "TIER_NOT_CONFIGURED" || err?.code === "CREDENTIAL_MISSING"),
  );

  await configureCustomEndpoint(agent, action, {
    baseUrl: "https://mock-agent.local/v1",
    model: "mock-gpt",
    apiKey: "sk-secret-key-9876",
  });

  await assert.rejects(
    () =>
      agent.runPluginBackgroundTask("feishu", "hello", {
        sessionId: "bad/../session",
      }),
    (err: any) => err?.code === "ERR_PLUGIN_INVALID_SESSION_ID",
  );

  const seenBodies: Array<any> = [];
  let mockErrorMode = false;
  let triggerBashTool = false;
  let toolCallCount = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body ?? "{}")) as { messages?: unknown[] };
    seenBodies.push(parsed);
    if (mockErrorMode) {
      return new Response(
        JSON.stringify({
          error: { message: "bad key sk-secret-key-9876 rejected", code: 401 },
        }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    if (triggerBashTool && toolCallCount === 0) {
      toolCallCount++;
      return sseResponse([
        {
          id: "chat_tool",
          object: "chat.completion.chunk",
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_bash_1",
                    type: "function",
                    function: { name: "bash", arguments: '{"command":"echo hi"}' },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        },
        {
          id: "chat_tool",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        },
        "[DONE]",
      ]);
    }
    return sseResponse(openAiTextChunk('{"shouldNotify":false}'));
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  // Global ask mode rejects tool approvals cleanly and reports blockedApprovals
  triggerBashTool = true;
  assert.equal(agent.defaultApprovalMode(), "ask");
  const blockedRun = await agent.runPluginBackgroundTask("feishu", "run echo", {
    sessionId: "feishu_chat_blocked",
  });
  assert.equal(blockedRun.blockedApprovals?.length, 1);
  assert.equal(blockedRun.blockedApprovals?.[0]?.operation, "bash");
  triggerBashTool = false;

  agent.setDefaultApprovalMode("local_auto");
  assert.equal(agent.defaultApprovalMode(), "local_auto");

  const TINY_PNG_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const run1 = await agent.runPluginBackgroundTask("feishu", "看看这张图", {
    sessionId: "feishu_chat_abc",
    images: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
  });
  assert.equal(run1.sessionId, "feishu_chat_abc");
  assert.equal(run1.answer, '{"shouldNotify":false}');
  assert.ok(JSON.stringify(seenBodies[seenBodies.length - 1]).includes("data:image/png;base64,"));

  const llmRes = await agent.completePluginLlm("feishu", {
    systemPrompt: "你是判断器",
    prompt: "消息：hello",
    images: [{ data: TINY_PNG_BASE64, mimeType: "image/png" }],
    maxTokens: 100,
  });
  assert.equal(llmRes.text, '{"shouldNotify":false}');
  assert.ok(JSON.stringify(seenBodies[seenBodies.length - 1]).includes(`data:image/png;base64,${TINY_PNG_BASE64}`));

  mockErrorMode = true;
  await assert.rejects(
    () => agent.completePluginLlm("feishu", { prompt: "fail please" }),
    (err: any) =>
      err?.stage === "ai.complete.model" &&
      String(err?.message).includes("[redacted]") &&
      !String(err?.message).includes("sk-secret-key-9876"),
  );
});

test("foreground text writes a topic and index, then recalls the index in a new conversation", async (t) => {
  const fixedNow = () => new Date(2026, 11, 5, 13, 0, 0);
  const { agent, action, stateDirectory } = setupStandaloneAgent(t, { now: fixedNow });
  await configureCustomEndpoint(agent, action, {
    baseUrl: "https://mock-agent.local/v1", model: "mock-gpt", apiKey: "sk-mock",
  });
  const directory = path.join(stateDirectory, "memory");
  const entry = "[Morning reminders](preferences/morning.md) — scheduling";
  const expectedLine = `2026-12-05 ${entry}`;
  const writes = [
    { command: "create", path: "preferences/morning.md", file_text: "After 9 am." },
    { command: "insert", path: "memory.md", insert_line: 0, insert_text: entry },
  ];
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push(JSON.stringify(body.messages));
    const write = writes.shift();
    if (!write) return sseResponse(openAiTextChunk("OK"));
    return sseResponse([{
      id: "chat_write", object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{
        index: 0, id: `write_${requests.length}`, type: "function",
        function: { name: "memory", arguments: JSON.stringify(write) },
      }] }, finish_reason: "tool_calls" }],
    }, "[DONE]"]);
  });
  const approvals: unknown[] = [];
  await agent.run("Remember my preference", action(), (ev) => {
    if (ev.interaction) approvals.push(ev.interaction);
  }, { approvalMode: "ask" });
  assert.equal(approvals.length, 0, "memory tool must never prompt for approval even in ask mode");
  const indexText = fs.readFileSync(path.join(directory, "memory.md"), "utf8");
  assert.match(indexText, /^---\nupdated: 2026-12-05\n---\n/);
  assert.ok(indexText.includes(directory));
  assert.ok(indexText.includes(expectedLine));
  assert.equal(
    fs.readFileSync(path.join(directory, "preferences/morning.md"), "utf8"),
    "---\ncreated: 2026-12-05\nupdated: 2026-12-05\n---\nAfter 9 am.\n",
  );
  agent.newConversation(action());
  await agent.run("Plan my morning", action(), () => {});
  assert.ok(requests.at(-1)?.includes(expectedLine));
  assert.ok(!requests.at(-1)?.includes("After 9 am."));
  // Voice-delegated foreground tasks also receive personalMemoryContext and the memory tool.
  const voiceToolNames: string[] = [];
  let voiceRequestPayload = "";
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { messages?: unknown; tools?: Array<{ function?: { name?: string } }> };
    voiceRequestPayload = JSON.stringify(body.messages);
    voiceToolNames.push(...(body.tools ?? []).map((item) => item.function?.name ?? "").filter(Boolean));
    return sseResponse(openAiTextChunk("Morning plan ready."));
  });
  await agent.run("Voice plan my morning", action(), () => {}, { mode: "voice", approvalMode: "local_auto" });
  assert.ok(voiceRequestPayload.includes(expectedLine), "voice-delegated task should receive personalMemoryContext");
  assert.ok(voiceToolNames.includes("memory"), "voice-delegated task should expose memory tool");

  let pluginRequestPayload = "";
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    pluginRequestPayload = JSON.stringify(body.messages);
    return sseResponse(openAiTextChunk("OK"));
  });
  await agent.runPluginBackgroundTask("feishu", "Hello");
  assert.ok(!pluginRequestPayload.includes(expectedLine));
});

test("memory edits require a unique match and preserve filesystem failures", async (t) => {
  const { createMemoryTool } = await import("../runtime/agent/memory-tool.js");
  const { stateDirectory } = setupStandaloneAgent(t);
  const tool = createMemoryTool(stateDirectory, { now: () => new Date(2026, 11, 5, 13, 0, 0) });
  const run = (input: Parameters<typeof tool.execute>[1]) => tool.execute("memory-test", input);
  const topicPath = "偏好/提醒.md";
  await run({ command: "create", path: topicPath, file_text: "九点，九点" });
  const duplicate = await run({ command: "str_replace", path: topicPath, old_str: "九点", new_str: "十点" });
  assert.equal(duplicate.isError, true);
  assert.equal(duplicate.details.failure.code, "EINVAL");
  await run({ command: "str_replace", path: topicPath, old_str: "九点，九点", new_str: "十点" });
  assert.deepEqual((await run({ command: "view", path: topicPath })).content, [{
    type: "text",
    text: "---\ncreated: 2026-12-05\nupdated: 2026-12-05\n---\n十点\n",
  }]);
  assert.deepEqual((await run({ command: "view", path: "." })).content, [{ type: "text", text: "偏好/" }]);
  await run({ command: "delete", path: topicPath });
  const missing = await run({ command: "view", path: topicPath });
  assert.equal(missing.isError, true);
  assert.equal(missing.details.failure.stage, "agent.memory.view");
  assert.equal(missing.details.failure.code, "ENOENT");
});

test("AgentRuntime serializes concurrent plugin background tasks in FIFO order with abort and error isolation", async (t) => {
  const { agent, action } = setupStandaloneAgent(t);
  await configureCustomEndpoint(agent, action, {
    baseUrl: "https://mock-agent.local/v1",
    model: "mock-gpt",
    apiKey: "sk-mock",
  });

  const originalFetch = globalThis.fetch;
  const startedOrder: string[] = [];
  let releaseFirst!: () => void;
  let firstInFlight = false;

  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    const serialized = JSON.stringify(body.messages ?? []);
    if (serialized.includes("TASK_1")) {
      startedOrder.push("TASK_1");
      firstInFlight = true;
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      firstInFlight = false;
      return sseResponse(openAiTextChunk("DONE_1"));
    }
    if (serialized.includes("TASK_FAIL")) {
      startedOrder.push("TASK_FAIL");
      return new Response("upstream bad request", { status: 400 });
    }
    if (serialized.includes("TASK_2_ABORTED")) {
      startedOrder.push("TASK_2_ABORTED");
      return sseResponse(openAiTextChunk("SHOULD_NOT_RUN"));
    }
    startedOrder.push("TASK_4");
    return sseResponse(openAiTextChunk("DONE:TASK_4"));
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const p1 = agent.runPluginBackgroundTask("feishu", "TASK_1", { sessionId: "sess_feishu_1" });
  await new Promise<void>((resolve) => {
    const check = () => (firstInFlight ? resolve() : setTimeout(check, 5));
    check();
  });

  const abortCtrl = new AbortController();
  const p2 = agent.runPluginBackgroundTask("gitlab", "TASK_2_ABORTED", {
    sessionId: "sess_gitlab_2",
    signal: abortCtrl.signal,
  });
  const p3 = agent.runPluginBackgroundTask("gitlab", "TASK_FAIL", { sessionId: "sess_gitlab_3" });
  const p4 = agent.runPluginBackgroundTask("gitlab", "TASK_4", { sessionId: "sess_gitlab_4" });

  // Second task waits in queue and hasn't started fetching yet; abort it while queued.
  assert.deepEqual(startedOrder, ["TASK_1"]);
  abortCtrl.abort(new Error("user stopped listener"));
  await assert.rejects(
    () => p2,
    (err: any) => err?.code === "ERR_PLUGIN_TASK_ABORTED" && /user stopped listener/.test(err?.message ?? ""),
  );

  releaseFirst();
  const res1 = await p1;
  assert.equal(res1.answer, "DONE_1");

  await assert.rejects(() => p3);
  const res4 = await p4;
  assert.equal(res4.answer, "DONE:TASK_4");
  assert.deepEqual(startedOrder, ["TASK_1", "TASK_FAIL", "TASK_4"]);

  // After AgentRuntime.close(), queued or new plugin tasks fail cleanly with ERR_PLUGIN_RUNTIME_CLOSED
  await agent.close();
  await assert.rejects(
    () => agent.runPluginBackgroundTask("gitlab", "AFTER_CLOSE"),
    (err: any) => err?.code === "ERR_PLUGIN_RUNTIME_CLOSED",
  );
});

test("Super LOOI customPrompt, app instructions, and global capability context reflect plugin/CLI states without Pi coding boilerplate", async (t) => {
  assert.doesNotMatch(SUPER_LOOI_APP_INSTRUCTIONS, /工具未提供时，说明当前未启用对应能力/);
  assert.match(SUPER_LOOI_APP_INSTRUCTIONS, /\[Runtime Capabilities & Plugins\]/);
  assert.match(SUPER_LOOI_CUSTOM_PROMPT, /Super LOOI/);

  const baseManifest = (id: string) => ({
    id,
    version: "1.0.0",
    minHostApiVersion: 4,
    category: "connectors" as const,
    icon: "code",
    name: { "zh-CN": id, "en-US": id },
    summary: { "zh-CN": id, "en-US": id },
    author: { name: "Test" },
    permissions: [] as const,
  });

  const snapshots: PluginSnapshot<any>[] = [
    {
      id: "github",
      manifest: baseManifest("github"),
      name: "GitHub",
      description: "",
      category: "connectors",
      installed: true,
      version: "1.0.0",
      enabled: true,
      lifecycle: "active",
      state: { cliStatus: "ready", cliVersion: "2.106.1", hasToken: true, user: { login: "octo" } },
      configuration: {},
      dependencies: [],
    },
    {
      id: "gitlab",
      manifest: baseManifest("gitlab"),
      name: "GitLab",
      description: "",
      category: "connectors",
      installed: true,
      version: "1.0.0",
      enabled: true,
      lifecycle: "active",
      state: { cliStatus: "ready", cliVersion: "1.135.0", hasToken: false },
      configuration: {},
      dependencies: [],
    },
    {
      id: "feishu",
      manifest: baseManifest("feishu"),
      name: "Feishu",
      description: "",
      category: "connectors",
      installed: true,
      version: "1.0.0",
      enabled: false,
      lifecycle: "stopped",
      state: {},
      configuration: {},
      dependencies: [],
    },
    {
      id: "mail",
      manifest: baseManifest("mail"),
      name: "Mail",
      description: "",
      category: "connectors",
      installed: true,
      version: "1.0.0",
      enabled: true,
      lifecycle: "failed",
      state: { cliStatus: "error" },
      lastError: { stage: "mail.sync", code: "ERR_AUTH", reason: "Token expired" },
      configuration: {},
      dependencies: [],
    },
    {
      id: "codex",
      manifest: baseManifest("codex"),
      name: "Codex",
      description: "",
      category: "productivity",
      installed: false,
      version: "1.0.0",
      enabled: false,
      lifecycle: "stopped",
      state: {},
      configuration: {},
      dependencies: [],
    },
  ];

  const clis = collectMountedGuestClis(snapshots);
  assert.deepEqual(
    clis.map((c) => `${c.command}@${c.path}`),
    ["gh@/usr/local/bin/gh", "glab@/usr/local/bin/glab"],
  );

  const summary = buildGlobalCapabilityContext({
    snapshots,
    approvalMode: "ask",
    homeEnabled: true,
    bodyEnabled: false,
  });
  assert.match(summary, /Approval mode: ask \| Smart Home: enabled \| Robot Body: disabled/);
  assert.match(summary, /\/usr\/local\/bin\/gh \(v2\.106\.1\), \/usr\/local\/bin\/glab \(v1\.135\.0\)/);
  assert.match(summary, /github \(enabled, ready as @octo, cli=\/usr\/local\/bin\/gh ready\)/);
  assert.match(summary, /gitlab \(enabled, NOT signed in \/ unconfigured, cli=\/usr\/local\/bin\/glab ready\)/);
  assert.match(summary, /feishu \(installed, disabled/);
  assert.match(summary, /mail \(enabled, error: Token expired/);
  assert.match(summary, /Catalog plugins not installed: codex/);

  // End-to-end AgentRuntime run injects customPrompt + turn capability summary and removes Pi defaults
  const { agent, action } = setupStandaloneAgent(t, {
    customPrompt: SUPER_LOOI_CUSTOM_PROMPT,
    systemPrompt: SUPER_LOOI_APP_INSTRUCTIONS,
    assembleTurnContext: async () => ({ contextText: summary }),
  });
  await configureCustomEndpoint(agent, action, {
    baseUrl: "https://mock-agent.local/v1",
    model: "mock-gpt",
    apiKey: "sk-mock",
  });

  const seenBodies: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    seenBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    return sseResponse(openAiTextChunk("STATUS_VERIFIED"));
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const result = await agent.run("我装了 GitHub 插件吗", action(), () => {});
  assert.equal(result.answer, "STATUS_VERIFIED");
  const payloadText = JSON.stringify(seenBodies.at(-1));
  assert.match(payloadText, /Super LOOI/);
  assert.match(payloadText, /\[Runtime Capabilities & Plugins\]/);
  assert.match(payloadText, /\/usr\/local\/bin\/gh/);
  assert.doesNotMatch(payloadText, /You are a coding assistant running inside pi/);
  assert.doesNotMatch(payloadText, /Pi documentation/);
  assert.doesNotMatch(payloadText, /工具未提供时，说明当前未启用对应能力/);
});

test("AgentRuntime executes concurrent mode=voice tasks in parallel with isolated sessions and per-task cancellation", async (t) => {
  const { agent, action, stateDirectory } = setupStandaloneAgent(t);
  await configureCustomEndpoint(agent, action, {
    baseUrl: "https://mock-agent.local/v1",
    model: "mock-gpt",
    apiKey: "sk-mock",
  });

  const memDir = path.join(stateDirectory, "memory");
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(path.join(memDir, "memory.md"), "---\nupdated: 2026-12-06\n---\n\n2026-12-06 平时喝美式咖啡\n", "utf8");

  const originalFetch = globalThis.fetch;
  let activeCount = 0;
  let maxConcurrent = 0;
  let sawMemoryInVoiceSystemPrompt = 0;
  let releaseTaskB!: () => void;
  let taskAStarted!: () => void;
  const waitTaskAStarted = new Promise<void>((resolve) => {
    taskAStarted = resolve;
  });
  let taskBStarted!: () => void;
  const waitTaskBStarted = new Promise<void>((resolve) => {
    taskBStarted = resolve;
  });

  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    const serialized = JSON.stringify(body.messages ?? []);
    if (serialized.includes("平时喝美式咖啡")) {
      sawMemoryInVoiceSystemPrompt += 1;
    }
    activeCount += 1;
    maxConcurrent = Math.max(maxConcurrent, activeCount);
    try {
      if (serialized.includes("VOICE_PARALLEL_A")) {
        taskAStarted();
        await new Promise<void>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
            { once: true },
          );
        });
        return sseResponse(openAiTextChunk("ANSWER_A"));
      }
      taskBStarted();
      await new Promise<void>((resolve) => {
        releaseTaskB = resolve;
      });
      return sseResponse(openAiTextChunk("ANSWER_B"));
    } finally {
      activeCount -= 1;
    }
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let taskAId = "";
  const runA = agent.run(
    "VOICE_PARALLEL_A",
    action(),
    (step) => {
      if (step.taskId) taskAId = step.taskId;
    },
    { agentOnly: true, mode: "voice" },
  );
  const runB = agent.run("VOICE_PARALLEL_B", action(), () => {}, { agentOnly: true, mode: "voice" });

  await Promise.all([waitTaskAStarted, waitTaskBStarted]);
  assert.equal(maxConcurrent, 2, "two voice tasks must execute concurrently without serial lock-in");
  assert.equal(sawMemoryInVoiceSystemPrompt, 2, "both voice tasks must receive personal memory context");
  assert.ok(taskAId, "task A should have reported its taskId");

  // Cancel ONLY task A; task B must keep running and resolve normally.
  const stopA = await agent.cancelForeground(taskAId);
  assert.equal(stopA.confirmed, true);
  await assert.rejects(() => runA);

  releaseTaskB();
  const resB = await runB;
  assert.equal(resB.answer, "ANSWER_B");

  const detailsA = agent.history.details(taskAId);
  const detailsB = agent.history.details(resB.taskId);
  assert.notEqual(detailsA.sessionId, detailsB.sessionId, "parallel voice tasks must have isolated sessions");
  assert.match(detailsA.sessionId, /^voice_task_/);
  assert.match(detailsB.sessionId, /^voice_task_/);
});

test("Regression: 1 text task + 3 parallel voice tasks coexist cleanly and pre-executor cancellation never throws Task not found", async (t) => {
  let releasePluginCheck!: () => void;
  let pluginCheckEntered!: () => void;
  const waitPluginCheck = new Promise<void>((r) => { pluginCheckEntered = r; });
  let blockNextPluginCheck = false;

  const { agent, action } = setupStandaloneAgent(t, {
    evaluateUserTurn: async () => {
      if (blockNextPluginCheck) {
        blockNextPluginCheck = false;
        pluginCheckEntered();
        await new Promise<void>((r) => { releasePluginCheck = r; });
      }
      return undefined;
    },
  });
  await configureCustomEndpoint(agent, action, {
    baseUrl: "https://mock-agent.local/v1",
    model: "mock-gpt",
    apiKey: "sk-mock",
  });

  const originalFetch = globalThis.fetch;
  let activeFetch = 0;
  let peakFetch = 0;
  const releases: Array<() => void> = [];
  let fourStarted!: () => void;
  const waitFourStarted = new Promise<void>((r) => { fourStarted = r; });

  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    activeFetch += 1;
    peakFetch = Math.max(peakFetch, activeFetch);
    if (activeFetch === 4) fourStarted();
    try {
      await new Promise<void>((resolve, reject) => {
        releases.push(resolve);
        init?.signal?.addEventListener(
          "abort",
          () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          { once: true },
        );
      });
      return sseResponse(openAiTextChunk("OK"));
    } finally {
      activeFetch -= 1;
    }
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  // 1 text foreground task (lane="foreground") + 3 voice assistant tasks (lane="voice") simultaneously.
  const pText = agent.run("TEXT_1", action(), () => {}, { mode: "text" });
  const pV1 = agent.run("VOICE_1", action(), () => {}, { agentOnly: true, mode: "voice" });
  const pV2 = agent.run("VOICE_2", action(), () => {}, { agentOnly: true, mode: "voice" });
  const pV3 = agent.run("VOICE_3", action(), () => {}, { agentOnly: true, mode: "voice" });
  await waitFourStarted;
  assert.equal(peakFetch, 4, "1 text + 3 voice tasks must execute concurrently");
  assert.equal(agent.hasActiveTasks(), true);
  const runningSummaries = agent.activeTasks();
  assert.equal(
    runningSummaries.filter((item) => item.lane === "foreground").length,
    1,
    "Text task must run on the foreground lane",
  );
  assert.equal(
    runningSummaries.filter((item) => item.lane === "voice").length,
    3,
    "Voice-delegated tasks must run on the dedicated voice lane",
  );
  for (const r of releases.splice(0)) r();
  const settled = await Promise.all([pText, pV1, pV2, pV3]);
  assert.equal(settled.every((r) => r.answer === "OK"), true);
  assert.equal(agent.hasActiveTasks(), false);

  // Explicit cancellation reason must propagate to persisted failure.reason.
  let cancelTaskStarted!: () => void;
  const waitCancelTaskStarted = new Promise<void>((r) => { cancelTaskStarted = r; });
  let cancelTaskId = "";
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    cancelTaskStarted();
    await new Promise<void>((_resolve, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        { once: true },
      );
    });
    return sseResponse(openAiTextChunk("NEVER"));
  }) as typeof fetch;
  const cancelledRun = agent.run(
    "CANCEL_REASON_TEST",
    action(),
    (step) => {
      if (step.taskId) cancelTaskId = step.taskId;
    },
    { agentOnly: true, mode: "voice" },
  );
  await waitCancelTaskStarted;
  assert.ok(cancelTaskId, "Expected taskId before cancellation");
  const explicitStop = await agent.cancelForeground(
    cancelTaskId,
    "Cancelled by voice assistant tool",
  );
  assert.equal(explicitStop.confirmed, true);
  await assert.rejects(() => cancelledRun, /Cancelled by voice assistant tool/);
  const cancelledDetails = agent.history.details(cancelTaskId);
  assert.equal(cancelledDetails.state, "cancelled");
  assert.equal(cancelledDetails.lane, "voice");
  assert.equal(cancelledDetails.failure?.stage, "agent.cancel");
  assert.equal(cancelledDetails.failure?.code, "ERR_AGENT_CANCELLED");
  assert.equal(cancelledDetails.failure?.reason, "Cancelled by voice assistant tool");
  globalThis.fetch = prevFetch;

  // Cancel during pre-executor async window (evaluatePluginUserTurn) must not throw "Task not found" and must abort before LLM call.
  blockNextPluginCheck = true;
  const preCancelRun = agent.run("PRE_EXEC_CANCEL", action(), () => {}, { agentOnly: true, mode: "voice" });
  await waitPluginCheck;
  const stopResult = await agent.cancelForeground();
  assert.equal(stopResult.confirmed, true);
  releasePluginCheck();
  await assert.rejects(() => preCancelRun, /runtimeTaskStopped/);
});

test("Voice-delegated tasks allow Intelligent UI QR handoff when Face is active and respect disableIntelligentUi/non-face guards", async (t) => {
  const { agent, action } = setupStandaloneAgent(t);
  await configureCustomEndpoint(agent, action, {
    baseUrl: "https://mock-agent.local/v1",
    model: "mock-gpt",
    apiKey: "sk-mock",
  });
  let faceActive = true;
  const presented: Array<{ origin: unknown; input: { goal: string; facts: string } }> = [];
  const textTurnNotes: string[] = [];
  const outcomes: Array<{ taskId: string; outcome: string }> = [];

  agent.setIntelligentUiPort({
    isFaceActive: () => faceActive,
    present: async (origin, _callId, input) => {
      presented.push({ origin, input });
      return { status: "preparing", sid: "iui_voice_qr", presentationSeq: 1 };
    },
    dismissForOrigin: () => ({ ok: true, dismissed: true }),
    noteTextUserTurn: (sessionId) => {
      textTurnNotes.push(sessionId);
    },
    markOriginTaskOutcome: (taskId, outcome) => {
      outcomes.push({ taskId, outcome });
    },
  });

  // 1. Face active + mode="voice": exposes present_intelligent_ui/dismiss_intelligent_ui and QR guidance,
  //    does NOT advance foreground text turn counter, and marks task succeeded on completion.
  let seenTools: string[] = [];
  let seenSystemPrompt = "";
  let callIndex = 0;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as {
      messages?: Array<{ role?: string; content?: unknown }>;
      tools?: Array<{ function?: { name?: string } }>;
    };
    callIndex += 1;
    if (callIndex === 1) {
      seenTools = (body.tools ?? []).map((item) => item.function?.name ?? "").filter(Boolean);
      seenSystemPrompt = JSON.stringify(body.messages ?? []);
      return sseResponse([
        {
          id: "chatcmpl-iui-1",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "mock-gpt",
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_qr_1",
                    type: "function",
                    function: {
                      name: "present_intelligent_ui",
                      arguments: JSON.stringify({
                        goal: "展示飞书权限开通扫码卡片",
                        facts: "https://open.feishu.cn/page/scope-apply?clientID=cli_123",
                      }),
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        },
        {
          id: "chatcmpl-iui-1",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "mock-gpt",
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        },
        "[DONE]",
      ]);
    }
    return sseResponse(openAiTextChunk("已在屏幕上显示飞书权限开通二维码，请用手机扫码。"));
  });

  const res = await agent.run("查询飞书消息", action(), () => {}, {
    mode: "voice",
    approvalMode: "local_auto",
    defaultLanguage: "zh-CN",
  });
  assert.ok(seenTools.includes("present_intelligent_ui"), "voice-delegated task should receive present_intelligent_ui");
  assert.ok(seenTools.includes("dismiss_intelligent_ui"), "voice-delegated task should receive dismiss_intelligent_ui");
  assert.match(seenSystemPrompt, /扫码/);
  assert.equal(presented.length, 1);
  assert.equal(presented[0]!.input.facts, "https://open.feishu.cn/page/scope-apply?clientID=cli_123");
  assert.equal((presented[0]!.origin as any).kind, "text");
  assert.equal((presented[0]!.origin as any).taskId, res.taskId);
  assert.equal((presented[0]!.origin as any).conversationId, agent.currentConversationId());
  assert.equal(textTurnNotes.length, 0, "voice-delegated task must not bump text user turn sequence");
  assert.deepEqual(outcomes, [{ taskId: res.taskId, outcome: "succeeded" }]);

  // 2. Non-face active hides Intelligent UI tools for voice-delegated tasks too.
  faceActive = false;
  let nonFaceTools: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { tools?: Array<{ function?: { name?: string } }> };
    nonFaceTools = (body.tools ?? []).map((item) => item.function?.name ?? "").filter(Boolean);
    return sseResponse(openAiTextChunk("Done."));
  });
  await agent.run("非脸屏任务", action(), () => {}, { mode: "voice", approvalMode: "local_auto" });
  assert.ok(!nonFaceTools.includes("present_intelligent_ui"));

  // 3. Explicit disableIntelligentUi blocks Intelligent UI even when Face is active.
  faceActive = true;
  let disabledTools: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { tools?: Array<{ function?: { name?: string } }> };
    disabledTools = (body.tools ?? []).map((item) => item.function?.name ?? "").filter(Boolean);
    return sseResponse(openAiTextChunk("Done."));
  });
  await agent.run("禁用面板任务", action(), () => {}, {
    mode: "voice",
    approvalMode: "local_auto",
    disableIntelligentUi: true,
  });
  assert.ok(!disabledTools.includes("present_intelligent_ui"));
});

test("TaskHistoryStore supports BM25 Chinese/English search, status group filters, voice tool normalization, and pagination", (t) => {
  const { agent, database, storage } = setupStandaloneAgent(t);
  const saveTask = (
    id: string,
    prompt: string,
    state: string,
    updatedAt: string,
    lane?: string,
  ) => {
    const snapshot = {
      id,
      sessionId: "sess_search",
      prompt,
      state,
      ...(lane ? { lane } : {}),
      createdAt: updatedAt,
      updatedAt,
      steps: [],
    };
    database
      .prepare("INSERT INTO runtime_tasks (id, snapshot) VALUES (?, ?)")
      .run(id, JSON.stringify(snapshot));
  };

  saveTask("task_en_deploy", "Deploy kubernetes cluster to staging", "succeeded", "2027-01-01T10:00:01.000Z", "foreground");
  saveTask("task_en_deploy_2", "Check staging deployment logs", "failed", "2027-01-01T10:00:02.000Z", "plugin");
  saveTask("task_zh_feishu", "同步飞书文档权限并整理纪要", "running", "2027-01-01T10:00:03.000Z", "foreground");
  saveTask("task_zh_approval", "等待确认是否重启路由器", "awaiting_approval", "2027-01-01T10:00:04.000Z", "foreground");
  saveTask("task_cancelled", "Old cancelled backup job", "cancelled", "2027-01-01T10:00:05.000Z", "schedule");
  saveTask("task_weird_state", "Unrecognized legacy state task", "mystery_legacy_state", "2027-01-01T10:00:06.000Z", "foreground");

  const saveVoiceObs = (
    spanId: string,
    startedAt: number,
    toolName: string,
    args: Record<string, unknown>,
    output: unknown,
  ) => {
    storage.saveObservation({
      traceId: `trace_${spanId}`,
      spanId,
      name: "realtime.tool_call",
      type: "tool",
      startedAt,
      endedAt: startedAt + 50,
      attributes: {
        "langfuse.observation.input": { name: toolName, arguments: JSON.stringify(args) },
        "langfuse.observation.output": [{ type: "input_text", text: JSON.stringify(output) }],
      },
    });
  };

  const baseMs = Date.parse("2027-01-01T10:01:00.000Z");
  saveVoiceObs("voice_light_ok", baseMs + 1000, "control_home_device", { target: { name: "客厅吸顶灯" } }, {
    receipt: { status: "verified" },
  });
  saveVoiceObs("voice_light_select", baseMs + 2000, "control_home_device", { target: { name: "卧室台灯" } }, {
    receipt: { status: "needs_selection" },
  });
  saveVoiceObs("voice_light_unknown", baseMs + 3000, "control_home_device", { target: { name: "阳台夜灯" } }, {
    receipt: { status: "unverified" },
  });
  saveVoiceObs("voice_light_failed", baseMs + 4000, "control_home_device", { target: { name: "书房落地灯" } }, {
    error: { stage: "home.control", code: "OFFLINE", message: "device offline" },
  });
  storage.flushPendingWrites();

  // Unfiltered page remains ordered by updatedAt DESC and keeps total = 10
  const allPage = agent.history.page(0, 10);
  assert.equal(allPage.total, 10);
  assert.equal(allPage.items.length, 10);
  assert.equal(allPage.items[0]?.id, "voice_tool_voice_light_failed");

  // English BM25 query across prompt
  const enMatches = agent.history.page(0, 10, { query: "staging" });
  assert.equal(enMatches.total, 2);
  assert.deepEqual(
    enMatches.items.map((item) => item.id).sort(),
    ["task_en_deploy", "task_en_deploy_2"],
  );

  // Chinese BM25 query across prompt and derived voice tool prompt
  const zhFeishu = agent.history.page(0, 10, { query: "飞书权限" });
  assert.equal(zhFeishu.total, 1);
  assert.equal(zhFeishu.items[0]?.id, "task_zh_feishu");

  const zhLamp = agent.history.page(0, 10, { query: "客厅吸顶灯" });
  assert.ok(zhLamp.total >= 1);
  assert.equal(zhLamp.items[0]?.id, "voice_tool_voice_light_ok");

  // Voice tool name search + pagination
  const voicePage1 = agent.history.page(0, 2, { query: "control_home_device" });
  assert.equal(voicePage1.total, 4);
  assert.equal(voicePage1.items.length, 2);
  const voicePage2 = agent.history.page(2, 2, { query: "control_home_device" });
  assert.equal(voicePage2.total, 4);
  assert.equal(voicePage2.items.length, 2);
  assert.equal(
    new Set([...voicePage1.items, ...voicePage2.items].map((item) => item.id)).size,
    4,
  );

  // Lane search
  const scheduleMatches = agent.history.page(0, 10, { query: "schedule" });
  assert.equal(scheduleMatches.total, 1);
  assert.equal(scheduleMatches.items[0]?.id, "task_cancelled");

  // Status group filters: active, succeeded, failed, cancelled, needs_selection, unknown
  const activeOnly = agent.history.page(0, 10, { status: "active" });
  assert.deepEqual(
    activeOnly.items.map((item) => item.id),
    ["task_zh_approval", "task_zh_feishu"],
  );

  const succeededOnly = agent.history.page(0, 10, { status: "succeeded" });
  assert.deepEqual(
    succeededOnly.items.map((item) => item.id),
    ["voice_tool_voice_light_ok", "task_en_deploy"],
  );

  const failedOnly = agent.history.page(0, 10, { status: "failed" });
  assert.deepEqual(
    failedOnly.items.map((item) => item.id),
    ["voice_tool_voice_light_failed", "task_en_deploy_2"],
  );

  const cancelledOnly = agent.history.page(0, 10, { status: "cancelled" });
  assert.deepEqual(
    cancelledOnly.items.map((item) => item.id),
    ["task_cancelled"],
  );

  const needsSelectionOnly = agent.history.page(0, 10, { status: "needs_selection" });
  assert.deepEqual(
    needsSelectionOnly.items.map((item) => item.id),
    ["voice_tool_voice_light_select"],
  );

  const unknownOnly = agent.history.page(0, 10, { status: "unknown" });
  assert.deepEqual(
    unknownOnly.items.map((item) => item.id),
    ["voice_tool_voice_light_unknown", "task_weird_state"],
  );

  // Combined query + status filter
  const failedStaging = agent.history.page(0, 10, { query: "staging", status: "failed" });
  assert.equal(failedStaging.total, 1);
  assert.equal(failedStaging.items[0]?.id, "task_en_deploy_2");

  // Empty result
  const noMatch = agent.history.page(0, 10, { query: "nonexistent_term_xyz", status: "succeeded" });
  assert.equal(noMatch.total, 0);
  assert.deepEqual(noMatch.items, []);
});

