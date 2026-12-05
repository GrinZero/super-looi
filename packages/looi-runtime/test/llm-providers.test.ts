import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fauxProvider,
  fauxAssistantMessage,
} from "@earendil-works/pi-ai";
import {
  CUSTOM_PROVIDER_BRAND,
  KNOWN_PROVIDER_PLUGIN_HINTS,
  LLM_PROVIDER_CATALOG,
  ModelProviderCatalogRegistry,
  parseModelVaultEnvelope,
  serializeModelVaultEnvelope,
  resolveProviderBaseUrl,
  resolveProviderPluginHint,
  VaultCredentialStore,
  createLooiModelsRegistry,
  syncLooiModelsRegistry,
  type BackingVault,
  type RegisteredProviderSpec,
} from "../src/agent/llm-providers.js";
import { PiAgentExecutor } from "../src/agent/core/pi-executor.js";

function createOpenAiTestSpec(
  override?: Partial<RegisteredProviderSpec>,
): RegisteredProviderSpec {
  return {
    pluginId: "provider-openai",
    brandId: "openai",
    brandLabel: "OpenAI / ChatGPT",
    brandShortLabel: "OpenAI",
    order: 10,
    baseUrl: "https://api.openai.com/v1",
    channel: {
      providerId: "openai",
      label: "Official API",
      baseUrl: "https://api.openai.com/v1",
      protocolLabel: "OpenAI Responses",
      authTypes: ["api_key", "oauth"],
      defaultModelId: "gpt-5.4",
      pluginId: "provider-openai",
    },
    auth: {
      apiKey: {
        name: "OpenAI API key",
        resolve: async ({ credential }) =>
          credential?.key
            ? { auth: { apiKey: credential.key }, source: "stored credential" }
            : undefined,
      },
    },
    models: [
      {
        id: "gpt-5.4",
        name: "GPT-5.4",
        api: "openai-responses",
        contextWindow: 128000,
        maxTokens: 16384,
      },
    ],
    ...override,
  };
}

test("1. Core provider catalog contains only built-in custom fallback and migration hints", () => {
  assert.deepEqual(
    LLM_PROVIDER_CATALOG.map((b) => b.brandId),
    ["custom"],
  );
  assert.equal(LLM_PROVIDER_CATALOG[0]?.isBuiltInFallback, true);
  assert.equal(CUSTOM_PROVIDER_BRAND.channels[0]?.providerId, "custom");
  assert.equal(resolveProviderBaseUrl("openai"), undefined);

  assert.equal(resolveProviderPluginHint("openai")?.pluginId, "provider-openai");
  assert.equal(resolveProviderPluginHint("kimi-coding")?.pluginId, "provider-kimi");
  assert.equal(resolveProviderPluginHint("minimax-cn")?.pluginId, "provider-minimax");
  assert.equal(resolveProviderPluginHint("xiaomi")?.pluginId, "provider-xiaomi");
  assert.equal(resolveProviderPluginHint("zai-coding-cn")?.pluginId, "provider-zai");
  assert.ok(KNOWN_PROVIDER_PLUGIN_HINTS["openai"]);

  const catalog = new ModelProviderCatalogRegistry();
  assert.deepEqual(catalog.getBrandSpecs().map((b) => b.brandId), ["custom"]);

  const dispose = catalog.registerProvider(createOpenAiTestSpec());
  assert.deepEqual(
    catalog.getBrandSpecs().map((b) => b.brandId),
    ["openai", "custom"],
  );
  assert.equal(
    resolveProviderBaseUrl("openai", catalog),
    "https://api.openai.com/v1",
  );
  dispose();
  assert.deepEqual(catalog.getBrandSpecs().map((b) => b.brandId), ["custom"]);
});

