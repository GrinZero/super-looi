/**
 * UI-side O(1) projection & async RPC adapter over `RuntimeClient`.
 * Implements the `NativeRuntime` surface without touching SQLite, `pi-agent-core`,
 * or any backend native hardware handle on the UI QuickJS thread (VM #1).
 */

import type {
  IuiActionParams,
  IuiActionReply,
  IuiAttachParams,
  IuiAvailableEvent,
  IuiCancelParams,
  IuiCurrentParams,
  IuiReadParams,
  IuiReadReply,
  IuiReportParams,
} from "../intelligent-ui/protocol.js";
import type {
  InstalledPluginUiEntry,
  PluginFaceLease,
  PluginFaceRecipe,
  RuntimeDeltaEvent,
  RuntimeHydrationPayload,
} from "../rpc/protocol.js";
import type { MediaPlaybackPresence, MediaPlayerControlAction } from "../plugins/contracts.js";
import type { PluginEvent } from "../plugins/shared-types.js";
import type { VoiceConversationMessage, VoiceConversationSnapshot } from "../voice/types.js";
import type { RuntimeClient } from "./runtime-client.js";

type PluginPermissionEvent = Extract<PluginEvent, { type: "permission_changed" }>;

function normalizePluginPermissionEvents(raw: unknown): PluginPermissionEvent[] {
  if (!Array.isArray(raw)) return [];
  const result: PluginPermissionEvent[] = [];
  for (const item of raw) {
    if (
      item &&
      typeof item === "object" &&
      (item as { type?: unknown }).type === "permission_changed" &&
      typeof (item as { pluginId?: unknown }).pluginId === "string" &&
      typeof (item as { operation?: unknown }).operation === "string"
    ) {
      result.push(structuredClone(item as PluginPermissionEvent));
    }
  }
  return result;
}

function pluginPermissionKey(ev: Pick<PluginPermissionEvent, "pluginId" | "operation">): string {
  return `${ev.pluginId}\0${ev.operation}`;
}

function normalizeVoiceConversation(raw: unknown): VoiceConversationSnapshot {
  if (!raw || typeof raw !== "object") {
    return { conversationId: "", messages: [] };
  }
  const conversationId =
    typeof (raw as { conversationId?: unknown }).conversationId === "string"
      ? (raw as { conversationId: string }).conversationId
      : "";
  const rawMessages = (raw as { messages?: unknown }).messages;
  const messages: VoiceConversationMessage[] = [];
  if (Array.isArray(rawMessages)) {
    for (const item of rawMessages) {
      if (
        item &&
        typeof item === "object" &&
        ((item as { role?: unknown }).role === "user" ||
          (item as { role?: unknown }).role === "assistant") &&
        typeof (item as { content?: unknown }).content === "string"
      ) {
        messages.push({
          role: (item as { role: "user" | "assistant" }).role,
          content: (item as { content: string }).content,
        });
      }
    }
  }
  return { conversationId, messages };
}

export interface RemoteProjectionState {
  uiSessionId: string;
  watchesDevelopmentPackages: boolean;
  installedPluginUis: InstalledPluginUiEntry[];
  plugins: any[];
  pluginPermissions: PluginPermissionEvent[];
  activeStage: any;
  resumableStage: any;
  llmCatalog: any;
  decision: any;
  memoryDream: any;
  activeTasks: any[];
  taskPage: any;
  taskDetails: Map<string, any>;
  workItems: any[];
  schedule: any;
  scheduleExactAlarm: any;
  pendingInteractions: any[];
  homeConfiguration: any;
  homeConnection: any;
  homeDashboard: any;
  bodyConfiguration: any;
  bodyStatus: any;
  voiceState: any;
  voiceConversation: VoiceConversationSnapshot;
  voiceConfig: any;
  cascadedConfig: any;
  cascadedModels: any;
  cascadedStage: any;
  appUpdate: any;
  localTts: any;
  videoLogin: any;
  videoAuth: any;
  systemPermissions: { calendar: string; notification: string; camera: string };
  toolInventory: { voice: any[]; foreground: any[]; background: any[] };
}

export function createRemoteProjectionState(initial: RuntimeHydrationPayload): RemoteProjectionState {
  return {
    uiSessionId: initial.uiSessionId,
    watchesDevelopmentPackages: initial.watchesDevelopmentPackages,
    installedPluginUis: [...initial.installedPluginUis],
    plugins: [...(initial.plugins as any[])],
    pluginPermissions: normalizePluginPermissionEvents(initial.pluginPermissions),
    activeStage: initial.activeStage,
    resumableStage: initial.resumableStage,
    llmCatalog: initial.llmCatalog,
    decision: initial.decision,
    memoryDream: initial.memoryDream,
    activeTasks: [...(initial.activeTasks as any[])],
    taskPage: initial.taskPage,
    taskDetails: new Map(),
    workItems: [...(initial.workItems as any[])],
    schedule: initial.schedule,
    scheduleExactAlarm: initial.scheduleExactAlarm,
    pendingInteractions: [...(initial.pendingInteractions as any[])],
    homeConfiguration: initial.homeConfiguration,
    homeConnection: initial.homeConnection,
    homeDashboard: initial.homeDashboard,
    bodyConfiguration: initial.bodyConfiguration,
    bodyStatus: initial.bodyStatus,
    voiceState: initial.voiceState,
    voiceConversation: normalizeVoiceConversation(initial.voiceConversation),
    voiceConfig: initial.voiceConfig,
    cascadedConfig: initial.cascadedConfig,
    cascadedModels: initial.cascadedModels,
    cascadedStage: undefined,
    appUpdate: initial.appUpdate,
    localTts: initial.localTts,
    videoLogin: initial.videoLogin,
    videoAuth: initial.videoAuth,
    systemPermissions: { ...initial.systemPermissions },
    toolInventory: { ...initial.toolInventory },
  };
}

