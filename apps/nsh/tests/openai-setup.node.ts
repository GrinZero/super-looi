import assert from "node:assert/strict";
import test from "node:test";
import { createOpenAiRealtimeProtocol } from "@super-looi/runtime/voice";
import { DecisionModels } from "../runtime/decision.js";
import { decisionProviders } from "../runtime/decision-catalog.js";
import {
  isDecisionConfigured,
  redactSecret,
  resolveOpenAiSetupTargets,
  verifyOpenAiApiKey,
} from "../runtime/openai-setup.js";
import { VoiceRuntime, type VoiceAudioPort, type VoiceSocket } from "../runtime/voice.js";

function createMemoryVault(initial: Record<string, string> = {}) {
  const slots = new Map<string, string>(Object.entries(initial));
  return {
    slots,
    get: (key: string) => slots.get(key) ?? "",
    set: (key: string, value: string) => {
      slots.set(key, value);
    },
    remove: (key: string) => {
      slots.delete(key);
    },
  };
}

function createSilentAudioPort(): VoiceAudioPort {
  let mode = "idle";
  return {
    beginWake: () => 0,
    startWake: async () => {
      mode = "kws";
      return true;
    },
    requestPermission: () => "granted",
    start: () => {},
    stop: () => {
      mode = "idle";
    },
    enqueue: () => {},
    clearPlayback: () => {},
    setMuted: () => {},
    setCaptureMode: (next) => {
      mode = next;
    },
    playReadyCue: () => {},
    drainCapture: () => [],
    status: () => ({
      state: "running",
      permission: "granted",
      error: "",
      queuedPlaybackMs: 0,
      captureMode: mode,
      wakeWord: "",
      kwsReady: true,
    }),
  };
}