test("2. Legacy envelope migration to v3, mirror fields preservation, and vault failure rollback", async () => {
  const empty = parseModelVaultEnvelope("");
  assert.equal(empty.version, 3);
  assert.ok(empty.deviceId);
  assert.ok(empty.conversationId.startsWith("session_"));
  assert.deepEqual(empty.credentials, {});

  const legacyRaw = JSON.stringify({
    baseUrl: "https://compat.proxy.org/v1",
    model: "legacy-gpt",
    apiKey: "sk-legacy-secret",
    conversationId: "session_retained_123",
  });
  const migrated = parseModelVaultEnvelope(legacyRaw);
  assert.equal(migrated.version, 3);
  assert.equal(migrated.conversationId, "session_retained_123");
  assert.deepEqual(migrated.custom, {
    api: "openai-completions",
    baseUrl: "https://compat.proxy.org/v1",
    modelId: "legacy-gpt",
  });
  assert.deepEqual(migrated.credentials.custom, {
    type: "api_key",
    key: "sk-legacy-secret",
  });
  assert.deepEqual(migrated.active, {
    providerId: "custom",
    modelId: "legacy-gpt",
    authType: "api_key",
  });
  assert.deepEqual(migrated.tiers?.main, {
    providerId: "custom",
    modelId: "legacy-gpt",
    authType: "api_key",
  });

  // Verify serializeModelVaultEnvelope mirrors top-level model and baseUrl
  const serializedStr = serializeModelVaultEnvelope(migrated);
  const mirrorParsed = JSON.parse(serializedStr);
  assert.equal(mirrorParsed.version, 3);
  assert.equal(mirrorParsed.model, "legacy-gpt");
  assert.equal(mirrorParsed.baseUrl, "https://compat.proxy.org/v1");
  assert.equal(mirrorParsed.conversationId, "session_retained_123");

  // Also verify v2 -> v3 migration preserves active -> tiers.main and plugin hint
  const v2Migrated = parseModelVaultEnvelope(
    JSON.stringify({
      version: 2,
      deviceId: "dev_v2",
      conversationId: "conv_v2",
      active: { providerId: "openai", modelId: "gpt-5.4", authType: "api_key" },
      credentials: { openai: { type: "api_key", key: "sk-v2-key" } },
    }),
  );
  assert.equal(v2Migrated.version, 3);
  assert.deepEqual(v2Migrated.tiers?.main, {
    providerId: "openai",
    modelId: "gpt-5.4",
    authType: "api_key",
  });
  assert.equal(v2Migrated.providerMetadata?.openai?.pluginId, "provider-openai");

  const catalog = new ModelProviderCatalogRegistry();
  catalog.registerProvider(createOpenAiTestSpec());

  // When active is switched to dynamically registered provider (e.g. openai)
  migrated.active = {
    providerId: "openai",
    modelId: "gpt-5.4",
    authType: "api_key",
  };
  migrated.tiers = {
    main: { providerId: "openai", modelId: "gpt-5.4", authType: "api_key" },
  };
  const serializedOpenAI = JSON.parse(serializeModelVaultEnvelope(migrated, catalog));
  assert.equal(serializedOpenAI.model, "gpt-5.4");
  assert.equal(serializedOpenAI.baseUrl, "https://api.openai.com/v1");

  // Test Vault failure rollback: if vault.set throws, state is not committed
  let slot = serializedStr;
  let failWrite = false;
  const vault: BackingVault = {
    get: (key) => (key === "model" ? slot : ""),
    set: (_key, val) => {
      if (failWrite) throw new Error("vault storage failure");
      slot = val;
    },
  };
  const store = new VaultCredentialStore(vault);

  failWrite = true;
  await assert.rejects(
    () =>
      store.modify("openai", async () => ({
        type: "api_key",
        key: "sk-fail-key",
      })),
    /vault storage failure/,
  );

  // Slot should be completely untouched
  assert.equal(slot, serializedStr);
  const readBack = store.readEnvelope();
  assert.equal(readBack.credentials.openai, undefined);

  // Now allow writing
  failWrite = false;
  await store.modify("openai", async () => ({
    type: "api_key",
    key: "sk-success-key",
  }));
  assert.equal(
    store.readEnvelope().credentials.openai?.type === "api_key" &&
      (store.readEnvelope().credentials.openai as any).key,
    "sk-success-key",
  );
  assert.equal(JSON.parse(slot).credentials.openai.key, "sk-success-key");
});

