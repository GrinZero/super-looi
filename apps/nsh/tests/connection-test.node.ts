import test from "node:test";
import assert from "node:assert/strict";
import { LlmModelManager } from "../runtime/agent/models.js";
import { VoiceRuntime } from "../runtime/voice/runtime.js";
import type { VoiceAudioPort, VoiceSocket } from "../runtime/voice/types.js";
import { createRemoteRuntimeBridge } from "../runtime/client/remote-runtime-adapter.js";
import { dispatchWorkerRpc } from "../runtime/worker/rpc-handlers.js";
import type { Vault } from "../runtime/vault.js";

function createMemoryVault(initial: Record<string, string> = {}): Vault & {
  writes: Array<{ key: string; value: string }>;
} {
  const data = new Map<string, string>(Object.entries(initial));
  const writes: Array<{ key: string; value: string }> = [];
  return {
    writes,
    get(key: string) {
      return data.get(key) ?? "";
    },
    set(key: string, value: string) {
      writes.push({ key, value });
      data.set(key, value);
    },
    remove(key: string) {
      data.delete(key);
    },
  };
}

function createLlmManager(vault = createMemoryVault()) {
  let rebuildCount = 0;
  let selectionCommitCount = 0;
  let conv = { id: "session_test", persisted: false };
  const manager = new LlmModelManager({
    vault,
    assertUiAction: () => {},
    isClosed: () => false,
    isForegroundBusy: () => false,
    hasExecutor: () => false,
    getConversationState: () => conv,
    setConversationState: (next) => {
      conv = next;
    },
    onBeforeExecutorRebuild: async () => {
      rebuildCount += 1;
    },
    onSelectionCommitted: () => {
      selectionCommitCount += 1;
    },
  });
  return {
    manager,
    vault,
    getRebuildCount: () => rebuildCount,
    getSelectionCommitCount: () => selectionCommitCount,
  };
}

function createStubAudio(): VoiceAudioPort {
  return {
    requestPermission: () => "granted",
    start: () => {},
    beginWake: () => 1,
    startWake: async () => true,
    stop: () => {},
    enqueue: () => {},
    clearPlayback: () => {},
    setMuted: () => {},
    setCaptureMode: () => {},
    playReadyCue: () => {},
    drainCapture: () => [],
    status: () => ({
      state: "idle",
      permission: "granted",
      error: "",
      queuedPlaybackMs: 0,
      captureMode: "idle",
      wakeWord: "hey looi",
      kwsReady: true,
    }),
  };
}

function createTrackingSocket(): VoiceSocket & {
  writes: Array<string | Uint8Array>;
  closed: boolean;
} {
  const socket = {
    writes: [] as Array<string | Uint8Array>,
    closed: false,
    async read() {
      return null;
    },
    async write(value: string | Uint8Array) {
      socket.writes.push(value);
    },
    async close() {
      socket.closed = true;
    },
  };
  return socket;
}

test("LlmModelManager.testConnection probes OpenAI-compatible custom endpoint without vault writes or executor rebuild", async () => {
  const { manager, vault, getRebuildCount, getSelectionCommitCount } = createLlmManager();
  try {
    let seenUrl = "";
    let seenHeaders: Record<string, string> | undefined;
    const result = await manager.testConnection(
      {
        providerId: "custom",
        apiKey: "sk-draft-openai-secret-1234",
        modelId: "gpt-4.1",
        custom: {
          api: "openai-completions",
          baseUrl: "https://api.example.com/v1",
          modelId: "gpt-4.1",
        },
      },
      {
        fetcher: async (url, init) => {
          seenUrl = String(url);
          seenHeaders = init?.headers as Record<string, string>;
          return Response.json({
            data: [
              { id: "gpt-4.1", name: "GPT 4.1" },
              { id: "deepseek-chat" },
            ],
          });
        },
      },
    );

    assert.equal(result.ok, true);
    if (result.ok) {
      assert.deepEqual(result.models, [
        { id: "gpt-4.1", name: "GPT 4.1" },
        { id: "deepseek-chat", name: "deepseek-chat" },
      ]);
    }
    assert.equal(seenUrl, "https://api.example.com/v1/models");
    assert.equal(seenHeaders?.Authorization, "Bearer sk-draft-openai-secret-1234");
    assert.equal(seenHeaders?.["x-api-key"], undefined);
    assert.equal(vault.writes.length, 0);
    assert.equal(getRebuildCount(), 0);
    assert.equal(getSelectionCommitCount(), 0);
  } finally {
    manager.dispose();
  }
});