test("verifyOpenAiApiKey validates shape, preserves stage/code/reason, and redacts the secret", async () => {
  const empty = await verifyOpenAiApiKey("   ");
  assert.deepEqual(empty, {
    ok: false,
    failure: {
      stage: "openai.key.validate",
      code: "ERR_INVALID_API_KEY",
      reason: "@looi:openAiGuideInvalidKey",
    },
  });

  const whitespace = await verifyOpenAiApiKey("sk-abc def");
  assert.equal(whitespace.ok, false);
  if (!whitespace.ok) assert.equal(whitespace.failure.stage, "openai.key.validate");

  let capturedUrl = "";
  let capturedAuth = "";
  const okResult = await verifyOpenAiApiKey("  sk-live-secret-123  ", {
    fetcher: (async (url, init) => {
      capturedUrl = String(url);
      capturedAuth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
      return Response.json({ data: [{ id: "gpt-5.4" }] });
    }) as typeof fetch,
  });
  assert.deepEqual(okResult, { ok: true });
  assert.equal(capturedUrl, "https://api.openai.com/v1/models");
  assert.equal(capturedAuth, "Bearer sk-live-secret-123");

  const unauthorized = await verifyOpenAiApiKey("sk-bad-secret-999", {
    fetcher: (async () =>
      new Response(
        JSON.stringify({
          error: {
            code: "invalid_api_key",
            message: "Incorrect API key provided: sk-bad-secret-999.",
          },
        }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch,
  });
  assert.equal(unauthorized.ok, false);
  if (!unauthorized.ok) {
    assert.equal(unauthorized.failure.stage, "openai.key.response");
    assert.equal(unauthorized.failure.code, "invalid_api_key");
    assert.match(unauthorized.failure.reason, /HTTP 401:/);
    assert.match(unauthorized.failure.reason, /\[redacted\]/);
    assert.ok(!unauthorized.failure.reason.includes("sk-bad-secret-999"));
  }

  const quota = await verifyOpenAiApiKey("sk-quota-key", {
    fetcher: (async () =>
      new Response(
        JSON.stringify({
          error: {
            type: "insufficient_quota",
            code: "insufficient_quota",
            message: "You exceeded your current quota.",
          },
        }),
        { status: 429, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch,
  });
  assert.equal(quota.ok, false);
  if (!quota.ok) {
    assert.equal(quota.failure.stage, "openai.key.response");
    assert.equal(quota.failure.code, "insufficient_quota");
    assert.match(quota.failure.reason, /exceeded your current quota/);
  }

  const networkRefused = await verifyOpenAiApiKey("sk-net-key", {
    fetcher: (async () => {
      const cause = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      throw new Error("fetch failed", { cause });
    }) as typeof fetch,
  });
  assert.equal(networkRefused.ok, false);
  if (!networkRefused.ok) {
    assert.equal(networkRefused.failure.stage, "openai.key.request");
    assert.equal(networkRefused.failure.code, "ECONNREFUSED");
    assert.equal(networkRefused.failure.reason, "fetch failed");
  }

  const timedOut = await verifyOpenAiApiKey("sk-timeout-key", {
    timeoutMs: 10,
    fetcher: (async (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new Error("aborted"));
        });
      })) as typeof fetch,
  });
  assert.equal(timedOut.ok, false);
  if (!timedOut.ok) {
    assert.equal(timedOut.failure.stage, "openai.key.request");
    assert.equal(timedOut.failure.code, "ETIMEDOUT");
  }
});

test("resolveOpenAiSetupTargets preselects unconfigured or OpenAI-bound targets without forcing switches", () => {
  assert.deepEqual(
    resolveOpenAiSetupTargets({
      voiceConfigured: false,
      voiceProviderId: "doubao",
      decisionActive: "jev",
      decisionConfigured: false,
    }),
    { voice: true, decision: true },
  );

  assert.deepEqual(
    resolveOpenAiSetupTargets({
      voiceConfigured: true,
      voiceProviderId: "doubao",
      decisionActive: "jev",
      decisionConfigured: true,
    }),
    { voice: false, decision: false },
  );

  assert.deepEqual(
    resolveOpenAiSetupTargets({
      voiceConfigured: true,
      voiceProviderId: "openai",
      decisionActive: "openai",
      decisionConfigured: true,
    }),
    { voice: true, decision: true },
  );
});

test("DecisionModels reuses OpenAI API keys from model vault, ignores OAuth tokens, and revokes cleanly", async (t) => {
  const vault = createMemoryVault({
    model: JSON.stringify({
      version: 3,
      credentials: {
        openai: {
          type: "oauth",
          access: "chatgpt-oauth-access-token",
          refresh: "chatgpt-oauth-refresh-token",
          expires: Date.now() + 60_000,
        },
      },
    }),
  });
  const models = new DecisionModels(vault);
  const oauthSnapshot = models.snapshot();
  assert.equal(oauthSnapshot.profiles.find((p) => p.id === "openai")?.hasKey, false);

  assert.throws(
    () =>
      models.save({
        provider: "openai",
        protocol: "openai",
        endpoint: decisionProviders.openai.endpoint,
        model: decisionProviders.openai.model,
        apiKey: "",
      }),
    /@looi:decisionCredentialsRequired/,
  );

  // Switch model vault credential to an explicit OpenAI API key.
  vault.set(
    "model",
    JSON.stringify({
      version: 3,
      credentials: {
        openai: { type: "api_key", key: "sk-shared-from-model-vault" },
      },
    }),
  );
  const sharedSnapshot = models.snapshot();
  assert.equal(sharedSnapshot.profiles.find((p) => p.id === "openai")?.hasKey, true);

  models.save({
    provider: "openai",
    protocol: "openai",
    endpoint: decisionProviders.openai.endpoint,
    model: decisionProviders.openai.model,
    apiKey: "",
  });

  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, decisionProviders.openai.endpoint);
    assert.equal(
      (init?.headers as Record<string, string>)?.Authorization,
      "Bearer sk-shared-from-model-vault",
    );
    return Response.json({
      model: decisionProviders.openai.model,
      answers: [{ name: "ready", type: "predicate", probability: 0.92 }],
    });
  });

  const decisionResult = await models.decide({
    state: { status: "idle" },
    questions: { ready: { type: "noul", instructions: "Ready?" } },
  });
  assert.equal(decisionResult.answers.ready.type, "noul");

  // Removing the key from model vault revokes shared DecisionModels readiness.
  vault.set("model", JSON.stringify({ version: 3, credentials: {} }));
  assert.equal(models.snapshot().profiles.find((p) => p.id === "openai")?.hasKey, false);
  await assert.rejects(
    models.decide({
      state: { status: "idle" },
      questions: { ready: { type: "noul", instructions: "Ready?" } },
    }),
    { code: "ERR_DECISION_UNCONFIGURED" },
  );
});

