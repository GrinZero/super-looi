import { host, locale, mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type {
  AgentModelTier,
  LlmCatalogSnapshot,
  NativeTask,
  NativeTaskPage,
  TierFallbackPolicy,
  TierModelBinding,
} from "./generated/looi-runtime.js";
import { bindLocale, resolveLocale, t } from "./i18n";
import type { createAppStore } from "./store";
import { localizeLlmSnapshot } from "./store-models";
import { ModelsSpaceView } from "./ui/ModelsSpaceView";
import { ModelProviderConnectionPanel } from "./ui/ModelProviderConnectionPanel";
import { OpenAiSetupGuide } from "./ui/OpenAiSetupGuide";
import { TasksSpaceView } from "./ui/TasksSpaceView";

export type ModelsTieredScenario =
  | "tiers"
  | "unavailable-plugin"
  | "single-provider-auto"
  | "installed-unconnected"
  | "tasks"
  | "openai-guide";

function createProbeSnapshot(scenario: ModelsTieredScenario): LlmCatalogSnapshot {
  const withUnavailablePlugin = scenario === "unavailable-plugin";
  if (scenario === "installed-unconnected") {
    return {
      brands: [
        {
          brandId: "openai",
          label: "OpenAI / ChatGPT",
          shortLabel: "OpenAI",
          configured: false,
          channels: [
            {
              providerId: "openai",
              label: "@looi:runtimeOfficialApiChatgptSubscription",
              baseUrl: "https://api.openai.com/v1",
              protocolLabel: "OpenAI Responses",
              authTypes: ["oauth", "api_key"],
              defaultModelId: "gpt-5.4",
              recommendedModels: {
                main: ["gpt-5.4"],
                subagent: ["gpt-5.4-mini"],
                small: ["gpt-5.4-nano"],
              },
              hasApiKey: false,
              hasOAuth: false,
              oauthExpiresAt: null,
              modelsFetched: false,
              models: [],
            },
          ],
        },
        {
          brandId: "custom",
          label: "@looi:runtimeCompatibleApi",
          shortLabel: "@looi:runtimeCompatible",
          configured: false,
          channels: [
            {
              providerId: "custom",
              label: "@looi:runtimeCustomCompatibleEndpoint",
              baseUrl: "",
              protocolLabel: "@looi:runtimeSelectableProtocol",
              authTypes: ["api_key"],
              defaultModelId: "",
              hasApiKey: false,
              hasOAuth: false,
              oauthExpiresAt: null,
              models: [],
            },
          ],
        },
      ],
      active: null,
      tiers: {},
      resolvedTiers: {
        main: {
          tier: "main",
          recommendedPreview: { providerId: "openai", brandLabel: "OpenAI", modelId: "gpt-5.4" },
        },
        subagent: {
          tier: "subagent",
          recommendedPreview: { providerId: "openai", brandLabel: "OpenAI", modelId: "gpt-5.4-mini" },
        },
        small: {
          tier: "small",
          recommendedPreview: { providerId: "openai", brandLabel: "OpenAI", modelId: "gpt-5.4-nano" },
        },
      },
      custom: { api: "openai-completions", baseUrl: "", modelId: "" },
    };
  }

  if (scenario === "single-provider-auto") {
    return {
      brands: [
        {
          brandId: "openai",
          label: "OpenAI / ChatGPT",
          shortLabel: "OpenAI",
          configured: true,
          channels: [
            {
              providerId: "openai",
              label: "@looi:runtimeOfficialApiChatgptSubscription",
              baseUrl: "https://api.openai.com/v1",
              protocolLabel: "OpenAI Responses",
              authTypes: ["oauth", "api_key"],
              defaultModelId: "gpt-5.4",
              recommendedModels: {
                main: ["gpt-5.4"],
                subagent: ["gpt-5.4-mini"],
                small: ["gpt-5.4-nano"],
              },
              hasApiKey: false,
              hasOAuth: true,
              oauthExpiresAt: Date.now() + 3_600_000,
              oauthAutoRefresh: true,
              modelsFetched: true,
              models: [
                { id: "gpt-5.4", name: "GPT-5.4", reasoning: true, contextWindow: 272000, isCustom: false },
                { id: "gpt-5.4-mini", name: "GPT-5.4 Mini", reasoning: true, contextWindow: 400000, isCustom: false },
                { id: "gpt-5.4-nano", name: "GPT-5.4 Nano", reasoning: true, contextWindow: 400000, isCustom: false },
              ],
            },
          ],
        },
        {
          brandId: "custom",
          label: "@looi:runtimeCompatibleApi",
          shortLabel: "@looi:runtimeCompatible",
          configured: false,
          channels: [
            {
              providerId: "custom",
              label: "@looi:runtimeCustomCompatibleEndpoint",
              baseUrl: "",
              protocolLabel: "@looi:runtimeSelectableProtocol",
              authTypes: ["api_key"],
              defaultModelId: "",
              hasApiKey: false,
              hasOAuth: false,
              oauthExpiresAt: null,
              models: [],
            },
          ],
        },
      ],
      active: { brandId: "openai", providerId: "openai", modelId: "gpt-5.4", authType: "oauth" },
      tiers: {},
      resolvedTiers: {
        main: { tier: "main", binding: { providerId: "openai", modelId: "gpt-5.4", authType: "oauth" }, source: "recommended" },
        subagent: { tier: "subagent", binding: { providerId: "openai", modelId: "gpt-5.4-mini", authType: "oauth" }, source: "recommended" },
        small: { tier: "small", binding: { providerId: "openai", modelId: "gpt-5.4-nano", authType: "oauth" }, source: "recommended" },
      },
      custom: { api: "openai-completions", baseUrl: "", modelId: "" },
    };
  }

  const tiers: LlmCatalogSnapshot["tiers"] = {
    main: { providerId: "openai", modelId: "gpt-5.4", authType: "oauth" },
    subagent: { providerId: "kimi-coding", modelId: "k3.1-pro", authType: "api_key" },
    small: withUnavailablePlugin
      ? { providerId: "zai-coding-cn", modelId: "glm-5.3-flash", authType: "api_key" }
      : { providerId: "minimax-cn", modelId: "MiniMax-M3.1-Flash", authType: "api_key" },
    fallbackPolicies: {
      main: { candidates: [{ providerId: "kimi-coding", modelId: "k3.1-pro", authType: "api_key" }], autoFallback: false },
      subagent: { candidates: [{ providerId: "minimax-cn", modelId: "MiniMax-M3.1-Flash", authType: "api_key" }], autoFallback: true },
      small: { candidates: [], autoFallback: true },
    },
  };
  return {
    brands: [
      {
        brandId: "openai",
        label: "OpenAI / ChatGPT",
        shortLabel: "OpenAI",
        configured: true,
        channels: [
          {
            providerId: "openai",
            label: "@looi:runtimeOfficialApiChatgptSubscription",
            baseUrl: "https://api.openai.com/v1",
            protocolLabel: "OpenAI Responses",
            authTypes: ["oauth", "api_key"],
            defaultModelId: "gpt-5.4",
            hasApiKey: false,
            hasOAuth: true,
            oauthExpiresAt: Date.now() - 60_000,
            oauthAutoRefresh: true,
            modelsFetched: true,
            models: [
              { id: "gpt-5.4", name: "GPT-5.4", reasoning: true, contextWindow: 272000, isCustom: false },
              { id: "gpt-5.4-mini", name: "GPT-5.4 Mini", reasoning: false, contextWindow: 400000, isCustom: false },
            ],
          },
        ],
      },
      {
        brandId: "kimi",
        label: "Kimi",
        shortLabel: "Kimi",
        configured: true,
        channels: [
          {
            providerId: "kimi-coding",
            label: "@looi:runtimeKimiCodeSubscription",
            baseUrl: "https://api.kimi.com/coding/v1",
            protocolLabel: "OpenAI Chat Completions",
            authTypes: ["oauth", "api_key"],
            defaultModelId: "k3.1-pro",
            hasApiKey: true,
            hasOAuth: false,
            oauthExpiresAt: null,
            modelsFetched: true,
            models: [{ id: "k3.1-pro", name: "Kimi K3.1 Pro", reasoning: true, contextWindow: 1048576, isCustom: false }],
          },
        ],
      },
      {
        brandId: "minimax",
        label: "MiniMax",
        shortLabel: "MiniMax",
        configured: true,
        channels: [
          {
            providerId: "minimax-cn",
            label: "@looi:runtimeChinaMinimaxicom",
            baseUrl: "https://api.minimaxi.com/anthropic",
            protocolLabel: "Anthropic Messages",
            authTypes: ["api_key"],
            defaultModelId: "MiniMax-M3.1-Flash",
            hasApiKey: true,
            hasOAuth: false,
            oauthExpiresAt: null,
            modelsFetched: true,
            models: [{ id: "MiniMax-M3.1-Flash", name: "MiniMax M3.1 Flash", reasoning: false, contextWindow: 1000000, isCustom: false }],
          },
        ],
      },
      {
        brandId: "custom",
        label: "@looi:runtimeCompatibleApi",
        shortLabel: "@looi:runtimeCompatible",
        configured: false,
        channels: [
          {
            providerId: "custom",
            label: "@looi:runtimeCustomCompatibleEndpoint",
            baseUrl: "",
            protocolLabel: "@looi:runtimeSelectableProtocol",
            authTypes: ["api_key"],
            defaultModelId: "",
            hasApiKey: false,
            hasOAuth: false,
            oauthExpiresAt: null,
            models: [],
          },
        ],
      },
    ],
    active: { brandId: "openai", providerId: "openai", modelId: "gpt-5.4", authType: "oauth" },
    tiers,
    resolvedTiers: {
      main: { tier: "main", binding: tiers.main, source: "explicit" },
      subagent: { tier: "subagent", binding: tiers.subagent, source: "explicit" },
      small: withUnavailablePlugin
        ? {
            tier: "small",
            binding: tiers.subagent,
            source: "fallback",
            explicitUnavailable: true,
          }
        : { tier: "small", binding: tiers.small, source: "explicit" },
    },
    custom: { api: "openai-completions", baseUrl: "", modelId: "" },
  };
}

function createSampleTask(): NativeTask {
  const now = Date.parse("2026-12-05T10:30:00.000Z");
  return {
    id: "task-tiered-01",
    prompt: "梳理 Q4 发布里程碑并汇总子模块风险评估",
    state: "succeeded",
    sessionId: "sess_probe_tiered",
    updatedAt: "2026-12-05T10:30:12.000Z",
    result: { answer: "主模型产出终版里程碑建议。", runtimeExited: false },
    steps: [{ step: 1, phase: "assistant_text", summary: "@looi:completed" }],
    homeActions: [],
    bodyActions: [],
    modelUsage: {
      totalCalls: 4,
      reportedCalls: 3,
      inputTokens: 1680,
      outputTokens: 780,
      cacheReadTokens: 240,
      cacheWriteTokens: 0,
      totalTokens: 2460,
      calls: [
        { id: "c1", tier: "small", providerId: "minimax-cn", modelId: "MiniMax-M3.1-Flash", routingSource: "auto-tier", usageReported: false, timestamp: "2026-12-05T10:30:01.000Z", label: "compaction" },
        { id: "c2", tier: "subagent", providerId: "kimi-coding", modelId: "k3.1-pro", routingSource: "auto-tier", usageReported: true, usage: { inputTokens: 360, outputTokens: 260, totalTokens: 620 }, timestamp: "2026-12-05T10:30:04.000Z", label: "delegate_subtask" },
        { id: "c3", tier: "main", providerId: "openai", modelId: "gpt-5.4", routingSource: "auto-tier", usageReported: true, usage: { inputTokens: 820, outputTokens: 310, totalTokens: 1130 }, timestamp: "2026-12-05T10:30:07.000Z" },
        { id: "c4", tier: "main", providerId: "openai", modelId: "gpt-5.4", routingSource: "auto-tier", usageReported: true, usage: { inputTokens: 500, outputTokens: 210, totalTokens: 710 }, timestamp: "2026-12-05T10:30:11.000Z" },
      ],
      byTier: {
        main: { tier: "main", calls: 2, reportedCalls: 2, primaryProviderId: "openai", primaryModelId: "gpt-5.4", inputTokens: 1320, outputTokens: 520, cacheReadTokens: 240, cacheWriteTokens: 0, totalTokens: 1840 },
        subagent: { tier: "subagent", calls: 1, reportedCalls: 1, primaryProviderId: "kimi-coding", primaryModelId: "k3.1-pro", inputTokens: 360, outputTokens: 260, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 620 },
        small: { tier: "small", calls: 1, reportedCalls: 0, primaryProviderId: "minimax-cn", primaryModelId: "MiniMax-M3.1-Flash", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 },
      },
    },
    observations: [
      {
        spanId: "span-root-1",
        traceId: "trace-tiered-1",
        name: "agent.run",
        type: "agent",
        startedAt: now,
        endedAt: now + 11000,
        attributes: { "langfuse.observation.input": "梳理 Q4 发布里程碑", "langfuse.observation.output": "已完成梳理" },
      },
      {
        spanId: "span-gen-small",
        parentSpanId: "span-root-1",
        traceId: "trace-tiered-1",
        name: "llm.generation",
        type: "generation",
        startedAt: now + 200,
        endedAt: now + 900,
        attributes: {
          "langfuse.observation.model.name": "MiniMax-M3.1-Flash",
          "langfuse.observation.metadata.model_tier": "small",
          "langfuse.observation.metadata.provider": "minimax-cn",
          "langfuse.observation.metadata.routing_source": "auto-tier",
          "langfuse.observation.metadata.usage_reported": false,
        },
      },
      {
        spanId: "span-gen-sub",
        parentSpanId: "span-root-1",
        traceId: "trace-tiered-1",
        name: "llm.generation",
        type: "generation",
        startedAt: now + 1200,
        endedAt: now + 4500,
        attributes: {
          "langfuse.observation.model.name": "k3.1-pro",
          "langfuse.observation.metadata.model_tier": "subagent",
          "langfuse.observation.metadata.provider": "kimi-coding",
          "langfuse.observation.metadata.routing_source": "auto-tier",
          "langfuse.observation.metadata.usage_reported": true,
          "langfuse.observation.usage_details": { input: 360, output: 260, total: 620 },
        },
      },
      {
        spanId: "span-gen-main",
        parentSpanId: "span-root-1",
        traceId: "trace-tiered-1",
        name: "llm.generation",
        type: "generation",
        startedAt: now + 4800,
        endedAt: now + 10800,
        attributes: {
          "langfuse.observation.model.name": "gpt-5.4",
          "langfuse.observation.metadata.model_tier": "main",
          "langfuse.observation.metadata.provider": "openai",
          "langfuse.observation.metadata.routing_source": "auto-tier",
          "langfuse.observation.metadata.usage_reported": true,
          "langfuse.observation.usage_details": { input: 1320, output: 520, total: 1840 },
        },
      },
    ],
  };
}

function recomputeProbeResolvedTiers(
  snap: LlmCatalogSnapshot,
): LlmCatalogSnapshot {
  const installedProviders = new Map<string, LlmCatalogSnapshot["brands"][number]["channels"][number]>();
  for (const brand of snap.brands) {
    for (const ch of brand.channels) {
      installedProviders.set(ch.providerId, ch);
    }
  }
  const connected = [...installedProviders.values()].filter((ch) => ch.hasOAuth || ch.hasApiKey);
  const anchor = connected[0];
  const resolvedTiers = { ...snap.resolvedTiers };
  for (const tier of ["main", "subagent", "small"] as const) {
    const explicit = snap.tiers[tier];
    if (explicit) {
      const ch = installedProviders.get(explicit.providerId);
      if (ch && (ch.hasOAuth || ch.hasApiKey)) {
        resolvedTiers[tier] = { tier, binding: explicit, source: "explicit" };
      } else {
        resolvedTiers[tier] = {
          tier,
          binding: snap.tiers.main,
          source: "fallback",
          explicitUnavailable: true,
        };
      }
    } else if (anchor) {
      const recId = anchor.recommendedModels?.[tier]?.[0] || anchor.defaultModelId || anchor.models[0]?.id;
      if (recId) {
        resolvedTiers[tier] = {
          tier,
          binding: {
            providerId: anchor.providerId,
            modelId: recId,
            authType: anchor.hasOAuth ? "oauth" : "api_key",
          },
          source: "recommended",
        };
      }
    }
  }
  return { ...snap, resolvedTiers };
}

function ModelsTieredProbe() {
  const params = (host.params ?? {}) as { scenario?: ModelsTieredScenario };
  const scenario: ModelsTieredScenario = params.scenario ?? "openai-guide";
  const effectiveLocale = () => resolveLocale("system", locale());
  bindLocale(effectiveLocale);

  const rawLlm = signal<LlmCatalogSnapshot>(
    createProbeSnapshot(scenario),
  );
  if (scenario === "openai-guide") {
    rawLlm.update((prev) => ({
      ...prev,
      active: null,
      brands: prev.brands.map((b) =>
        b.brandId === "openai"
          ? { ...b, configured: false, channels: b.channels.map((c) => ({ ...c, hasOAuth: false, hasApiKey: false })) }
          : b,
      ),
    }));
  }

  const toast = signal("");
  const guideOpen = signal(false);
  const idleOAuth = { running: false, providerId: "", kind: "idle" as const, userCode: "", url: "", instructions: "", error: "" };
  const oauth = signal<ReturnType<ReturnType<typeof createAppStore>["oauth"]>>(idleOAuth);
  const lastOpenedPluginCategory = signal("");
  const sampleTask = createSampleTask();
  const taskSignal = signal<NativeTask | undefined>(sampleTask);
  const tasksPage = signal<NativeTaskPage>({
    items: [{ id: sampleTask.id, prompt: sampleTask.prompt, state: sampleTask.state, updatedAt: sampleTask.updatedAt }],
    total: 1,
    offset: 0,
    limit: 10,
  });

  const probeStore = {
    ready: () => true,
    busy: () => false,
    llm: () => localizeLlmSnapshot(rawLlm()),
    oauth,
    isProviderModelsRefreshing: () => false,
    refreshProviderModels: async () => {},
    saveProviderApiKey: async () => {},
    selectActiveModel: async () => {},
    removeProviderCredential: async () => {},
    startProviderOAuth: async (providerId: string, onBrowserReady?: (url: string) => void) => {
      const url = "https://auth.openai.com/api/accounts/authorize";
      oauth.set({ ...idleOAuth, running: true, providerId, kind: "awaiting_callback", url });
      onBrowserReady?.(url);
    },
    submitProviderOAuthCallback: () => {},
    cancelProviderOAuth: () => oauth.set(idleOAuth),
    setTierModel: async (tier: AgentModelTier, binding: TierModelBinding) => {
      rawLlm.update((prev) =>
        recomputeProbeResolvedTiers({ ...prev, tiers: { ...prev.tiers, [tier]: binding } }),
      );
    },
    clearTierModel: async (tier: AgentModelTier) => {
      rawLlm.update((prev) => {
        const next = { ...prev.tiers };
        delete next[tier];
        return recomputeProbeResolvedTiers({ ...prev, tiers: next });
      });
    },
    setTierFallbackPolicy: async (tier: AgentModelTier, policy?: TierFallbackPolicy) => {
      rawLlm.update((prev) =>
        recomputeProbeResolvedTiers({
          ...prev,
          tiers: {
            ...prev.tiers,
            fallbackPolicies: { ...(prev.tiers.fallbackPolicies ?? {}), [tier]: policy ?? { candidates: [] } },
          },
        }),
      );
    },
    openPluginsCategory: (category: string) => {
      lastOpenedPluginCategory.set(category);
      toast.set(category);
    },
    notify: (msg: string) => toast.set(msg),
    notifyError: (msg: string) => toast.set(msg),
    notifyWarning: (msg: string) => toast.set(msg),
    notifySuccess: (msg: string) => toast.set(msg),
    voiceConfigured: () => false,
    voiceProviderId: () => "doubao",
    decisionSettings: () => ({ active: "jev", profiles: [] } as unknown as ReturnType<ReturnType<typeof createAppStore>["decisionSettings"]>),
    configureOpenAiProApiServices: async () => ({ ok: true as const, enabledVoice: true, enabledDecision: true }),
    task: () => taskSignal(),
    tasks: () => tasksPage(),
    inspectTask: () => {},
    closeTask: () => taskSignal.set(undefined),
    refreshTasks: () => {},
    shellOutput: () => undefined,
  } as unknown as ReturnType<typeof createAppStore>;

  if (scenario === "tasks") {
    return (
      <View class="flex-1 bg-background p-3">
        <TasksSpaceView store={probeStore} />
      </View>
    );
  }

  if (scenario === "openai-guide") {
    const openAiBrand = () => probeStore.llm().brands.find((b) => b.brandId === "openai");
    return (
      <View class="flex-1 bg-card">
        <View class="px-4 py-2 border-b border-border bg-background flex-row items-center justify-between">
          <Text class="text-foreground text-sm font-semibold">{t("textModels")}</Text>
          <Button
            testID="open-openai-guide-btn"
            onPress={() => guideOpen.set(true)}
            class="min-h-11 px-3 rounded-full border border-border bg-muted items-center justify-center"
          >
            <Text class="text-foreground text-xs font-medium">{t("openAiGuideTrigger")}</Text>
          </Button>
        </View>
        <View class="flex-1 min-h-0">
          <ModelProviderConnectionPanel
            store={probeStore}
            brandId={() => "openai"}
            brand={openAiBrand}
            showOpenAiGuide={() => true}
            onOpenOpenAiGuide={() => guideOpen.set(true)}
          />
        </View>
        <OpenAiSetupGuide open={() => guideOpen()} onClose={() => guideOpen.set(false)} store={probeStore} />
      </View>
    );
  }

  return (
    <View class="flex-1 bg-card">
      <ModelsSpaceView store={probeStore} />
      <If when={Boolean(lastOpenedPluginCategory())}>
        <Text testID="probe-opened-plugin-category">{lastOpenedPluginCategory()}</Text>
      </If>
    </View>
  );
}

mount(ModelsTieredProbe);