test("3. VaultCredentialStore, dynamic plugin registry, custom model injection, and plugin removal", async () => {
  let vaultData = "";
  const vault: BackingVault = {
    get: (key) => (key === "model" ? vaultData : ""),
    set: (_key, val) => {
      vaultData = val;
    },
  };
  const store = new VaultCredentialStore(vault);
  const catalog = new ModelProviderCatalogRegistry();
  catalog.registerProvider(createOpenAiTestSpec());
  const models = createLooiModelsRegistry(store, { catalog });

  // 1. API key storage and resolution
  await store.modify("openai", async () => ({
    type: "api_key",
    key: "sk-openai-live",
  }));
  const openaiAuth = await models.getAuth("openai");
  assert.equal(openaiAuth?.auth?.apiKey, "sk-openai-live");
  assert.equal(openaiAuth?.source, "stored credential");

  // 2. Custom model injection for plugin provider
  let envelope = store.updateEnvelope((draft) => ({
    ...draft,
    customModelsByProvider: {
      openai: ["custom-gpt-finetuned", "custom-gpt-experiment"],
    },
  }));
  syncLooiModelsRegistry(models, envelope, catalog);

  const customModel = models.getModel("openai", "custom-gpt-finetuned");
  assert.ok(customModel);
  assert.equal(customModel.id, "custom-gpt-finetuned");
  assert.equal(customModel.provider, "openai");
  assert.equal(customModel.baseUrl, "https://api.openai.com/v1");

  envelope = store.updateEnvelope((draft) => ({
    ...draft,
    tiers: {
      main: { providerId: "openai", modelId: "account-only-model", authType: "api_key" },
    },
  }));
  syncLooiModelsRegistry(models, envelope, catalog);
  assert.ok(models.getModel("openai", "account-only-model"));
  assert.deepEqual(envelope.customModelsByProvider?.openai, [
    "custom-gpt-finetuned", "custom-gpt-experiment",
  ]);

  // 3. Custom provider switching between 3 protocols
  // Protocol 1: openai-completions
  envelope = store.updateEnvelope((draft) => ({
    ...draft,
    custom: {
      api: "openai-completions",
      baseUrl: "https://custom.endpoint/v1",
      modelId: "custom-completions-v1",
    },
  }));
  syncLooiModelsRegistry(models, envelope, catalog);

  const compModel = models.getModel("custom", "custom-completions-v1");
  assert.ok(compModel);
  assert.equal(compModel.api, "openai-completions");
  assert.equal(compModel.compat?.supportsDeveloperRole, false);
  assert.equal(compModel.compat?.maxTokensField, "max_tokens");

  // Protocol 2: openai-responses
  envelope = store.updateEnvelope((draft) => ({
    ...draft,
    custom: {
      api: "openai-responses",
      baseUrl: "https://custom.endpoint/v1",
      modelId: "custom-responses-v1",
    },
  }));
  syncLooiModelsRegistry(models, envelope, catalog);

  const respModel = models.getModel("custom", "custom-responses-v1");
  assert.ok(respModel);
  assert.equal(respModel.api, "openai-responses");

  // Protocol 3: anthropic-messages
  envelope = store.updateEnvelope((draft) => ({
    ...draft,
    custom: {
      api: "anthropic-messages",
      baseUrl: "https://custom.endpoint/anthropic",
      modelId: "custom-claude-v1",
    },
  }));
  syncLooiModelsRegistry(models, envelope, catalog);

  const anthModel = models.getModel("custom", "custom-claude-v1");
  assert.ok(anthModel);
  assert.equal(anthModel.api, "anthropic-messages");

  // Unregistering plugin removes provider while keeping custom fallback and stored credentials
  catalog.unregisterPlugin("provider-openai");
  syncLooiModelsRegistry(models, envelope, catalog);
  assert.equal(models.getProvider("openai"), undefined);
  assert.ok(models.getModel("custom", "custom-claude-v1"));
  assert.ok(await store.read("openai"));

  // Clear custom endpoint removes provider
  envelope = store.updateEnvelope((draft) => {
    delete draft.custom;
    return draft;
  });
  syncLooiModelsRegistry(models, envelope, catalog);
  assert.equal(models.getModel("custom", "custom-claude-v1"), undefined);
});