test("LlmModelManager.testConnection sends x-api-key for Anthropic Messages custom protocol", async () => {
  const { manager, vault } = createLlmManager();
  try {
    let seenHeaders: Record<string, string> | undefined;
    const result = await manager.testConnection(
      {
        providerId: "custom",
        apiKey: "sk-ant-secret-9999",
        modelId: "claude-sonnet-4",
        custom: {
          api: "anthropic-messages",
          baseUrl: "https://api.anthropic.com/v1",
          modelId: "claude-sonnet-4",
        },
      },
      {
        fetcher: async (_url, init) => {
          seenHeaders = init?.headers as Record<string, string>;
          return Response.json({
            data: [{ id: "claude-sonnet-4", display_name: "Claude Sonnet 4" }],
          });
        },
      },
    );

    assert.equal(result.ok, true);
    if (result.ok) {
      assert.deepEqual(result.models, [
        { id: "claude-sonnet-4", name: "Claude Sonnet 4" },
      ]);
    }
    assert.equal(seenHeaders?.["x-api-key"], "sk-ant-secret-9999");
    assert.equal(seenHeaders?.["anthropic-version"], "2023-06-01");
    assert.equal(seenHeaders?.Authorization, undefined);
    assert.equal(vault.writes.length, 0);
  } finally {
    manager.dispose();
  }
});

test("LlmModelManager.testConnection surfaces HTTP status, network errors, redacts secrets, and honors AbortSignal", async () => {
  const { manager } = createLlmManager();
  try {
    const secret = "sk-super-secret-value-4242";
    const authFail = await manager.testConnection(
      {
        providerId: "custom",
        apiKey: secret,
        modelId: "gpt-4.1",
        custom: {
          api: "openai-responses",
          baseUrl: "https://api.example.com/v1",
          modelId: "gpt-4.1",
        },
      },
      {
        fetcher: async () =>
          new Response(
            JSON.stringify({ error: { message: `Invalid API key provided: ${secret}` } }),
            { status: 401, headers: { "content-type": "application/json" } },
          ),
      },
    );
    assert.equal(authFail.ok, false);
    if (!authFail.ok) {
      assert.equal(authFail.code, 401);
      assert.match(authFail.reason, /401/);
      assert.ok(!authFail.reason.includes(secret), "API key must be redacted");
      assert.match(authFail.reason, /\[redacted\]/);
    }

    const networkFail = await manager.testConnection(
      {
        providerId: "custom",
        apiKey: secret,
        modelId: "gpt-4.1",
        custom: {
          api: "openai-completions",
          baseUrl: "https://unreachable.invalid/v1",
          modelId: "gpt-4.1",
        },
      },
      {
        fetcher: async () => {
          const err = Object.assign(new Error(`getaddrinfo ENOTFOUND for ${secret}`), {
            code: "ENOTFOUND",
          });
          throw err;
        },
      },
    );
    assert.equal(networkFail.ok, false);
    if (!networkFail.ok) {
      assert.equal(networkFail.code, "ENOTFOUND");
      assert.ok(!networkFail.reason.includes(secret));
    }

    const controller = new AbortController();
    let observedAbort = false;
    const abortPromise = manager.testConnection(
      {
        providerId: "custom",
        apiKey: secret,
        modelId: "gpt-4.1",
        custom: {
          api: "openai-completions",
          baseUrl: "https://api.example.com/v1",
          modelId: "gpt-4.1",
        },
      },
      {
        signal: controller.signal,
        fetcher: async (_url, init) =>
          await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              observedAbort = true;
              reject(new Error("Aborted"));
            });
          }),
      },
    );
    controller.abort();
    const aborted = await abortPromise;
    assert.equal(observedAbort, true);
    assert.equal(aborted.ok, false);
    if (!aborted.ok) {
      assert.equal(aborted.code, "ERR_ABORTED");
    }
  } finally {
    manager.dispose();
  }
});

test("VoiceRuntime.testConnection opens a zero-billing naked WebSocket, sends zero frames, closes immediately, and never writes vault", async () => {
  const vault = createMemoryVault();
  const sockets: Array<ReturnType<typeof createTrackingSocket>> = [];
  const connectCalls: Array<{ url: string; headers: Record<string, string> }> = [];
  const runtime = new VoiceRuntime({
    vault,
    audio: createStubAudio(),
    onState: () => {},
    connect: async (url, options) => {
      connectCalls.push({ url, headers: options.headers });
      const sock = createTrackingSocket();
      sockets.push(sock);
      return sock;
    },
  });

  try {
    for (const providerId of ["doubao", "moss", "openai"] as const) {
      const apiKey =
        providerId === "doubao"
          ? "app-id-123:access-token-secret-456"
          : `sk-voice-${providerId}-secret-789`;
      const result = await runtime.testConnection({ providerId, apiKey });
      assert.equal(result.ok, true, `Expected ${providerId} testConnection to succeed`);
    }

    assert.equal(connectCalls.length, 3);
    assert.equal(sockets.length, 3);
    for (const sock of sockets) {
      assert.equal(sock.writes.length, 0, "Zero session or audio frames may be sent");
      assert.equal(sock.closed, true, "Naked socket must close immediately after handshake");
    }
    assert.equal(vault.writes.length, 0, "testConnection must not persist credentials");
    assert.equal(runtime.snapshot().phase, "idle", "testConnection must not start a live session");
  } finally {
    runtime.close();
  }
});