test("ChatGPT OAuth text credential coexists with OpenAI API key for Voice and Decision", async (t) => {
  const oauthCred = {
    type: "oauth",
    access: "oauth-text-token",
    refresh: "oauth-refresh-token",
    expires: Date.now() + 600_000,
    clientId: "client-1",
  };
  const vault = createMemoryVault({
    model: JSON.stringify({
      version: 3,
      deviceId: "11111111-1111-4111-8111-111111111111",
      conversationId: "session_1",
      tiers: { main: { providerId: "openai", modelId: "gpt-5.4", authType: "oauth" } },
      credentials: { openai: oauthCred },
    }),
  });

  const socket: VoiceSocket = {
    read: () => new Promise(() => {}),
    write: async () => {},
    close: async () => {},
  };
  const voice = new VoiceRuntime({
    vault,
    audio: createSilentAudioPort(),
    protocol: createOpenAiRealtimeProtocol({ model: "gpt-realtime" }),
    connect: async () => socket,
    onState: () => {},
  });
  const decision = new DecisionModels(vault);

  assert.equal(voice.configuration().hasKey, false);
  assert.equal(decision.snapshot().profiles.find((p) => p.id === "openai")?.hasKey, false);

  voice.selectProvider("openai");
  voice.configure("sk-pro-credits-key");
  decision.save({
    provider: "openai",
    protocol: "openai",
    endpoint: decisionProviders.openai.endpoint,
    model: decisionProviders.openai.model,
    apiKey: "sk-pro-credits-key",
  });

  const modelEnvelope = JSON.parse(vault.get("model"));
  assert.deepEqual(modelEnvelope.credentials.openai, oauthCred);
  assert.equal(modelEnvelope.tiers.main.authType, "oauth");
  assert.equal(voice.configuration().providerId, "openai");
  assert.equal(voice.configuration().hasKey, true);
  assert.equal(decision.snapshot().active, "openai");
  assert.equal(decision.snapshot().profiles.find((p) => p.id === "openai")?.hasKey, true);

  t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.equal(
      (init?.headers as Record<string, string>)?.Authorization,
      "Bearer sk-pro-credits-key",
    );
    return Response.json({
      model: decisionProviders.openai.model,
      answers: [{ name: "go", type: "predicate", probability: 0.88 }],
    });
  });
  const out = await decision.decide({
    state: "ok",
    questions: { go: { type: "noul", instructions: "Proceed?" } },
  });
  assert.equal(out.answers.go.type, "noul");
  assert.deepEqual(decision.secretValues(), ["sk-pro-credits-key"]);
  voice.close();
});

test("redactSecret ignores short inputs and isDecisionConfigured reflects active profile state", () => {
  assert.equal(redactSecret("HTTP 401 unauthorized", "401"), "HTTP 401 unauthorized");
  assert.equal(redactSecret("error message", "e"), "error message");
  assert.equal(redactSecret("bad key sk-1234", "sk-1234"), "bad key [redacted]");

  assert.equal(isDecisionConfigured(null), false);
  assert.equal(
    isDecisionConfigured({
      active: "openai",
      profiles: [
        { id: "jev", hasKey: true },
        { id: "openai", hasKey: false },
      ],
    }),
    false,
  );
  assert.equal(
    isDecisionConfigured({
      active: "openai",
      profiles: [{ id: "openai", hasKey: true }],
    }),
    true,
  );
});