test("4. Plugin-registered OAuth flow with Kimi Code and vault persistence", async () => {
  let vaultData = "";
  const vault: BackingVault = {
    get: (key) => (key === "model" ? vaultData : ""),
    set: (_key, val) => {
      vaultData = val;
    },
  };
  const store = new VaultCredentialStore(vault);
  const catalog = new ModelProviderCatalogRegistry();
  let loginTriggered = false;
  catalog.registerProvider({
    pluginId: "provider-kimi",
    brandId: "kimi",
    brandLabel: "Kimi",
    baseUrl: "https://api.kimi.com/coding/v1",
    channel: {
      providerId: "kimi-coding",
      label: "Kimi Code",
      baseUrl: "https://api.kimi.com/coding/v1",
      protocolLabel: "OpenAI Chat Completions",
      authTypes: ["oauth"],
      defaultModelId: "k3.1-pro",
      pluginId: "provider-kimi",
    },
    auth: {
      oauth: {
        name: "Kimi Code (subscription)",
        isSubscription: true,
        login: async (interaction) => {
          loginTriggered = true;
          interaction.notify({
            type: "device_code",
            userCode: "USER-CODE-XYZ",
            verificationUri: "https://auth.kimi.com/device",
          });
          return {
            type: "oauth",
            access: "kimi_access_token_mock_test",
            refresh: "kimi_refresh_token_mock_test",
            expires: Date.now() + 3600_000,
          };
        },
        refresh: async (cred) => cred,
        toAuth: async (cred) => ({ apiKey: cred.access }),
      },
    },
    models: [
      {
        id: "k3.1-pro",
        name: "k3.1-pro",
        api: "openai-completions",
        contextWindow: 128000,
        maxTokens: 8192,
      },
    ],
  });
  const models = createLooiModelsRegistry(store, { catalog });

  let notifiedDeviceCode = "";
  const interaction = {
    signal: new AbortController().signal,
    prompt: async () => "",
    notify: (event: any) => {
      if (event.type === "device_code") {
        notifiedDeviceCode = event.userCode;
      }
    },
  };

  const credential = await models.login("kimi-coding", "oauth", interaction);
  assert.ok(loginTriggered);
  assert.equal(notifiedDeviceCode, "USER-CODE-XYZ");
  assert.equal(credential.type, "oauth");
  assert.equal((credential as any).access, "kimi_access_token_mock_test");
  assert.equal((credential as any).refresh, "kimi_refresh_token_mock_test");

  const storedCred = await store.read("kimi-coding");
  assert.ok(storedCred);
  assert.equal(storedCred.type, "oauth");
  assert.equal((storedCred as any).access, "kimi_access_token_mock_test");

  const env = store.readEnvelope();
  assert.equal(
    (env.credentials["kimi-coding"] as any)?.access,
    "kimi_access_token_mock_test",
  );
});

test("5. PiAgentExecutor execution with modelsRegistry and providerId", async () => {
  const root = mkdtempSync(join(tmpdir(), "looi-executor-registry-"));
  const faux = fauxProvider();
  faux.setResponses([fauxAssistantMessage("Hello from registry executor!")]);

  let vaultData = "";
  const vault: BackingVault = {
    get: (key) => (key === "model" ? vaultData : ""),
    set: (_key, val) => {
      vaultData = val;
    },
  };
  const store = new VaultCredentialStore(vault);
  const models = createLooiModelsRegistry(store);

  // Register the faux provider into models registry
  models.setProvider(faux.provider);
  const fauxModelId = faux.getModel().id;

  // Test validation error: missing model
  const executorNoModel = new PiAgentExecutor({
    stateDirectory: join(root, "state-no-model"),
    workspaceRoot: join(root, "work-no-model"),
    modelsRegistry: models,
    providerId: "faux",
  });
  // Test validation error: model not found
  const executorBadModel = new PiAgentExecutor({
    stateDirectory: join(root, "state-bad-model"),
    workspaceRoot: join(root, "work-bad-model"),
    modelsRegistry: models,
    providerId: "faux",
    model: "non-existent-model",
  });

  // Test successful execution with modelsRegistry
  const executor = new PiAgentExecutor({
    stateDirectory: join(root, "state"),
    workspaceRoot: join(root, "work"),
    modelsRegistry: models,
    providerId: "faux",
    model: fauxModelId,
  });

  try {
    await assert.rejects(
      () => executorNoModel.run("Hi", { sessionId: "s1" }),
      /requires a model when using modelsRegistry/,
    );
    await assert.rejects(
      () => executorBadModel.run("Hi", { sessionId: "s1" }),
      /Model non-existent-model not found in provider faux/,
    );
    const result = await executor.run("Greet me", { sessionId: "reg_session" });
    assert.ok(result.taskId);
    assert.equal(result.finishReason, "completed");
    assert.ok(result.answer.includes("Hello from registry executor!"));
  } finally {
    await executorNoModel.close();
    await executorBadModel.close();
    await executor.close();
    rmSync(root, { recursive: true, force: true });
  }
});