export interface RemoteRuntimeBridge {
  readonly state: RemoteProjectionState;
  readonly runtime: any;
  readonly voice: any;
  readonly video: any;
  readonly localTts: any;
  readonly permissions: {
    status(): { calendar: string; notification: string; camera: string };
    request(kind: "calendar" | "notification" | "camera"): Promise<string>;
    openSettings(
      kind: "app" | "calendar" | "notification" | "camera" | "bluetooth" | "microphone" | "exact_alarm" | "phone",
    ): Promise<boolean>;
  };
  readonly intelligentUi: {
    attach(params: IuiAttachParams): Promise<{ ok: true }>;
    current(params: IuiCurrentParams): Promise<IuiAvailableEvent | null>;
    read(params: IuiReadParams): Promise<IuiReadReply>;
    report(params: IuiReportParams): Promise<{ ok: true }>;
    action(params: IuiActionParams, onStep?: (ev: any) => void): Promise<IuiActionReply>;
    cancel(params: IuiCancelParams): Promise<{ ok: true }>;
  };
  applyHydration(payload: RuntimeHydrationPayload): void;
  applyDelta(event: RuntimeDeltaEvent): void;
  syncUiContext(patch: Record<string, unknown>): void;
}

export function createRemoteRuntimeBridge(
  client: RuntimeClient,
  initial: RuntimeHydrationPayload,
  callbacks: {
    onPluginUiMounted?: (pluginId: string, digest: string) => void;
    onPluginUiUnmounted?: (pluginId: string) => void;
    onVoiceState?: (state: any) => void;
    onVoiceConversation?: (snapshot: VoiceConversationSnapshot) => void;
    onVoiceAudioLevel?: (level: number) => void;
    onVoiceExpression?: (request: any) => void;
    onVoiceUserSpeechStarted?: (interruptedSpeaking: boolean) => void;
    onVoiceSessionEnded?: () => void;
    onBodyChanged?: (configuration: any, status: any) => void;
    onBodyDockChanged?: (docked: boolean) => void;
    onHomeChanged?: (configuration: any, connection: any, dashboard?: any) => void;
    onDecisionChanged?: (snapshot: any) => void;
    onMediaPresence?: (presence: MediaPlaybackPresence | null) => void;
    onFacePluginLease?: (lease: PluginFaceLease) => void;
    onFaceRecipesReset?: (recipes: readonly PluginFaceRecipe[]) => void;
    onFaceRecipeRegister?: (pluginId: string, recipe: PluginFaceRecipe) => void;
    onFaceRecipeClear?: (pluginId: string, expressionId?: string) => void;
    onProactiveVisual?: (title: string, body: string) => void;
    onLocalTtsChanged?: (snapshot: any) => void;
    onVideoChanged?: (login: any, auth: any) => void;
    onTaskInteraction?: (event: Extract<RuntimeDeltaEvent, { type: "tasks.interaction" }>) => void;
    onTaskInteractionResolved?: (taskId: string, requestId: string) => void;
    onNotify?: (message: string) => void;
  } = {},
): RemoteRuntimeBridge {
  const state = createRemoteProjectionState(initial);

  const restoreFace = (payload: RuntimeHydrationPayload) => {
    callbacks.onFaceRecipesReset?.(payload.pluginFaceRecipes ?? []);
    if (payload.pluginFaceLease) callbacks.onFacePluginLease?.(payload.pluginFaceLease);
  };
  callbacks.onMediaPresence?.(initial.mediaPlayback ?? null);
  restoreFace(initial);

  const inFlightTaskDetails = new Set<string>();
  const taskPageCacheKey = (offset: number, limit: number, query: string, status: string) =>
    `${offset}\u0000${limit}\u0000${query}\u0000${status}`;
  const normalizeTaskPageRequest = (
    offset = 0,
    limit = 10,
    filter?: { query?: string; status?: string },
  ) => {
    const query = typeof filter?.query === "string" ? filter.query.trim() : "";
    const rawStatus = typeof filter?.status === "string" ? filter.status.trim() : "";
    const status = rawStatus && rawStatus !== "all" ? rawStatus : "all";
    const key = taskPageCacheKey(offset, limit, query, status);
    return { offset, limit, query, status, key };
  };
  let cachedTaskPageKey = taskPageCacheKey(0, 10, "", "all");
  let inFlightTaskPageKey: string | undefined;
  let inFlightTaskPagePromise: Promise<any> | undefined;
  let taskPageSeq = 0;
  const listeners = {
    updates: new Set<(snap: any) => void>(),
    plugins: new Set<(ev: any) => void>(),
    history: new Set<(historyChanged: boolean) => void>(),
    shell: new Set<(ev: any) => void>(),
    workItems: new Set<(ev: any) => void>(),
    scheduleActivity: new Set<(ev: any) => void>(),
    scheduleInteractions: new Set<(ev: any) => void>(),
    llmCatalog: new Set<(snap: any) => void>(),
    cascadedModels: new Set<(snap: any) => void>(),
    cascadedStage: new Set<(stage: any) => void>(),
    oauth: new Set<(ev: any) => void>(),
    stepByTask: new Map<string, (ev: any) => void>(),
    stepAny: new Set<(ev: any) => void>(),
  };

  const syncPluginPermissions = (rawNext: unknown) => {
    const nextList = normalizePluginPermissionEvents(rawNext);
    const prevByKey = new Map<string, PluginPermissionEvent>();
    for (const ev of state.pluginPermissions) {
      prevByKey.set(pluginPermissionKey(ev), ev);
    }
    const nextByKey = new Map<string, PluginPermissionEvent>();
    for (const ev of nextList) {
      nextByKey.set(pluginPermissionKey(ev), ev);
    }
    const updates: PluginPermissionEvent[] = [];
    for (const [k, prevEv] of prevByKey) {
      if (!nextByKey.has(k)) {
        updates.push({
          type: "permission_changed",
          pluginId: prevEv.pluginId,
          operation: prevEv.operation,
        });
      }
    }
    for (const [k, nextEv] of nextByKey) {
      const prevEv = prevByKey.get(k);
      if (!prevEv || JSON.stringify(prevEv.request) !== JSON.stringify(nextEv.request)) {
        updates.push(structuredClone(nextEv));
      }
    }
    state.pluginPermissions = nextList;
    for (const update of updates) {
      for (const cb of listeners.plugins) cb(structuredClone(update));
    }
  };

  const applyHydration = (payload: RuntimeHydrationPayload) => {
    callbacks.onMediaPresence?.(payload.mediaPlayback ?? null);
    restoreFace(payload);
    state.uiSessionId = payload.uiSessionId;
    state.watchesDevelopmentPackages = payload.watchesDevelopmentPackages;
    state.installedPluginUis = [...payload.installedPluginUis];
    state.plugins = [...(payload.plugins as any[])];
    state.activeStage = payload.activeStage;
    state.resumableStage = payload.resumableStage;
    state.llmCatalog = payload.llmCatalog;
    state.decision = payload.decision;
    state.memoryDream = payload.memoryDream;
    state.activeTasks = [...(payload.activeTasks as any[])];
    state.taskPage = payload.taskPage;
    state.workItems = [...(payload.workItems as any[])];
    state.schedule = payload.schedule;
    state.scheduleExactAlarm = payload.scheduleExactAlarm;
    state.pendingInteractions = [...(payload.pendingInteractions as any[])];
    state.homeConfiguration = payload.homeConfiguration;
    state.homeConnection = payload.homeConnection;
    state.homeDashboard = payload.homeDashboard;
    state.bodyConfiguration = payload.bodyConfiguration;
    state.bodyStatus = payload.bodyStatus;
    state.voiceState = payload.voiceState;
    state.voiceConversation = normalizeVoiceConversation(payload.voiceConversation);
    state.voiceConfig = payload.voiceConfig;
    state.cascadedConfig = payload.cascadedConfig;
    state.cascadedModels = payload.cascadedModels;
    state.appUpdate = payload.appUpdate;
    if (payload.localTts !== undefined) state.localTts = payload.localTts;
    state.videoLogin = payload.videoLogin;
    state.videoAuth = payload.videoAuth;
    state.systemPermissions = { ...payload.systemPermissions };
    state.toolInventory = { ...payload.toolInventory };

    for (const cb of listeners.updates) cb(state.appUpdate);
    if (state.localTts !== undefined) {
      callbacks.onLocalTtsChanged?.(state.localTts);
    }
    for (const cb of listeners.plugins) cb({ type: "state_changed" });
    syncPluginPermissions(payload.pluginPermissions);
    for (const cb of listeners.history) cb(true);
    for (const cb of listeners.workItems) cb({ kind: "hydrated" });
    for (const cb of listeners.scheduleActivity) cb({ kind: "hydrated" });
    for (const cb of listeners.llmCatalog) cb(state.llmCatalog);
    for (const cb of listeners.cascadedModels) cb(state.cascadedModels);
    callbacks.onVoiceState?.(state.voiceState);
    callbacks.onVoiceConversation?.(state.voiceConversation);
    callbacks.onVideoChanged?.(state.videoLogin, state.videoAuth);
  };

  const applyDelta = (ev: RuntimeDeltaEvent) => {
    switch (ev.type) {
      case "plugins.ui_mounted":
        callbacks.onPluginUiMounted?.(ev.pluginId, ev.digest);
        break;
      case "plugins.ui_unmounted":
        callbacks.onPluginUiUnmounted?.(ev.pluginId);
        break;
      case "plugins.state_changed":
        state.plugins = [...(ev.snapshots as any[])];
        state.activeStage = ev.activeStage;
        state.resumableStage = ev.resumableStage;
        for (const cb of listeners.plugins) cb({ type: "state_changed" });
        syncPluginPermissions(ev.permissions);
        break;
      case "ui.notify":
        callbacks.onNotify?.(ev.message);
        break;
      case "tasks.activity":
        state.activeTasks = [...(ev.activeTasks as any[])];
        if (ev.page !== undefined) state.taskPage = ev.page;
        if (ev.selectedTask && (ev.selectedTask as any).id) {
          state.taskDetails.set((ev.selectedTask as any).id, ev.selectedTask);
        }
        for (const cb of listeners.history) cb(ev.historyChanged);
        break;
      case "tasks.shell":
        for (const cb of listeners.shell) cb(ev.event);
        break;
      case "tasks.step":
        listeners.stepByTask.get(ev.taskId)?.(ev.event);
        for (const cb of listeners.stepAny) cb(ev.event);
        break;
      case "tasks.interaction":
        if (ev.source === "schedule") {
          for (const cb of listeners.scheduleInteractions) cb(ev);
        }
        callbacks.onTaskInteraction?.(ev);
        break;
      case "tasks.interaction_resolved":
        callbacks.onTaskInteractionResolved?.(ev.taskId, ev.requestId);
        break;
      case "workItems.changed":
        state.workItems = [...(ev.items as any[])];
        for (const cb of listeners.workItems) cb({ kind: "changed" });
        break;
      case "schedule.changed":
        state.schedule = ev.snapshot;
        state.scheduleExactAlarm = ev.exactAlarm;
        for (const cb of listeners.scheduleActivity) cb({ kind: "changed" });
        break;
      case "home.changed":
        state.homeConfiguration = ev.configuration;
        state.homeConnection = ev.connection;
        if (ev.dashboard !== undefined) state.homeDashboard = ev.dashboard;
        callbacks.onHomeChanged?.(ev.configuration, ev.connection, ev.dashboard);
        break;
      case "body.changed":
        state.bodyConfiguration = ev.configuration;
        state.bodyStatus = ev.status;
        callbacks.onBodyChanged?.(ev.configuration, ev.status);
        break;
      case "body.dock_changed":
        callbacks.onBodyDockChanged?.(ev.docked);
        break;
      case "voice.state":
        state.voiceState = ev.state;
        if (ev.config !== undefined) state.voiceConfig = ev.config;
        callbacks.onVoiceState?.(ev.state);
        break;
      case "voice.conversation":
        state.voiceConversation = normalizeVoiceConversation({
          conversationId: ev.conversationId,
          messages: ev.messages,
        });
        callbacks.onVoiceConversation?.(state.voiceConversation);
        break;
      case "voice.audio_level":
        callbacks.onVoiceAudioLevel?.(ev.level);
        break;
      case "voice.cascaded_models":
        state.voiceConfig = ev.config;
        state.cascadedModels = ev.snapshot;
        for (const cb of listeners.cascadedModels) cb(ev.snapshot);
        break;
      case "voice.cascaded_stage":
        state.cascadedStage = ev.stage;
        for (const cb of listeners.cascadedStage) cb(ev.stage);
        break;
      case "voice.expression":
        callbacks.onVoiceExpression?.(ev.request);
        break;
      case "voice.user_speech_started":
        callbacks.onVoiceUserSpeechStarted?.(ev.interruptedSpeaking);
        break;
      case "voice.session_ended":
        callbacks.onVoiceSessionEnded?.();
        break;
      case "llm.catalog":
        state.llmCatalog = ev.snapshot;
        for (const cb of listeners.llmCatalog) cb(ev.snapshot);
        break;
      case "llm.oauth_event":
        for (const cb of listeners.oauth) cb(ev.event);
        break;
      case "decision.changed":
        state.decision = ev.snapshot;
        callbacks.onDecisionChanged?.(ev.snapshot);
        break;
      case "updates.changed":
        state.appUpdate = ev.snapshot;
        for (const cb of listeners.updates) cb(ev.snapshot);
        break;
      case "video.changed":
        state.videoLogin = ev.login;
        state.videoAuth = ev.auth;
        callbacks.onVideoChanged?.(ev.login, ev.auth);
        break;
      case "media.presence":
        callbacks.onMediaPresence?.(ev.presence);
        break;
      case "face.plugin_lease":
        callbacks.onFacePluginLease?.(ev.lease);
        break;
      case "face.recipe_register":
        callbacks.onFaceRecipeRegister?.(ev.pluginId, ev.recipe);
        break;
      case "face.recipe_clear":
        callbacks.onFaceRecipeClear?.(ev.pluginId, ev.expressionId);
        break;
      case "proactive.visual":
        callbacks.onProactiveVisual?.(ev.title, ev.body);
        break;
      case "localTts.changed":
        state.localTts = ev.snapshot;
        callbacks.onLocalTtsChanged?.(ev.snapshot);
        break;
    }
  };

  const runtime = {
    get uiSessionId() {
      return state.uiSessionId;
    },
    memoryStateDirectory: "/home/agent",
    agent: {
      activeTasks: () => state.activeTasks,
      setDefaultApprovalMode: (mode: string) => {
        void client.call("agent.setDefaultApprovalMode", { mode }).catch(() => {});
      },
      memoryDreamSettings: () => state.memoryDream,
      setMemoryDreamEnabled: (enabled: boolean, action: any) => {
        const prev = state.memoryDream;
        state.memoryDream = { ...state.memoryDream, enabled };
        return client.call("agent.setMemoryDreamEnabled", { enabled, action }).then(
          (snap) => {
            if (snap) state.memoryDream = snap;
            return state.memoryDream;
          },
          (error) => {
            state.memoryDream = prev;
            throw error;
          },
        );
      },
      taskToolInventory: (isForeground: boolean) => ({
        source: "remote" as const,
        tools: isForeground ? state.toolInventory.foreground : state.toolInventory.background,
      }),
      run: async (prompt: string, action: any, onStep: (ev: any) => void, options: any = {}) => {
        const runId = `run_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        listeners.stepByTask.set(runId, onStep);
        try {
          return await client.call("agent.run", { runId, prompt, action, options });
        } finally {
          listeners.stepByTask.delete(runId);
        }
      },
      sendMessage: (taskId: string, message: string, behavior: string, action: any) =>
        client.call("agent.sendMessage", { taskId, message, behavior, action }),
      cancelTask: (taskId: string, reason?: string) =>
        client.call("agent.cancelTask", { taskId, reason }),
      respond: (taskId: string, requestId: string, answer: any, action: any) => {
        void client.call("agent.respond", { taskId, requestId, answer, action }).catch(() => {});
      },
      adoptConversationSession: (sessionId: string, action: any) => {
        void client.call("agent.adoptConversationSession", { sessionId, action }).catch(() => {});
      },
      subscribeShellOutput: (cb: (ev: any) => void) => {
        listeners.shell.add(cb);
        return () => listeners.shell.delete(cb);
      },
      history: {
        page: (offset = 0, limit = 10, filter?: { query?: string; status?: string }) => {
          const { query, status, key } = normalizeTaskPageRequest(offset, limit, filter);
          if (key !== cachedTaskPageKey && key !== inFlightTaskPageKey) {
            inFlightTaskPageKey = key;
            const seq = ++taskPageSeq;
            const pending = client
              .call("agent.historyPage", { offset, limit, query, status })
              .then((page) => {
                const resolved = page ?? { items: [], total: 0, offset, hasMore: false };
                if (seq !== taskPageSeq) return resolved;
                cachedTaskPageKey = key;
                inFlightTaskPageKey = undefined;
                inFlightTaskPagePromise = undefined;
                state.taskPage = resolved;
                for (const cb of listeners.history) cb(true);
                return resolved;
              })
              .catch(() => {
                if (seq === taskPageSeq) {
                  inFlightTaskPageKey = undefined;
                  inFlightTaskPagePromise = undefined;
                }
                return state.taskPage ?? { items: [], total: 0, offset, hasMore: false };
              });
            inFlightTaskPagePromise = pending;
            void pending;
          }
          return state.taskPage ?? { items: [], total: 0, offset, hasMore: false };
        },
        fetchPage: (
          offset = 0,
          limit = 10,
          filter?: { query?: string; status?: string },
          options?: { force?: boolean },
        ) => {
          const { query, status, key } = normalizeTaskPageRequest(offset, limit, filter);
          const force = Boolean(options?.force);
          if (!force && key === cachedTaskPageKey && state.taskPage) {
            return Promise.resolve(state.taskPage);
          }
          if (!force && key === inFlightTaskPageKey && inFlightTaskPagePromise) {
            return inFlightTaskPagePromise;
          }
          inFlightTaskPageKey = key;
          const seq = ++taskPageSeq;
          const pending = client
            .call("agent.historyPage", { offset, limit, query, status })
            .then((page) => {
              const resolved = page ?? { items: [], total: 0, offset, hasMore: false };
              if (seq === taskPageSeq) {
                cachedTaskPageKey = key;
                inFlightTaskPageKey = undefined;
                inFlightTaskPagePromise = undefined;
                state.taskPage = resolved;
              }
              return resolved;
            })
            .catch((error) => {
              if (seq === taskPageSeq) {
                inFlightTaskPageKey = undefined;
                inFlightTaskPagePromise = undefined;
              }
              throw error;
            });
          inFlightTaskPagePromise = pending;
          return pending;
        },
        details: (id: string) => {
          const cached = state.taskDetails.get(id);
          if (!cached && !inFlightTaskDetails.has(id)) {
            inFlightTaskDetails.add(id);
            void client
              .call("agent.historyDetails", { taskId: id })
              .then((details) => {
                if (details) state.taskDetails.set(id, details);
              })
              .catch(() => {
                // Listeners still fire in finally so UI clears loading state.
              })
              .finally(() => {
                inFlightTaskDetails.delete(id);
                for (const cb of listeners.history) cb(false);
              });
          }
          return cached;
        },
        subscribe: (cb: (historyChanged: boolean) => void) => {
          listeners.history.add(cb);
          return () => listeners.history.delete(cb);
        },
      },
      models: {
        snapshot: () => state.llmCatalog,
        subscribeCatalog: (cb: (snap: any) => void) => {
          listeners.llmCatalog.add(cb);
          return () => listeners.llmCatalog.delete(cb);
        },
        refreshModels: (providerId: string) =>
          client.call("models.refreshModels", { providerId }),
        testConnection: async (input: any, options?: { signal?: AbortSignal }) => {
          const probeId = options?.signal
            ? `llm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
            : undefined;
          const onAbort = () => {
            if (probeId) {
              void client.call("models.cancelTestConnection", { probeId }).catch(() => {});
            }
          };
          if (options?.signal) {
            if (options.signal.aborted) {
              return {
                ok: false,
                providerId: String(input?.providerId ?? ""),
                stage: "llm.test.request",
                code: "ERR_ABORTED",
                reason: "Aborted",
              };
            }
            options.signal.addEventListener("abort", onAbort, { once: true });
          }
          try {
            return await client.call("models.testConnection", { input, probeId });
          } finally {
            options?.signal?.removeEventListener("abort", onAbort);
          }
        },
        saveApiKey: (input: any, action: any) =>
          client.call("models.saveApiKey", { input, action }),
        selectActive: (input: any, action: any) =>
          client.call("models.selectActive", { input, action }),
        setTierModel: (input: any, action: any) =>
          client.call("models.setTierModel", { input, action }),
        clearTierModel: (tier: string, action: any) =>
          client.call("models.clearTierModel", { tier, action }),
        setTierFallbackPolicy: (input: any, action: any) =>
          client.call("models.setTierFallbackPolicy", { input, action }),
        removeCredential: (providerId: string, action: any) =>
          client.call("models.removeCredential", { providerId, action }),
        startOAuth: async (input: any, action: any, onEvent: (ev: any) => void) => {
          listeners.oauth.add(onEvent);
          try {
            return await client.call("models.startOAuth", { input, action });
          } finally {
            listeners.oauth.delete(onEvent);
          }
        },
        submitOAuthCallback: (callbackUrl: string) =>
          client.call("models.submitOAuthCallback", { callbackUrl }),
        cancelOAuth: () => {
          void client.call("models.cancelOAuth", {}).catch(() => {});
        },
        getAffectedTiersForPlugin: (pluginId: string) => {
          const catalog = state.llmCatalog;
          const affectedTiers: string[] = [];
          if (catalog?.tiers) {
            const brandIds = new Set<string>();
            for (const brand of catalog.brands ?? []) {
              if (brand.pluginId === pluginId) {
                for (const ch of brand.channels ?? []) brandIds.add(ch.providerId);
              }
            }
            for (const tier of ["main", "subagent", "small"] as const) {
              const binding = catalog.tiers[tier];
              const resolved = catalog.resolvedTiers?.[tier];
              const providerId = binding?.providerId ?? resolved?.binding?.providerId;
              if (providerId && brandIds.has(providerId)) {
                affectedTiers.push(tier);
              }
            }
          }
          return { affectedTiers };
        },
      },
    },
    decision: {
      snapshot: () => state.decision,
      save: (input: any, action?: any) => {
        const prev = state.decision;
        if (state.decision && input && typeof input === "object") {
          const providerId = input.provider ?? state.decision.active;
          const profiles = Array.isArray(state.decision.profiles)
            ? state.decision.profiles.map((p: any) =>
                p.id === providerId
                  ? {
                      ...p,
                      ...(input.protocol ? { protocol: input.protocol } : {}),
                      ...(input.endpoint !== undefined ? { endpoint: input.endpoint } : {}),
                      ...(input.model !== undefined ? { model: input.model } : {}),
                      ...(typeof input.apiKey === "string" && input.apiKey.trim()
                        ? { hasKey: true }
                        : {}),
                    }
                  : p,
              )
            : state.decision.profiles;
          state.decision = { ...state.decision, active: providerId, profiles };
        }
        return client.call("decision.save", { input, action }).then(
          (snap) => {
            if (snap) state.decision = snap;
            return state.decision;
          },
          (error) => {
            state.decision = prev;
            throw error;
          },
        );
      },
    },
    plugins: {
      dispatchMediaControl: (control: MediaPlayerControlAction) =>
        client.call("plugins.dispatchMediaControl", { control }),
      get watchesDevelopmentPackages() {
        return state.watchesDevelopmentPackages;
      },
      snapshots: () => state.plugins,
      activeStagePresentation: () => state.activeStage,
      resumableStage: () => state.resumableStage,
      subscribe: (cb: (ev: any) => void) => {
        listeners.plugins.add(cb);
        for (const ev of state.pluginPermissions) {
          cb(structuredClone(ev));
        }
        return () => listeners.plugins.delete(cb);
      },
      refreshCatalog: (force = false) => client.call("plugins.refreshCatalog", { force }),
      setEnabled: (pluginId: string, enabled: boolean, action: any) =>
        client.call("plugins.setEnabled", { pluginId, enabled, action }),
      configure: (pluginId: string, enabled: boolean, values: any, action: any) =>
        client.call("plugins.configure", { pluginId, enabled, values, action }),
      refresh: (pluginId: string, action: any) =>
        client.call("plugins.refresh", { pluginId, action }),
      sendCommand: (pluginId: string, command: any, action: any) =>
        client.call("plugins.sendCommand", { pluginId, command, action }),
      beginLogin: (pluginId: string, action: any) =>
        client.call("plugins.beginLogin", { pluginId, action }),
      cancelLogin: (pluginId: string, action: any) =>
        client.call("plugins.cancelLogin", { pluginId, action }),
      logout: (pluginId: string, action: any) =>
        client.call("plugins.logout", { pluginId, action }),
      changePackage: (pluginId: string, operation: string, action: any) =>
        client.call("plugins.changePackage", { pluginId, operation, action }),
      updateAllPackages: (action: any) => client.call("plugins.updateAllPackages", { action }),
      resumeStage: (pluginId: string, action: any) =>
        client.call("plugins.resumeStage", { pluginId, action }),
      exitStage: (pluginId: string) => {
        void client.call("plugins.exitStage", { pluginId }).catch(() => {});
      },
      reportStageCrash: (pluginId: string, slot: string, error: unknown) => {
        void client.call("plugins.reportStageCrash", { pluginId, slot, error: String(error) }).catch(() => {});
        return { stage: `plugin.${pluginId}.${slot}`, code: "ERR_STAGE_CRASH", reason: String(error) };
      },
      setForegroundActive: () => {},
      setDeviceCameraForegroundActive: () => {},
      setDeviceMotionForegroundActive: () => {},
      setLanRoomForegroundActive: () => {},
    },
    workItems: {
      list: () => state.workItems,
      get: (id: string) => state.workItems.find((w: any) => w.id === id),
      subscribe: (cb: (ev: any) => void) => {
        listeners.workItems.add(cb);
        return () => listeners.workItems.delete(cb);
      },
      create: (input: any, action: any) => client.call("workItems.create", { input, action }),
      update: (id: string, patch: any, action: any) =>
        client.call("workItems.update", { id, patch, action }),
      toggleCriterion: (id: string, criterionId: string, done: boolean, action: any, evidence?: string) =>
        client.call("workItems.toggleCriterion", { id, criterionId, done, action, evidence }),
      addCriterion: (id: string, text: string, action: any) =>
        client.call("workItems.addCriterion", { id, text, action }),
      addNote: (id: string, text: string, action: any) =>
        client.call("workItems.addNote", { id, text, action }),
      delete: (id: string, action: any) => client.call("workItems.delete", { id, action }),
      refreshCloudStatus: (id: string, action: any) =>
        client.call("workItems.refreshCloudStatus", { id, action }),
    },
    schedule: {
      snapshotSync: () => state.schedule,
      snapshot: () => client.call("schedule.snapshot", {}),
      exactAlarmStatus: () => state.scheduleExactAlarm,
      pendingInteractions: () => state.pendingInteractions,
      isQuietHoursNow: () => Boolean(state.schedule?.isQuietNow),
      listRuns: (ruleId?: string) =>
        (state.schedule?.recentRuns ?? []).filter((r: any) => !ruleId || r.ruleId === ruleId),
      subscribeActivity: (cb: (ev: any) => void) => {
        listeners.scheduleActivity.add(cb);
        return () => listeners.scheduleActivity.delete(cb);
      },
      subscribeInteractions: (cb: (ev: any) => void) => {
        listeners.scheduleInteractions.add(cb);
        return () => listeners.scheduleInteractions.delete(cb);
      },
      createRule: (input: any, action: any) => client.call("schedule.createRule", { input, action }),
      updateRule: (ruleId: string, patch: any, action: any) =>
        client.call("schedule.updateRule", { ruleId, patch, action }),
      setRuleEnabled: (ruleId: string, enabled: boolean, action: any) =>
        client.call("schedule.setRuleEnabled", { ruleId, enabled, action }),
      cancelRule: (ruleId: string, action: any) =>
        client.call("schedule.cancelRule", { ruleId, action }),
      deleteRule: (ruleId: string, action: any) =>
        client.call("schedule.deleteRule", { ruleId, action }),
      runRuleNow: (ruleId: string, action: any) =>
        client.call("schedule.runRuleNow", { ruleId, action }),
      updateSettings: (patch: any, action: any) =>
        client.call("schedule.updateSettings", { patch, action }),
      setQuietHoursEnabled: (enabled: boolean, action: any) =>
        client.call("schedule.setQuietHoursEnabled", { enabled, action }),
      addQuietHoursWindow: (window: any, action: any) =>
        client.call("schedule.addQuietHoursWindow", { window, action }),
      updateQuietHoursWindow: (id: string, patch: any, action: any) =>
        client.call("schedule.updateQuietHoursWindow", { id, patch, action }),
      removeQuietHoursWindow: (id: string, action: any) =>
        client.call("schedule.removeQuietHoursWindow", { id, action }),
      requestPermission: () => client.call("permissions.request", { kind: "notification" }),
      openExactAlarmSettings: () => client.call("permissions.openSettings", { kind: "exact_alarm" }),
      setForegroundActive: async (active: boolean) => {
        await client.call("runtime.syncUiContext", {
          lifecycle: active ? "active" : "background",
        });
      },
      handleNativeEvents: async (events?: readonly any[]) =>
        (await client.call("schedule.handleNativeEvents", { events })) ?? {},
    },
    home: {
      configuration: () => state.homeConfiguration,
      connection: () => state.homeConnection,
      cachedDashboard: () => state.homeDashboard,
      dashboard: (locale?: string) => client.call("home.dashboard", { locale }),
      list: () => client.call("home.list", {}),
      configure: (input: any, action: any) => client.call("home.configure", { input, action }),
      connect: (action: any) => client.call("home.connect", { action }),
      setSourceEnabled: (sourceId: string, enabled: boolean, action: any) =>
        client.call("home.setSourceEnabled", { sourceId, enabled, action }),
      setApplianceLayout: (deviceId: string, layout: any, action: any) =>
        client.call("home.setApplianceLayout", { deviceId, layout, action }),
      controlAppliance: (input: any, action: any) =>
        client.call("home.controlAppliance", { input, action }),
      startCamera: (deviceId: string) => client.call("home.startCamera", { deviceId }),
      stopCamera: (sessionId?: string) =>
        client.call("home.stopCamera", { sessionId }),
      panTiltCamera: (deviceId: string, direction: string, action: any) =>
        client.call("home.panTiltCamera", { deviceId, direction, action }),
      setCameraPreviewAudio: (sessionId: string, enabled: boolean) =>
        client.call("home.setCameraPreviewAudio", { sessionId, enabled }),
      beginMiotLogin: (region: string, action: any) =>
        client.call("home.beginMiotLogin", { region, action }),
      finishMiotLogin: (attempt: number, callbackUrl: string) =>
        client.call("home.finishMiotLogin", { attempt, callbackUrl }),
      cancelMiotLogin: (action: any) => client.call("home.cancelMiotLogin", { action }),
      logoutMiot: (action: any) => client.call("home.logoutMiot", { action }),
    },
    body: {
      configuration: () => state.bodyConfiguration,
      status: () => state.bodyStatus,
      configure: async (input: any, action: any) => {
        const res = await client.call<{ configuration: any; status: any }>("body.configure", {
          input,
          action,
        });
        state.bodyConfiguration = res.configuration;
        state.bodyStatus = res.status;
        return res.status;
      },
      scan: (action: any) => client.call("body.scan", { action }),
      connect: async (deviceId: string | undefined, action: any) => {
        const status = await client.call("body.connect", { deviceId, action });
        state.bodyStatus = status;
        return status;
      },
      disconnect: async (action: any) => {
        const status = await client.call("body.disconnect", { action });
        state.bodyStatus = status;
        return status;
      },
      forgetSavedDock: async (action: any) => {
        const res = await client.call<{ configuration: any; status: any }>("body.forgetSavedDock", {
          action,
        });
        state.bodyConfiguration = res.configuration;
        state.bodyStatus = res.status;
        return res.status;
      },
      setSimulatedDock: (docked: boolean, action?: any) => {
        const prev = state.bodyStatus ?? {};
        const optimistic = {
          ...prev,
          connected: true,
          isDocked: docked,
          state: "ready",
        };
        state.bodyStatus = optimistic;
        void client
          .call("body.setSimulatedDock", { docked, action })
          .then((status) => {
            state.bodyStatus = status;
            callbacks.onBodyChanged?.(state.bodyConfiguration, status);
          })
          .catch(() => {});
        return optimistic;
      },
      readPowerStatus: async (action: any) => {
        const status = await client.call("body.readPowerStatus", { action });
        state.bodyStatus = status;
        return status;
      },
      control: async (command: any, action: any, source?: string) => {
        const res = await client.call<{ receipt: any; status: any }>("body.control", {
          command,
          action,
          source,
        });
        if (res.status) state.bodyStatus = res.status;
        return res.receipt;
      },
      stop: (action: any) => client.call("body.stop", { action }),
      stopNonPluginMotion: () => client.call("body.stopNonPluginMotion", {}),
      startDrive: async (driveAction: any) => {
        const status = await client.call("body.startDrive", { action: driveAction });
        state.bodyStatus = status;
        return status;
      },
      renewDrive: () => {
        void client.call("body.renewDrive", {}).catch(() => {});
        return true;
      },
      setDriveVector: async (speed: number, turn: number) => {
        const status = await client.call("body.setDriveVector", { speed, turn });
        state.bodyStatus = status;
        return status;
      },
      setForegroundActive: () => {},
    },
    updates: {
      snapshot: () => state.appUpdate,
      subscribe: (cb: (snap: any) => void) => {
        listeners.updates.add(cb);
        return () => listeners.updates.delete(cb);
      },
      checkForUpdate: (opts?: { manual?: boolean }) =>
        client.call("updates.check", { manual: Boolean(opts?.manual) }),
      skipVersion: (version: string) => client.call("updates.skipVersion", { version }),
      unskipVersion: () => client.call("updates.unskipVersion", {}),
      downloadApk: () => client.call("updates.downloadApk", {}),
      cancelDownload: () => client.call("updates.cancelDownload", {}),
      installDownloadedApk: () => client.call("updates.installApk", {}),
      onForegroundResumed: () => client.call("updates.onForegroundResumed", {}),
      openInstallPermissionSettings: () =>
        client.call("updates.openInstallPermissionSettings", {}),
    },
    proactive: {
      submit: (event: any) => client.call("proactive.submit", { event }),
    },
    redactSecrets: (text: string) => text,
    traceExport: {
      prepareClipboardExport: (taskId: string) =>
        client.call("agent.traceExportClipboard", { taskId }),
      writeWorkspaceExport: (taskId: string) =>
        client.call("agent.traceExportWorkspace", { taskId }),
    },
    wakeOrientation: {
      setEnabled: (enabled: boolean) => {
        void client.call("voice.setWakeOrientationEnabled", { enabled }).catch(() => {});
      },
      preempt: async () => {},
    },
    verifyOpenAiApiKey: (apiKey: string, baseUrl?: string) =>
      client.call("models.verifyOpenAiKey", { apiKey, baseUrl }),
    checkAllUpdates: (opts?: { manual?: boolean }) =>
      client.call("runtime.checkAllUpdates", { manual: Boolean(opts?.manual) }),
    cancelForeground: (taskId?: string, reason?: string) =>
      client.call("agent.cancelForeground", { taskId, reason }),
    close: async () => {
      client.detach();
    },
  };

  // A coalesced voice.state event may arrive after the caller reads configuration().
  function cacheVoiceConfig(config: typeof state.voiceConfig) {
    state.voiceConfig = config;
    return config;
  }

  const voice = {
    snapshot: () => state.voiceState,
    conversationSnapshot: (): VoiceConversationSnapshot => ({
      conversationId: state.voiceConversation.conversationId,
      messages: state.voiceConversation.messages.map((message) => ({
        role: message.role,
        content: message.content,
      })),
    }),
    configuration: () => state.voiceConfig,
    cascadedConfigSnapshot: () => state.cascadedConfig,
    cascadedModelsStatus: async () => state.cascadedModels,
    toolInventory: () => state.toolInventory.voice,
    subscribeCascadedModels: (cb: (snap: any) => void) => {
      listeners.cascadedModels.add(cb);
      if (state.cascadedModels) cb(state.cascadedModels);
      return () => listeners.cascadedModels.delete(cb);
    },
    subscribeCascadedStageState: (cb: (stage: any) => void) => {
      listeners.cascadedStage.add(cb);
      return () => listeners.cascadedStage.delete(cb);
    },
    start: () => client.call("voice.start", {}),
    preview: (voiceId?: string) => client.call("voice.preview", { voiceId }),
    enterStandby: () => client.call("voice.enterStandby", {}),
    prewarm: () => {
      void client.call("voice.prewarm", {}).catch(() => {});
    },
    restartSession: () => client.call("voice.restartSession", {}),
    endSession: () => client.call("voice.endSession", {}),
    stop: () => {
      void client.call("voice.stop", {}).catch(() => {});
    },
    stopStandby: () => {
      void client.call("voice.stopStandby", {}).catch(() => {});
    },
    stopIdleCue: () => {
      void client.call("voice.stopIdleCue", {}).catch(() => {});
    },
    playDockCue: (_docked: boolean) => {},
    mute: (muted: boolean) => {
      void client.call("voice.mute", { muted }).catch(() => {});
    },
    interrupt: () => client.call("voice.interrupt", {}),
    selectProvider: (providerId: string) => client.call("voice.selectProvider", { providerId }).then(cacheVoiceConfig),
    configure: (input: any) => client.call("voice.configure", { input }).then(cacheVoiceConfig),
    testConnection: async (input?: any, options?: { signal?: AbortSignal }) => {
      const probeId = options?.signal
        ? `voice_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
        : undefined;
      const onAbort = () => {
        if (probeId) {
          void client.call("voice.cancelTestConnection", { probeId }).catch(() => {});
        }
      };
      if (options?.signal) {
        if (options.signal.aborted) {
          return {
            ok: false,
            providerId: String(input?.providerId ?? ""),
            stage: "voice.test.connect",
            code: "ERR_ABORTED",
            reason: "Aborted",
          };
        }
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
      try {
        return await client.call("voice.testConnection", { input, probeId });
      } finally {
        options?.signal?.removeEventListener("abort", onAbort);
      }
    },
    clearCredentials: (providerId: string) =>
      client.call("voice.clearCredentials", { providerId }).then(cacheVoiceConfig),
    configureVoiceId: (voiceId: string) => client.call("voice.configureVoiceId", { voiceId }).then(cacheVoiceConfig),
    setWakeEnabled: (enabled: boolean) => client.call("voice.setWakeEnabled", { enabled }).then(cacheVoiceConfig),
    setWakeAutoTurnEnabled: (enabled: boolean) =>
      client.call("voice.setWakeAutoTurnEnabled", { enabled }).then(cacheVoiceConfig),
    setWakeAckMode: (mode: string) => client.call("voice.setWakeAckMode", { mode }).then(cacheVoiceConfig),
    refreshWakeAck: () => client.call("voice.refreshWakeAck", {}).then(cacheVoiceConfig),
    setCascadedConfig: (patch: any) =>
      client.call("voice.setCascadedConfig", { patch }).then((snap: any) => {
        state.voiceConfig = snap;
        if (snap.cascaded) state.cascadedConfig = snap.cascaded;
        return snap;
      }),
    downloadCascadedModel: (modelId: string) =>
      client.call("voice.downloadCascadedModel", { modelId }),
    cancelCascadedModelDownload: (modelId: string) =>
      client.call("voice.cancelCascadedModelDownload", { modelId }),
    deleteCascadedModel: (modelId: string) =>
      client.call("voice.deleteCascadedModel", { modelId }),
    releaseCascadedModelMemory: () => client.call("voice.releaseCascadedModelMemory", {}),
  };

  const cameraAudioStates = new Map<string, string>();
  const video = {
    initialize: () => client.call("video.initialize", {}),
    start: (region: string) => {
      state.videoLogin = { step: "credentials", region };
      callbacks.onVideoChanged?.(state.videoLogin, state.videoAuth);
    },
    credentials: (params: { account: string; password?: string; region?: string }) =>
      client.call("video.login", {
        username: params.account,
        password: params.password ?? "",
        region: params.region ?? "cn",
      }),
    answer: (code: string) => client.call("video.submit", { answer: code }),
    resume: () => client.call("video.resume", {}),
    refreshCaptcha: () => client.call("video.refreshCaptcha", {}),
    resend: () => client.call("video.resendTicket", {}),
    cancel: () => {
      void client.call("video.cancelLogin", {}).catch(() => {});
    },
    disconnect: () => client.call("video.logout", {}),
    setPreviewAudio: (sessionId: string, enabled: boolean) => {
      cameraAudioStates.set(sessionId, enabled ? "waiting" : "off");
      void client
        .call<{ state: string }>("home.setCameraPreviewAudio", { sessionId, enabled })
        .then((res) => {
          cameraAudioStates.set(sessionId, res.state);
        })
        .catch((err) => {
          cameraAudioStates.set(sessionId, String(err));
        });
    },
    previewAudioState: (sessionId: string) => cameraAudioStates.get(sessionId) ?? "off",
  };

  const permissions = {
    status: () => ({ ...state.systemPermissions }),
    request: async (kind: "calendar" | "notification" | "camera") => {
      const res = await client.call<{ state: string }>("permissions.request", { kind });
      state.systemPermissions[kind] = res.state;
      return res.state;
    },
    openSettings: async (
      kind: "app" | "calendar" | "notification" | "camera" | "bluetooth" | "microphone" | "exact_alarm" | "phone",
    ) => {
      const res = await client.call<{ opened: boolean }>("permissions.openSettings", { kind });
      return Boolean(res.opened);
    },
  };

  const localTts = {
    snapshot: () => state.localTts,
    refresh: () => {
      void client.call("localTts.refresh", {}).catch(() => {});
    },
    configure: (patch: any) => client.call("localTts.configure", { patch }),
    installPack: (packId: string, options?: any) =>
      client.call("localTts.installPack", { packId, options }),
    cancelDownload: () => {
      void client.call("localTts.cancelDownload", {}).catch(() => {});
    },
    removePack: (packId: string) => client.call("localTts.removePack", { packId }),
    unloadModel: () => client.call("localTts.unloadModel", {}),
    preview: (options?: any) => client.call("localTts.preview", { options }),
    speak: (text: string, options?: any) => client.call("localTts.speak", { text, options }),
    stop: () => {
      void client.call("localTts.stop", {}).catch(() => {});
    },
  };

  const intelligentUi = {
    attach: (params: IuiAttachParams) =>
      client.call<{ ok: true }>("iui.attach", params as unknown as Record<string, unknown>),
    current: (params: IuiCurrentParams) =>
      client.call<IuiAvailableEvent | null>("iui.current", params as unknown as Record<string, unknown>),
    read: (params: IuiReadParams) =>
      client.call<IuiReadReply>("iui.read", params as unknown as Record<string, unknown>),
    report: (params: IuiReportParams) =>
      client.call<{ ok: true }>("iui.report", params as unknown as Record<string, unknown>),
    action: async (params: IuiActionParams, onStep?: (ev: any) => void) => {
      const runId =
        params.action.kind === "submit"
          ? params.runId ?? `iui_run_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
          : undefined;
      if (runId && onStep) listeners.stepByTask.set(runId, onStep);
      try {
        return await client.call<IuiActionReply>("iui.action", {
          ...(params as unknown as Record<string, unknown>),
          ...(runId ? { runId } : {}),
        });
      } finally {
        if (runId) listeners.stepByTask.delete(runId);
      }
    },
    cancel: (params: IuiCancelParams) =>
      client.call<{ ok: true }>("iui.cancel", params as unknown as Record<string, unknown>),
  };

  return {
    state,
    runtime,
    voice,
    video,
    localTts,
    permissions,
    intelligentUi,
    applyHydration,
    applyDelta,
    syncUiContext: (patch) => {
      void client.call("runtime.syncUiContext", patch).catch(() => {});
    },
  };
}