test("VoiceRuntime.testConnection redacts secrets on failure and closes late sockets on timeout/abort", async () => {
  const vault = createMemoryVault();
  const secret = "sk-voice-leaked-secret-9876";

  // 1. Auth failure with secret redaction
  const authRuntime = new VoiceRuntime({
    vault,
    audio: createStubAudio(),
    onState: () => {},
    connect: async () => {
      throw new Error(`WebSocket upgrade failed with HTTP 401 for Bearer ${secret}`);
    },
  });
  try {
    const res = await authRuntime.testConnection({ providerId: "openai", apiKey: secret });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.code, 401);
      assert.ok(!res.reason.includes(secret), "Voice API key must be redacted");
      assert.match(res.reason, /\[redacted\]/);
    }
  } finally {
    authRuntime.close();
  }

  // 2. Timeout closes late-resolving socket
  let resolveLateSocket: ((sock: VoiceSocket) => void) | undefined;
  const lateSocket = createTrackingSocket();
  const timeoutRuntime = new VoiceRuntime({
    vault,
    audio: createStubAudio(),
    onState: () => {},
    connect: () =>
      new Promise<VoiceSocket>((resolve) => {
        resolveLateSocket = resolve;
      }),
  });
  try {
    const res = await timeoutRuntime.testConnection(
      { providerId: "openai", apiKey: secret },
      { timeoutMs: 25 },
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.code, "ETIMEDOUT");
    }
    resolveLateSocket?.(lateSocket);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(lateSocket.closed, true, "Late socket must be closed after timeout");
    assert.equal(lateSocket.writes.length, 0);
  } finally {
    timeoutRuntime.close();
  }

  // 3. AbortSignal cancellation
  let resolveAbortedSocket: ((sock: VoiceSocket) => void) | undefined;
  const abortedSocket = createTrackingSocket();
  const abortRuntime = new VoiceRuntime({
    vault,
    audio: createStubAudio(),
    onState: () => {},
    connect: () =>
      new Promise<VoiceSocket>((resolve) => {
        resolveAbortedSocket = resolve;
      }),
  });
  try {
    const controller = new AbortController();
    const pending = abortRuntime.testConnection(
      { providerId: "openai", apiKey: secret },
      { signal: controller.signal, timeoutMs: 10_000 },
    );
    controller.abort();
    const res = await pending;
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.code, "ERR_ABORTED");
    }
    resolveAbortedSocket?.(abortedSocket);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(abortedSocket.closed, true, "Late socket must be closed after abort");
  } finally {
    abortRuntime.close();
  }
});

test("RPC bridge forwards models.testConnection and voice.testConnection with AbortSignal cancellation", async () => {
  let llmAborted = false;
  let voiceAborted = false;

  const fakeServer = {
    makeAction: () => ({ id: "act", at: 1 }),
    runtime: {
      agent: {
        models: {
          testConnection: async (input: { providerId: string }, options?: { signal?: AbortSignal }) => {
            if (input.providerId === "slow") {
              return await new Promise((resolve) => {
                options?.signal?.addEventListener("abort", () => {
                  llmAborted = true;
                  resolve({
                    ok: false,
                    providerId: "slow",
                    stage: "llm.test.request",
                    code: "ERR_ABORTED",
                    reason: "Aborted",
                  });
                });
              });
            }
            return {
              ok: true,
              providerId: input.providerId,
              models: [{ id: "gpt-4.1", name: "GPT 4.1" }],
            };
          },
        },
      },
    },
    voice: {
      testConnection: async (input: { providerId?: string }, options?: { signal?: AbortSignal }) => {
        if (input?.providerId === "slow-voice") {
          return await new Promise((resolve) => {
            options?.signal?.addEventListener("abort", () => {
              voiceAborted = true;
              resolve({
                ok: false,
                providerId: "slow-voice",
                stage: "voice.test.connect",
                code: "ERR_ABORTED",
                reason: "Aborted",
              });
            });
          });
        }
        return { ok: true, providerId: input?.providerId ?? "openai" };
      },
    },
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

  const okLlm = await (bridge.runtime.agent.models as any).testConnection({ providerId: "custom" });
  assert.equal(okLlm.ok, true);

  const okVoice = await (bridge.voice as any).testConnection({ providerId: "openai" });
  assert.equal(okVoice.ok, true);

  const llmCtrl = new AbortController();
  const slowLlm = (bridge.runtime.agent.models as any).testConnection(
    { providerId: "slow" },
    { signal: llmCtrl.signal },
  );
  llmCtrl.abort();
  const abortedLlm = await slowLlm;
  assert.equal(llmAborted, true);
  assert.equal(abortedLlm.code, "ERR_ABORTED");

  const voiceCtrl = new AbortController();
  const slowVoice = (bridge.voice as any).testConnection(
    { providerId: "slow-voice" },
    { signal: voiceCtrl.signal },
  );
  voiceCtrl.abort();
  const abortedVoice = await slowVoice;
  assert.equal(voiceAborted, true);
  assert.equal(abortedVoice.code, "ERR_ABORTED");
});
