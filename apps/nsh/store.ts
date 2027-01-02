import { updatePermissionPrompts, type PendingPluginPermission } from "./runtime/plugins/permission-prompts";
import {
  loadPluginUiModule,
  syncInstalledPluginUis,
  unregisterPluginUiModule,
} from "./ui/plugins/registry";
import type { XiaomiVideoLoginState, XiaomiVideoAuthState } from "./runtime/video-account";
import type { CameraVideoState } from "./ui/CameraVideo";
export type { XiaomiVideoLoginStep, XiaomiVideoLoginState, XiaomiVideoAuthState } from "./runtime/video-account";
import { nativeErrorReason, uiMessage } from "./runtime/messages";
import { HomePowerState } from "./runtime/home-power-state";
import { bindLocale, resolveLocale, t, translateMessage, type LanguagePreference } from "./i18n";
import { createWorkspaceFiles } from "./store-workspace";
import { INITIAL_LLM_SNAPSHOT, localizeLlmSnapshot } from "./store-models";
import {
  createToastController,
  type ActiveToast,
  type NotifyOptions,
  type SemanticNotifyOptions,
  type ToastScope,
  type ToastTone,
  type UndoableActionOptions,
} from "./store-toast";
import { isFreshVoiceError, VOICE_ERROR_NOTIFY_OPTIONS } from "./store-voice-error";
export { INITIAL_LLM_SNAPSHOT };
export type { ActiveToast, ToastTone, ToastScope };

export type ConnectionVerificationStatus =
  | "idle"
  | "testing"
  | "verified"
  | "unverified"
  | "failed";

export interface ConnectionVerificationState {
  status: ConnectionVerificationStatus;
  error?: string;
  stage?: string;
  code?: string | number;
}
import { voiceProviderLabel } from "./ui/doubao-voices";
import { clearDynamicFaceRecipe, registerDynamicFaceRecipe } from "./ui/face-recipes";
import { decisionProviders } from "./runtime/decision-catalog";
import { redactSecret } from "./runtime/openai-setup";
import type { PluginViewContext } from "./ui/plugins/ui-contracts";
import { createIntelligentUiController } from "./ui/stage/intelligent-ui/controller";
import {
  Clipboard,
  cleanup,
  colorScheme,
  computed,
  effect,
  lifecycle,
  locale,
  openUrl,
  reduceMotion,
  setColorScheme,
  signal,
  Storage,
  windowSize,
} from "nsh";
import {
  LooiRuntimeHost,
  MiotLoginBrowser,
} from "super-looi/native";
import {
  appendTaskShellOutput,
  areActiveTasksEqual,
  type LiveShellOutputBuffer,
} from "./ui/task-live-model";
import {
  type NativeActiveTaskSummary,
  type NativeShellOutput,
  type VoiceRuntime,
  type VoiceTaskCoordinator,
  LOCAL_TTS_PACKS,
  type LocalTtsOpResult,
  type LocalTtsPackId,
  type LocalTtsPreferences,
  type LocalTtsSnapshot,
  type LocalTtsSpeakOptions,
  type LocalTtsSpeakResult,
  type VoiceExpressionRequest,
  type VoiceExpressionResult,
  type CanonicalFaceExpression,
  MiotLoginFlow,
  type OpenAiKeyVerificationFailure,
  type VoiceState,
  type VoiceConversationMessage,
  type VoiceConversationSnapshot,
  type VoiceConfigurationSnapshot,
  type CascadedModelId,
  type CascadedModelsSnapshot,
  type CascadedStageState,
  type CascadedVoiceConfig,
  type CascadedVoiceConfigurationSnapshot,
  connectRuntimeClient,
  createRemoteRuntimeBridge,
  type RuntimeClient,
  type RemoteRuntimeBridge,
  RobotFaceController,
  FACE_PRIORITY,
  isWithinQuietHours,
  type BodyConfiguration,
  type BodyControlAction,
  type BodyStatusSnapshot,
  type HomeAppliance,
  type HomeConfiguration,
  type HomeConnection,
  type HomeDashboardModel,
  type HomeRoomSection,
  type HomeSourceId,
  type TileSpan,
  HOST_PLUGIN_API_VERSION,
  type AppUpdateSnapshot,
  type NativeRuntime,
  type PluginSnapshot,
  type PluginStagePresentation,
  type ResumableStageView,
  type NativeTask,
  type NativeTaskPage,
  type UiAction,
  type LlmCatalogSnapshot,
  type LlmOAuthUiEvent,
  type AgentModelTier,
  type TierFallbackPolicy,
  type TierModelBinding,
  type PluginCategory,
  type ScheduleRule,
  type ScheduleRunRecord,
  type ScheduleSettings,
  type ScheduleSnapshot,
  type QuietHoursWindow,
  type CreateScheduleRuleInput,
  type UpdateScheduleRuleInput,
  type NativePermissionStatusResult,
  type NativeScheduleExactAlarmStatus,
  type CreateWorkItemInput,
  type UpdateWorkItemInput,
  type WorkItem,
  type WorkItemFilter,
  type WorkItemSessionRef,
  type WorkItemSummary,
} from "./generated/looi-ui-shared.js";
import { buildWorkItemAdvancePrompt } from "./ui/work-item-view-model";
type TraceContext = { traceId: string; parentSpanId?: string; traceName: string; sessionId?: string };

export type TasksSubView = "checklist" | "sessions" | "files";

export type TraceExportUiFeedback = {
  readonly kind: "success" | "warning" | "error";
  readonly title: string;
  readonly detail?: string;
};

function formatTraceBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export type AppSpace =
  | "face"
  | "decisions"
  | "models"
  | "voice"
  | "home"
  | "body"
  | "tasks"
  | "schedules"
  | "settings"
  | "plugins";

export type ScheduleSubView = "rules" | "quiet";

export type HostSystemPermissionKind = "calendar" | "notification" | "camera";
export type HostSystemPermissionState =
  | "granted"
  | "write_only"
  | "read_only"
  | "denied"
  | "undetermined"
  | "unavailable";

export interface HostSystemPermissionsSnapshot {
  readonly calendar: HostSystemPermissionState;
  readonly notification: HostSystemPermissionState;
  readonly camera: HostSystemPermissionState;
}
export type ScheduleRuleFilter = "all" | "user" | "agent_inferred";
export type PendingInteractionSource = "foreground" | "schedule";

export interface PendingInteractionItem {
  id: string;
  taskId: string;
  kind: "approval" | "question";
  details: Record<string, unknown>;
  expiresAt: string;
  source: PendingInteractionSource;
  ruleId?: string;
  ruleTitle?: string;
  runId?: string;
  arrivedAt: number;
}

export type HomeSubView = "devices" | "services" | "video_login";

export type AppearancePreference = "system" | "light" | "dark";
export type TaskApprovalMode = "ask" | "local_auto" | "yolo";

const WAKE_GUIDE_DISMISSED_KEY = "wake-guide-dismissed";
const LANGUAGE_PREFERENCE_KEY = "language-preference";
const APPEARANCE_PREFERENCE_KEY = "appearance-preference";
const TASK_APPROVAL_MODE_KEY = "task-approval-mode";
const INITIAL_LOCAL_TTS_SNAPSHOT: LocalTtsSnapshot = {
  ready: false,
  supported: false,
  storageDir: "",
  phase: "idle",
  speakingText: "",
  preferences: {
    readRepliesAloud: false,
    autoLanguage: true,
    language: "zh",
    voiceId: "zh-f1",
    customZhSid: null,
    speed: 1.0,
  },
  packs: LOCAL_TTS_PACKS.map((spec) => ({
    id: spec.id,
    family: spec.family,
    installed: false,
    complete: false,
    missingFiles: [],
    bytesOnDisk: 0,
  })),
  download: {
    active: false,
    packId: "",
    stage: "",
    downloadedBytes: 0,
    totalBytes: 0,
    errorCode: "",
    errorReason: "",
  },
  model: {
    loaded: false,
    packId: "",
    family: "",
    sampleRate: 0,
    numSpeakers: 0,
    speaking: false,
  },
  lastFirstChunkMs: null,
  lastSynthMs: null,
  lastRtf: null,
  error: null,
};
const DEFAULT_CASCADED_CONFIG_SNAPSHOT: CascadedVoiceConfigurationSnapshot = {
  asrMode: "local",
  localAsrModel: "sensevoice",
  cloudAsrBaseUrl: "",
  hasCloudAsrApiKey: false,
  cloudAsrModel: "",
  llmOverride: null,
  ttsSource: "auto",
  ttsVoiceId: "",
  ttsCustomBaseUrl: "",
  hasTtsCustomApiKey: false,
  ttsCustomModel: "",
  pausePreset: "balanced",
  streamingSubtitleEnabled: false,
};
const DEFAULT_CASCADED_STAGE: CascadedStageState = {
  activity: "idle",
  ducking: false,
  interrupted: false,
};

/** Orders pending interactions with foreground prompts ahead of scheduled tasks (FIFO within a source). */
export function orderPendingInteractions(
  items: readonly PendingInteractionItem[],
): PendingInteractionItem[] {
  return [...items].sort((a, b) => {
    const sourceRankA = a.source === "foreground" ? 0 : 1;
    const sourceRankB = b.source === "foreground" ? 0 : 1;
    if (sourceRankA !== sourceRankB) return sourceRankA - sourceRankB;
    if (a.arrivedAt !== b.arrivedAt) return a.arrivedAt - b.arrivedAt;
    if (a.taskId !== b.taskId) return a.taskId.localeCompare(b.taskId);
    return a.id.localeCompare(b.id);
  });
}

/** Inserts or updates a pending interaction keyed by (taskId, id) without overwriting other tasks. */
export function enqueuePendingInteraction(
  items: readonly PendingInteractionItem[],
  incoming: Omit<PendingInteractionItem, "arrivedAt"> & { arrivedAt?: number },
): PendingInteractionItem[] {
  const existing = items.find(
    (item) => item.taskId === incoming.taskId && item.id === incoming.id,
  );
  const arrivedAt = existing?.arrivedAt ?? incoming.arrivedAt ?? Date.now();
  const next = items.filter(
    (item) => !(item.taskId === incoming.taskId && item.id === incoming.id),
  );
  next.push({ ...incoming, arrivedAt });
  return orderPendingInteractions(next);
}

/** Removes only the matching (taskId, interactionId) entry from the pending queue. */
export function clearInteractionByKeyInQueue(
  items: readonly PendingInteractionItem[],
  taskId: string,
  interactionId: string,
): PendingInteractionItem[] {
  const next = items.filter(
    (item) => !(item.taskId === taskId && item.id === interactionId),
  );
  return next.length === items.length ? [...items] : next;
}

/** Removes only entries belonging to the finished or cancelled taskId. */
export function clearInteractionsForTaskInQueue(
  items: readonly PendingInteractionItem[],
  taskId: string,
): PendingInteractionItem[] {
  const next = items.filter((item) => item.taskId !== taskId);
  return next.length === items.length ? [...items] : next;
}

/** Removes only entries matching a given source lane ("foreground" or "schedule"). */
export function clearInteractionsBySourceInQueue(
  items: readonly PendingInteractionItem[],
  source: PendingInteractionSource,
): PendingInteractionItem[] {
  const next = items.filter((item) => item.source !== source);
  return next.length === items.length ? [...items] : next;
}

function oauthErrorDetail(error: unknown, text: string): string {
  const failure = error as { stage?: string; code?: string | number } | null;
  return failure?.stage && failure.code !== undefined
    ? `[${failure.stage} · ${failure.code}] ${text}`
    : text;
}

/** One owner for the surface. Credentials stay in the native vault/runtime. */
export function createAppStore() {
  const languagePreference = signal<LanguagePreference>("system");
  const effectiveLocale = computed(() => resolveLocale(languagePreference(), locale()));
  bindLocale(effectiveLocale);
  const ready = signal(false),
    bootState = signal<"starting" | "ready" | "failed">("starting"),
    bootError = signal(""),
    textTaskRunning = signal(false),
    activeVoiceTaskCount = signal(0),
    busy = computed(() => textTaskRunning() || activeVoiceTaskCount() > 0),
    status = signal("@looi:runtimeStandingBy"),
    message = signal(""),
    messageTone = signal<"reply" | "error">("reply"),
    lastSentPrompt = signal(""),
    wakeGuideDismissed = signal(true);
  const foregroundBusy = computed(() => textTaskRunning());
  const TOAST_DURATION_MS = 3200;
  const toastCtrl = createToastController(() =>
    activeSpace() === "face" ? "face" : "management",
  );
  const intelligentUi = createIntelligentUiController({
    onNotice: (text) => notify(text, "face"),
    captureUserAction: () => action(),
  });
  const clearToast = (force = false) => {
    if (force) {
      toastCtrl.dismiss();
      return;
    }
    toastCtrl.dismiss("face");
    toastCtrl.dismiss("management");
  };
  const notify = (text: string, scopeOrOptions?: ToastScope | NotifyOptions) => {
    if (!alive) return;
    const translated = translateMessage(text);
    if (!translated) {
      toastCtrl.dismiss();
      return;
    }
    toastCtrl.notify(translated, scopeOrOptions);
  };
  const notifyWithTone = (
    tone: ToastTone,
    text: string,
    scopeOrOptions?: SemanticNotifyOptions,
  ) =>
    notify(
      text,
      typeof scopeOrOptions === "string"
        ? { scope: scopeOrOptions, tone }
        : { ...scopeOrOptions, tone },
    );
  const notifyError = (text: string, scopeOrOptions?: SemanticNotifyOptions) =>
    notifyWithTone("error", text, scopeOrOptions);
  const notifyWarning = (text: string, scopeOrOptions?: SemanticNotifyOptions) =>
    notifyWithTone("warning", text, scopeOrOptions);
  const notifySuccess = (text: string, scopeOrOptions?: SemanticNotifyOptions) =>
    notifyWithTone("success", text, scopeOrOptions);
  const requestedModelBrandId = signal<string | null>(null);
  const requestedModelsSubTab = signal<"tiers" | "providers" | null>(null);
  const pluginInspectStack = signal<string[]>([]);
  const taskDetailLoading = signal(false);
  const taskHistoryLoading = signal(false);
  const taskHistoryError = signal("");
  const scheduleLoading = signal(false);
  const videoLoginReturnSubView = signal<HomeSubView>("services");
  type SpaceReturnTarget = {
    space: AppSpace;
    tasksSubView?: TasksSubView;
    scheduleSubView?: ScheduleSubView;
    inspectedPluginId?: string | null;
  };
  const returnStack: SpaceReturnTarget[] = [];
  const pushReturnTarget = () => {
    const current = activeSpace();
    if (current === "face") return;
    returnStack.push({
      space: current,
      tasksSubView: current === "tasks" ? tasksSubView() : undefined,
      scheduleSubView: current === "schedules" ? scheduleSubView() : undefined,
      inspectedPluginId: current === "plugins" ? inspectedPluginId() : undefined,
    });
    if (returnStack.length > 8) returnStack.shift();
  };
  const mediaPlayback = signal<import("./runtime/plugins/contracts").MediaPlaybackPresence | null>(null);
  const mediaPlaying = computed(() => {
    const status = mediaPlayback()?.status;
    return status === "playing" || status === "buffering";
  });
  const voiceState = signal<VoiceState>({
    phase: "idle",
    muted: false,
    wakeEnabled: true,
    wakeAutoTurnEnabled: true,
    wakeAckMode: "voice",
    transcript: "",
    error: "",
  });
  const voiceConversationId = signal("");
  const voiceConversationMessages = signal<readonly VoiceConversationMessage[]>([]);
  const syncVoiceConversation = (snapshot?: VoiceConversationSnapshot) => {
    voiceConversationId.set(snapshot?.conversationId ?? "");
    voiceConversationMessages.set(
      snapshot?.messages
        ? snapshot.messages.map((message) => ({
            role: message.role,
            content: message.content,
          }))
        : [],
    );
  };
  const voiceAudioLevel = signal(0);
  const voiceConfigured = signal(false);
  const voiceConfiguredProviders = signal<Record<string, boolean>>({});
  const voiceKeyHint = signal("");
  const voiceProviderId = signal("doubao");
  const voiceId = signal("");
  const providerVerification = signal<Record<string, ConnectionVerificationState>>({});
  const voiceVerification = signal<Record<string, ConnectionVerificationState>>({});
  const setProviderVerification = (
    providerId: string,
    next: ConnectionVerificationState | undefined,
  ) => {
    providerVerification.update((prev) => {
      const updated = { ...prev };
      if (next) updated[providerId] = next;
      else delete updated[providerId];
      return updated;
    });
  };
  const setVoiceVerification = (
    providerId: string,
    next: ConnectionVerificationState | undefined,
  ) => {
    voiceVerification.update((prev) => {
      const updated = { ...prev };
      if (next) updated[providerId] = next;
      else delete updated[providerId];
      return updated;
    });
  };
  const scrubStoreSecret = (message: string, secret?: string): string => {
    let scrubbed = message;
    if (secret) scrubbed = redactSecret(scrubbed, secret);
    return scrubbed.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]");
  };
  const cascadedConfig = signal<CascadedVoiceConfigurationSnapshot>(DEFAULT_CASCADED_CONFIG_SNAPSHOT);
  const cascadedModels = signal<CascadedModelsSnapshot | null>(null);
  const cascadedStage = signal<CascadedStageState>(DEFAULT_CASCADED_STAGE);
  let voice: VoiceRuntime | undefined;
  let unsubscribeCascadedModels: (() => void) | undefined;
  let unsubscribeCascadedStage: (() => void) | undefined;
  let unsubscribeLlmCatalog: (() => void) | undefined;
  const turnModelOverride = signal<TierModelBinding | null>(null);
  const requestedPluginCategory = signal<PluginCategory | "all" | null>(null);
  const applyVoiceConfigSnapshot = (snapshot: VoiceConfigurationSnapshot) => {
    if (typeof snapshot.providerId === "string") {
      voiceProviderId.set(snapshot.providerId);
    }
    if ("hasKey" in snapshot) {
      voiceConfigured.set(Boolean(snapshot.hasKey));
    }
    if (snapshot.configuredProviders) {
      voiceConfiguredProviders.set(snapshot.configuredProviders);
    }
    if ("keyHint" in snapshot) {
      voiceKeyHint.set(snapshot.keyHint ?? "");
    }
    if (typeof snapshot.voiceId === "string") {
      voiceId.set(snapshot.voiceId);
    }
    if (voice) cascadedConfig.set(voice.cascadedConfigSnapshot());
  };
  const syncVoiceConfig = (
    cfg:
      | VoiceConfigurationSnapshot
      | Promise<VoiceConfigurationSnapshot>
      | undefined
      | null,
  ): Promise<void> | void => {
    if (!cfg || typeof cfg !== "object") return;
    if (
      "then" in cfg &&
      typeof (cfg as PromiseLike<VoiceConfigurationSnapshot>).then === "function"
    ) {
      return Promise.resolve(cfg).then((resolved) => {
        if (alive && resolved && typeof resolved === "object") {
          applyVoiceConfigSnapshot(resolved);
        }
      });
    }
    applyVoiceConfigSnapshot(cfg as VoiceConfigurationSnapshot);
  };
  const applyCascadedOrVoiceSnapshot = (
    resolved: VoiceConfigurationSnapshot | CascadedVoiceConfigurationSnapshot | undefined | null,
  ) => {
    if (!resolved || typeof resolved !== "object") return;
    if ("asrMode" in resolved) {
      cascadedConfig.set(resolved as CascadedVoiceConfigurationSnapshot);
      return;
    }
    applyVoiceConfigSnapshot(resolved as VoiceConfigurationSnapshot);
  };
  const voiceTaskCoordinator: VoiceTaskCoordinator | undefined = undefined;
  const localTtsState = signal<LocalTtsSnapshot>(INITIAL_LOCAL_TTS_SNAPSHOT);
  const localTtsBusy = signal(false);
  let localTtsNextCallId = 0;
  const localTtsActiveCallIds = new Set<number>();
  let localTts: any;
  const isLocalTtsActive = () =>
    localTtsBusy() ||
    localTtsState().phase === "loading" ||
    localTtsState().phase === "speaking";
  const stopLocalTtsInternal = () => {
    localTtsActiveCallIds.clear();
    localTtsBusy.set(false);
    localTts?.stop();
  };
  const activeSpace = signal<AppSpace>("face");
  const plugins = signal<PluginSnapshot[]>([]);
  const pluginsCheckingUpdates = signal(false);
  const pluginsUpdatingAll = signal(false);
  const appUpdate = signal<AppUpdateSnapshot>({
    current: {
      version: "0.2.0",
      build: 1,
      hostPluginApiVersion: HOST_PLUGIN_API_VERSION,
    },
    status: "idle",
  });
  let unsubscribeAppUpdate: (() => void) | undefined;
  let startupUpdateTimer: ReturnType<typeof setTimeout> | undefined;
  const availablePluginUpdateCount = computed(
    () =>
      plugins().filter(
        (item) =>
          item.installed !== false &&
          !item.manifest?.builtinCore &&
          item.update?.status === "update_available",
      ).length,
  );
  const hostUpgradeRequiredPluginCount = computed(
    () =>
      plugins().filter(
        (item) =>
          item.installed !== false &&
          !item.manifest?.builtinCore &&
          (item.update?.status === "host_upgrade_required" ||
            Boolean(item.update?.hostUpgradeTargetVersion)),
      ).length,
  );
  const hasAppUpdateNotice = computed(() => {
    const s = appUpdate().status;
    return (
      s === "available" ||
      s === "downloading" ||
      s === "downloaded" ||
      s === "permission_required" ||
      s === "installing"
    );
  });
  const permissionPrompts = signal<PendingPluginPermission[]>([]);
  const activeStage = signal<{
    pluginId: string;
    revision?: number;
    presentation: PluginStagePresentation;
  } | null>(null);
  const resumableStage = signal<ResumableStageView | null>(null);
  let stageBackInterceptor: (() => boolean) | null = null;
  let lastStageBackExitArmMs = 0;
  const inspectedPluginId = signal<string | null>(null);
  const pluginBusyById = signal<Record<string, boolean>>({});
  const pluginUiErrorById = signal<Record<string, string>>({});
  const setPluginBusy = (id: string, busyVal: boolean) => {
    const next = { ...pluginBusyById() };
    if (busyVal) next[id] = true;
    else delete next[id];
    pluginBusyById.set(next);
  };
  const setPluginUiError = (id: string, message: string) => {
    const next = { ...pluginUiErrorById() };
    if (message) next[id] = message;
    else delete next[id];
    pluginUiErrorById.set(next);
  };
  const pluginContexts = new Map<string, PluginViewContext<any, any>>();
  let unsubscribePlugins: (() => void) | undefined;
  let stopDevelopmentPoll = () => {};
  let previousCatalogError = "";
  const SPACE_AUTO_REFRESH_COOLDOWN_MS = 3_000;
  const lastSpaceAutoRefreshAt: Partial<Record<AppSpace, number>> = {};
  let spaceRefreshEpoch = 0;
  const canAutoRefreshSpace = (space: AppSpace): boolean => {
    const last = lastSpaceAutoRefreshAt[space];
    return last === undefined || Date.now() - last >= SPACE_AUTO_REFRESH_COOLDOWN_MS;
  };
  const markSpaceRefreshed = (space: AppSpace): void => {
    lastSpaceAutoRefreshAt[space] = Date.now();
  };
  const refreshPluginCatalog = async (manual = false) => {
    const opened = runtime;
    if (!opened) return;
    if (manual) {
      markSpaceRefreshed("plugins");
      pluginsCheckingUpdates.set(true);
    }
    try {
      await opened.plugins.refreshCatalog({ manual });
      previousCatalogError = "";
    } catch (error) {
      if (alive && runtime === opened && (activeSpace() === "plugins" || opened.plugins.watchesDevelopmentPackages) && previousCatalogError !== String(error)) {
        previousCatalogError = String(error);
        const failure = error as { stage?: string; code?: string | number };
        notify(`[${failure?.stage ?? "plugin.catalog"} ${failure?.code ?? ""}] ${error instanceof Error ? error.message : String(error)}`);
      }
    } finally {
      if (alive && runtime === opened) plugins.set(opened.plugins.snapshots());
      if (alive && manual) pluginsCheckingUpdates.set(false);
    }
  };
  const pluginBusyCountById = new Map<string, number>();
  const pluginAction = async <TResult = unknown>(
    id: string,
    run: (host: NativeRuntime) => Promise<TResult>,
    options?: { readonly allowConcurrent?: boolean },
  ): Promise<TResult | undefined> => {
    if (!runtime) return undefined;
    if (!options?.allowConcurrent && pluginBusyById()[id] === true) return undefined;
    const nextCount = (pluginBusyCountById.get(id) ?? 0) + 1;
    pluginBusyCountById.set(id, nextCount);
    setPluginBusy(id, true);
    setPluginUiError(id, "");
    try {
      return await run(runtime);
    } catch (error) {
      if (alive) {
        const stage =
          error && typeof error === "object" && typeof (error as { stage?: unknown }).stage === "string"
            ? (error as { stage: string }).stage
            : undefined;
        const code =
          error &&
          typeof error === "object" &&
          (typeof (error as { code?: unknown }).code === "string" ||
            typeof (error as { code?: unknown }).code === "number")
            ? (error as { code: string | number }).code
            : undefined;
        const msg = error instanceof Error ? error.message : String(error);
        const formatted = stage
          ? `[stage=${stage}${code !== undefined ? ` code=${code}` : ""}] ${msg}`
          : msg;
        setPluginUiError(id, formatted);
        if (stage) permissionPrompts.update(items => items.map(item =>
          item.pluginId === id && item.operations.includes(stage) ? { ...item, dismissed: false } : item));
      }
      return undefined;
    } finally {
      const remaining = Math.max(0, (pluginBusyCountById.get(id) ?? 1) - 1);
      if (remaining === 0) pluginBusyCountById.delete(id);
      else pluginBusyCountById.set(id, remaining);
      if (alive) {
        if (runtime) {
          plugins.set(runtime.plugins.snapshots());
        }
        setPluginBusy(id, remaining > 0);
      }
    }
  };
  const appearancePreference = signal<AppearancePreference>("system");
  const taskApprovalMode = signal<TaskApprovalMode>("ask");
  let languagePreferenceTouched = false;
  let appearancePreferenceTouched = false;
  let taskApprovalModeTouched = false;
  let wakePreferenceTouched = false;
  let wakeAutoTurnTouched = false;
  let wakeAckModeTouched = false;
  let wakeGuideTouched = false;
  const decisionSettings = signal<ReturnType<NativeRuntime["decision"]["snapshot"]> | null>(null);
  const llmSnapshot = signal<LlmCatalogSnapshot>(INITIAL_LLM_SNAPSHOT);
  const localizedLlm = computed(() => {
    effectiveLocale();
    return localizeLlmSnapshot(llmSnapshot());
  });
  const modelRefreshCounts = signal<Record<string, number>>({});
  const oauthFlow = signal<{
    running: boolean;
    providerId: string;
    kind: "idle" | "device_code" | "auth_url" | "awaiting_callback" | "progress";
    userCode: string;
    url: string;
    callbackPlaceholder?: string;
    instructions: string;
    error: string;
  }>({
    running: false,
    providerId: "",
    kind: "idle",
    userCode: "",
    url: "",
    instructions: "",
    error: "",
  });
  let oauthAttempt = 0;

  const homeConfiguration = signal<HomeConfiguration>({
    mode: "disabled",
    haUrl: "",
    region: "cn",
    hasToken: false,
    hasMiotAccount: false,
    enabledSources: {
      direct_miot: false,
      external_ha: false,
      simulation: false,
    },
  });
  const homeConnection = signal<HomeConnection | undefined>(undefined);
  const homeDevices = signal<Record<string, unknown>>({});
  const dashboardToHomeDevices = (dashboard: HomeDashboardModel): Record<string, unknown> => ({
    devices: dashboard.allAppliances.map((appliance) => ({
      entity_id: appliance.capabilities.power?.entityId ?? appliance.entityIds[0] ?? appliance.id,
      friendly_name: appliance.displayName ?? appliance.name,
      snapshot: {
        state: appliance.capabilities.power
          ? (appliance.capabilities.power.isOn ? "on" : "off")
          : appliance.statusBadge,
      },
    })),
  });
  const homeDashboard = signal<HomeDashboardModel>({
    homeName: "我的家",
    totalAppliances: 0,
    activeAppliances: 0,
    rooms: [],
    allAppliances: [],
  });
  const homePowerState = new HomePowerState(homeDashboard(), (dashboard) => {
    if (alive) homeDashboard.set(dashboard);
  });
  const homeSubView = signal<HomeSubView>("devices");
  const xiaomiVideoAuth = signal<XiaomiVideoAuthState>({ authorized: false, account: "", cameraCount: 0 });
  const xiaomiVideoLogin = signal<XiaomiVideoLoginState>({
    step: "credentials", attempt: 0, account: "", region: "cn", error: null, busy: false, canResume: false,
    captchaImage: "", destination: "", smsCountdown: 0,
  });
  const videoAccount = {
    start: (region: string) => remoteBridge?.video.start(region),
    credentials: (params: { account: string; password?: string; region?: string }) =>
      remoteBridge?.video.credentials(params) ?? Promise.resolve(),
    refreshCaptcha: () => remoteBridge?.video.refreshCaptcha() ?? Promise.resolve(),
    answer: (code: string) => remoteBridge?.video.answer(code) ?? Promise.resolve(),
    resend: () => remoteBridge?.video.resend() ?? Promise.resolve(),
    resume: () => remoteBridge?.video.resume() ?? Promise.resolve(),
    cancel: () => remoteBridge?.video.cancel(),
    disconnect: () => remoteBridge?.video.disconnect() ?? Promise.resolve(),
  };
  cleanup(() => videoAccount.cancel());
  const homeSelectedRoom = signal<string>("all");
  const homeOverviewCollapsed = signal(false);
  const homeLayoutEditing = signal<string | null>(null);
  const homeInspectedApplianceId = signal<string | null>(null);
  const homeCamera = signal<{
    phase: "idle" | "loading" | "prepared" | "playing" | "error";
    sessionId: string | null;
    seconds: number;
    buffering: boolean;
    width?: number;
    height?: number;
    error?: string;
    requestedAt?: number;
    preparedAt?: number;
    progressAt?: number;
    audio?: "off" | "waiting" | "playing";
    audioError?: string;
    firstTimestampMs?: number;
    frames?: number;
  }>({ phase: "idle", sessionId: null, seconds: 0, buffering: false });
  const cameraRetry = signal(0);
  const homeCameraPtzBusy = signal<"left" | "right" | "up" | "down" | null>(null);
  let cameraKey = "";
  let cameraAttempt = 0;
  function stopHomeCamera() {
    ++cameraAttempt;
    homeCamera.set({ phase: "idle", sessionId: null, seconds: 0, buffering: false });
    void runtime?.home.stopCamera().catch(() => {});
  }
  cleanup(stopHomeCamera);
  const homeLoggingIn = signal(false);
  const homeLoading = signal(true);
  const homeRefreshing = signal(false);
  let homePendingLoads = 0;
  const withHomeLoading = async <T,>(load: () => Promise<T>): Promise<T> => {
    homePendingLoads += 1;
    homeLoading.set(true);
    try {
      return await load();
    } finally {
      homePendingLoads -= 1;
      if (alive) homeLoading.set(homePendingLoads > 0);
    }
  };
  let homeSyncInFlight: Promise<boolean> | undefined;
  const syncHomeDashboard = async (
    afterCurrent = false,
    options?: { silent?: boolean },
  ): Promise<boolean> => {
    if (homeSyncInFlight) {
      const synced = await homeSyncInFlight;
      return afterCurrent ? syncHomeDashboard(true, options) : synced;
    }
    if (!alive || !runtime) return false;
    const run = async (): Promise<boolean> => {
      homeConfiguration.set(runtime!.home.configuration());
      homeConnection.set(runtime!.home.connection());
      if (!homeConnection()?.connectionId) {
        homePowerState.replaceDashboard(
          runtime!.home.cachedDashboard(effectiveLocale()) ?? {
            homeName: "", totalAppliances: 0, activeAppliances: 0, rooms: [], allAppliances: [],
          },
          null,
        );
      }
      try {
        const nextDashboard = await runtime!.home.dashboard(effectiveLocale());
        if (!alive) return false;
        const nextConn = runtime!.home.connection();
        homeConnection.set(nextConn);
        homePowerState.replaceDashboard(nextDashboard, nextConn?.connectionId ?? null);
        homeDevices.set(
          nextConn?.connectionId && nextConn.healthy
            ? dashboardToHomeDevices(nextDashboard)
            : {},
        );
        const currentRoom = homeSelectedRoom();
        if (
          currentRoom !== "all" &&
          nextDashboard.rooms.length > 0 &&
          !nextDashboard.rooms.some((r: HomeRoomSection) => r.name === currentRoom)
        ) {
          homeSelectedRoom.set("all");
        }
        const inspected = homeInspectedApplianceId();
        if (
          inspected &&
          !nextDashboard.allAppliances.some((a: HomeAppliance) => a.id === inspected)
        ) {
          homeInspectedApplianceId.set(null);
        }
        return true;
      } catch {
        return false;
      }
    };
    homeSyncInFlight = options?.silent ? run() : withHomeLoading(run);
    try {
      return await homeSyncInFlight;
    } finally {
      homeSyncInFlight = undefined;
    }
  };
  effect(() => {
    const appliance = homeDashboard().allAppliances.find(
      (item) => item.id === homeInspectedApplianceId(),
    );
    const visible =
      ready() &&
      lifecycle() === "active" &&
      activeSpace() === "home" &&
      homeSubView() === "devices" &&
      appliance?.icon === "camera";
    const kind = appliance?.capabilities.visionStream?.playbackKind;
    const off = appliance?.capabilities.visionStream?.cameraOn === false;
    const videoAuthorized = xiaomiVideoAuth().authorized;
    const restoringVideoAuth = xiaomiVideoLogin().busy && !videoAuthorized;
    const key = visible
      ? JSON.stringify([
          appliance.id,
          kind,
          off,
          homeConnection()?.connectionId,
          videoAuthorized,
          restoringVideoAuth,
          cameraRetry(),
        ])
      : "";
    // The dashboard object is replaced by polling; its playback identity isn't.
    if (key === cameraKey) return;
    cameraKey = key;
    stopHomeCamera();
    if (!visible || !runtime) return;
    if (appliance.source !== "direct_miot" || off) {
      homeCamera.set({
        phase: "error",
        sessionId: null,
        seconds: 0,
        buffering: false,
        error: off ? "miot_camera_off" : "miot_camera_unsupported",
      });
      return;
    }
    if (restoringVideoAuth) {
      homeCamera.set({
        phase: "loading",
        sessionId: null,
        seconds: 0,
        buffering: true,
        requestedAt: Date.now(),
      });
      return;
    }
    const attempt = cameraAttempt;
    homeCamera.set({
      phase: "loading",
      sessionId: null,
      seconds: 0,
      buffering: true,
      requestedAt: Date.now(),
    });
    void runtime.home.startCamera(appliance.deviceId).then(
      (playback) => {
        if (!alive || attempt !== cameraAttempt) return;
        homeCamera.update((state) => ({ ...state, sessionId: playback.sessionId }));
      },
      (error: unknown) => {
        if (!alive || attempt !== cameraAttempt) return;
        const rawMessage = error instanceof Error ? error.message : String(error ?? "");
        const matchedCode =
          /(miot_camera_(?:unsupported|off|busy|auth|network|action|unavailable)|camera_[a-z0-9_]+)/.exec(
            rawMessage,
          )?.[1];
        homeCamera.set({
          phase: "error",
          sessionId: null,
          seconds: 0,
          buffering: false,
          error: matchedCode ?? "miot_camera_network",
        });
      },
    );
  });
  const canAutoStandby = () =>
    !mediaPlaying() &&
    ready() &&
    lifecycle() === "active" &&
    (activeSpace() === "face" || activeSpace() === "voice") &&
    !homeLoggingIn() &&
    !oauthFlow().running &&
    !isLocalTtsActive();
  let homeLogin: MiotLoginFlow | undefined;
  const bodyConfiguration = signal<BodyConfiguration>({
    mode: "real_ble",
    savedDeviceId: "",
    savedDeviceName: "LOOI 桌面底座",
    autoConnect: true,
  });
  const bodyStatus = signal<BodyStatusSnapshot>({
    mode: "real_ble",
    simulation: false,
    permission: "undetermined",
    supervisorState: "disconnected",
    connected: false,
    isDocked: false,
    lightOn: false,
    lightBrightness: 0,
    powerStatus: null,
    powerReading: false,
    motion: { speed: 0, turn: 0 },
    headPose: "center",
    headDegrees: 55,
    deviceId: null,
    deviceName: "LOOI 桌面底座",
    autoConnect: true,
    scanning: false,
    scanCompleted: false,
    connecting: false,
    candidates: [],
    lastVerifiedAt: null,
    error: null,
  });
  const bodyActiveCommand = signal<BodyControlAction | null>(null);
  let bodyDriveOperation = 0;
  let bodyConnectionOperation = 0;
  const tasksSubView = signal<TasksSubView>("checklist");
  const workItems = signal<WorkItemSummary[]>([]);
  const selectedWorkItemId = signal<string | undefined>(undefined);
  const selectedWorkItem = signal<WorkItem | undefined>(undefined);
  const workItemFilter = signal<WorkItemFilter>("all");
  const workItemBusy = signal(false);
  const workItemCreateNonce = signal(0);
  const refreshWorkItemsState = (preferredId?: string) => {
    if (!alive || !runtime) return;
    try {
      const items = runtime.workItems.list();
      workItems.set(items);
      const currentSelected = selectedWorkItemId();
      const targetId =
        preferredId && items.some((item) => item.id === preferredId)
          ? preferredId
          : currentSelected && items.some((item) => item.id === currentSelected)
            ? currentSelected
            : windowSize().width >= 600
              ? items[0]?.id
              : undefined;
      selectedWorkItemId.set(targetId);
      selectedWorkItem.set(targetId ? runtime.workItems.get(targetId) : undefined);
    } catch (error) {
      fail(error);
    }
  };
  const tasks = signal<NativeTaskPage>({ total: 0, offset: 0, items: [] });
  const taskSearchQuery = signal("");
  const taskStatusFilter = signal<
    "all" | "active" | "succeeded" | "failed" | "cancelled" | "needs_selection" | "unknown"
  >("all");
  const task = signal<NativeTask | undefined>(undefined);
  const activeTasks = signal<NativeActiveTaskSummary[]>([]);
  let liveShellBuffer: Record<string, LiveShellOutputBuffer> = {};
  const shellOutputs = signal<Record<string, LiveShellOutputBuffer>>({});
  let shellFlushTimer: ReturnType<typeof setTimeout> | undefined;
  let taskActivityCoalesceTimer: ReturnType<typeof setTimeout> | undefined;
  let taskActivityPendingHistoryChanged = false;
  let taskSearchDebounceTimer: ReturnType<typeof setTimeout> | undefined;
  let taskHistoryRequestSeq = 0;
  const TASK_SEARCH_DEBOUNCE_MS = 280;
  const cancelTaskSearchDebounce = () => {
    if (taskSearchDebounceTimer) {
      clearTimeout(taskSearchDebounceTimer);
      taskSearchDebounceTimer = undefined;
    }
  };
  const classifyTaskHistoryError = (error: unknown): string => {
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code ?? "")
        : "";
    const name =
      error && typeof error === "object" && "name" in error
        ? String((error as { name?: unknown }).name ?? "")
        : "";
    const message =
      error instanceof Error
        ? error.message
        : typeof error === "string"
          ? error
          : "";
    if (
      code === "ETIMEDOUT" ||
      code === "ERR_RPC_TIMEOUT" ||
      name === "TimeoutError" ||
      /\b(?:timed?\s*out|timeout)\b/i.test(message)
    ) {
      return "@looi:taskHistoryLoadTimeout";
    }
    return "@looi:taskHistoryLoadFailed";
  };
  const applyTaskPage = (page: NativeTaskPage, offset: number) => {
    if (!runtime) return;
    const currentId = task()?.id;
    const preferredId =
      currentId && (offset === tasks().offset || page.items.some((item) => item.id === currentId))
        ? currentId
        : windowSize().width >= 600
          ? page.items[0]?.id
          : undefined;
    const selectedTask = preferredId ? runtime.agent.history.details(preferredId) : undefined;
    tasks.set(page);
    task.set(selectedTask);
  };
  const flushShellOutputsNow = () => {
    if (shellFlushTimer) {
      clearTimeout(shellFlushTimer);
      shellFlushTimer = undefined;
    }
    if (!alive) return;
    if (shellOutputs() !== liveShellBuffer) {
      shellOutputs.set(liveShellBuffer);
    }
  };
  let pendingInspectTaskId: string | undefined;
  const runTaskActivityRefresh = (historyChanged: boolean) => {
    if (!alive || !runtime) return;
    try {
      if (historyChanged || activeTasks().length > 0) {
        const nextActive = runtime.agent.activeTasks();
        if (!areActiveTasksEqual(activeTasks(), nextActive)) {
          activeTasks.set(nextActive);
        }
      }
      if (activeSpace() !== "tasks") return;
      const skipPageRefresh =
        typeof runtime.agent.history.fetchPage === "function" && taskHistoryLoading();
      const page =
        historyChanged && !skipPageRefresh
          ? runtime.agent.history.page(tasks().offset, 10, {
              query: taskSearchQuery().trim(),
              status: taskStatusFilter(),
            })
          : undefined;
      const id = pendingInspectTaskId ?? task()?.id ?? (windowSize().width >= 600 ? page?.items[0]?.id : undefined);
      if (id) {
        const resolved = runtime.agent.history.details(id);
        if (resolved) {
          if (pendingInspectTaskId === id) {
            pendingInspectTaskId = undefined;
            taskDetailLoading.set(false);
          }
          task.set(resolved);
        } else if (pendingInspectTaskId === id && !historyChanged) {
          pendingInspectTaskId = undefined;
          taskDetailLoading.set(false);
        }
      }
      if (page) tasks.set(page);
    } catch (error) {
      fail(error);
    }
  };
  const refreshTaskActivity = (historyChanged: boolean) => {
    if (!alive || !runtime) return;
    if (activeSpace() === "tasks" || activeTasks().length === 0) {
      if (taskActivityCoalesceTimer) {
        clearTimeout(taskActivityCoalesceTimer);
        taskActivityCoalesceTimer = undefined;
        historyChanged = historyChanged || taskActivityPendingHistoryChanged;
        taskActivityPendingHistoryChanged = false;
      }
      runTaskActivityRefresh(historyChanged);
      return;
    }
    taskActivityPendingHistoryChanged =
      taskActivityPendingHistoryChanged || historyChanged;
    if (taskActivityCoalesceTimer) return;
    taskActivityCoalesceTimer = setTimeout(() => {
      taskActivityCoalesceTimer = undefined;
      const pending = taskActivityPendingHistoryChanged;
      taskActivityPendingHistoryChanged = false;
      runTaskActivityRefresh(pending);
    }, 100);
  };
  const receiveShellOutput = (event: NativeShellOutput) => {
    if (!alive) return;
    liveShellBuffer = appendTaskShellOutput(liveShellBuffer, event);
    if (activeSpace() !== "tasks") return;
    if (!shellFlushTimer) {
      shellFlushTimer = setTimeout(flushShellOutputsNow, 80);
    }
  };
  const pendingInteractions = signal<PendingInteractionItem[]>([]);
  const interaction = computed(() => pendingInteractions()[0]);
  const enqueueInteraction = (
    incoming: Omit<PendingInteractionItem, "arrivedAt"> & { arrivedAt?: number },
  ) => {
    intelligentUi.close("interaction_preempt");
    pendingInteractions.update((items) => enqueuePendingInteraction(items, incoming));
  };
  const clearInteractionByKey = (taskId: string, interactionId: string) => {
    pendingInteractions.update((items) =>
      clearInteractionByKeyInQueue(items, taskId, interactionId),
    );
  };
  const clearInteractionsForTask = (taskId: string | undefined) => {
    if (!taskId) return;
    pendingInteractions.update((items) =>
      clearInteractionsForTaskInQueue(items, taskId),
    );
  };
  const clearInteractionsBySource = (source: PendingInteractionSource) => {
    pendingInteractions.update((items) =>
      clearInteractionsBySourceInQueue(items, source),
    );
  };
  const DEFAULT_SCHEDULE_SETTINGS: ScheduleSettings = {
    autoFollowUpEnabled: true,
    maxActiveInferredRules: 5,
    quietHoursEnabled: false,
    quietHours: [],
  };
  const scheduleRules = signal<ScheduleRule[]>([]);
  const scheduleRuns = signal<ScheduleRunRecord[]>([]);
  const scheduleSettings = signal<ScheduleSettings>(DEFAULT_SCHEDULE_SETTINGS);
  const scheduleQuietNow = signal(false);
  const schedulePermission = signal<NativePermissionStatusResult>({
    notification: "undetermined",
  });
  const scheduleExactAlarm = signal<NativeScheduleExactAlarmStatus | null>(null);
  const scheduleSubView = signal<ScheduleSubView>("rules");
  const scheduleRuleFilter = signal<ScheduleRuleFilter>("all");
  const selectedScheduleRuleId = signal<string | null>(null);
  const scheduleRunningRuleId = signal<string | null>(null);
  const scheduleClockTick = signal(Date.now());
  const memoryDreamEnabled = signal(true);
  const composeRequestNonce = signal(0);
  const syncFaceVisualState = () => {
    const next = driver.getState();
    const prev = face();
    if (
      prev.expression === next.expression &&
      prev.gaze?.x === next.gaze?.x &&
      prev.gaze?.y === next.gaze?.y &&
      prev.blinkProgress === next.blinkProgress
    ) {
      return;
    }
    face.set(next);
  };
  const driver = new RobotFaceController({
    onStateChange: () => syncFaceVisualState(),
  });
  const pluginForeground = driver.acquireLayerLease(FACE_PRIORITY.PLUGIN_FOREGROUND);
  const pluginBackground = driver.acquireLayerLease(FACE_PRIORITY.PLUGIN_BACKGROUND);
  const pluginRecipes = new Map<string, () => void>();
  const registerPluginRecipe = ({ id, recipe, behavior }: import("./runtime/rpc/protocol").PluginFaceRecipe) => {
    pluginRecipes.set(id, driver.registerDynamicExpression(id, recipe, behavior));
  };
  driver.attachRecipeSyncBridge((id, recipe) => {
    if (recipe) {
      registerDynamicFaceRecipe(id, recipe);
    } else {
      clearDynamicFaceRecipe(id);
    }
  });
  const face = signal(driver.getState());
  let unsubscribeTaskActivity: (() => void) | undefined;
  let unsubscribeShellOutput: (() => void) | undefined;
  let unsubscribeWorkItems: (() => void) | undefined;
  let unsubscribeScheduleActivity: (() => void) | undefined;
  const unsubscribeScheduleInteractions: (() => void) | undefined = undefined;
  let scheduleMinuteTimer: ReturnType<typeof setTimeout> | undefined;
  let runtime: NativeRuntime | undefined,
    runtimeClient: RuntimeClient | undefined,
    remoteBridge: RemoteRuntimeBridge | undefined,
    alive = true,
    sequence = 0;
  const systemPermissions = signal<HostSystemPermissionsSnapshot>({
    calendar: "unavailable",
    notification: "unavailable",
    camera: "unavailable",
  });
  const normalizeHostPerm = (raw: string | undefined): HostSystemPermissionState => {
    switch (raw?.trim()) {
      case "granted":
      case "write_only":
      case "read_only":
      case "denied":
      case "undetermined":
        return raw.trim() as HostSystemPermissionState;
      default:
        return "unavailable";
    }
  };
  const isCalendarReadable = (perm: HostSystemPermissionState) =>
    perm === "granted" || perm === "read_only";
  const refreshSystemPermissions = (syncOnCalendarGrant = false) => {
    const prevCal = systemPermissions().calendar;
    const rawPerms = remoteBridge?.permissions.status();
    const next: HostSystemPermissionsSnapshot = {
      calendar: normalizeHostPerm(rawPerms?.calendar),
      notification: normalizeHostPerm(rawPerms?.notification),
      camera: normalizeHostPerm(rawPerms?.camera),
    };
    systemPermissions.set(next);
    if (syncOnCalendarGrant && !isCalendarReadable(prevCal) && isCalendarReadable(next.calendar)) {
      const calPlugin = plugins().find((p) => p.id === "calendar");
      if (calPlugin?.enabled) {
        void api.sendPluginCommand("calendar", { type: "sync_now", force: true }).catch(() => {});
      }
    }
    return next;
  };
  const action = (): UiAction => {
    if (!runtime) throw new Error("@looi:runtimeLocalRuntimeIsNotReady");
    const now = Date.now();
    return {
      event_id: `tap_${now}_${++sequence}`,
      ui_session_id: runtime.uiSessionId,
      kind: "tap",
      captured_at: new Date(now).toISOString(),
      expires_at: new Date(now + 10000).toISOString(),
    };
  };
  const fail = (error: unknown) => {
    const text = error instanceof Error ? error.message : String(error);
    messageTone.set("error");
    message.set(text);
    notify(text, { tone: "error" });
    status.set("@looi:runtimeCouldNotCompleteTheRequest");
  };
  const notifyBodyError = (error: unknown) => {
    const text = error instanceof Error ? error.message : String(error);
    if (text && !text.includes("cancelled") && text !== "Pulse preempted by stop: user_stop") {
      notify(text, { tone: "error" });
    }
  };
  const transientDockExpression = signal<"dock_snap" | "undock_float" | null>(null);
  const transientScheduleExpression = signal<"task_verified" | "task_warning" | null>(null);
  const voiceExpressionOverride = signal<{
    readonly expression: CanonicalFaceExpression;
    readonly intent: "explicit" | "autonomous";
  } | null>(null);
  const transientInterruptedExpression = signal<"interrupted" | null>(null);
  let dockExpressionTimer: ReturnType<typeof setTimeout> | undefined;
  let scheduleExpressionTimer: ReturnType<typeof setTimeout> | undefined;
  let voiceExpressionTimer: ReturnType<typeof setTimeout> | undefined;
  let interruptedExpressionTimer: ReturnType<typeof setTimeout> | undefined;
  const clearVoiceExpression = (onlyIntent?: "explicit" | "autonomous") => {
    const current = voiceExpressionOverride();
    if (onlyIntent && current?.intent !== onlyIntent) return;
    if (voiceExpressionTimer) {
      clearTimeout(voiceExpressionTimer);
      voiceExpressionTimer = undefined;
    }
    if (current !== null) {
      voiceExpressionOverride.set(null);
    }
  };
  const clearInterruptedExpression = () => {
    if (interruptedExpressionTimer) {
      clearTimeout(interruptedExpressionTimer);
      interruptedExpressionTimer = undefined;
    }
    if (transientInterruptedExpression() !== null) {
      transientInterruptedExpression.set(null);
    }
  };
  const applyVoiceExpression = (request: VoiceExpressionRequest): VoiceExpressionResult => {
    if (!alive || lifecycle() !== "active") {
      return {
        applied: false,
        expression: request.expression,
        intent: request.intent,
        durationMs: request.durationMs,
        reason: "app_not_active",
      };
    }
    const current = voiceExpressionOverride();
    if (request.intent === "autonomous" && current?.intent === "explicit") {
      return {
        applied: false,
        expression: request.expression,
        intent: request.intent,
        durationMs: request.durationMs,
        reason: "explicit_expression_active",
      };
    }
    if (voiceExpressionTimer) clearTimeout(voiceExpressionTimer);
    voiceExpressionOverride.set({
      expression: request.expression,
      intent: request.intent,
    });
    voiceExpressionTimer = setTimeout(() => {
      voiceExpressionTimer = undefined;
      if (alive) voiceExpressionOverride.set(null);
    }, request.durationMs);
    return {
      applied: true,
      expression: request.expression,
      intent: request.intent,
      durationMs: request.durationMs,
    };
  };
  const handleVoiceUserSpeechStarted = (interruptedSpeaking: boolean) => {
    if (!alive) return;
    // User speaking immediately clears autonomous emotion overlays while keeping explicit requests.
    clearVoiceExpression("autonomous");
    if (interruptedSpeaking && lifecycle() === "active") {
      if (interruptedExpressionTimer) clearTimeout(interruptedExpressionTimer);
      transientInterruptedExpression.set("interrupted");
      interruptedExpressionTimer = setTimeout(() => {
        interruptedExpressionTimer = undefined;
        if (alive) transientInterruptedExpression.set(null);
      }, 450);
    }
  };
  const clearDockExpression = () => {
    if (dockExpressionTimer) {
      clearTimeout(dockExpressionTimer);
      dockExpressionTimer = undefined;
    }
    if (transientDockExpression() !== null) {
      transientDockExpression.set(null);
    }
  };
  const clearScheduleExpression = () => {
    if (scheduleExpressionTimer) {
      clearTimeout(scheduleExpressionTimer);
      scheduleExpressionTimer = undefined;
    }
    if (transientScheduleExpression() !== null) {
      transientScheduleExpression.set(null);
    }
  };
  const flashDockExpression = (
    expression: "dock_snap" | "undock_float",
    durationMs: number,
  ) => {
    if (!alive) return;
    if (dockExpressionTimer) clearTimeout(dockExpressionTimer);
    transientDockExpression.set(expression);
    dockExpressionTimer = setTimeout(() => {
      dockExpressionTimer = undefined;
      if (alive) transientDockExpression.set(null);
    }, durationMs);
  };
  const flashScheduleExpression = (
    expression: "task_verified" | "task_warning",
    durationMs: number,
  ) => {
    if (!alive || lifecycle() !== "active") return;
    if (scheduleExpressionTimer) clearTimeout(scheduleExpressionTimer);
    transientScheduleExpression.set(expression);
    scheduleExpressionTimer = setTimeout(() => {
      scheduleExpressionTimer = undefined;
      if (alive) transientScheduleExpression.set(null);
    }, durationMs);
  };
  const applyScheduleData = (
    snap: Omit<ScheduleSnapshot, "permissionStatus">,
    permission?: NativePermissionStatusResult,
  ) => {
    if (!alive) return;
    scheduleRules.set(snap.rules);
    const currentSelected = selectedScheduleRuleId();
    const hasSelected =
      currentSelected !== null && snap.rules.some((item) => item.id === currentSelected);
    const effectiveSelectedId = hasSelected
      ? currentSelected
      : windowSize().width >= 600
        ? (snap.rules[0]?.id ?? null)
        : null;
    if (effectiveSelectedId !== currentSelected) {
      selectedScheduleRuleId.set(effectiveSelectedId);
    }
    if (runtime && effectiveSelectedId) {
      const ruleRuns = runtime.schedule.listRuns(effectiveSelectedId, 30);
      const merged = [...ruleRuns];
      for (const recent of snap.recentRuns) {
        if (!merged.some((item) => item.id === recent.id)) merged.push(recent);
      }
      scheduleRuns.set(merged);
    } else {
      scheduleRuns.set(snap.recentRuns);
    }
    scheduleSettings.set(snap.settings);
    scheduleQuietNow.set(snap.isQuietNow);
    if (permission) schedulePermission.set(permission);
    if (runtime) {
      scheduleExactAlarm.set(runtime.schedule.exactAlarmStatus());
    }
  };
  const syncScheduleSync = () => {
    if (!alive || !runtime) return;
    try {
      applyScheduleData(runtime.schedule.snapshotSync());
    } catch (error) {
      if (alive) fail(error);
    }
  };
  const syncNativeScheduleOnForeground = async (hostRuntime: NativeRuntime) => {
    try {
      const handled = await hostRuntime.schedule.handleNativeEvents();
      if (!alive) return;
      syncScheduleSync();
      if (handled.tappedRule) {
        scheduleSubView.set("rules");
        scheduleRuleFilter.set("all");
        selectedScheduleRuleId.set(handled.tappedRule.id);
        api.openSpace("schedules");
      }
    } catch (error) {
      if (alive) fail(error);
    }
  };
  const armScheduleMinuteRefresh = () => {
    if (scheduleMinuteTimer) {
      clearTimeout(scheduleMinuteTimer);
      scheduleMinuteTimer = undefined;
    }
    if (!alive || lifecycle() !== "active" || activeSpace() !== "schedules") return;
    const now = Date.now();
    const delayMs = Math.max(250, 60_000 - (now % 60_000) + 50);
    scheduleMinuteTimer = setTimeout(() => {
      scheduleMinuteTimer = undefined;
      if (!alive) return;
      scheduleClockTick.set(Date.now());
      scheduleQuietNow.set(
        runtime
          ? runtime.schedule.isQuietHoursNow()
          : isWithinQuietHours(new Date(), scheduleSettings()),
      );
      armScheduleMinuteRefresh();
    }, delayMs);
  };
  const isBodyStatusEqual = (a: BodyStatusSnapshot, b: BodyStatusSnapshot): boolean => {
    if (
      a.mode !== b.mode ||
      a.simulation !== b.simulation ||
      a.permission !== b.permission ||
      a.supervisorState !== b.supervisorState ||
      a.connected !== b.connected ||
      a.isDocked !== b.isDocked ||
      a.lightOn !== b.lightOn ||
      a.lightBrightness !== b.lightBrightness ||
      a.powerReading !== b.powerReading ||
      a.headPose !== b.headPose ||
      a.headDegrees !== b.headDegrees ||
      a.deviceId !== b.deviceId ||
      a.deviceName !== b.deviceName ||
      a.autoConnect !== b.autoConnect ||
      a.scanning !== b.scanning ||
      a.scanCompleted !== b.scanCompleted ||
      a.connecting !== b.connecting ||
      a.lastVerifiedAt !== b.lastVerifiedAt ||
      a.error !== b.error ||
      a.motion.speed !== b.motion.speed ||
      a.motion.turn !== b.motion.turn ||
      a.candidates.length !== b.candidates.length
    ) {
      return false;
    }
    if (a.powerStatus !== b.powerStatus) {
      if (
        !a.powerStatus ||
        !b.powerStatus ||
        a.powerStatus.batteryPercent !== b.powerStatus.batteryPercent ||
        a.powerStatus.externalPower !== b.powerStatus.externalPower
      ) {
        return false;
      }
    }
    for (let i = 0; i < a.candidates.length; i++) {
      const ca = a.candidates[i];
      const cb = b.candidates[i];
      if (!cb || ca.id !== cb.id || ca.name !== cb.name || ca.rssi !== cb.rssi) {
        return false;
      }
    }
    return true;
  };
  const syncBodyStatus = (
    next: BodyStatusSnapshot,
    options?: { suppressFeedback?: boolean },
  ) => {
    const prev = bodyStatus();
    const wasDocked = prev.connected && prev.isDocked;
    const nowDocked = next.connected && next.isDocked;
    if (!isBodyStatusEqual(prev, next)) {
      bodyStatus.set(next);
    }
    if (options?.suppressFeedback || !alive || lifecycle() !== "active") {
      return;
    }
    if (!wasDocked && nowDocked) {
      flashDockExpression("dock_snap", 1800);
      notify(uiMessage("dockAttachedToast"), "global");
      voice?.playDockCue(true);
    } else if (wasDocked && !nowDocked && next.connected) {
      flashDockExpression("undock_float", 1400);
      voice?.playDockCue(false);
    }
  };
  const stopBodyNow = async (stopPitch = false) => {
    ++bodyDriveOperation;
    bodyActiveCommand.set(null);
    if (!runtime) {
      bodyStatus.update((prev) => ({ ...prev, motion: { speed: 0, turn: 0 } }));
      return;
    }
    try {
      void runtime.wakeOrientation.preempt("user_stop").catch(() => {});
      if (stopPitch) await runtime.body.control({ action: "stop" });
      const snap = stopPitch ? runtime.body.status() : await runtime.body.stop();
      if (alive) syncBodyStatus(snap);
    } catch {}
  };
  const stop = async (reason = "Cancelled by user") => {
    clearInteractionsBySource("foreground");
    stopLocalTtsInternal();
    void stopBodyNow();
    try {
      const hadVoiceTasks = Boolean(voiceTaskCoordinator?.hasActiveTask);
      if (hadVoiceTasks) {
        await voiceTaskCoordinator?.cancelAll(reason);
      }
      if (textTaskRunning() || !hadVoiceTasks) {
        const stopped = await runtime?.cancelForeground(undefined, reason);
        if (!alive) return;
        status.set(stopped?.confirmed ? "@looi:runtimeTaskStopped" : "@looi:runtimeStopResultUnverified");
      }
    } catch (error) {
      if (alive) fail(error);
    }
  };
  let previousLifecycleActive = lifecycle() === "active";
  effect(() => {
    const active = lifecycle() === "active";
    const enteredForeground = active && !previousLifecycleActive;
    previousLifecycleActive = active;
    runtime?.body.setForegroundActive(active);
    runtime?.plugins.setDeviceCameraForegroundActive(active);
    runtime?.plugins.setDeviceMotionForegroundActive(active);
    runtime?.plugins.setLanRoomForegroundActive(active);
    runtime?.plugins.setForegroundActive(active);
    void runtime?.schedule.setForegroundActive(active).catch(() => {});
    const baseConversational = !active
      ? null
      : voiceState().phase === "speaking"
        ? "speaking"
        : voiceState().phase === "listening"
          ? "listening"
          : voiceState().phase === "connecting"
            ? "wake_spark"
            : foregroundBusy()
              ? "thinking"
              : null;
    const voiceOverride = active ? voiceExpressionOverride() : null;
    const explicitVoiceExpression = voiceOverride?.intent === "explicit" ? voiceOverride.expression : null;
    const autonomousVoiceExpression = voiceOverride?.intent === "autonomous" ? voiceOverride.expression : null;
    // Keep P1 dock/schedule transients and P2 foreground plugins above conversational face overrides;
    // within P3 conversational: brief barge-in flash > explicit voice performance > autonomous emotion > phase state.
    const conversational = active
      ? (transientInterruptedExpression() ?? explicitVoiceExpression ?? autonomousVoiceExpression ?? baseConversational)
      : null;
    const dockTransient = active
      ? (transientDockExpression() ?? transientScheduleExpression())
      : null;
    if (!active) {
      clearDockExpression();
      clearScheduleExpression();
      clearVoiceExpression();
      clearInterruptedExpression();
      homeLogin?.cancel();
      stopLocalTtsInternal();
      void stopBodyNow();
      if (voiceState().phase !== "idle") voice?.stop();
      else voice?.stopIdleCue();
      // Layer 1 (realtime voice I/O, camera, motion, body servos, login browser) stops when backgrounded.
      // Layer 2 (VoiceTaskCoordinator) and Layer 3 (Task Agent runs) survive app backgrounding under native keep-alive.
      driver.setHostPresence({
        systemCritical: "sleeping",
        dockTransient: null,
        conversational: null,
        idle: "neutral",
      });
    } else {
      driver.setHostPresence({
        systemCritical: null,
        dockTransient,
        conversational,
        idle: "neutral",
      });
      if (enteredForeground && ready() && runtime) {
        refreshSystemPermissions(true);
        void syncNativeScheduleOnForeground(runtime);
        void runtime.updates.onForegroundResumed().catch(() => {});
      }
    }
  });
  effect(() => {
    const active = lifecycle() === "active";
    const inSchedules = activeSpace() === "schedules";
    scheduleSettings();
    if (active && inSchedules) {
      scheduleClockTick.set(Date.now());
      scheduleQuietNow.set(
        runtime
          ? runtime.schedule.isQuietHoursNow()
          : isWithinQuietHours(new Date(), scheduleSettings()),
      );
      armScheduleMinuteRefresh();
    } else if (scheduleMinuteTimer) {
      clearTimeout(scheduleMinuteTimer);
      scheduleMinuteTimer = undefined;
    }
  });
  let standbyArmed = false;
  let wakeErrorRecoveryTimer: ReturnType<typeof setTimeout> | undefined;
  let wakeErrorRecoveryAttempts = 0;
  const clearWakeErrorRecovery = (resetAttempts = false) => {
    if (wakeErrorRecoveryTimer !== undefined) {
      clearTimeout(wakeErrorRecoveryTimer);
      wakeErrorRecoveryTimer = undefined;
    }
    if (resetAttempts) wakeErrorRecoveryAttempts = 0;
  };
  effect(() => {
    if (!ready() || !voice) return;
    const state = voiceState();
    if (state.phase !== "error") {
      clearWakeErrorRecovery(true);
    }
    if (lifecycle() !== "active" || homeLoggingIn() || oauthFlow().running) {
      stopLocalTtsInternal();
      clearWakeErrorRecovery(true);
      standbyArmed = false;
      voice.stopStandby();
      if (state.phase !== "idle") voice.stop();
      else voice.stopIdleCue();
      return;
    }
    const space = activeSpace();
    if (space !== "face" && space !== "voice") {
      clearWakeErrorRecovery(false);
      if (state.broadcast) return;
      if (state.phase === "standby" || state.phase === "permission" || (state.phase === "idle" && standbyArmed)) {
        standbyArmed = false;
        voice.stopStandby();
      } else if (state.phase !== "idle") {
        stopLocalTtsInternal();
        standbyArmed = false;
        voice.stop();
      }
      return;
    }
    if (space === "face" && state.purpose === "preview") {
      standbyArmed = false;
      voice.endSession();
    } else if (mediaPlaying()) {
      clearWakeErrorRecovery(true);
      standbyArmed = false;
    } else if (state.wakeEnabled && state.phase === "idle") {
      if (!isLocalTtsActive()) {
        standbyArmed = true;
        void voice.enterStandby();
      }
      voice.prewarm();
    } else if (
      state.wakeEnabled &&
      state.phase === "error" &&
      !state.wakeNeedsConfiguration &&
      voiceConfigured() &&
      !state.error.includes("runtimeMicrophoneAccessUnavailable") &&
      !state.error.includes("runtimeMicrophoneRequestCancelled") &&
      wakeErrorRecoveryTimer === undefined &&
      wakeErrorRecoveryAttempts < 3
    ) {
      const delayMs = 3_000 * 2 ** wakeErrorRecoveryAttempts;
      wakeErrorRecoveryAttempts += 1;
      wakeErrorRecoveryTimer = setTimeout(() => {
        wakeErrorRecoveryTimer = undefined;
        if (!alive || !voice || lifecycle() !== "active") return;
        const current = voiceState();
        const currentSpace = activeSpace();
        if (
          (currentSpace === "face" || currentSpace === "voice") &&
          current.wakeEnabled &&
          current.phase === "error" &&
          !current.wakeNeedsConfiguration
        ) {
          void voice.enterStandby();
        }
      }, delayMs);
    } else if (state.phase === "idle" || state.phase === "standby") {
      if (state.phase === "standby") standbyArmed = true;
      voice.prewarm();
    }
  });
  effect(() => {
    if (lifecycle() !== "active" || reduceMotion()) return;
    const timer = setInterval(() => {
      if (!foregroundBusy()) driver.triggerBlink();
    }, 4800);
    return () => clearInterval(timer);
  });
  // Sync UI lifecycle/space/locale into isolated Runtime VM #2; body dock status is pushed from VM #2 (no 250ms UI polling).
  effect(() => {
    if (!ready() || !remoteBridge) return;
    remoteBridge.syncUiContext({
      lifecycle: lifecycle(),
      activeSpace: activeSpace(),
      locale: effectiveLocale(),
      homeLoggingIn: homeLoggingIn(),
      oauthRunning: oauthFlow().running,
    });
  });
  effect(() => {
    if (
      !ready() ||
      lifecycle() !== "active" ||
      activeSpace() !== "home" ||
      homeLoggingIn()
    ) {
      return;
    }
    const pollMs = homeConfiguration().mode === "direct_miot" ? 12000 : 4000;
    const isSilent = homeConfiguration().mode === "disabled" || homeDashboard().rooms.length > 0;
    void syncHomeDashboard(false, { silent: isSilent });
    const timer = setInterval(() => {
      if (alive && runtime && !homeLoggingIn()) {
        void syncHomeDashboard(false, { silent: true });
      }
    }, pollMs);
    return () => clearInterval(timer);
  });
  const runBootstrap = async () => {
    bootState.set("starting");
    bootError.set("");
    try {
      const [savedLanguage, savedAppearance, savedWakeGuide, savedTaskApprovalMode] =
        await Promise.all([
          Storage.getItem(LANGUAGE_PREFERENCE_KEY),
          Storage.getItem(APPEARANCE_PREFERENCE_KEY),
          Storage.getItem(WAKE_GUIDE_DISMISSED_KEY),
          Storage.getItem(TASK_APPROVAL_MODE_KEY),
        ]);
      if (!alive) return;
      if (
        !languagePreferenceTouched &&
        (savedLanguage === "zh-CN" || savedLanguage === "en-US")
      ) {
        languagePreference.set(savedLanguage);
      }
      if (
        !appearancePreferenceTouched &&
        (savedAppearance === "system" ||
          savedAppearance === "light" ||
          savedAppearance === "dark")
      ) {
        setColorScheme(savedAppearance);
        appearancePreference.set(savedAppearance);
      }
      if (!wakeGuideTouched) {
        wakeGuideDismissed.set(savedWakeGuide === "true");
      }
      if (
        !taskApprovalModeTouched &&
        (savedTaskApprovalMode === "ask" ||
          savedTaskApprovalMode === "local_auto" ||
          savedTaskApprovalMode === "yolo")
      ) {
        taskApprovalMode.set(savedTaskApprovalMode);
      }
      const host = new LooiRuntimeHost();
      let liveBridge: RemoteRuntimeBridge | undefined;
      let lastHydratedUiSessionId: string | undefined;
      const surfaceId = `surf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
      let recoverSeq = 0;
      const recoverIntelligentUi = (bridgeRef: RemoteRuntimeBridge, uiSessionId: string) => {
        const seq = ++recoverSeq;
        const snapshotToken = intelligentUi.getSnapshotToken();
        void bridgeRef.intelligentUi
          .current({ uiSessionId, surfaceId })
          .then((ev) => {
            if (!alive || seq !== recoverSeq) return;
            if (lastHydratedUiSessionId !== uiSessionId) return;
            intelligentUi.reconcileCurrent(uiSessionId, surfaceId, ev, snapshotToken);
          })
          .catch(() => {});
      };
      const attachIntelligentUi = (bridgeRef: RemoteRuntimeBridge, uiSessionId: string) => {
        void bridgeRef.intelligentUi
          .attach({ uiSessionId, surfaceId })
          .then(() => recoverIntelligentUi(bridgeRef, uiSessionId))
          .catch(() => {});
      };
      const { client, initial } = await connectRuntimeClient(
        host,
        {
          openUrl: async (url) => {
            await openUrl(url);
          },
          onDelta: (ev) => {
            if (!alive) return;
            if (ev.type === "iui.available") {
              intelligentUi.handleAvailable(ev);
              return;
            }
            liveBridge?.applyDelta(ev);
          },
          onRehydrated: (snap) => {
            if (!alive) return;
            const sessionChanged = Boolean(
              lastHydratedUiSessionId &&
                snap.uiSessionId &&
                lastHydratedUiSessionId !== snap.uiSessionId,
            );
            if (sessionChanged) {
              intelligentUi.resetSurface("runtime_rehydrated");
            }
            if (snap.uiSessionId) {
              lastHydratedUiSessionId = snap.uiSessionId;
            }
            liveBridge?.applyHydration(snap);
            if (liveBridge && snap.uiSessionId) {
              if (sessionChanged) {
                attachIntelligentUi(liveBridge, snap.uiSessionId);
              } else {
                recoverIntelligentUi(liveBridge, snap.uiSessionId);
              }
            }
            void syncInstalledPluginUis(snap.installedPluginUis);
            refreshSystemPermissions(false);
          },
          onCrashed: (reason) => {
            intelligentUi.resetSurface("runtime_crashed");
            if (alive) notify(reason);
          },
        },
        { approvalMode: taskApprovalMode() },
      );
      lastHydratedUiSessionId = initial.uiSessionId;
      if (!alive) {
        client.detach();
        return;
      }
      runtimeClient = client;
      const bridge = createRemoteRuntimeBridge(client, initial, {
        onPluginUiMounted: (pluginId, digest) => {
          if (alive) {
            void loadPluginUiModule(pluginId, digest).catch((error) => {
              console.error(
                `[plugin.ui] failed to mount ${pluginId}@${digest.slice(0, 12)}:`,
                error,
              );
            });
          }
        },
        onPluginUiUnmounted: (pluginId) => {
          if (alive) unregisterPluginUiModule(pluginId);
        },
        onVoiceState: (state) => {
          if (!alive) return;
          const previous = voiceState();
          voiceState.set(state);
          if (voice) syncVoiceConfig(voice.configuration());
          if (state.phase !== "listening" && state.phase !== "speaking") {
            if (voiceAudioLevel() !== 0) voiceAudioLevel.set(0);
            driver.updateAudioLevel(0);
          }
          if (isFreshVoiceError(previous, state) && activeSpace() !== "voice") {
            notify(state.error, VOICE_ERROR_NOTIFY_OPTIONS);
          }
        },
        onVoiceConversation: (snapshot) => {
          if (!alive) return;
          syncVoiceConversation(snapshot);
        },
        onVoiceAudioLevel: (level) => {
          if (!alive) return;
          const prev = voiceAudioLevel();
          if ((level === 0 && prev !== 0) || Math.abs(level - prev) >= 0.015) {
            voiceAudioLevel.set(level);
          }
          driver.updateAudioLevel(level);
        },
        onVoiceExpression: (request) => {
          if (alive) applyVoiceExpression(request);
        },
        onVoiceUserSpeechStarted: (interruptedSpeaking) => {
          if (alive) handleVoiceUserSpeechStarted(interruptedSpeaking);
        },
        onVoiceSessionEnded: () => {
          if (!alive) return;
          clearVoiceExpression();
          clearInterruptedExpression();
        },
        onBodyChanged: (cfg, nextStatus) => {
          if (!alive) return;
          if (cfg) bodyConfiguration.set(cfg);
          if (nextStatus) syncBodyStatus(nextStatus);
        },
        onBodyDockChanged: (docked) => {
          if (!alive) return;
          flashDockExpression(
            docked ? "dock_snap" : "undock_float",
            docked ? 1800 : 1400,
          );
        },
        onHomeChanged: (cfg, conn, dash) => {
          if (!alive) return;
          if (cfg) homeConfiguration.set(cfg);
          if (conn !== undefined) homeConnection.set(conn);
          if (dash !== undefined) {
            const effectiveConn = conn ?? homeConnection();
            if (dash) {
              homePowerState.replaceDashboard(
                dash,
                effectiveConn?.connectionId ?? null,
              );
            }
            homeDevices.set(
              dash && effectiveConn?.connectionId && effectiveConn.healthy
                ? dashboardToHomeDevices(dash)
                : {},
            );
          }
        },
        onDecisionChanged: (snap) => {
          if (alive && snap) decisionSettings.set(snap);
        },
        onMediaPresence: (presence) => mediaPlayback.set(presence),
        onFaceRecipesReset: (recipes) => {
          if (!alive) return;
          for (const unregister of pluginRecipes.values()) unregister();
          pluginRecipes.clear();
          recipes.forEach(registerPluginRecipe);
        },
        onFaceRecipeRegister: (_pluginId, payload) => {
          if (alive) registerPluginRecipe(payload);
        },
        onFaceRecipeClear: (_pluginId, expressionId) => {
          if (!alive || !expressionId) return;
          pluginRecipes.get(expressionId)?.();
          pluginRecipes.delete(expressionId);
        },
        onFacePluginLease: ({ foreground, background }) => {
          if (!alive) return;
          pluginForeground.setExpression(foreground.expression);
          pluginForeground.setGaze(foreground.gaze);
          pluginBackground.setExpression(background.expression);
          pluginBackground.setGaze(background.gaze);
        },
        onProactiveVisual: (title, body) => {
          if (!alive || lifecycle() !== "active") return;
          flashScheduleExpression("task_verified", 2200);
          notify(
            title && body && body !== title
              ? t("scheduleRunNotifyToast", { title, summary: body })
              : body || title,
          );
        },
        onLocalTtsChanged: (snap) => {
          if (alive && snap) localTtsState.set(snap);
        },
        onVideoChanged: (login, auth) => {
          if (!alive) return;
          const becameAuthorized = !xiaomiVideoAuth().authorized && Boolean(auth?.authorized);
          if (login) xiaomiVideoLogin.set(login);
          if (auth) xiaomiVideoAuth.set(auth);
          if (becameAuthorized) {
            const targetView = videoLoginReturnSubView();
            homeSubView.set(targetView === "video_login" ? "services" : targetView);
            cameraRetry.update((value) => value + 1);
          }
        },
        onNotify: (text) => {
          if (!alive) return;
          // Replacing an Undo toast would commit its deferred deletion.
          const toast = toastCtrl.activeToast();
          if (toast?.action) {
            const label = ` · ${t("taskHistory")}: ${t("traceFailed")}`;
            toastCtrl.activeToast.set({
              ...toast,
              text: toast.text.endsWith(label) ? toast.text : toast.text + label,
              detail: text,
              tone: "error",
            });
            return;
          }
          notify(text, { tone: "error" });
        },
        onTaskInteraction: (ev) => {
          if (!alive) return;
          enqueueInteraction({
            ...(ev.interaction as any),
            taskId: ev.taskId,
            source: ev.source,
            ...(ev.ruleId ? { ruleId: ev.ruleId } : {}),
            ...(ev.ruleTitle ? { ruleTitle: ev.ruleTitle } : {}),
            ...(ev.runId ? { runId: ev.runId } : {}),
          });
        },
        onTaskInteractionResolved: (taskId, requestId) => {
          if (!alive) return;
          pendingInteractions.update((items) =>
            items.filter((item) => !(item.taskId === taskId && item.id === requestId)),
          );
        },
      });
      liveBridge = bridge;
      remoteBridge = bridge;
      const opened = bridge.runtime as NativeRuntime;
      runtime = opened;
      voice = bridge.voice as VoiceRuntime;
      localTts = bridge.localTts;
      if (bridge.localTts?.snapshot()) {
        localTtsState.set(bridge.localTts.snapshot());
      }
      void syncInstalledPluginUis(initial.installedPluginUis);
      refreshSystemPermissions(false);
      appUpdate.set(opened.updates.snapshot());
      unsubscribeAppUpdate = opened.updates.subscribe((snap) => {
        if (alive) appUpdate.set(snap);
      });
      permissionPrompts.set([]);
      plugins.set(opened.plugins.snapshots());
      activeStage.set(opened.plugins.activeStagePresentation());
      resumableStage.set(opened.plugins.resumableStage());
      unsubscribePlugins = opened.plugins.subscribe((event) => {
        if (!alive) return;
        if (event?.type === "permission_changed") {
          permissionPrompts.update((current) => updatePermissionPrompts(current, event));
          return;
        }
        plugins.set(opened.plugins.snapshots());
        activeStage.set(opened.plugins.activeStagePresentation());
        resumableStage.set(opened.plugins.resumableStage());
      });
      unsubscribeTaskActivity = opened.agent.history.subscribe(refreshTaskActivity);
      unsubscribeShellOutput = opened.agent.subscribeShellOutput(receiveShellOutput);
      unsubscribeWorkItems = opened.workItems.subscribe(() => {
        if (alive) refreshWorkItemsState(selectedWorkItemId());
      });
      for (const pending of opened.schedule.pendingInteractions()) {
        enqueueInteraction({
          ...pending.interaction,
          taskId: pending.taskId,
          source: "schedule",
          ruleId: pending.ruleId,
          ruleTitle: pending.ruleTitle,
          runId: pending.runId,
        });
      }
      unsubscribeScheduleActivity = opened.schedule.subscribeActivity(() => {
        if (alive) applyScheduleData(opened.schedule.snapshotSync());
      });
      applyScheduleData(opened.schedule.snapshotSync());
      bodyConfiguration.set(opened.body.configuration());
      syncBodyStatus(opened.body.status());
      if (initial.videoLogin) xiaomiVideoLogin.set(initial.videoLogin as any);
      if (initial.videoAuth) xiaomiVideoAuth.set(initial.videoAuth as any);
      bridge.syncUiContext({
        lifecycle: lifecycle(),
        activeSpace: activeSpace(),
        locale: effectiveLocale(),
        homeLoggingIn: homeLoggingIn(),
        oauthRunning: oauthFlow().running,
      });
      intelligentUi.setPorts({
        read: async (req) => {
          if (!req.uiSessionId || !req.surfaceId || req.presentationSeq === undefined) {
            return { offset: req.offset, next: req.offset, chunk: "", eof: true };
          }
          return await bridge.intelligentUi.read({
            uiSessionId: req.uiSessionId,
            surfaceId: req.surfaceId,
            presentationSeq: req.presentationSeq,
            sid: req.sid,
            attempt: req.attempt,
            offset: req.offset,
          });
        },
        report: async (evt) => {
          if (!evt.uiSessionId || !evt.surfaceId || evt.presentationSeq === undefined) return;
          await bridge.intelligentUi.report({
            uiSessionId: evt.uiSessionId,
            surfaceId: evt.surfaceId,
            presentationSeq: evt.presentationSeq,
            sid: evt.sid,
            attempt: evt.attempt,
            kind: evt.kind,
            rev: evt.rev,
            ...(evt.error ? { error: evt.error } : {}),
          });
        },
        action: async (req) => {
          if (!req.uiSessionId || !req.surfaceId || req.presentationSeq === undefined) {
            return {
              status: "completed",
              error: {
                stage: "ui.rpc",
                code: "E_MISSING_HEADER",
                reason: "missing Intelligent UI RPC session header",
              },
            };
          }
          if (!req.userAction || typeof req.userAction !== "object") {
            return {
              status: "completed",
              error: {
                stage: "ui.auth",
                code: "E_UNAUTHORIZED",
                reason: "missing captured user gesture for Intelligent UI action",
              },
            };
          }
          const isTextSubmit = req.action.kind === "submit" && req.originKind === "text";
          const runId = isTextSubmit
            ? `iui_run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
            : undefined;
          if (isTextSubmit && alive) {
            textTaskRunning.set(true);
            messageTone.set("reply");
            message.set("");
            status.set("@looi:runtimeAgentIsThinking");
          }
          try {
            const reply = await bridge.intelligentUi.action(
              {
                uiSessionId: req.uiSessionId,
                surfaceId: req.surfaceId,
                presentationSeq: req.presentationSeq,
                sid: req.sid,
                attempt: req.attempt ?? 0,
                actionId: req.actionId,
                rev: req.rev,
                action: req.action,
                userAction: req.userAction as Record<string, unknown>,
                ...(runId ? { runId } : {}),
              },
              isTextSubmit
                ? (event) => {
                    if (!alive) return;
                    if (typeof event?.summary === "string") status.set(event.summary);
                    if (event?.interaction && event?.taskId) {
                      enqueueInteraction({
                        ...event.interaction,
                        taskId: event.taskId,
                        source: "foreground",
                      });
                    }
                  }
                : undefined,
            );
            if (isTextSubmit && alive) {
              if (reply.error) {
                messageTone.set("error");
                message.set(reply.error.reason);
                status.set("@looi:runtimeStandingBy");
              } else if (typeof reply.result?.answer === "string") {
                message.set(reply.result.answer);
                status.set("@looi:runtimeStandingBy");
              }
            }
            return reply;
          } finally {
            if (isTextSubmit && alive) {
              textTaskRunning.set(false);
            }
          }
        },
        cancel: async (req) => {
          if (!req.uiSessionId || !req.surfaceId || req.presentationSeq === undefined) return;
          await bridge.intelligentUi.cancel({
            uiSessionId: req.uiSessionId,
            surfaceId: req.surfaceId,
            presentationSeq: req.presentationSeq,
            sid: req.sid,
            attempt: req.attempt ?? 0,
            reason: req.reason,
          });
        },
        onReadError: (req) => {
          if (req.uiSessionId && req.surfaceId) {
            recoverIntelligentUi(bridge, req.uiSessionId);
          }
        },
      });
      if (initial.uiSessionId) {
        attachIntelligentUi(bridge, initial.uiSessionId);
      }
      if (wakePreferenceTouched) {
        voice.setWakeEnabled(voiceState().wakeEnabled, { autoStandby: false });
      }
      if (wakeAutoTurnTouched) {
        voice.setWakeAutoTurnEnabled(voiceState().wakeAutoTurnEnabled !== false);
      }
      if (wakeAckModeTouched) {
        voice.setWakeAckMode(voiceState().wakeAckMode ?? "voice");
      }
      opened.wakeOrientation.setEnabled(voice.snapshot().wakeAutoTurnEnabled !== false);
      syncVoiceConfig(voice.configuration());
      voiceState.set(voice.snapshot());
      if (typeof voice.conversationSnapshot === "function") {
        syncVoiceConversation(voice.conversationSnapshot());
      }
      unsubscribeCascadedModels = voice.subscribeCascadedModels((snap) => {
        if (alive) {
          cascadedModels.set(snap);
          if (voice) syncVoiceConfig(voice.configuration());
        }
      });
      unsubscribeCascadedStage = voice.subscribeCascadedStageState((next) => {
        if (alive) cascadedStage.set(next);
      });
      decisionSettings.set(opened.decision.snapshot());
      const syncLlmCatalog = (snap: LlmCatalogSnapshot) => {
        if (!alive) return;
        llmSnapshot.set(snap);
        for (const brand of snap.brands) {
          for (const channel of brand.channels) {
            if (
              channel.onlineModelListOnly &&
              (channel.hasApiKey || channel.hasOAuth) &&
              !channel.modelsFetched &&
              !channel.modelsError &&
              !api.isProviderModelsRefreshing(channel.providerId)
            ) {
              void api.refreshProviderModels(channel.providerId);
            }
          }
        }
      };
      syncLlmCatalog(opened.agent.models.snapshot());
      unsubscribeLlmCatalog = opened.agent.models.subscribeCatalog(syncLlmCatalog);
      memoryDreamEnabled.set(opened.agent.memoryDreamSettings().enabled);
      homeLogin = new MiotLoginFlow({
        runtime: opened.home,
        browser: () => {
          const browser = new MiotLoginBrowser();
          return {
            open: (authorization: string, redirect: string) => browser.open(authorization, redirect, effectiveLocale()),
            status: () => browser.status(),
            takeCallback: () => browser.takeCallback(),
            cancel: () => browser.cancel(),
          };
        },
        active: () => alive && lifecycle() === "active",
        onRunning: (value) => {
          if (alive) homeLoggingIn.set(value);
        },
      });
      homeConfiguration.set(opened.home.configuration());
      homeConnection.set(opened.home.connection());
      if (opened.home.configuration().mode === "disabled") {
        await syncHomeDashboard();
      } else {
        void withHomeLoading(async () => {
          try {
            await syncHomeDashboard();
          } catch {}
        });
      }
      ready.set(true);
      bootState.set("ready");
      bootError.set("");
      refreshWorkItemsState();
      refreshTaskActivity(true);
      status.set("@looi:runtimeStandingBy");
      startupUpdateTimer = setTimeout(() => {
        if (!alive || runtime !== opened) return;
        void opened
          .checkAllUpdates({ manual: false })
          .then(({ app }) => {
            if (!alive || runtime !== opened) return;
            appUpdate.set(app);
            plugins.set(opened.plugins.snapshots());
          })
          .catch(() => {});
      }, 1500);
    } catch (error) {
      if (alive) {
        homeLoading.set(false);
        bootState.set("failed");
        bootError.set(error instanceof Error ? error.message : String(error));
        status.set("@looi:runtimeLocalStorageUnavailable");
        fail(error);
      }
    }
  };
  effect(() => {
    if (lifecycle() !== "active" && intelligentUi.hasActiveSession()) {
      intelligentUi.close("background");
    }
  });
  effect(() => {
    if (activeStage()?.presentation.active && intelligentUi.hasActiveSession()) {
      intelligentUi.close("plugin_preempt");
    }
  });
  effect(() => {
    if (
      lifecycle() === "active" &&
      permissionPrompts().some((item) => !item.dismissed) &&
      intelligentUi.hasActiveSession()
    ) {
      intelligentUi.close("permission_preempt");
    }
  });
  void runBootstrap();
  cleanup(() => {
    alive = false;
    intelligentUi.dispose();
    toastCtrl.flushPendingUndo();
    unsubscribeTaskActivity?.();
    unsubscribeShellOutput?.();
    unsubscribeWorkItems?.();
    unsubscribeScheduleActivity?.();
    unsubscribeScheduleInteractions?.();
    stopDevelopmentPoll();
    unsubscribePlugins?.();
    unsubscribeAppUpdate?.();
    if (startupUpdateTimer) clearTimeout(startupUpdateTimer);
    unsubscribeCascadedModels?.();
    unsubscribeCascadedStage?.();
    unsubscribeLlmCatalog?.();
    toastCtrl.dismiss();
    clearWakeErrorRecovery(true);
    if (dockExpressionTimer) clearTimeout(dockExpressionTimer);
    if (scheduleExpressionTimer) clearTimeout(scheduleExpressionTimer);
    if (voiceExpressionTimer) clearTimeout(voiceExpressionTimer);
    if (interruptedExpressionTimer) clearTimeout(interruptedExpressionTimer);
    if (scheduleMinuteTimer) clearTimeout(scheduleMinuteTimer);
    if (shellFlushTimer) clearTimeout(shellFlushTimer);
    if (taskActivityCoalesceTimer) clearTimeout(taskActivityCoalesceTimer);
    cancelTaskSearchDebounce();
    homeLogin?.cancel();
    pluginForeground.release();
    pluginBackground.release();
    driver.dispose();
    driver.attachRecipeSyncBridge(undefined);
    // Detach UI subscriptions only: process-global Runtime VM #2 keeps running background tasks.
    runtimeClient?.detach();
  });

  const api = {
    intelligentUi,
    plugins: () => plugins(),
    permissionPrompts,
    activePermissionPrompt: () => lifecycle() === "active" ? permissionPrompts().find(item => !item.dismissed) : undefined,
    setPermissionDismissed(pluginId: string, key: string, dismissed: boolean) {
      permissionPrompts.update(items => items.map(item =>
        item.pluginId === pluginId && item.key === key ? { ...item, dismissed } : item));
    },
    activeStage: () => activeStage(),
    resumableStage: () => resumableStage(),
    registerStageBackInterceptor(fn: (() => boolean) | null) {
      stageBackInterceptor = fn;
    },
    async resumePluginStage(id?: string) {
      if (!runtime) return;
      try {
        await runtime.plugins.resumeStage(id);
        activeStage.set(runtime.plugins.activeStagePresentation());
        resumableStage.set(runtime.plugins.resumableStage());
        plugins.set(runtime.plugins.snapshots());
        api.backToFace();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notify(message);
        if (id && alive) setPluginUiError(id, message);
      }
    },
    exitPluginStage(id?: string) {
      const targetId = id ?? activeStage()?.pluginId;
      lastStageBackExitArmMs = 0;
      if (!targetId || !runtime) {
        activeStage.set(null);
        resumableStage.set(runtime ? runtime.plugins.resumableStage() : null);
        return;
      }
      runtime.plugins.exitStage(targetId);
      activeStage.set(runtime.plugins.activeStagePresentation());
      resumableStage.set(runtime.plugins.resumableStage());
      plugins.set(runtime.plugins.snapshots());
    },
    reportPluginStageCrash(
      pluginId: string,
      slot: "StageCanvas" | "StageCompanion" | "StageCapsule" | "StageDrawer" | "FloatingBanner",
      error: unknown,
    ) {
      lastStageBackExitArmMs = 0;
      if (runtime) {
        const failure = runtime.plugins.reportStageCrash(pluginId, slot, error);
        const code = failure.code !== undefined ? String(failure.code) : "ERR_PLUGIN_STAGE_CRASH";
        setPluginUiError(pluginId, `[stage=${failure.stage} code=${code}] ${failure.reason}`);
        activeStage.set(runtime.plugins.activeStagePresentation());
        resumableStage.set(runtime.plugins.resumableStage());
        plugins.set(runtime.plugins.snapshots());
        notify(`${t("pluginStageCrashedReset")} ([${code}] ${pluginId}.${slot}: ${failure.reason})`);
        return;
      }
      const baseReason = error instanceof Error ? error.message : String(error);
      const causeObj = error && typeof error === "object" && "cause" in error ? (error as { cause?: unknown }).cause : undefined;
      const causeText = causeObj instanceof Error ? causeObj.message : causeObj ? String(causeObj) : "";
      const reason = causeText && !baseReason.includes(causeText) ? `${baseReason} (cause: ${causeText})` : baseReason;
      const stage =
        error && typeof error === "object" && "stage" in error && typeof (error as { stage?: unknown }).stage === "string" && (error as { stage: string }).stage
          ? (error as { stage: string }).stage
          : `plugin:${pluginId}:ui.${slot}`;
      const code =
        error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code
          ? String((error as { code?: unknown }).code)
          : "ERR_PLUGIN_STAGE_CRASH";
      setPluginUiError(pluginId, `[stage=${stage} code=${code}] ${reason}`);
      api.exitPluginStage(pluginId);
      notify(`${t("pluginStageCrashedReset")} ([${code}] ${pluginId}.${slot}: ${reason})`);
    },
    inspectedPluginId: () => inspectedPluginId(),
    previousInspectedPluginId: () => {
      const stack = pluginInspectStack();
      return stack.length > 0 ? stack[stack.length - 1] ?? null : null;
    },
    setInspectedPluginId(id: string | null) {
      const prev = inspectedPluginId();
      if (id === null) {
        pluginInspectStack.set([]);
        inspectedPluginId.set(null);
        return;
      }
      if (prev && prev !== id) {
        pluginInspectStack.update((stack) => [...stack.slice(-6), prev]);
      }
      inspectedPluginId.set(id);
    },
    popPluginInspect(): boolean {
      const stack = pluginInspectStack();
      if (stack.length > 0) {
        const next = stack[stack.length - 1]!;
        pluginInspectStack.set(stack.slice(0, -1));
        inspectedPluginId.set(next);
        return true;
      }
      if (inspectedPluginId() !== null) {
        inspectedPluginId.set(null);
        return true;
      }
      return false;
    },
    pluginBusy: () => {
      const inspected = inspectedPluginId();
      if (inspected && pluginBusyById()[inspected] === true) return inspected;
      return Object.keys(pluginBusyById())[0] ?? "";
    },
    pluginUiError: () => {
      const inspected = inspectedPluginId();
      return inspected && Object.hasOwn(pluginUiErrorById(), inspected) ? pluginUiErrorById()[inspected]! : "";
    },
    refreshPlugin: (id: string) => pluginAction(id, host => host.plugins.refresh(id)),
    configurePlugin: (id: string, values: Record<string, string>) => pluginAction(id, host => host.plugins.configure(id, plugins().find(item => item.id === id)?.enabled ?? true, values, action())),
    changePluginPackage: (id: string, operation: "install" | "update" | "uninstall") => pluginAction(id, host => host.plugins.changePackage(id, operation, action())),
    mediaPlayback: () => mediaPlayback(),
    dispatchMediaControl: (control: import("./runtime/plugins/contracts").MediaPlayerControlAction) =>
      pluginAction("youtube-music", host => host.plugins.dispatchMediaControl(control), { allowConcurrent: true }),
    appUpdate: () => appUpdate(),
    pluginsCheckingUpdates: () => pluginsCheckingUpdates(),
    pluginsUpdatingAll: () => pluginsUpdatingAll(),
    availablePluginUpdateCount: () => availablePluginUpdateCount(),
    hostUpgradeRequiredPluginCount: () => hostUpgradeRequiredPluginCount(),
    hasAppUpdateNotice: () => hasAppUpdateNotice(),
    reportExternalError: (msg: string) => notifyError(msg),
    async checkAppUpdate() {
      if (!runtime) return;
      const snap = await runtime.updates.checkForUpdate({ manual: true });
      if (alive) appUpdate.set(snap);
    },
    async skipAppUpdate(version: string) {
      if (!runtime) return;
      const snap = await Promise.resolve(runtime.updates.skipVersion(version));
      if (alive && snap) appUpdate.set(snap);
    },
    async unskipAppUpdate() {
      if (!runtime) return;
      const snap = await Promise.resolve(runtime.updates.unskipVersion());
      if (alive && snap) appUpdate.set(snap);
    },
    async downloadAndInstallAppUpdate() {
      if (!runtime) return;
      const downloaded = await runtime.updates.downloadApk();
      if (alive) appUpdate.set(downloaded);
      if (alive && downloaded.status === "downloaded") {
        const installed = await runtime.updates.installDownloadedApk();
        if (alive) appUpdate.set(installed);
      }
    },
    cancelAppUpdateDownload() {
      runtime?.updates.cancelDownload();
    },
    async installDownloadedAppUpdate() {
      if (!runtime) return;
      const snap = await runtime.updates.installDownloadedApk();
      if (alive) appUpdate.set(snap);
    },
    async openAppInstallPermissionSettings() {
      if (!runtime) return;
      await runtime.updates.openInstallPermissionSettings();
    },
    async openAppReleasePage() {
      const targetUrl = appUpdate().latest?.htmlUrl;
      if (!targetUrl) return;
      try {
        const { opened } = await openUrl(targetUrl);
        if (!opened && alive) notifyError(`openUrl ${targetUrl}: ${t("linkNoHandler")}`);
      } catch (error) {
        if (alive) notifyError(error instanceof Error ? error.message : String(error));
      }
    },
    async checkPluginUpdates() {
      await refreshPluginCatalog(true);
      if (alive && availablePluginUpdateCount() === 0) {
        notify(t("pluginUpdatesUpToDate"), { tone: "success" });
      }
    },
    async updatePlugin(id: string) {
      const targetName = plugins().find((item) => item.id === id)?.manifest?.name?.[effectiveLocale()] ?? id;
      const result = await pluginAction(id, async (host) => {
        await host.plugins.changePackage(id, "update", action());
        return true;
      });
      if (result && alive) {
        notify(t("pluginUpdatedToast", { name: targetName }));
      }
    },
    async updateAllPlugins() {
      if (!runtime || pluginsUpdatingAll()) return;
      pluginsUpdatingAll.set(true);
      try {
        const result = await runtime.plugins.updateAllPackages(action());
        if (!alive) return;
        plugins.set(runtime.plugins.snapshots());
        if (result.failed.length > 0) {
          const first = result.failed[0]!;
          setPluginUiError(
            first.pluginId,
            `[stage=${first.failure.stage}${first.failure.code !== undefined ? ` code=${first.failure.code}` : ""}] ${first.failure.reason}`,
          );
          notify(
            t("pluginBatchUpdatePartialToast", {
              updated: result.updated.length,
              failed: result.failed.length,
            }),
          );
        } else if (result.updated.length > 0) {
          notify(t("pluginBatchUpdatedToast", { count: result.updated.length }));
        }
      } catch (error) {
        if (alive) fail(error);
      } finally {
        if (alive) pluginsUpdatingAll.set(false);
      }
    },
    openAppUpdateFromPlugins() {
      pushReturnTarget();
      inspectedPluginId.set(null);
      pluginInspectStack.set([]);
      api.openSpace("settings");
    },
    openModelConnections(brandId?: string) {
      pushReturnTarget();
      requestedModelsSubTab.set("providers");
      requestedModelBrandId.set(brandId ?? null);
      api.openSpace("models");
    },
    consumeRequestedModelsNavigation(): { subTab: "tiers" | "providers" | null; brandId: string | null } {
      const subTab = requestedModelsSubTab();
      const brandId = requestedModelBrandId();
      if (subTab !== null) requestedModelsSubTab.set(null);
      if (brandId !== null) requestedModelBrandId.set(null);
      return { subTab, brandId };
    },
    async setPluginEnabled(id: string, enabled: boolean) {
      const prevPlugins = plugins();
      plugins.update((list) =>
        list.map((item) => (item.id === id ? { ...item, enabled } : item)),
      );
      const res = await pluginAction(id, (host) =>
        host.plugins.setEnabled(id, enabled, action()),
      );
      if (res === undefined && alive) {
        plugins.set(prevPlugins);
      }
      return res;
    },
    disablePluginWithUndo(id: string) {
      const target = plugins().find((item) => item.id === id);
      if (!target || !target.enabled) return;
      const name = target.manifest.name[effectiveLocale()] || target.id;
      const affected = api.affectedTiersForPlugin(id);
      const prevPlugins = plugins();
      toastCtrl.scheduleUndoableAction({
        label:
          affected.length > 0
            ? t("pluginDisabledUndoWithTiers", { name })
            : t("pluginDisabledUndo", { name }),
        undoLabel: t("undo"),
        scope: "management",
        applyOptimistic: () => {
          plugins.update((list) =>
            list.map((item) => (item.id === id ? { ...item, enabled: false } : item)),
          );
        },
        rollback: () => {
          plugins.set(prevPlugins);
        },
        commit: async () => {
          if (!runtime) throw new Error("@looi:runtimeLocalRuntimeIsNotReady");
          await runtime.plugins.setEnabled(id, false, action());
          if (alive) plugins.set(runtime.plugins.snapshots());
        },
        onCommitError: (cause) => {
          if (alive) fail(cause);
        },
      });
    },
    sendPluginCommand: <TCommand = unknown, TResult = unknown>(id: string, command: TCommand) =>
      pluginAction<TResult>(
        id,
        host => host.plugins.sendCommand<TCommand, TResult>(id, command, action()),
        { allowConcurrent: true },
      ),
    beginPluginLogin: (id: string) => pluginAction(id, host => host.plugins.beginLogin(id, action())),
    cancelPluginLogin: (id: string) =>
      pluginAction(id, host => host.plugins.cancelLogin(id), { allowConcurrent: true }),
    logoutPlugin: (id: string) => pluginAction(id, host => host.plugins.logout(id, action())),
    pluginViewContext<TState = Record<string, unknown>, TCommand = unknown>(
      id: string,
    ): PluginViewContext<TState, TCommand> {
      let cached = pluginContexts.get(id);
      if (!cached) {
        const snap = () => plugins().find(item => item.id === id);
        cached = {
          pluginId: id,
          manifest: () =>
            snap()?.manifest ?? {
              id,
              version: "0.0.0",
              minHostApiVersion: 2,
              category: "utilities",
              icon: "wrench",
              name: { "zh-CN": id, "en-US": id },
              summary: { "zh-CN": "", "en-US": "" },
              author: { name: "Unknown" },
              permissions: [],
            },
          state: () => (snap()?.state ?? {}) as TState,
          configuration: () => snap()?.configuration ?? {},
          enabled: () => snap()?.enabled ?? false,
          lifecycle: () => snap()?.lifecycle ?? "stopped",
          dependencies: () => snap()?.dependencies ?? [],
          busy: () => pluginBusyById()[id] === true,
          uiError: () => Object.hasOwn(pluginUiErrorById(), id) ? pluginUiErrorById()[id]! : "",
          auth: () => snap()?.auth,
          lastExecution: () => snap()?.lastExecution,
          lastError: () => snap()?.lastError,
          stagePresentation: () => snap()?.stagePresentation,
          locale: () => effectiveLocale(),
          sendCommand: <TResult = unknown>(command: TCommand) =>
            api.sendPluginCommand<TCommand, TResult>(id, command),
          configure: async (values: Record<string, string>) => {
            await api.configurePlugin(id, values);
          },
          refresh: async () => {
            await api.refreshPlugin(id);
          },
          beginLogin: async () => {
            await api.beginPluginLogin(id);
          },
          cancelLogin: async () => {
            await api.cancelPluginLogin(id);
          },
          logout: async () => {
            await api.logoutPlugin(id);
          },
          notify,
          exitStage: () => api.exitPluginStage(id),
          openStage: () => api.backToFace(),
          openPluginSettings: () => {
            if (activeSpace() !== "plugins") {
              api.openSpace("plugins");
            }
            api.setInspectedPluginId(id);
          },
          openModelConnections: (brandId?: string) => api.openModelConnections(brandId),
          openSystemSettings: () => api.openSystemSettingsFor("camera"),
        };
        pluginContexts.set(id, cached);
      }
      return cached as PluginViewContext<TState, TCommand>;
    },
    languagePreference: () => languagePreference(),
    effectiveLocale,
    async setLanguagePreference(value: LanguagePreference) {
      languagePreferenceTouched = true;
      languagePreference.set(value);
      syncHomeDashboard();
      voice?.refreshWakeAck();
      try {
        await Storage.setItem(LANGUAGE_PREFERENCE_KEY, value);
      } catch (error) {
        if (alive) fail(error);
      }
    },
    activeSpace: () => activeSpace(),
    openSpace(space: AppSpace) {
      if (activeSpace() === space) {
        if (space === "plugins" && inspectedPluginId() !== null) {
          inspectedPluginId.set(null);
        }
        return;
      }
      if (space !== "models" && oauthFlow().running) {
        api.cancelProviderOAuth();
      }
      if (space !== "home" && homeLoggingIn()) {
        api.cancelHomeLogin();
      }
      if (space !== "home" && homeSubView() === "video_login") api.cancelXiaomiVideoLogin();
      if (activeSpace() === "face" || space === "face") {
        clearToast();
      }
      if (space !== "face" && intelligentUi.hasActiveSession()) {
        intelligentUi.close("space_change");
      }
      activeSpace.set(space);
      if (space === "tasks") {
        flushShellOutputsNow();
        if (taskActivityCoalesceTimer) {
          clearTimeout(taskActivityCoalesceTimer);
          taskActivityCoalesceTimer = undefined;
          const pending = taskActivityPendingHistoryChanged;
          taskActivityPendingHistoryChanged = false;
          runTaskActivityRefresh(pending);
        }
      } else if (shellFlushTimer) {
        clearTimeout(shellFlushTimer);
        shellFlushTimer = undefined;
      }
      const epoch = ++spaceRefreshEpoch;
      if (
        space === "plugins" ||
        space === "tasks" ||
        space === "schedules" ||
        space === "settings"
      ) {
        queueMicrotask(() => {
          if (!alive || epoch !== spaceRefreshEpoch || activeSpace() !== space) return;
          if (!canAutoRefreshSpace(space)) return;
          if (space === "plugins") {
            if (!runtime) return;
            markSpaceRefreshed("plugins");
            void refreshPluginCatalog();
          } else if (space === "tasks") {
            if (!ready()) return;
            markSpaceRefreshed("tasks");
            refreshWorkItemsState();
            api.refreshTasks(tasks().offset);
          } else if (space === "schedules") {
            if (!ready()) return;
            markSpaceRefreshed("schedules");
            void api.refreshSchedules();
          } else if (space === "settings") {
            markSpaceRefreshed("settings");
            refreshSystemPermissions(false);
          }
        });
      }
    },
    requestedPluginCategory: () => requestedPluginCategory(),
    consumeRequestedPluginCategory(): PluginCategory | "all" | null {
      const next = requestedPluginCategory();
      if (next !== null) requestedPluginCategory.set(null);
      return next;
    },
    openPluginsCategory(category: PluginCategory | "all") {
      requestedPluginCategory.set(category);
      inspectedPluginId.set(null);
      api.openSpace("plugins");
    },
    backToFace() {
      ++spaceRefreshEpoch;
      if (oauthFlow().running) {
        api.cancelProviderOAuth();
      }
      if (homeLoggingIn()) {
        api.cancelHomeLogin();
      }
      if (homeSubView() === "video_login") api.cancelXiaomiVideoLogin();
      returnStack.length = 0;
      clearToast();
      activeSpace.set("face");
    },
    goBack(): boolean {
      const space = activeSpace();
      if (space === "face") {
        if (intelligentUi.hasActiveSession()) {
          intelligentUi.close("back_press");
          return true;
        }
        const currentStage = activeStage();
        if (currentStage !== null) {
          if (stageBackInterceptor?.()) {
            lastStageBackExitArmMs = 0;
            return true;
          }
          if (currentStage.presentation.confirmSystemBackExit) {
            const now = Date.now();
            if (now - lastStageBackExitArmMs > TOAST_DURATION_MS) {
              lastStageBackExitArmMs = now;
              notify(t("pluginStageBackConfirm"));
              return true;
            }
          }
          lastStageBackExitArmMs = 0;
          api.exitPluginStage();
          return true;
        }
        return false;
      }
      if (space === "plugins" && inspectedPluginId() !== null) {
        return api.popPluginInspect();
      }
      if (space === "home") {
        if (homeInspectedApplianceId() !== null) {
          api.setHomeInspectedApplianceId(null);
          return true;
        }
        if (homeSubView() === "video_login") {
          api.cancelXiaomiVideoLogin();
          return true;
        }
        if (homeSubView() === "services") {
          if (homeLoggingIn()) api.cancelHomeLogin();
          api.setHomeSubView("devices");
          return true;
        }
      }
      if (space === "tasks" && windowSize().width < 600 && task() !== undefined) {
        api.closeTask();
        return true;
      }
      const returnTarget = returnStack.pop();
      if (returnTarget && returnTarget.space !== space) {
        if (returnTarget.tasksSubView) tasksSubView.set(returnTarget.tasksSubView);
        if (returnTarget.scheduleSubView) scheduleSubView.set(returnTarget.scheduleSubView);
        if (returnTarget.space === "plugins") {
          inspectedPluginId.set(returnTarget.inspectedPluginId ?? null);
        }
        api.openSpace(returnTarget.space);
        return true;
      }
      api.backToFace();
      return true;
    },
    appearance: () => colorScheme(),
    appearanceMode: () => appearancePreference(),
    systemPermissions: () => systemPermissions(),
    refreshSystemPermissions: () => {
      markSpaceRefreshed("settings");
      return refreshSystemPermissions(false);
    },
    async openSystemAppSettings() {
      if (!remoteBridge) return false;
      return await remoteBridge.permissions.openSettings("app");
    },
    async openSystemSettingsFor(
      kind: HostSystemPermissionKind | "bluetooth" | "microphone" | "app" | "phone",
    ) {
      if (!remoteBridge) return false;
      return await remoteBridge.permissions.openSettings(kind);
    },
    async requestSystemPermission(kind: HostSystemPermissionKind) {
      const current = systemPermissions()[kind];
      if (
        current === "denied" ||
        current === "write_only" ||
        current === "read_only"
      ) {
        await remoteBridge?.permissions.openSettings(kind);
        return refreshSystemPermissions(true)[kind];
      }
      if (remoteBridge) {
        await remoteBridge.permissions.request(kind);
      }
      return refreshSystemPermissions(true)[kind];
    },
    taskApprovalMode: () => taskApprovalMode(),
    setTaskApprovalMode(mode: TaskApprovalMode) {
      taskApprovalModeTouched = true;
      taskApprovalMode.set(mode);
      runtime?.agent.setDefaultApprovalMode(mode);
      void Storage.setItem(TASK_APPROVAL_MODE_KEY, mode).catch((error) => {
        if (alive) fail(error);
      });
    },
    memoryDreamEnabled: () => memoryDreamEnabled(),
    setMemoryDreamEnabled(enabled: boolean) {
      if (!runtime) {
        fail(new Error("@looi:runtimeLocalStorageIsNotReady"));
        return;
      }
      const prev = memoryDreamEnabled();
      memoryDreamEnabled.set(enabled);
      try {
        const result = runtime.agent.setMemoryDreamEnabled(enabled, action()) as unknown;
        if (result && typeof result === "object" && "then" in result && typeof (result as Promise<unknown>).then === "function") {
          void (result as Promise<{ enabled?: boolean }>).then(
            (updated) => {
              if (alive && updated && typeof updated.enabled === "boolean") {
                memoryDreamEnabled.set(updated.enabled);
              }
            },
            (error) => {
              if (alive) {
                memoryDreamEnabled.set(prev);
                fail(error);
              }
            },
          );
        } else if (result && typeof result === "object" && "enabled" in result) {
          memoryDreamEnabled.set(Boolean((result as { enabled?: boolean }).enabled));
        }
      } catch (error) {
        memoryDreamEnabled.set(prev);
        fail(error);
      }
    },
    setAppearance(mode: AppearancePreference) {
      appearancePreferenceTouched = true;
      setColorScheme(mode);
      appearancePreference.set(mode);
      void Storage.setItem(APPEARANCE_PREFERENCE_KEY, mode).catch((error) => {
        if (alive) fail(error);
      });
    },
    decisionSettings: () => decisionSettings(),
    async saveDecisionSettings(input: Parameters<NativeRuntime["decision"]["save"]>[0]) {
      if (!runtime) throw new Error("@looi:runtimeLocalStorageIsNotReady");
      const prev = decisionSettings();
      if (prev && input && typeof input === "object") {
        const providerId = input.provider ?? prev.active;
        decisionSettings.set({
          ...prev,
          active: providerId,
          profiles: prev.profiles.map((p) =>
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
          ),
        });
      }
      try {
        const updated = await Promise.resolve(runtime.decision.save(input));
        if (alive && updated) {
          decisionSettings.set(updated);
          notify("@looi:runtimeModelSettingsSavedAndApplied", { tone: "success" });
        }
      } catch (error) {
        if (alive) {
          decisionSettings.set(prev);
          fail(error);
        }
        throw error;
      }
    },
    async configureOpenAiProApiServices(input: {
      apiKey: string;
      enableVoice: boolean;
      enableDecision: boolean;
    }): Promise<
      | { ok: true; enabledVoice: boolean; enabledDecision: boolean }
      | { ok: false; failure: OpenAiKeyVerificationFailure }
    > {
      if (!runtime) {
        return {
          ok: false,
          failure: {
            stage: "openai.key.validate",
            code: "ERR_RUNTIME_NOT_READY",
            reason: "@looi:runtimeLocalStorageIsNotReady",
          },
        };
      }
      if (!input.enableVoice && !input.enableDecision) {
        return {
          ok: false,
          failure: {
            stage: "openai.key.validate",
            code: "ERR_NO_TARGET_SELECTED",
            reason: "@looi:openAiGuideSelectAtLeastOne",
          },
        };
      }
      if (input.enableVoice && !voice) {
        return {
          ok: false,
          failure: {
            stage: "openai.key.validate",
            code: "ERR_VOICE_NOT_READY",
            reason: "@looi:runtimeVoiceIsNotReady",
          },
        };
      }
      const trimmedKey = input.apiKey.trim();
      const verified = (await (runtime as any).verifyOpenAiApiKey(trimmedKey)) as
        | { ok: true }
        | { ok: false; failure: OpenAiKeyVerificationFailure };
      if (!verified.ok) return verified;

      // Never overwrite vault("model").credentials.openai so Step 1's ChatGPT OAuth stays intact.
      const persistenceFailure = (
        stage: "openai.key.save_voice" | "openai.key.save_decision",
        fallbackCode: string,
        error: unknown,
      ): { ok: false; failure: OpenAiKeyVerificationFailure } => {
        const record = error && typeof error === "object" ? (error as { code?: unknown; cause?: unknown }) : undefined;
        const causeCode =
          record?.cause && typeof record.cause === "object"
            ? (record.cause as { code?: unknown }).code
            : undefined;
        const rawCode = causeCode ?? record?.code;
        const code =
          typeof rawCode === "string" || typeof rawCode === "number"
            ? rawCode
            : fallbackCode;
        const rawReason = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          failure: {
            stage,
            code,
            reason: redactSecret(rawReason, trimmedKey),
          },
        };
      };

      if (input.enableVoice && voice) {
        try {
          voice.selectProvider("openai");
          voice.configure(trimmedKey);
          syncVoiceConfig(voice.configuration());
          voiceState.set(voice.snapshot());
        } catch (error) {
          return persistenceFailure("openai.key.save_voice", "ERR_VOICE_SAVE", error);
        }
      }
      if (input.enableDecision) {
        try {
          decisionSettings.set(
            runtime.decision.save({
              provider: "openai",
              protocol: "openai",
              endpoint: decisionProviders.openai.endpoint,
              model: decisionProviders.openai.model,
              apiKey: trimmedKey,
            }),
          );
        } catch (error) {
          return persistenceFailure("openai.key.save_decision", "ERR_DECISION_SAVE", error);
        }
      }
      notify(
        input.enableVoice && input.enableDecision
          ? "@looi:openAiGuideServicesEnabledToast"
          : input.enableVoice
            ? "@looi:openAiGuideVoiceEnabledToast"
            : "@looi:openAiGuideDecisionEnabledToast",
      );
      return {
        ok: true,
        enabledVoice: input.enableVoice,
        enabledDecision: input.enableDecision,
      };
    },
    llm: () => localizedLlm(),
    oauth: () => ({ ...oauthFlow(), instructions: translateMessage(oauthFlow().instructions), error: translateMessage(oauthFlow().error) }),
    isProviderModelsRefreshing: (providerId: string) => (modelRefreshCounts()[providerId] ?? 0) > 0,
    providerVerification: (providerId: string): ConnectionVerificationState => {
      const state = providerVerification()[providerId];
      if (!state) return { status: "idle" };
      return {
        ...state,
        ...(state.error ? { error: translateMessage(state.error) } : {}),
      };
    },
    async testProviderConnection(
      input: Parameters<NativeRuntime["agent"]["models"]["testConnection"]>[0],
      options?: { signal?: AbortSignal },
    ) {
      if (!runtime) {
        return {
          ok: false as const,
          providerId: input.providerId,
          stage: "llm.test.validate",
          code: "ERR_NOT_READY",
          reason: "@looi:runtimeLocalStorageIsNotReady",
        };
      }
      const testingSaved = !input.apiKey?.trim();
      if (testingSaved) {
        setProviderVerification(input.providerId, { status: "testing" });
      }
      try {
        const result = await runtime.agent.models.testConnection(input, options);
        if (options?.signal?.aborted) return result;
        if (testingSaved) {
          if (result.ok) {
            setProviderVerification(input.providerId, { status: "verified" });
          } else {
            setProviderVerification(input.providerId, {
              status: "failed",
              error: scrubStoreSecret(result.reason, input.apiKey?.trim()),
              stage: result.stage,
              code: result.code,
            });
          }
        }
        return result;
      } catch (error) {
        const reason = scrubStoreSecret(
          error instanceof Error ? error.message : String(error),
          input.apiKey?.trim(),
        );
        if (testingSaved && !options?.signal?.aborted) {
          setProviderVerification(input.providerId, {
            status: "failed",
            error: reason,
            stage: "llm.test.request",
            code: "ERR_NETWORK",
          });
        }
        return {
          ok: false as const,
          providerId: input.providerId,
          stage: "llm.test.request",
          code: options?.signal?.aborted ? "ERR_ABORTED" : "ERR_NETWORK",
          reason,
        };
      }
    },
    async refreshProviderModels(providerId: string) {
      if (!runtime) return;
      modelRefreshCounts.set({ ...modelRefreshCounts(), [providerId]: (modelRefreshCounts()[providerId] ?? 0) + 1 });
      try {
        const snap = await runtime.agent.models.refreshModels(providerId);
        llmSnapshot.set(snap);
        const channel = snap.brands
          .flatMap((brand) => brand.channels)
          .find((ch) => ch.providerId === providerId);
        if (channel && (channel.hasApiKey || channel.hasOAuth)) {
          if (channel.modelsFetched && !channel.modelsError) {
            setProviderVerification(providerId, { status: "verified" });
          } else if (channel.modelsError) {
            setProviderVerification(providerId, {
              status: "failed",
              error: scrubStoreSecret(channel.modelsError),
            });
          }
        }
      } catch (error) {
        llmSnapshot.set(runtime.agent.models.snapshot());
        const reason = scrubStoreSecret(
          error instanceof Error ? error.message : "@looi:runtimeCouldNotLoadOnlineModels",
        );
        setProviderVerification(providerId, {
          status: "failed",
          error: reason,
          stage: "llm.models.refresh",
          code: "ERR_REFRESH_MODELS",
        });
      } finally {
        modelRefreshCounts.set({ ...modelRefreshCounts(), [providerId]: Math.max(0, (modelRefreshCounts()[providerId] ?? 1) - 1) });
      }
    },
    async saveProviderApiKey(
      input: Parameters<NativeRuntime["agent"]["models"]["saveApiKey"]>[0],
    ) {
      if (!runtime) throw new Error("@looi:runtimeLocalStorageIsNotReady");
      const snap = await runtime.agent.models.saveApiKey(input, action());
      llmSnapshot.set(snap);
      setProviderVerification(input.providerId, { status: "unverified" });
      decisionSettings.set(runtime.decision.snapshot());
      const refreshedVoice = voice?.refreshCredentials(canAutoStandby(), input.providerId);
      if (refreshedVoice) syncVoiceConfig(refreshedVoice);
      else {
        voiceConfigured.set(false);
        voiceConfiguredProviders.set({});
        voiceKeyHint.set("");
      }
      // Non-blocking post-save verification probe for all providers including "custom".
      void api.refreshProviderModels(input.providerId);
      status.set("@looi:runtimeStandingBy");
      notify("@looi:runtimeModelSettingsSavedAndApplied");
    },
    async selectActiveModel(
      providerId: string,
      modelId: string,
      addCustomModel?: boolean,
    ) {
      const prevSnap = llmSnapshot();
      try {
        if (!runtime) throw new Error("@looi:runtimeLocalStorageIsNotReady");
        if (prevSnap.active) {
          llmSnapshot.set({
            ...prevSnap,
            active: { ...prevSnap.active, providerId, modelId },
          });
        }
        const snap = await runtime.agent.models.selectActive(
          { providerId, modelId, addCustomModel },
          action(),
        );
        llmSnapshot.set(snap);
        notify(uiMessage("switchedModel", { model: modelId }), { tone: "success" });
      } catch (error) {
        llmSnapshot.set(prevSnap);
        fail(error);
      }
    },
    turnModelOverride: () => turnModelOverride(),
    setTurnModelOverride(binding: TierModelBinding | null) {
      turnModelOverride.set(binding);
    },
    affectedTiersForPlugin(pluginId: string): AgentModelTier[] {
      if (!runtime) return [];
      const res = runtime.agent.models.getAffectedTiersForPlugin(pluginId) as
        | { affectedTiers?: AgentModelTier[] }
        | AgentModelTier[]
        | undefined;
      if (Array.isArray(res)) return res;
      return res?.affectedTiers ?? [];
    },
    async setTierModel(tier: AgentModelTier, binding: TierModelBinding) {
      const prevSnap = llmSnapshot();
      try {
        if (!runtime) throw new Error("@looi:runtimeLocalStorageIsNotReady");
        const prevResolved = prevSnap.resolvedTiers?.[tier];
        llmSnapshot.set({
          ...prevSnap,
          tiers: {
            ...prevSnap.tiers,
            [tier]: binding,
          },
          resolvedTiers: {
            ...prevSnap.resolvedTiers,
            [tier]: {
              ...(prevResolved ?? { tier }),
              tier,
              binding,
              source: "explicit",
              explicitUnavailable: false,
            },
          },
        });
        const snap = await runtime.agent.models.setTierModel(
          { tier, binding },
          action(),
        );
        llmSnapshot.set(snap);
        notify(
          t("tierBindingSaved", {
            tier: t(tier === "main" ? "tierMainTitle" : tier === "subagent" ? "tierSubagentTitle" : "tierSmallTitle"),
          }),
          { tone: "success" },
        );
      } catch (error) {
        llmSnapshot.set(prevSnap);
        fail(error);
      }
    },
    async clearTierModel(tier: AgentModelTier) {
      const prevSnap = llmSnapshot();
      const prevBinding = prevSnap.tiers[tier];
      const tierLabel = t(
        tier === "main" ? "tierMainTitle" : tier === "subagent" ? "tierSubagentTitle" : "tierSmallTitle",
      );
      try {
        if (!runtime) throw new Error("@looi:runtimeLocalStorageIsNotReady");
        if (prevBinding) {
          llmSnapshot.set({
            ...prevSnap,
            tiers: {
              ...prevSnap.tiers,
              [tier]: undefined,
            },
          });
        }
        const snap = await runtime.agent.models.clearTierModel(tier, action());
        llmSnapshot.set(snap);
        if (prevBinding) {
          notify(t("modelTierResetUndo", { tier: tierLabel }), {
            tone: "info",
            action: {
              label: t("undo"),
              onPress: () => {
                void api.setTierModel(tier, prevBinding);
              },
            },
          });
        } else {
          notify(t("tierBindingCleared", { tier: tierLabel }));
        }
      } catch (error) {
        llmSnapshot.set(prevSnap);
        fail(error);
      }
    },
    async setTierFallbackPolicy(tier: AgentModelTier, policy?: TierFallbackPolicy) {
      const prevSnap = llmSnapshot();
      try {
        if (!runtime) throw new Error("@looi:runtimeLocalStorageIsNotReady");
        llmSnapshot.set({
          ...prevSnap,
          tiers: {
            ...prevSnap.tiers,
            fallbackPolicies: {
              ...prevSnap.tiers.fallbackPolicies,
              [tier]: policy,
            },
          },
        });
        const snap = await runtime.agent.models.setTierFallbackPolicy(
          { tier, policy },
          action(),
        );
        llmSnapshot.set(snap);
      } catch (error) {
        llmSnapshot.set(prevSnap);
        fail(error);
        throw error;
      }
    },
    removeTierFallbackWithUndo(
      tier: AgentModelTier,
      index: number,
      modelLabel?: string,
    ) {
      const prevPolicy = llmSnapshot().tiers.fallbackPolicies?.[tier];
      if (!prevPolicy) return;
      const removed = prevPolicy.candidates[index];
      const label =
        modelLabel || (removed ? `${removed.providerId} / ${removed.modelId}` : "");
      const nextCandidates = prevPolicy.candidates.filter((_, idx) => idx !== index);
      const nextPolicy: TierFallbackPolicy = {
        candidates: nextCandidates,
        autoFallback: prevPolicy.autoFallback,
      };
      void api.setTierFallbackPolicy(tier, nextPolicy).then(
        () => {
          notify(t("modelFallbackRemovedUndo", { model: label }), {
            tone: "info",
            action: {
              label: t("undo"),
              onPress: () => {
                void api.setTierFallbackPolicy(tier, prevPolicy).catch(() => {});
              },
            },
          });
        },
        () => {
          // `setTierFallbackPolicy` already rolled back and reported the real error toast.
        },
      );
    },
    async removeProviderCredential(providerId: string) {
      try {
        if (!runtime) throw new Error("@looi:runtimeLocalStorageIsNotReady");
        const snap = await runtime.agent.models.removeCredential(
          providerId,
          action(),
        );
        llmSnapshot.set(snap);
        setProviderVerification(providerId, undefined);
        decisionSettings.set(runtime.decision.snapshot());
        const refreshedVoice = voice?.refreshCredentials(canAutoStandby(), providerId);
        if (refreshedVoice) syncVoiceConfig(refreshedVoice);
        else {
          voiceConfigured.set(false);
          voiceConfiguredProviders.set({});
          voiceKeyHint.set("");
        }
        notify("@looi:runtimeProviderCredentialsRemoved");
      } catch (error) {
        fail(error);
      }
    },
    async startProviderOAuth(providerId: string, onBrowserReady?: (url: string) => void) {
      if (!runtime) {
        fail(new Error("@looi:runtimeLocalStorageIsNotReady"));
        return;
      }
      const attempt = ++oauthAttempt;
      oauthFlow.set({
        running: true,
        providerId,
        kind: "progress",
        userCode: "",
        url: "",
        instructions: "@looi:runtimeStartingAuthorization",
        error: "",
      });
      try {
        const snap = await runtime.agent.models.startOAuth(
          providerId,
          action(),
          (ev: LlmOAuthUiEvent) => {
            if (!alive || attempt !== oauthAttempt) return;
            const current = oauthFlow();
            if (ev.kind === "device_code") {
              oauthFlow.set({
                ...current,
                running: true,
                providerId,
                kind: "device_code",
                userCode: ev.userCode,
                url: ev.verificationUri,
                instructions: "",
                error: "",
              });
            } else if (ev.kind === "auth_url") {
              oauthFlow.set({
                ...current,
                running: true,
                providerId,
                kind: "auth_url",
                url: ev.url,
                instructions: ev.instructions ?? "",
                error: "",
              });
            } else if (ev.kind === "awaiting_callback") {
              oauthFlow.set({
                ...current,
                running: true,
                providerId,
                kind: "awaiting_callback",
                callbackPlaceholder: ev.placeholder,
                instructions: ev.message,
                error: "",
              });
              if (current.url) onBrowserReady?.(current.url);
            } else if (ev.kind === "progress") {
              oauthFlow.set({
                ...current,
                running: true,
                providerId,
                kind: "progress",
                instructions: ev.message,
                error: "",
              });
            }
          },
        );
        if (!alive || attempt !== oauthAttempt) return;
        llmSnapshot.set(snap);
        oauthFlow.set({
          running: false,
          providerId: "",
          kind: "idle",
          userCode: "",
          url: "",
          instructions: "",
          error: "",
        });
        status.set("@looi:runtimeStandingBy");
        notify("@looi:runtimeAccountAuthorized");
      } catch (error) {
        if (!alive || attempt !== oauthAttempt) return;
        const text = error instanceof Error ? error.message : String(error);
        const isCancelled = text === "@looi:runtimeSigninCancelled" ||
          (error instanceof Error && error.name === "AbortError");
        if (isCancelled) {
          oauthFlow.set({
            running: false,
            providerId: "",
            kind: "idle",
            userCode: "",
            url: "",
            instructions: "",
            error: "",
          });
        } else {
          const detail = oauthErrorDetail(error, text);
          oauthFlow.set({
            ...oauthFlow(),
            running: false,
            error: detail,
          });
          fail(detail);
        }
      }
    },
    async submitProviderOAuthCallback(callbackUrl: string) {
      const attempt = oauthAttempt;
      try {
        if (!runtime) throw new Error("@looi:runtimeLocalRuntimeIsNotReady");
        await runtime.agent.models.submitOAuthCallback(callbackUrl);
        if (!alive || attempt !== oauthAttempt || !oauthFlow().running) return;
        oauthFlow.set({ ...oauthFlow(), error: "" });
      } catch (error) {
        if (!alive || attempt !== oauthAttempt || !oauthFlow().running) return;
        const text = error instanceof Error ? error.message : String(error);
        const detail = oauthErrorDetail(error, text);
        oauthFlow.set({ ...oauthFlow(), error: detail });
        notify(detail);
      }
    },
    cancelProviderOAuth() {
      ++oauthAttempt;
      try {
        runtime?.agent.models.cancelOAuth();
      } catch {}
      oauthFlow.set({
        running: false,
        providerId: "",
        kind: "idle",
        userCode: "",
        url: "",
        instructions: "",
        error: "",
      });
    },
    voiceState: () => ({ ...voiceState(), error: translateMessage(voiceState().error) }),
    voiceConversationId: () => voiceConversationId(),
    voiceConversationMessages: () => voiceConversationMessages(),
    voiceAudioLevel: () => voiceAudioLevel(),
    voiceConfigured: () => voiceConfigured(),
    isVoiceProviderConfigured: (providerId: string) =>
      providerId === voiceProviderId()
        ? voiceConfigured()
        : Boolean(voiceConfiguredProviders()[providerId]),
    voiceKeyHint: () => voiceKeyHint(),
    voiceId: () => voiceId(),
    voiceProviderId: () => voiceProviderId(),
    voiceProviderLabel: () =>
      translateMessage(
        voice?.configuration().providerLabel ??
          voiceProviderLabel(voiceProviderId()),
      ),
    selectVoiceProvider(providerId: string): Promise<void> | void {
      const prevProvider = voiceProviderId();
      voiceProviderId.set(providerId);
      if (!voice) return;
      stopLocalTtsInternal();
      const pending = syncVoiceConfig(voice.selectProvider(providerId));
      voiceState.set(voice.snapshot());
      if (pending) {
        return pending
          .then(() => {
            if (alive && voice) voiceState.set(voice.snapshot());
          })
          .catch((error) => {
            if (alive) {
              voiceProviderId.set(prevProvider);
              fail(error);
            }
          });
      }
    },
    cascadedConfig: () => cascadedConfig(),
    cascadedModels: () => cascadedModels(),
    cascadedStage: () => cascadedStage(),
    async releaseCascadedModelMemory() {
      if (!voice) throw new Error("@looi:runtimeVoiceIsNotReady");
      await voice.releaseCascadedModelMemory();
    },
    updateCascadedConfig(patch: Partial<CascadedVoiceConfig>): Promise<void> | void {
      if (!voice) throw new Error("@looi:runtimeVoiceIsNotReady");
      const prevConfig = cascadedConfig();
      cascadedConfig.update((prev) => ({
        ...prev,
        ...(patch.localAsrModel !== undefined ? { localAsrModel: patch.localAsrModel } : {}),
        ...(patch.asrMode !== undefined ? { asrMode: patch.asrMode } : {}),
        ...(patch.llmOverride !== undefined ? { llmOverride: patch.llmOverride } : {}),
        ...(patch.ttsSource !== undefined ? { ttsSource: patch.ttsSource } : {}),
        ...(patch.pausePreset !== undefined ? { pausePreset: patch.pausePreset } : {}),
        ...(patch.streamingSubtitleEnabled !== undefined
          ? { streamingSubtitleEnabled: patch.streamingSubtitleEnabled }
          : {}),
      }));
      const next = voice.setCascadedConfig(patch) as unknown as
        | VoiceConfigurationSnapshot
        | CascadedVoiceConfigurationSnapshot
        | Promise<VoiceConfigurationSnapshot | CascadedVoiceConfigurationSnapshot>
        | undefined;
      if (next && typeof next === "object" && "then" in next && typeof next.then === "function") {
        return Promise.resolve(next).then(
          (resolved) => {
            if (alive) applyCascadedOrVoiceSnapshot(resolved);
          },
          (error) => {
            if (alive) {
              cascadedConfig.set(prevConfig);
              fail(error);
            }
            throw error;
          },
        );
      }
      applyCascadedOrVoiceSnapshot(
        next as VoiceConfigurationSnapshot | CascadedVoiceConfigurationSnapshot | undefined,
      );
    },
    async refreshCascadedModels() {
      if (!voice) return null;
      const snap = await voice.cascadedModelsStatus();
      if (alive) {
        cascadedModels.set(snap);
        syncVoiceConfig(voice.configuration());
      }
      return snap;
    },
    async downloadCascadedModel(id: CascadedModelId) {
      if (!voice) throw new Error("@looi:runtimeVoiceIsNotReady");
      try {
        const snap = await voice.downloadCascadedModel(id);
        if (alive) {
          cascadedModels.set(snap);
          syncVoiceConfig(voice.configuration());
        }
      } catch (error) {
        if (alive) {
          await voice.cascadedModelsStatus().then((snap) => {
            if (alive) {
              cascadedModels.set(snap);
              if (voice) syncVoiceConfig(voice.configuration());
            }
          }).catch(() => {});
        }
        throw error;
      }
    },
    async cancelCascadedModelDownload(id: CascadedModelId) {
      if (!voice) return;
      const snap = await voice.cancelCascadedModelDownload(id);
      if (alive) {
        cascadedModels.set(snap);
        syncVoiceConfig(voice.configuration());
      }
    },
    async deleteCascadedModel(id: CascadedModelId) {
      if (!voice) return;
      const snap = await voice.deleteCascadedModel(id);
      if (alive) {
        cascadedModels.set(snap);
        syncVoiceConfig(voice.configuration());
      }
    },
    async startVoice() {
      api.dismissWakeGuide();
      stopLocalTtsInternal();
      try {
        await voice?.start();
      } catch (error) {
        fail(error);
      }
    },
    async previewVoice(voiceIdDraft?: string) {
      stopLocalTtsInternal();
      try {
        await voice?.preview({ voiceId: voiceIdDraft });
      } catch (error) {
        fail(error);
      }
    },
    async retryVoiceWake() {
      stopLocalTtsInternal();
      if (voice) standbyArmed = true;
      await voice?.enterStandby();
    },
    async restartVoiceSession() {
      api.dismissWakeGuide();
      stopLocalTtsInternal();
      try {
        await voice?.restartSession();
      } catch (error) {
        fail(error);
      }
    },
    localTtsState: () => localTtsState(),
    refreshLocalTts() {
      localTts?.refresh();
    },
    configureLocalTts(patch: Partial<LocalTtsPreferences>) {
      if (!localTts) return;
      void localTts.configure(patch).catch(fail);
    },
    async installLocalTtsPack(
      packId: LocalTtsPackId,
      options?: { url?: string; sha256?: string; bearerToken?: string },
    ): Promise<LocalTtsOpResult | undefined> {
      if (!localTts) return undefined;
      return localTts.installPack(packId, options);
    },
    cancelLocalTtsDownload() {
      localTts?.cancelDownload();
    },
    async removeLocalTtsPack(
      packId: LocalTtsPackId,
    ): Promise<LocalTtsOpResult | undefined> {
      if (!localTts) return undefined;
      return localTts.removePack(packId);
    },
    async unloadLocalTtsModel() {
      if (!localTts) return;
      await localTts.unloadModel();
    },
    async previewLocalTts(
      options?: LocalTtsSpeakOptions & { sampleText?: string },
    ): Promise<LocalTtsSpeakResult | undefined> {
      if (!localTts) return undefined;
      const callId = ++localTtsNextCallId;
      localTtsActiveCallIds.add(callId);
      localTtsBusy.set(true);
      try {
        return await localTts.preview(options);
      } finally {
        localTtsActiveCallIds.delete(callId);
        if (localTtsActiveCallIds.size === 0) localTtsBusy.set(false);
      }
    },
    async speakLocalTts(
      text: string,
      options?: LocalTtsSpeakOptions,
    ): Promise<LocalTtsSpeakResult | undefined> {
      if (!localTts) return undefined;
      const callId = ++localTtsNextCallId;
      localTtsActiveCallIds.add(callId);
      localTtsBusy.set(true);
      try {
        return await localTts.speak(text, options);
      } finally {
        localTtsActiveCallIds.delete(callId);
        if (localTtsActiveCallIds.size === 0) localTtsBusy.set(false);
      }
    },
    stopLocalTts() {
      stopLocalTtsInternal();
    },
    stopVoice() {
      voice?.endSession();
      void stopBodyNow();
    },
    setWakeEnabled(enabled: boolean) {
      wakePreferenceTouched = true;
      const prev = voiceState().wakeEnabled;
      voiceState.update((previous) => ({ ...previous, wakeEnabled: enabled }));
      if (!voice) return;
      try {
        const res = voice.setWakeEnabled(enabled, {
          autoStandby: canAutoStandby(),
        }) as unknown;
        if (res && typeof res === "object" && "then" in res) {
          void (res as Promise<unknown>).catch((error) => {
            if (alive) {
              voiceState.update((previous) => ({ ...previous, wakeEnabled: prev }));
              fail(error);
            }
          });
        }
      } catch (error) {
        voiceState.update((previous) => ({ ...previous, wakeEnabled: prev }));
        fail(error);
      }
    },
    setWakeAutoTurnEnabled(enabled: boolean) {
      wakeAutoTurnTouched = true;
      const prev = voiceState().wakeAutoTurnEnabled;
      voiceState.update((previous) => ({ ...previous, wakeAutoTurnEnabled: enabled }));
      runtime?.wakeOrientation.setEnabled(enabled);
      if (!voice) return;
      try {
        const res = voice.setWakeAutoTurnEnabled(enabled) as unknown;
        if (res && typeof res === "object" && "then" in res) {
          void (res as Promise<unknown>).catch((error) => {
            if (alive) {
              voiceState.update((previous) => ({ ...previous, wakeAutoTurnEnabled: prev }));
              fail(error);
            }
          });
        }
      } catch (error) {
        voiceState.update((previous) => ({ ...previous, wakeAutoTurnEnabled: prev }));
        fail(error);
      }
    },
    setWakeAckMode(mode: "voice" | "chime" | "off") {
      wakeAckModeTouched = true;
      const prev = voiceState().wakeAckMode;
      voiceState.update((previous) => ({ ...previous, wakeAckMode: mode }));
      if (!voice) return;
      try {
        const res = voice.setWakeAckMode(mode) as unknown;
        if (res && typeof res === "object" && "then" in res) {
          void (res as Promise<unknown>).catch((error) => {
            if (alive) {
              voiceState.update((previous) => ({ ...previous, wakeAckMode: prev }));
              fail(error);
            }
          });
        }
      } catch (error) {
        voiceState.update((previous) => ({ ...previous, wakeAckMode: prev }));
        fail(error);
      }
    },
    muteVoice(value: boolean) {
      voiceState.update((previous) => ({ ...previous, muted: value }));
      voice?.mute(value);
    },
    interruptVoice() {
      voice?.interrupt();
      void stopBodyNow();
    },
    voiceVerification: (providerId = voiceProviderId()): ConnectionVerificationState => {
      const state = voiceVerification()[providerId];
      if (!state) return { status: "idle" };
      return {
        ...state,
        ...(state.error ? { error: translateMessage(state.error) } : {}),
      };
    },
    async testVoiceConnection(
      input: { providerId?: string; apiKey?: string } = {},
      options?: { signal?: AbortSignal },
    ) {
      const targetProviderId = input.providerId?.trim() || voiceProviderId();
      if (!voice) {
        return {
          ok: false as const,
          providerId: targetProviderId,
          stage: "voice.test.validate",
          code: "ERR_NOT_READY",
          reason: "@looi:runtimeVoiceIsNotReady",
        };
      }
      const testingSaved = !input.apiKey?.trim();
      if (testingSaved) {
        setVoiceVerification(targetProviderId, { status: "testing" });
      }
      try {
        const result = await voice.testConnection(
          { providerId: targetProviderId, ...(input.apiKey?.trim() ? { apiKey: input.apiKey.trim() } : {}) },
          options,
        );
        if (options?.signal?.aborted) return result;
        if (testingSaved) {
          if (result.ok) {
            setVoiceVerification(targetProviderId, { status: "verified" });
          } else {
            setVoiceVerification(targetProviderId, {
              status: "failed",
              error: scrubStoreSecret(result.reason, input.apiKey?.trim()),
              stage: result.stage,
              code: result.code,
            });
          }
        }
        return result;
      } catch (error) {
        const reason = scrubStoreSecret(
          error instanceof Error ? error.message : String(error),
          input.apiKey?.trim(),
        );
        if (testingSaved && !options?.signal?.aborted) {
          setVoiceVerification(targetProviderId, {
            status: "failed",
            error: reason,
            stage: "voice.test.connect",
            code: "ERR_VOICE_CONNECT",
          });
        }
        return {
          ok: false as const,
          providerId: targetProviderId,
          stage: "voice.test.connect",
          code: options?.signal?.aborted ? "ERR_ABORTED" : "ERR_VOICE_CONNECT",
          reason,
        };
      }
    },
    configureVoice(key: string): Promise<void> | void {
      if (!voice) throw new Error("@looi:runtimeVoiceIsNotReady");
      stopLocalTtsInternal();
      const targetProviderId = voiceProviderId();
      setVoiceVerification(targetProviderId, { status: "unverified" });
      const next = voice.configure(key) as unknown as
        | VoiceConfigurationSnapshot
        | Promise<VoiceConfigurationSnapshot>
        | void;
      const synced = syncVoiceConfig(next ?? voice.configuration());
      // Non-blocking post-save verification probe after credentials persist.
      const triggerProbe = () => {
        if (alive && targetProviderId !== "cascaded") {
          void api.testVoiceConnection({ providerId: targetProviderId });
        }
      };
      if (synced && typeof synced === "object" && "then" in synced) {
        return synced.then(() => {
          triggerProbe();
        });
      }
      triggerProbe();
      return synced;
    },
    clearVoiceCredentials(): Promise<void> | void {
      if (!voice) throw new Error("@looi:runtimeVoiceIsNotReady");
      stopLocalTtsInternal();
      setVoiceVerification(voiceProviderId(), undefined);
      const next = voice.clearCredentials() as unknown as
        | VoiceConfigurationSnapshot
        | Promise<VoiceConfigurationSnapshot>
        | void;
      return syncVoiceConfig(next ?? voice.configuration());
    },
    configureVoiceId(id: string): Promise<void> | void {
      if (!voice) throw new Error("@looi:runtimeVoiceIsNotReady");
      const prevId = voiceId();
      voiceId.set(id);
      const next = voice.configureVoiceId(id) as unknown as
        | VoiceConfigurationSnapshot
        | Promise<VoiceConfigurationSnapshot>
        | void;
      const synced = syncVoiceConfig(next ?? voice.configuration());
      if (synced) {
        return synced.catch((error) => {
          if (alive) {
            voiceId.set(prevId);
            fail(error);
          }
          throw error;
        });
      }
    },
    agentToolInventory: () => ({
      voice: voice?.toolInventory(),
      foreground: runtime?.agent.taskToolInventory(true),
      background: runtime?.agent.taskToolInventory(false),
    }),
    ready: () => ready(),
    bootState: () => bootState(),
    bootError: () => bootError(),
    retryBootstrap: () => {
      if (bootState() !== "failed") return;
      void runBootstrap();
    },
    messageTone: () => messageTone(),
    lastSentPrompt: () => lastSentPrompt(),
    retryLastPrompt: () => {
      const prompt = lastSentPrompt().trim();
      if (!prompt || foregroundBusy()) return;
      void api.send(prompt);
    },
    busy: () => busy(),
    foregroundBusy: () => foregroundBusy(),
    toast: () => toastCtrl.toastText(),
    activeToast: () => toastCtrl.activeToast(),
    activeToastDetail: () => toastCtrl.toastDetail(),
    faceToastItem: () => toastCtrl.faceToastItem(),
    managementToastItem: () => toastCtrl.managementToastItem(),
    stageToast: () => toastCtrl.faceToast(),
    managementToast: () => toastCtrl.managementToast(),
    clearToast: () => clearToast(true),
    notify,
    notifyError,
    notifyWarning,
    notifySuccess,
    scheduleUndoableAction: <T = void>(opts: UndoableActionOptions<T>) =>
      toastCtrl.scheduleUndoableAction(opts),
    flushPendingUndo: () => toastCtrl.flushPendingUndo(),
    wakeGuideDismissed: () => wakeGuideDismissed(),
    dismissWakeGuide() {
      if (wakeGuideTouched && wakeGuideDismissed()) return;
      wakeGuideTouched = true;
      wakeGuideDismissed.set(true);
      void Storage.setItem(WAKE_GUIDE_DISMISSED_KEY, "true").catch(fail);
    },
    status: () => translateMessage(
      foregroundBusy()
        ? status()
        : voiceState().phase === "connecting"
          ? "@looi:runtimeConnectingLive"
          : voiceState().phase === "speaking"
            ? "@looi:runtimeLooiIsSpeaking"
            : voiceState().phase === "listening"
              ? voiceState().muted
                ? "@looi:runtimeVoiceMuted"
                : "@looi:runtimeListeningLive"
              : status()),
    message: () => translateMessage(message()),
    face: () => face(),
    homeConfiguration: () => homeConfiguration(),
    homeConnection: () => homeConnection(),
    homeDevices: () => homeDevices(),
    homeDashboard: () => homeDashboard(),
    homeLoading: () => homeLoading(),
    homeRefreshing: () => homeRefreshing(),
    homeSubView: () => homeSubView(),
    setHomeSubView(view: HomeSubView) {
      if (homeSubView() === "video_login" && view !== "video_login") videoAccount.cancel();
      homeSubView.set(view);
      if (view !== "devices") {
        homeLayoutEditing.set(null);
        homeInspectedApplianceId.set(null);
      }
    },
    xiaomiVideoAuth: () => xiaomiVideoAuth(),
    xiaomiVideoLogin: () => xiaomiVideoLogin(),
    startXiaomiVideoLogin() {
      const currentSub = homeSubView();
      if (currentSub !== "video_login") {
        videoLoginReturnSubView.set(currentSub);
      }
      videoAccount.start(homeConfiguration().region || "cn");
      homeSubView.set("video_login");
    },
    cancelXiaomiVideoLogin() {
      videoAccount.cancel();
      const target = videoLoginReturnSubView();
      homeSubView.set(target === "video_login" ? "services" : target);
    },
    submitVideoCredentials: (params: { account: string; password?: string; region?: string }) => videoAccount.credentials(params),
    refreshVideoCaptcha: () => videoAccount.refreshCaptcha(),
    submitVideoCaptcha: (code: string) => videoAccount.answer(code),
    sendVideoSms: () => videoAccount.resend(),
    submitVideoTwoFactor: (code: string) => videoAccount.answer(code),
    resumeVideoLogin: () => videoAccount.resume(),
    async disconnectXiaomiVideo() {
      stopHomeCamera();
      await videoAccount.disconnect();
      cameraRetry.update(value => value + 1);
    },
    homeSelectedRoom: () => homeSelectedRoom(),
    homeOverviewCollapsed: () => homeOverviewCollapsed(),
    setHomeOverviewCollapsed: (collapsed: boolean) => homeOverviewCollapsed.set(collapsed),
    setHomeSelectedRoom(room: string) {
      homeSelectedRoom.set(room);
      const editingRoom = homeLayoutEditing();
      if (editingRoom && room !== "all" && editingRoom !== room) {
        homeLayoutEditing.set(null);
      }
    },
    homeLayoutEditing: () => homeLayoutEditing(),
    setHomeLayoutEditing(roomName: string | null) {
      homeLayoutEditing.set(roomName);
    },
    homeInspectedApplianceId: () => homeInspectedApplianceId(),
    setHomeInspectedApplianceId(id: string | null) {
      homeInspectedApplianceId.set(id);
    },
    homeCamera: () => homeCamera(),
    homeCameraPtzBusy: () => homeCameraPtzBusy(),
    toggleHomeCameraAudio() {
      const { sessionId, audio } = homeCamera();
      if (!sessionId || !remoteBridge) return;
      const enabled = audio !== "waiting" && audio !== "playing";
      try {
        remoteBridge.video.setPreviewAudio(sessionId, enabled);
        homeCamera.update(state => ({ ...state, audio: enabled ? "waiting" : "off", audioError: undefined }));
      } catch (error) {
        homeCamera.update(state => ({ ...state, audio: "off", audioError: String(error) }));
      }
    },
    retryHomeCamera() {
      cameraRetry.update((value) => value + 1);
    },
    async panTiltHomeCamera(did: string, direction: "left" | "right" | "up" | "down") {
      if (homeCameraPtzBusy()) return;
      homeCameraPtzBusy.set(direction);
      try {
        if (!runtime || homeConnection()?.simulation || did.startsWith("sim_")) {
          await new Promise((resolve) => setTimeout(resolve, 280));
          return;
        }
        await runtime.home.panTiltCamera(did, direction, action());
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        notify(msg.includes("camera_login_required")
          ? `请先在「服务绑定」登录小米视频账号后再控制云台：${msg}`
          : msg);
      } finally {
        if (alive) homeCameraPtzBusy.set(null);
      }
    },
    homeCameraState(event: CameraVideoState) {
      if (homeCamera().sessionId !== event.sessionId) return;
      if (event.failure || event.closed) {
        stopHomeCamera();
        homeCamera.set({ phase: "error", sessionId: null, seconds: 0, buffering: false, error: event.failure ?? "camera_session_closed" });
        return;
      }
      const audioState = remoteBridge?.video.previewAudioState(event.sessionId) ?? "off";
      const audio = audioState === "waiting" || audioState === "playing" ? audioState : "off";
      const audioError = audioState === audio ? undefined : audioState;
      homeCamera.update(state => {
        const progress = event.frames > (state.frames ?? 0);
        const firstTimestampMs = state.firstTimestampMs ?? (event.frames > 0 ? event.timestampMs : undefined);
        return { ...state, audio, audioError, width:event.width, height:event.height, frames:event.frames, firstTimestampMs,
          seconds:firstTimestampMs === undefined ? 0 : Math.max(0,(event.timestampMs-firstTimestampMs)/1000),
          phase:event.displayed === true ? "playing" : event.frames > 0 ? "prepared" : "loading",
          buffering:event.frames > 0 && !progress && Date.now()-(state.progressAt ?? Date.now()) > 2000,
          preparedAt:state.preparedAt ?? (event.frames > 0 ? Date.now() : undefined),
          progressAt:progress ? Date.now() : state.progressAt };
      });
    },
    homeLoggingIn: () => homeLoggingIn(),
    cancelHomeLogin() {
      homeLogin?.cancel();
    },
    async loginMiot(region: HomeConfiguration["region"]) {
      stopHomeCamera();
      if (!runtime || !homeLogin) throw new Error("@looi:runtimeLocalRuntimeIsNotReady");
      homeLoggingIn.set(true);
      stopLocalTtsInternal();
      voice?.stop();
      homeDevices.set({});
      try {
        const connection = await homeLogin.start(region, action());
        homeConnection.set(connection);
        if (connection.configured && connection.connectionId) {
          homeSubView.set("devices");
        }
      } finally {
        homeLoggingIn.set(false);
        if (alive) {
          await syncHomeDashboard();
        }
      }
    },
    async logoutMiot() {
      stopHomeCamera();
      if (!runtime) throw new Error("@looi:runtimeLocalRuntimeIsNotReady");
      homeLogin?.cancel();
      await runtime.home.logoutMiot(action());
      await videoAccount.disconnect();
      homeDevices.set({});
      await syncHomeDashboard();
    },
    async configureHome(value: Parameters<NativeRuntime["home"]["configure"]>[0]) {
      stopHomeCamera();
      homeLogin?.cancel();
      if (!runtime) throw new Error("@looi:runtimeLocalRuntimeIsNotReady");
      homeDevices.set({});
      try {
        homeConfiguration.set(await runtime.home.configure(value, action()));
      } finally {
        await syncHomeDashboard();
      }
    },
    async connectHome() {
      stopHomeCamera();
      if (!runtime) throw new Error("@looi:runtimeLocalRuntimeIsNotReady");
      await withHomeLoading(async () => {
        homeDevices.set({});
        try {
          homeConnection.set(await runtime!.home.connect());
        } finally {
          await syncHomeDashboard(true);
        }
      });
    },
    disableHomeWithUndo() {
      if (!runtime) return;
      const prevConfig = homeConfiguration();
      const prevDashboard = homeDashboard();
      if (prevConfig.mode === "disabled") return;
      toastCtrl.scheduleUndoableAction({
        label: t("homeDisabledUndo"),
        undoLabel: t("undo"),
        scope: "management",
        applyOptimistic: () => {
          homeConfiguration.set({
            ...prevConfig,
            mode: "disabled",
            enabledSources: {
              direct_miot: false,
              external_ha: false,
              simulation: false,
            },
          });
        },
        rollback: () => {
          homeConfiguration.set(prevConfig);
          homePowerState.replaceDashboard(
            prevDashboard,
            homeConnection()?.connectionId ?? null,
          );
        },
        commit: async () => {
          await api.configureHome({ mode: "disabled" });
        },
        onCommitError: (cause) => {
          if (alive) fail(cause);
        },
      });
    },
    async refreshHomeDashboard() {
      if (!runtime || homeRefreshing()) return;
      homeRefreshing.set(true);
      try {
        await withHomeLoading(async () => {
          try {
            if (!runtime!.home.connection()?.healthy && runtime!.home.configuration().mode !== "disabled") {
              homeConnection.set(await runtime!.home.connect());
            }
          } catch (error) {
            if (alive) fail(error);
          }
          await syncHomeDashboard();
        });
      } finally {
        if (alive) homeRefreshing.set(false);
      }
    },
    async setHomeSourceEnabled(source: HomeSourceId, enabled: boolean) {
      stopHomeCamera();
      if (!runtime) throw new Error("@looi:runtimeLocalRuntimeIsNotReady");
      const prevConfig = homeConfiguration();
      const prevSources = prevConfig.enabledSources ?? {
        direct_miot: prevConfig.mode === "direct_miot",
        external_ha: prevConfig.mode === "external_ha",
        simulation: prevConfig.mode === "simulation",
      };
      const nextSources = {
        ...prevSources,
        [source]: enabled,
      };
      const fallbackMode = nextSources.direct_miot
        ? "direct_miot"
        : nextSources.external_ha
          ? "external_ha"
          : nextSources.simulation
            ? "simulation"
            : "disabled";
      homeConfiguration.set({
        ...prevConfig,
        enabledSources: nextSources,
        mode: enabled ? source : fallbackMode,
      });
      await withHomeLoading(async () => {
        try {
          const conn = await runtime!.home.setSourceEnabled(source, enabled, action());
          homeConnection.set(conn);
          if (!conn?.healthy) {
            homeDevices.set({});
          }
        } catch (error) {
          if (alive) homeConfiguration.set(prevConfig);
          throw error;
        } finally {
          await syncHomeDashboard(true);
        }
      });
    },
    async setHomeApplianceLayout(
      applianceId: string,
      patch: { span?: TileSpan; order?: number },
    ) {
      if (!runtime) return;
      homePowerState.patchLayout([{ id: applianceId, span: patch.span, order: patch.order }]);
      try {
        await Promise.resolve(runtime.home.setApplianceLayout(applianceId, patch));
        await syncHomeDashboard();
      } catch (error) {
        if (alive) {
          await syncHomeDashboard();
          fail(error);
        }
      }
    },
    async reorderHomeAppliances(orders: Array<{ id: string; order: number }>) {
      if (!runtime || orders.length === 0) return;
      homePowerState.patchLayout(orders.map((item) => ({ id: item.id, order: item.order })));
      try {
        await Promise.all(
          orders.map((item) =>
            Promise.resolve(runtime!.home.setApplianceLayout(item.id, { order: item.order })),
          ),
        );
        await syncHomeDashboard();
      } catch (error) {
        if (alive) {
          await syncHomeDashboard();
          fail(error);
        }
      }
    },
    async controlHomeAppliance(command: {
      entity_id: string;
      domain: string;
      service: string;
      service_data?: Record<string, unknown>;
    }) {
      if (!runtime) throw new Error("@looi:runtimeLocalRuntimeIsNotReady");
      const inspected = homeDashboard().allAppliances.find(
        (appliance) => appliance.id === homeInspectedApplianceId(),
      );
      if (
        command.service === "turn_off" &&
        inspected?.icon === "camera" &&
        inspected.capabilities.power?.entityId === command.entity_id
      )
        stopHomeCamera();
      try {
        const res = await homePowerState.control(
          command,
          () => runtime!.home.controlAppliance(command, action()),
          () => syncHomeDashboard(true),
        );
        const reasonOrStatus = res?.receipt?.reason_code ?? res?.receipt?.status;
        if (reasonOrStatus === "action_accepted_no_state_criterion") {
          notify("动作已发送");
        } else if (reasonOrStatus === "action_accepted_state_unverified") {
          notify("命令已发送，等待设备状态同步");
        }
        return res;
      } catch (error) {
        if (alive) fail(error);
        return null;
      }
    },
    async controlRoomPower(roomName: string, turnOn: boolean, skipUndo = false) {
      if (!runtime) return;
      const room = homeDashboard().rooms.find((r) => r.name === roomName);
      if (!room) return;
      const targets = turnOn
        ? [...room.roomPowerEntities.turnOnIds]
        : [...room.roomPowerEntities.turnOffIds];
      if (targets.length === 0) return;
      const clearOptimistic = homePowerState.applyOptimisticBatch(targets, turnOn);
      const executeTargets = async (entityIds: string[], desiredOn: boolean) => {
        let failedCount = 0;
        let firstReason = "";
        for (const entityId of entityIds) {
          const domain = entityId.split(".")[0] || "switch";
          try {
            await runtime!.home.controlAppliance(
              {
                entity_id: entityId,
                domain,
                service: desiredOn ? "turn_on" : "turn_off",
                service_data: {},
              },
              action(),
            );
          } catch (error) {
            failedCount += 1;
            if (!firstReason) {
              firstReason = error instanceof Error ? error.message : String(error);
            }
          }
        }
        if (alive) {
          await syncHomeDashboard(true);
          if (failedCount > 0) {
            notify(
              t("homeRoomPowerPartialFail", {
                failed: failedCount,
                total: entityIds.length,
                reason: firstReason,
              }),
              { tone: "error", detail: firstReason },
            );
          }
        }
        return failedCount;
      };
      try {
        const failed = await executeTargets(targets, turnOn);
        if (alive && !skipUndo && failed === 0) {
          notify(
            t(turnOn ? "homeRoomPowerUndoOn" : "homeRoomPowerUndoOff", {
              room: roomName,
              count: targets.length - failed,
            }),
            {
              tone: "info",
              scope: "management",
              action: {
                label: t("undo"),
                onPress: () => {
                  const revertOptimistic = homePowerState.applyOptimisticBatch(targets, !turnOn);
                  void executeTargets(targets, !turnOn).finally(revertOptimistic);
                },
              },
            },
          );
        }
      } finally {
        clearOptimistic();
      }
    },
    bodyConfiguration: () => bodyConfiguration(),
    bodyStatus: () => ({
      ...bodyStatus(),
      error: bodyStatus().error ? translateMessage(bodyStatus().error!) : null,
    }),
    bodyActiveCommand: () => bodyActiveCommand(),
    async configureBody(next: Partial<BodyConfiguration>) {
      if (!runtime) {
        const merged: BodyConfiguration = {
          ...bodyConfiguration(),
          ...next,
        };
        bodyConfiguration.set(merged);
        if (merged.mode === "simulation") {
          const defaultCandidates = [
            { id: "sim-looi-dock-01", name: "LOOI 桌面底座", rssi: -42 },
            { id: "sim-looi-bedroom-02", name: "卧室的 LOOI", rssi: -65 },
          ];
          bodyStatus.update((prev) => ({
            ...prev,
            mode: "simulation",
            simulation: true,
            permission: "granted",
            supervisorState: "ready",
            connected: true,
            isDocked: true,
            powerStatus: { batteryPercent: 100, externalPower: true },
            powerReading: false,
            motion: { speed: 0, turn: 0 },
            deviceId: merged.savedDeviceId || defaultCandidates[0].id,
            deviceName: merged.savedDeviceName || defaultCandidates[0].name,
            autoConnect: merged.autoConnect,
            scanning: false,
            scanCompleted: true,
            connecting: false,
            candidates: defaultCandidates,
            error: null,
          }));
        } else {
          bodyStatus.update((prev) => ({
            ...prev,
            mode: merged.mode,
            simulation: false,
            connected: false,
            isDocked: false,
            lightOn: false,
            lightBrightness: 0,
            powerStatus: null,
            powerReading: false,
            motion: { speed: 0, turn: 0 },
            autoConnect: merged.autoConnect,
            scanning: false,
            scanCompleted: false,
            connecting: false,
            candidates: [],
            error: null,
          }));
        }
        return;
      }
      const prevConfig = bodyConfiguration();
      const modeChanged =
        next.mode !== undefined && next.mode !== prevConfig.mode;
      bodyConfiguration.set({ ...prevConfig, ...next });
      if (next.autoConnect !== undefined) {
        bodyStatus.update((prev) => ({ ...prev, autoConnect: next.autoConnect! }));
      }
      try {
        const snap = await runtime.body.configure(next, action());
        if (alive) {
          bodyConfiguration.set(runtime.body.configuration());
          syncBodyStatus(snap, { suppressFeedback: modeChanged });
        }
      } catch (error) {
        if (alive) {
          bodyConfiguration.set(prevConfig);
          bodyStatus.update((prev) => ({ ...prev, autoConnect: prevConfig.autoConnect }));
          notifyBodyError(error);
        }
      }
    },
    async scanBodyDevices(durationMs = 8000) {
      if (bodyStatus().scanning || runtime?.body.status().scanning) return;
      if (!runtime) {
        if (bodyStatus().mode === "simulation") {
          bodyStatus.update((prev) => ({
            ...prev,
            scanning: false,
            scanCompleted: true,
            candidates: [
              { id: "sim-looi-dock-01", name: "LOOI 桌面底座", rssi: -42 },
              { id: "sim-looi-bedroom-02", name: "卧室的 LOOI", rssi: -65 },
            ],
          }));
        }
        return;
      }
      bodyStatus.update((prev) => ({ ...prev, scanning: true, error: null }));
      try {
        await runtime.body.scan(durationMs);
        if (alive) {
          const current = runtime.body.status();
          syncBodyStatus(current);
          if (current.error) notify(current.error);
        }
      } catch (error) {
        if (alive) {
          syncBodyStatus(runtime.body.status());
          notifyBodyError(error);
        }
      }
    },
    async connectBodyDevice(target?: { deviceId?: string; deviceName?: string }) {
      if (!target?.deviceId && bodyStatus().connecting) return;
      const operation = ++bodyConnectionOperation;
      if (!runtime) {
        if (bodyStatus().mode === "simulation") {
          const nextId = target?.deviceId || bodyStatus().deviceId || "sim-looi-dock-01";
          const nextName = target?.deviceName || bodyStatus().deviceName || "LOOI 桌面底座";
          bodyConfiguration.update((prev) => ({
            ...prev,
            savedDeviceId: nextId,
            savedDeviceName: nextName,
          }));
          syncBodyStatus({
            ...bodyStatus(),
            connected: true,
            isDocked: true,
            powerStatus: { batteryPercent: 100, externalPower: true },
            powerReading: false,
            supervisorState: "ready",
            connecting: false,
            deviceId: nextId,
            deviceName: nextName,
            error: null,
          });
        }
        return;
      }
      bodyStatus.update((prev) => ({ ...prev, connecting: true, error: null }));
      try {
        await runtime.body.connect(target);
        if (alive && operation === bodyConnectionOperation) {
          bodyConfiguration.set(runtime.body.configuration());
          const current = runtime.body.status();
          syncBodyStatus(current);
          if (current.error) notify(current.error);
        }
      } catch (error) {
        if (alive && operation === bodyConnectionOperation) {
          syncBodyStatus(runtime.body.status());
          notifyBodyError(error);
        }
      }
    },
    async disconnectBody() {
      const operation = ++bodyConnectionOperation;
      if (!runtime) {
        bodyActiveCommand.set(null);
        syncBodyStatus({
          ...bodyStatus(),
          connected: false,
          isDocked: false,
          lightOn: false,
          lightBrightness: 0,
          powerStatus: null,
          powerReading: false,
          motion: { speed: 0, turn: 0 },
          supervisorState: "disconnected",
        });
        return;
      }
      try {
        await runtime.body.disconnect();
        if (alive && operation === bodyConnectionOperation) {
          bodyActiveCommand.set(null);
          syncBodyStatus(runtime.body.status());
        }
      } catch (error) {
        if (alive && operation === bodyConnectionOperation) notifyBodyError(error);
      }
    },
    async forgetSavedDock() {
      const operation = ++bodyConnectionOperation;
      if (!runtime) {
        bodyActiveCommand.set(null);
        bodyConfiguration.update((prev) => ({
          ...prev,
          savedDeviceId: "",
          savedDeviceName: "LOOI 桌面底座",
        }));
        syncBodyStatus({
          ...bodyStatus(),
          connected: false,
          isDocked: false,
          lightOn: false,
          lightBrightness: 0,
          powerStatus: null,
          powerReading: false,
          motion: { speed: 0, turn: 0 },
          connecting: false,
          supervisorState: "disconnected",
          deviceId: null,
          deviceName: "LOOI 桌面底座",
          error: null,
        });
        return;
      }
      try {
        await runtime.body.forgetSavedDock();
        if (alive && operation === bodyConnectionOperation) {
          bodyActiveCommand.set(null);
          bodyConfiguration.set(runtime.body.configuration());
          syncBodyStatus(runtime.body.status());
        }
      } catch (error) {
        if (alive && operation === bodyConnectionOperation) notifyBodyError(error);
      }
    },
    setSimulatedDock(docked: boolean) {
      if (!runtime) {
        const prev = bodyStatus();
        syncBodyStatus({
          ...prev,
          isDocked: docked,
          powerStatus: prev.connected
            ? { batteryPercent: prev.powerStatus?.batteryPercent ?? 100, externalPower: docked }
            : null,
          supervisorState: docked ? "ready" : "connected_unarmed",
        });
        return;
      }
      try {
        const snap = runtime.body.setSimulatedDock(docked);
        if (alive) syncBodyStatus(snap);
      } catch (error) {
        if (alive) notifyBodyError(error);
      }
    },
    async refreshBodyPower() {
      if (!runtime) {
        if (bodyStatus().simulation && bodyStatus().connected) {
          bodyStatus.update((prev) => ({
            ...prev,
            powerStatus: {
              batteryPercent: prev.powerStatus?.batteryPercent ?? 100,
              externalPower: prev.isDocked,
            },
            powerReading: false,
          }));
        }
        return;
      }
      bodyStatus.update((prev) => ({ ...prev, powerReading: true }));
      try {
        const snap = await runtime.body.readPowerStatus();
        if (alive) syncBodyStatus(snap);
      } catch (error) {
        if (alive) {
          syncBodyStatus(runtime.body.status());
          notifyBodyError(error);
        }
      }
    },
    async controlBody(
      actionName: BodyControlAction,
      durationMs?: number,
      headDegrees?: number,
      extra?: { brightness?: number; speed?: number; turn?: number },
    ) {
      if (!runtime) {
        if (actionName === "head_set" && headDegrees !== undefined) {
          bodyStatus.update((prev) => ({
            ...prev,
            headPose: headDegrees === 85 ? "up" : headDegrees === 55 ? "center" : headDegrees === 25 ? "down" : "custom",
            headDegrees,
          }));
          return;
        }
        if (
          actionName === "head_up" ||
          actionName === "head_center" ||
          actionName === "head_down"
        ) {
          const pose =
            actionName === "head_up"
              ? "up"
              : actionName === "head_down"
                ? "down"
                : "center";
          const deg = pose === "up" ? 85 : pose === "down" ? 25 : 55;
          bodyStatus.update((prev) => ({
            ...prev,
            headPose: pose,
            headDegrees: deg,
          }));
        } else if (actionName === "light_on") {
          bodyStatus.update((prev) => {
            const nextBrightness =
              extra?.brightness !== undefined
                ? Math.max(1, Math.min(255, Math.round(extra.brightness)))
                : prev.lightBrightness > 0
                  ? prev.lightBrightness
                  : 128;
            return {
              ...prev,
              lightOn: true,
              lightBrightness: nextBrightness,
            };
          });
        } else if (actionName === "light_off") {
          bodyStatus.update((prev) => ({
            ...prev,
            lightOn: false,
            lightBrightness: 0,
          }));
        } else if (actionName === "light_set") {
          const nextBrightness = Math.max(
            0,
            Math.min(255, Math.round(extra?.brightness ?? 0)),
          );
          bodyStatus.update((prev) => ({
            ...prev,
            lightOn: nextBrightness > 0,
            lightBrightness: nextBrightness,
          }));
        } else if (actionName === "read_power") {
          bodyStatus.update((prev) => ({
            ...prev,
            powerStatus: prev.connected
              ? (prev.powerStatus ?? { batteryPercent: 100, externalPower: prev.isDocked })
              : null,
          }));
        }
        return;
      }
      const isWheelMove =
        actionName === "forward" ||
        actionName === "backward" ||
        actionName === "turn_left" ||
        actionName === "turn_right" ||
        actionName === "move";
      if (isWheelMove) {
        bodyActiveCommand.set(actionName);
      }
      try {
        const receipt = await runtime.body.control({
          action: actionName,
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(headDegrees !== undefined ? { headDegrees } : {}),
          ...(extra?.brightness !== undefined ? { brightness: extra.brightness } : {}),
          ...(extra?.speed !== undefined ? { speed: extra.speed } : {}),
          ...(extra?.turn !== undefined ? { turn: extra.turn } : {}),
        });
        if (alive) {
          syncBodyStatus(runtime.body.status());
          if (receipt.status !== "verified" && receipt.reason) {
            if (receipt.reason !== "Pulse preempted by stop: user_stop") notify(receipt.reason);
          }
        }
      } catch (error) {
        if (alive) notifyBodyError(error);
      } finally {
        if (alive && isWheelMove && bodyActiveCommand() === actionName) {
          bodyActiveCommand.set(null);
        }
      }
    },
    stopBody: stopBodyNow,
    async setBodyDriveVector(speed: number, turn: number) {
      const clampedSpeed = Math.max(-127, Math.min(127, Math.round(speed)));
      const clampedTurn = Math.max(-127, Math.min(127, Math.round(turn)));
      const moving = clampedSpeed !== 0 || clampedTurn !== 0;
      if (!runtime) {
        if (!bodyStatus().connected) return false;
        bodyActiveCommand.set(moving ? "move" : null);
        bodyStatus.update((prev) => ({
          ...prev,
          motion: { speed: clampedSpeed, turn: clampedTurn },
        }));
        return true;
      }
      const operation = ++bodyDriveOperation;
      bodyActiveCommand.set(moving ? "move" : null);
      try {
        const snap = await runtime.body.setDriveVector(clampedSpeed, clampedTurn);
        if (operation !== bodyDriveOperation) {
          if (bodyActiveCommand() === null) await runtime.body.stop();
          return false;
        }
        if (alive) syncBodyStatus(snap);
        return true;
      } catch (error) {
        if (operation === bodyDriveOperation) {
          if (alive) {
            syncBodyStatus(runtime.body.status());
            notifyBodyError(error);
          }
          bodyActiveCommand.set(null);
        }
        return false;
      }
    },
    async startBodyDrive(action: "forward" | "backward" | "turn_left" | "turn_right") {
      if (!runtime) return false;
      const operation = ++bodyDriveOperation;
      bodyActiveCommand.set(action);
      try {
        const snap = await runtime.body.startDrive(action);
        if (operation !== bodyDriveOperation) {
          if (bodyActiveCommand() === null) await runtime.body.stop();
          return false;
        }
        if (alive) syncBodyStatus(snap);
        return true;
      } catch (error) {
        if (operation === bodyDriveOperation) {
          if (alive) {
            syncBodyStatus(runtime.body.status());
            notifyBodyError(error);
          }
          bodyActiveCommand.set(null);
        }
        return false;
      }
    },
    renewBodyDrive() {
      const renewed = runtime?.body.renewDrive() ?? false;
      if (!renewed) {
        bodyActiveCommand.set(null);
        if (alive && runtime) syncBodyStatus(runtime.body.status());
      }
      return renewed;
    },
    tasks: () => tasks(),
    task: () => task(),
    activeTasks: () => activeTasks(),
    shellOutput: (taskId?: string) => {
      const id = taskId ?? task()?.id;
      return id ? shellOutputs()[id] : undefined;
    },
    openActiveTask(taskId: string) {
      if (!runtime || !taskId) return;
      tasksSubView.set("sessions");
      api.openSpace("tasks");
      api.inspectTask(taskId);
    },
    async cancelTaskById(taskId: string): Promise<boolean> {
      if (!runtime || !taskId) return false;
      const cancelReason = "Cancelled by user in Tasks";
      clearInteractionsForTask(taskId);
      try {
        const managed = voiceTaskCoordinator?.inspect(taskId);
        if (
          managed &&
          (managed.state === "running" ||
            managed.state === "waiting_user" ||
            managed.state === "queued")
        ) {
          const result = await voiceTaskCoordinator!.cancel(taskId, cancelReason);
          if (alive) {
            if (!result.cancelled && status() === "@looi:runtimeAgentIsThinking") {
              status.set("@looi:runtimeStopResultUnverified");
            }
            refreshTaskActivity(true);
            notify(t(result.cancelled ? "taskLiveCancelledNotice" : "runtimeStopResultUnverified"));
          }
          return result.cancelled;
        }
        const stopped = await runtime.agent.cancelTask(taskId, cancelReason);
        if (alive) {
          if (
            ["succeeded", "failed", "cancelled", "unknown"].includes(stopped.state) ||
            stopped.confirmed
          ) {
            activeTasks.update((items) => items.filter((item) => item.id !== taskId));
            if (status() === "@looi:runtimeAgentIsThinking") {
              status.set(
                stopped.confirmed ? "@looi:runtimeTaskStopped" : "@looi:runtimeStopResultUnverified",
              );
            }
          }
          refreshTaskActivity(true);
          syncScheduleSync();
          notify(t(stopped.confirmed ? "taskLiveCancelledNotice" : "runtimeStopResultUnverified"));
        }
        return stopped.confirmed;
      } catch (error) {
        if (alive) fail(error);
        return false;
      }
    },
    async steerTask(taskId: string, guidance: string): Promise<boolean> {
      const trimmed = guidance.trim();
      if (!runtime || !taskId || !trimmed) return false;
      try {
        await runtime.agent.sendMessage(taskId, trimmed, "steer", action());
        if (alive) {
          refreshTaskActivity(false);
          notify(t("taskLiveSteerSent"));
        }
        return true;
      } catch (error) {
        if (alive) notify(uiMessage(nativeErrorReason(error)));
        return false;
      }
    },
    taskSearchQuery: () => taskSearchQuery(),
    setTaskSearchQuery(query: string) {
      if (taskSearchQuery() === query) return;
      taskSearchQuery.set(query);
      cancelTaskSearchDebounce();
      if (!query.trim()) {
        void api.refreshTasks(0);
        return;
      }
      taskSearchDebounceTimer = setTimeout(() => {
        taskSearchDebounceTimer = undefined;
        if (!alive) return;
        void api.refreshTasks(0);
      }, TASK_SEARCH_DEBOUNCE_MS);
    },
    taskStatusFilter: () => taskStatusFilter(),
    setTaskStatusFilter(
      status: "all" | "active" | "succeeded" | "failed" | "cancelled" | "needs_selection" | "unknown",
    ) {
      if (taskStatusFilter() === status) return;
      taskStatusFilter.set(status);
      cancelTaskSearchDebounce();
      void api.refreshTasks(0);
    },
    clearTaskFilters() {
      const hadPendingDebounce = Boolean(taskSearchDebounceTimer);
      cancelTaskSearchDebounce();
      const changed = taskSearchQuery() !== "" || taskStatusFilter() !== "all";
      taskSearchQuery.set("");
      taskStatusFilter.set("all");
      if (changed || hadPendingDebounce || tasks().offset !== 0) {
        void api.refreshTasks(0);
      }
    },
    taskHistoryLoading: () => taskHistoryLoading(),
    taskHistoryError: () => taskHistoryError(),
    refreshTasks(offset = 0, options?: { force?: boolean }): Promise<void> | void {
      cancelTaskSearchDebounce();
      if (!runtime) return;
      const seq = ++taskHistoryRequestSeq;
      const filter = {
        query: taskSearchQuery().trim(),
        status: taskStatusFilter(),
      };
      if (typeof runtime.agent.history.fetchPage === "function") {
        taskHistoryLoading.set(true);
        taskHistoryError.set("");
        return Promise.resolve(runtime.agent.history.fetchPage(offset, 10, filter, options))
          .then((page) => {
            if (!alive || seq !== taskHistoryRequestSeq) return;
            taskHistoryLoading.set(false);
            taskHistoryError.set("");
            applyTaskPage(page, offset);
          })
          .catch((error) => {
            if (!alive || seq !== taskHistoryRequestSeq) return;
            taskHistoryLoading.set(false);
            taskHistoryError.set(classifyTaskHistoryError(error));
          });
      }
      taskHistoryLoading.set(false);
      taskHistoryError.set("");
      try {
        const page = runtime.agent.history.page(offset, 10, filter);
        applyTaskPage(page, offset);
      } catch (error) {
        taskHistoryError.set(classifyTaskHistoryError(error));
        fail(error);
      }
    },
    taskDetailLoading: () => taskDetailLoading(),
    inspectTask(id: string) {
      if (!runtime) return;
      try {
        const resolved = runtime.agent.history.details(id);
        if (resolved) {
          pendingInspectTaskId = undefined;
          taskDetailLoading.set(false);
          task.set(resolved);
        } else {
          pendingInspectTaskId = id;
          taskDetailLoading.set(true);
          task.set(undefined);
        }
      } catch (error) {
        pendingInspectTaskId = undefined;
        taskDetailLoading.set(false);
        fail(error);
      }
    },
    closeTask() {
      pendingInspectTaskId = undefined;
      taskDetailLoading.set(false);
      task.set(undefined);
    },
    async copyTaskTrace(taskId: string): Promise<TraceExportUiFeedback> {
      if (!runtime) {
        return {
          kind: "error",
          title: t("traceExportFailedTitle"),
          detail: "[stage=trace.export.clipboard code=ERR_RUNTIME_UNAVAILABLE] Runtime is not ready",
        };
      }
      const prepared = await Promise.resolve(runtime.traceExport.prepareClipboardExport(taskId));
      if (!prepared.ok) {
        if (prepared.code === "ERR_TRACE_CLIPBOARD_TOO_LARGE") {
          const feedback: TraceExportUiFeedback = {
            kind: "warning",
            title: t("traceCopyTooLargeTitle"),
            detail: t("traceCopyTooLargeDetail", {
              size: formatTraceBytes(prepared.byteLength ?? 0),
              limit: formatTraceBytes(prepared.maxBytes ?? 0),
            }),
          };
          notify(feedback.title);
          return feedback;
        }
        const feedback: TraceExportUiFeedback = {
          kind: "error",
          title: t("traceExportFailedTitle"),
          detail: `[stage=${prepared.stage} code=${prepared.code}] ${prepared.reason}`,
        };
        notify(feedback.title);
        return feedback;
      }
      try {
        const writeStatus = await Clipboard.writeText(prepared.json);
        if (writeStatus === "failed") {
          const feedback: TraceExportUiFeedback = {
            kind: "error",
            title: t("traceExportFailedTitle"),
            detail: `[stage=trace.export.clipboard code=ERR_CLIPBOARD_WRITE] ${t("clipboardWriteRejected")}`,
          };
          notify(feedback.title);
          return feedback;
        }
        const feedback: TraceExportUiFeedback = {
          kind: "success",
          title: t(writeStatus === "written" ? "traceCopiedTitle" : "clipboardWriteRequested"),
          detail: t("traceExportSummaryDetail", {
            size: formatTraceBytes(prepared.byteLength),
            spans: prepared.bundle.observations.length,
          }),
        };
        notify(feedback.title);
        return feedback;
      } catch (error) {
        const feedback: TraceExportUiFeedback = {
          kind: "error",
          title: t("traceExportFailedTitle"),
          detail: `[stage=trace.export.clipboard code=ERR_CLIPBOARD_WRITE] ${nativeErrorReason(error)}`,
        };
        notify(feedback.title);
        return feedback;
      }
    },
    async exportTaskTraceFile(taskId: string): Promise<TraceExportUiFeedback> {
      if (!runtime) {
        return {
          kind: "error",
          title: t("traceExportFailedTitle"),
          detail: "[stage=trace.export.write code=ERR_RUNTIME_UNAVAILABLE] Runtime is not ready",
        };
      }
      const written = await Promise.resolve(runtime.traceExport.writeWorkspaceExport(taskId));
      if (!written.ok) {
        const feedback: TraceExportUiFeedback = {
          kind: "error",
          title: t("traceExportFailedTitle"),
          detail: `[stage=${written.stage} code=${written.code}] ${written.reason}`,
        };
        notify(feedback.title);
        return feedback;
      }
      const feedback: TraceExportUiFeedback = {
        kind: "success",
        title: t("traceExportedFileTitle"),
        detail: t("traceExportFileDetail", {
          path: written.absolutePath,
          size: formatTraceBytes(written.byteLength),
          spans: written.observationsCount,
        }),
      };
      notify(feedback.title);
      return feedback;
    },
    workspaceFiles: createWorkspaceFiles(),
    tasksSubView: () => tasksSubView(),
    setTasksSubView(view: TasksSubView) {
      tasksSubView.set(view);
      if (view === "sessions" && ready()) {
        api.refreshTasks(tasks().offset);
      }
    },
    workItems: () => workItems(),
    selectedWorkItem: () => selectedWorkItem(),
    workItemFilter: () => workItemFilter(),
    setWorkItemFilter(filter: WorkItemFilter) {
      workItemFilter.set(filter);
    },
    workItemBusy: () => workItemBusy(),
    workItemCreateNonce: () => workItemCreateNonce(),
    triggerCreateWorkItem() {
      workItemCreateNonce.update((n) => n + 1);
    },
    refreshWorkItems() {
      refreshWorkItemsState();
    },
    selectWorkItem(id: string | undefined) {
      if (!runtime || !id) {
        selectedWorkItemId.set(undefined);
        selectedWorkItem.set(undefined);
        return;
      }
      try {
        selectedWorkItemId.set(id);
        selectedWorkItem.set(runtime.workItems.get(id));
      } catch (error) {
        fail(error);
      }
    },
    createWorkItem(input: CreateWorkItemInput) {
      if (!runtime) return undefined;
      try {
        const toSummary = (item: WorkItem): WorkItemSummary => ({
          id: item.id,
          title: item.title,
          state: item.state,
          criteriaDone: item.acceptanceCriteria.filter((c) => c.done).length,
          criteriaTotal: item.acceptanceCriteria.length,
          acceptanceCriteria: item.acceptanceCriteria,
          sessions: item.sessions,
          latestActivitySummary: item.activities[item.activities.length - 1]?.summary,
          summary: item.summary,
          nextAction: item.nextAction,
          blocker: item.blocker,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
          completedAt: item.completedAt,
        });
        const raw = runtime.workItems.create(input, action()) as unknown;
        const applyCreated = (created: WorkItem | undefined) => {
          if (!created || !alive) return;
          const currentFilter = workItemFilter();
          if (
            (currentFilter === "done" && created.state !== "done" && created.state !== "cancelled") ||
            (currentFilter === "needs_user" && created.state !== "needs_user") ||
            (currentFilter === "active" && (created.state === "done" || created.state === "cancelled"))
          ) {
            workItemFilter.set("all");
          }
          const summary = toSummary(created);
          workItems.update((items) =>
            items.some((it) => it.id === created.id)
              ? items.map((it) => (it.id === created.id ? summary : it))
              : [summary, ...items],
          );
          selectedWorkItemId.set(created.id);
          selectedWorkItem.set(created);
          refreshWorkItemsState(created.id);
        };
        if (raw && typeof raw === "object" && "then" in raw) {
          void (raw as Promise<WorkItem>).then(applyCreated, (error) => {
            if (alive) fail(error);
          });
          return raw as unknown as WorkItem;
        }
        const created = raw as WorkItem;
        applyCreated(created);
        return created;
      } catch (error) {
        fail(error);
        return undefined;
      }
    },
    updateWorkItem(id: string, patch: UpdateWorkItemInput) {
      if (!runtime) return undefined;
      const prevItems = workItems();
      const prevSelected = selectedWorkItem();
      const applySummaryPatch = (item: WorkItemSummary): WorkItemSummary => ({
        ...item,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.summary !== undefined ? { summary: patch.summary ?? undefined } : {}),
        ...(patch.state !== undefined ? { state: patch.state } : {}),
        ...(patch.nextAction !== undefined ? { nextAction: patch.nextAction ?? undefined } : {}),
        ...(patch.blocker !== undefined ? { blocker: patch.blocker ?? undefined } : {}),
      });
      const applyDetailPatch = (item: WorkItem): WorkItem => ({
        ...item,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.summary !== undefined ? { summary: patch.summary ?? undefined } : {}),
        ...(patch.state !== undefined ? { state: patch.state } : {}),
        ...(patch.nextAction !== undefined ? { nextAction: patch.nextAction ?? undefined } : {}),
        ...(patch.blocker !== undefined ? { blocker: patch.blocker ?? undefined } : {}),
      });
      workItems.update((items) => items.map((it) => (it.id === id ? applySummaryPatch(it) : it)));
      if (prevSelected?.id === id) {
        selectedWorkItem.set(applyDetailPatch(prevSelected));
      }
      try {
        const raw = runtime.workItems.update(id, patch, action()) as unknown;
        if (raw && typeof raw === "object" && "then" in raw) {
          void (raw as Promise<WorkItem>).then(
            (updated) => {
              if (!alive) return;
              if (updated && selectedWorkItemId() === id) selectedWorkItem.set(updated);
              refreshWorkItemsState(id);
            },
            (error) => {
              if (alive) {
                workItems.set(prevItems);
                selectedWorkItem.set(prevSelected);
                fail(error);
              }
            },
          );
          return raw as unknown as WorkItem;
        }
        refreshWorkItemsState(id);
        return raw as WorkItem;
      } catch (error) {
        workItems.set(prevItems);
        selectedWorkItem.set(prevSelected);
        fail(error);
        return undefined;
      }
    },
    toggleWorkItemCriterion(id: string, criterionId: string, done: boolean) {
      if (!runtime) return undefined;
      const prevItems = workItems();
      const prevSelected = selectedWorkItem();
      workItems.update((items) =>
        items.map((it) => {
          if (it.id !== id) return it;
          const nextCriteria = it.acceptanceCriteria.map((c) =>
            c.id === criterionId ? { ...c, done } : c,
          );
          return {
            ...it,
            acceptanceCriteria: nextCriteria,
            criteriaDone: nextCriteria.filter((c) => c.done).length,
            criteriaTotal: nextCriteria.length,
          };
        }),
      );
      if (prevSelected?.id === id) {
        selectedWorkItem.set({
          ...prevSelected,
          acceptanceCriteria: prevSelected.acceptanceCriteria.map((c) =>
            c.id === criterionId ? { ...c, done } : c,
          ),
        });
      }
      try {
        const raw = runtime.workItems.toggleCriterion(id, criterionId, done, action()) as unknown;
        if (raw && typeof raw === "object" && "then" in raw) {
          void (raw as Promise<WorkItem>).then(
            () => {
              if (alive) refreshWorkItemsState(id);
            },
            (error) => {
              if (alive) {
                workItems.set(prevItems);
                selectedWorkItem.set(prevSelected);
                fail(error);
              }
            },
          );
          return raw as unknown as WorkItem;
        }
        refreshWorkItemsState(id);
        return raw as WorkItem;
      } catch (error) {
        workItems.set(prevItems);
        selectedWorkItem.set(prevSelected);
        fail(error);
        return undefined;
      }
    },
    addWorkItemCriterion(id: string, text: string) {
      if (!runtime) return undefined;
      const trimmed = text.trim();
      if (!trimmed) return undefined;
      const prevItems = workItems();
      const prevSelected = selectedWorkItem();
      const tempCriterion = { id: `optimistic_${Date.now()}`, text: trimmed, done: false };
      workItems.update((items) =>
        items.map((it) => {
          if (it.id !== id) return it;
          const nextCriteria = [...it.acceptanceCriteria, tempCriterion];
          return {
            ...it,
            acceptanceCriteria: nextCriteria,
            criteriaDone: nextCriteria.filter((c) => c.done).length,
            criteriaTotal: nextCriteria.length,
          };
        }),
      );
      if (prevSelected?.id === id) {
        selectedWorkItem.set({
          ...prevSelected,
          acceptanceCriteria: [...prevSelected.acceptanceCriteria, tempCriterion],
        });
      }
      try {
        const raw = runtime.workItems.addCriterion(id, trimmed, action()) as unknown;
        if (raw && typeof raw === "object" && "then" in raw) {
          void (raw as Promise<WorkItem>).then(
            () => {
              if (alive) refreshWorkItemsState(id);
            },
            (error) => {
              if (alive) {
                workItems.set(prevItems);
                selectedWorkItem.set(prevSelected);
                fail(error);
              }
            },
          );
          return raw as unknown as WorkItem;
        }
        refreshWorkItemsState(id);
        return raw as WorkItem;
      } catch (error) {
        workItems.set(prevItems);
        selectedWorkItem.set(prevSelected);
        fail(error);
        return undefined;
      }
    },
    addWorkItemNote(id: string, text: string) {
      if (!runtime) return undefined;
      try {
        const updated = runtime.workItems.addNote(id, text, action());
        refreshWorkItemsState(id);
        return updated;
      } catch (error) {
        fail(error);
        return undefined;
      }
    },
    deleteWorkItem(id: string) {
      if (!runtime) return false;
      try {
        const deleted = runtime.workItems.delete(id, action());
        refreshWorkItemsState();
        return deleted;
      } catch (error) {
        fail(error);
        return false;
      }
    },
    deleteWorkItemWithUndo(id: string) {
      if (!runtime) return;
      const prevItems = workItems();
      const target = prevItems.find((item) => item.id === id);
      if (!target) return;
      const prevSelectedId = selectedWorkItemId();
      const prevSelected = selectedWorkItem();
      toastCtrl.scheduleUndoableAction({
        label: t("workItemDeletedUndo", { title: target.title }),
        undoLabel: t("undo"),
        scope: "management",
        applyOptimistic: () => {
          const remaining = prevItems.filter((item) => item.id !== id);
          workItems.set(remaining);
          if (selectedWorkItemId() === id) {
            const next = windowSize().width >= 600 ? remaining[0] : undefined;
            selectedWorkItemId.set(next?.id);
            selectedWorkItem.set(next ? runtime?.workItems.get(next.id) : undefined);
          }
        },
        rollback: () => {
          workItems.set(prevItems);
          selectedWorkItemId.set(prevSelectedId);
          selectedWorkItem.set(prevSelected);
        },
        commit: async () => {
          if (!runtime) return;
          await Promise.resolve(runtime.workItems.delete(id, action()));
          if (alive) refreshWorkItemsState();
        },
        onCommitError: (cause) => {
          if (alive) fail(cause);
        },
      });
    },
    async refreshWorkItemCloudStatus(id: string) {
      if (!runtime || workItemBusy()) return undefined;
      workItemBusy.set(true);
      try {
        const updated = await runtime.workItems.refreshCloudStatus(id, action());
        if (alive) refreshWorkItemsState(id);
        return updated;
      } catch (error) {
        if (alive) fail(error);
        return undefined;
      } finally {
        if (alive) workItemBusy.set(false);
      }
    },
    openLinkedSession(ref: WorkItemSessionRef) {
      if (!runtime) return;
      if (ref.kind === "agent_run") {
        pushReturnTarget();
        tasksSubView.set("sessions");
        api.openSpace("tasks");
        api.inspectTask(ref.id);
        return;
      }
      if (ref.kind === "schedule_rule") {
        pushReturnTarget();
        selectedScheduleRuleId.set(ref.id);
        scheduleSubView.set("rules");
        api.openSpace("schedules");
        return;
      }
      if (ref.kind === "main_chat") {
        if (/^[a-zA-Z0-9_-]{1,100}$/.test(ref.id)) {
          api.continueScheduledSession(ref.id);
        } else {
          api.backToFace();
        }
        return;
      }
      if (ref.url) {
        void openUrl(ref.url).catch(fail);
      }
    },
    async advanceWorkItem(id: string, instruction?: string) {
      if (!runtime || foregroundBusy() || workItemBusy()) return false;
      const item = runtime.workItems.get(id);
      if (!item) return false;
      const prompt = buildWorkItemAdvancePrompt(item, instruction, effectiveLocale());
      workItemBusy.set(true);
      try {
        if (instruction?.trim()) {
          runtime.workItems.addNote(id, instruction.trim(), action());
          refreshWorkItemsState(id);
        }
        api.backToFace();
        return await api.send(prompt);
      } catch (error) {
        if (alive) {
          const code =
            error && typeof error === "object"
              ? ((error as { code?: unknown; failure?: { code?: unknown } }).failure?.code ??
                (error as { code?: unknown }).code)
              : undefined;
          if (code === "ERR_AGENT_CANCELLED") {
            status.set("@looi:runtimeTaskStopped");
          } else {
            fail(error);
          }
        }
        return false;
      } finally {
        if (alive) workItemBusy.set(false);
      }
    },
    pendingInteractions: () => pendingInteractions(),
    interaction: () => interaction(),
    interactionQueueCount: () => pendingInteractions().length,
    pendingScheduleInteractionCount: computed(
      () => pendingInteractions().filter((item) => item.source === "schedule").length,
    ),
    scheduleRules: () => scheduleRules(),
    scheduleRuns: () => scheduleRuns(),
    scheduleSettings: () => scheduleSettings(),
    scheduleQuietNow: () => scheduleQuietNow(),
    schedulePermission: () => schedulePermission(),
    scheduleExactAlarm: () => scheduleExactAlarm(),
    scheduleSubView: () => scheduleSubView(),
    scheduleRuleFilter: () => scheduleRuleFilter(),
    selectedScheduleRuleId: () => selectedScheduleRuleId(),
    scheduleRunningRuleId: () => scheduleRunningRuleId(),
    scheduleClockTick: () => scheduleClockTick(),
    composeRequestNonce: () => composeRequestNonce(),
    setScheduleSubView(view: ScheduleSubView) {
      scheduleSubView.set(view);
      if (view === "quiet" && ready()) {
        void api.refreshSchedules();
      }
    },
    setScheduleRuleFilter(filter: ScheduleRuleFilter) {
      scheduleRuleFilter.set(filter);
    },
    selectScheduleRule(id: string | null) {
      selectedScheduleRuleId.set(id);
      if (!runtime || !id) return;
      try {
        const ruleRuns = runtime.schedule.listRuns(id, 30);
        scheduleRuns.update((prev) => {
          const merged = [...ruleRuns];
          for (const existing of prev) {
            if (!merged.some((item) => item.id === existing.id)) {
              merged.push(existing);
            }
          }
          return merged;
        });
      } catch (error) {
        fail(error);
      }
    },
    scheduleLoading: () => scheduleLoading(),
    async refreshSchedules() {
      if (!runtime) return;
      markSpaceRefreshed("schedules");
      scheduleLoading.set(true);
      try {
        const snap = await runtime.schedule.snapshot();
        applyScheduleData(snap, snap.permissionStatus);
      } catch (error) {
        if (alive) fail(error);
      } finally {
        if (alive) scheduleLoading.set(false);
      }
    },
    createScheduleRule(input: CreateScheduleRuleInput) {
      if (!runtime) throw new Error("@looi:runtimeLocalStorageIsNotReady");
      const raw = runtime.schedule.createRule(input, action()) as unknown;
      if (raw && typeof raw === "object" && "then" in raw) {
        void (raw as Promise<{ rule?: ScheduleRule }>).then(
          (created) => {
            if (!alive) return;
            if (created?.rule?.id) selectedScheduleRuleId.set(created.rule.id);
            void api.refreshSchedules();
          },
          (error) => {
            if (alive) fail(error);
          },
        );
        return raw as unknown as ReturnType<NativeRuntime["schedule"]["createRule"]>;
      }
      const created = raw as ReturnType<NativeRuntime["schedule"]["createRule"]>;
      if (created?.rule?.id) selectedScheduleRuleId.set(created.rule.id);
      syncScheduleSync();
      return created;
    },
    updateScheduleRule(id: string, patch: UpdateScheduleRuleInput) {
      if (!runtime) throw new Error("@looi:runtimeLocalStorageIsNotReady");
      const prevRules = scheduleRules();
      scheduleRules.update((rules) =>
        rules.map((r) =>
          r.id === id
            ? {
                ...r,
                ...(patch.title !== undefined ? { title: patch.title } : {}),
                ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
                ...(patch.trigger !== undefined ? { trigger: patch.trigger } : {}),
                ...(patch.executionPolicy !== undefined ? { executionPolicy: patch.executionPolicy } : {}),
                ...(patch.stopOnMatch !== undefined ? { stopOnMatch: patch.stopOnMatch } : {}),
                ...(patch.dedupeKey !== undefined ? { dedupeKey: patch.dedupeKey ?? undefined } : {}),
                ...(patch.precheck !== undefined ? { precheck: patch.precheck ?? undefined } : {}),
              }
            : r,
        ),
      );
      const raw = runtime.schedule.updateRule(id, patch, action()) as unknown;
      if (raw && typeof raw === "object" && "then" in raw) {
        void (raw as Promise<ScheduleRule>).then(
          (updated) => {
            if (!alive) return;
            if (updated?.id) selectedScheduleRuleId.set(updated.id);
            void api.refreshSchedules();
          },
          (error) => {
            if (alive) {
              scheduleRules.set(prevRules);
              fail(error);
            }
          },
        );
        return raw as unknown as ReturnType<NativeRuntime["schedule"]["updateRule"]>;
      }
      const updated = raw as ReturnType<NativeRuntime["schedule"]["updateRule"]>;
      if (updated?.id) selectedScheduleRuleId.set(updated.id);
      syncScheduleSync();
      return updated;
    },
    setScheduleRuleEnabled(id: string, enabled: boolean) {
      if (!runtime) return;
      const prevRules = scheduleRules();
      scheduleRules.update((rules) =>
        rules.map((r) =>
          r.id === id
            ? { ...r, enabled, state: enabled ? "active" : "paused" }
            : r,
        ),
      );
      try {
        const raw = runtime.schedule.setRuleEnabled(id, enabled, action()) as unknown;
        if (raw && typeof raw === "object" && "then" in raw) {
          void (raw as Promise<unknown>).then(
            () => {
              if (alive) syncScheduleSync();
            },
            (error) => {
              if (alive) {
                scheduleRules.set(prevRules);
                fail(error);
              }
            },
          );
          return;
        }
        syncScheduleSync();
      } catch (error) {
        scheduleRules.set(prevRules);
        fail(error);
      }
    },
    async cancelScheduleRule(id: string) {
      if (!runtime) return;
      try {
        await runtime.schedule.cancelRule(id, action());
        syncScheduleSync();
      } catch (error) {
        if (alive) fail(error);
      }
    },
    async deleteScheduleRule(id: string) {
      if (!runtime) return;
      try {
        await runtime.schedule.deleteRule(id, action());
        if (selectedScheduleRuleId() === id) selectedScheduleRuleId.set(null);
        syncScheduleSync();
      } catch (error) {
        if (alive) fail(error);
      }
    },
    deleteScheduleRuleWithUndo(id: string) {
      if (!runtime) return;
      const prevRules = scheduleRules();
      const target = prevRules.find((rule) => rule.id === id);
      if (!target) return;
      const prevSelected = selectedScheduleRuleId();
      toastCtrl.scheduleUndoableAction({
        label: t("scheduleRuleDeletedUndo", { title: target.title }),
        undoLabel: t("undo"),
        scope: "management",
        applyOptimistic: () => {
          const remaining = prevRules.filter((rule) => rule.id !== id);
          scheduleRules.set(remaining);
          if (selectedScheduleRuleId() === id) {
            selectedScheduleRuleId.set(remaining[0]?.id ?? null);
          }
        },
        rollback: () => {
          scheduleRules.set(prevRules);
          selectedScheduleRuleId.set(prevSelected);
        },
        commit: async () => {
          if (!runtime) return;
          await runtime.schedule.deleteRule(id, action());
          if (alive) syncScheduleSync();
        },
        onCommitError: (cause) => {
          if (alive) fail(cause);
        },
      });
    },
    async runScheduleRuleNow(id: string) {
      if (!runtime || scheduleRunningRuleId() === id) return;
      scheduleRunningRuleId.set(id);
      try {
        await runtime.schedule.runRuleNow(id, action());
        syncScheduleSync();
      } catch (error) {
        if (alive) fail(error);
      } finally {
        if (alive && scheduleRunningRuleId() === id) {
          scheduleRunningRuleId.set(null);
        }
      }
    },
    async requestSchedulePermission() {
      if (!runtime) return;
      try {
        const perm = await runtime.schedule.requestPermission(action());
        if (!alive) return;
        schedulePermission.set(perm);
        scheduleExactAlarm.set(runtime.schedule.exactAlarmStatus());
      } catch (error) {
        if (alive) fail(error);
      }
    },
    async openScheduleExactAlarmSettings() {
      if (!runtime) return false;
      try {
        const opened = await runtime.schedule.openExactAlarmSettings();
        if (!alive) return opened;
        scheduleExactAlarm.set(runtime.schedule.exactAlarmStatus());
        return opened;
      } catch (error) {
        if (alive) fail(error);
        return false;
      }
    },
    setAutoFollowUpEnabled(enabled: boolean) {
      if (!runtime) return;
      const prev = scheduleSettings();
      scheduleSettings.set({ ...prev, autoFollowUpEnabled: enabled });
      try {
        const raw = runtime.schedule.updateSettings({ autoFollowUpEnabled: enabled }, action()) as unknown;
        if (raw && typeof raw === "object" && "then" in raw) {
          void (raw as Promise<unknown>).then(
            () => {
              if (alive) syncScheduleSync();
            },
            (error) => {
              if (alive) {
                scheduleSettings.set(prev);
                fail(error);
              }
            },
          );
          return;
        }
        syncScheduleSync();
      } catch (error) {
        scheduleSettings.set(prev);
        fail(error);
      }
    },
    setQuietHoursEnabled(enabled: boolean) {
      if (!runtime) return;
      const prev = scheduleSettings();
      scheduleSettings.set({ ...prev, quietHoursEnabled: enabled });
      try {
        const raw = runtime.schedule.setQuietHoursEnabled(enabled, action()) as unknown;
        if (raw && typeof raw === "object" && "then" in raw) {
          void (raw as Promise<unknown>).then(
            () => {
              if (alive) syncScheduleSync();
            },
            (error) => {
              if (alive) {
                scheduleSettings.set(prev);
                fail(error);
              }
            },
          );
          return;
        }
        syncScheduleSync();
      } catch (error) {
        scheduleSettings.set(prev);
        fail(error);
      }
    },
    addQuietHoursWindow(input: Omit<QuietHoursWindow, "id"> & { id?: string }) {
      if (!runtime) throw new Error("@looi:runtimeLocalStorageIsNotReady");
      const prev = scheduleSettings();
      const tempWin: QuietHoursWindow = {
        ...input,
        id: input.id ?? `optimistic_q_${Date.now()}`,
      };
      scheduleSettings.set({
        ...prev,
        quietHours: [...prev.quietHours, tempWin],
      });
      const raw = runtime.schedule.addQuietHoursWindow(input, action()) as unknown;
      if (raw && typeof raw === "object" && "then" in raw) {
        void (raw as Promise<unknown>).then(
          () => {
            if (alive) void api.refreshSchedules();
          },
          (error) => {
            if (alive) {
              scheduleSettings.set(prev);
              fail(error);
            }
          },
        );
        return raw as unknown as ReturnType<NativeRuntime["schedule"]["addQuietHoursWindow"]>;
      }
      syncScheduleSync();
      return raw as ReturnType<NativeRuntime["schedule"]["addQuietHoursWindow"]>;
    },
    updateQuietHoursWindow(id: string, patch: Partial<Omit<QuietHoursWindow, "id">>) {
      if (!runtime) throw new Error("@looi:runtimeLocalStorageIsNotReady");
      const prev = scheduleSettings();
      scheduleSettings.set({
        ...prev,
        quietHours: prev.quietHours.map((w) =>
          w.id === id ? { ...w, ...patch } : w,
        ),
      });
      const raw = runtime.schedule.updateQuietHoursWindow(id, patch, action()) as unknown;
      if (raw && typeof raw === "object" && "then" in raw) {
        void (raw as Promise<unknown>).then(
          () => {
            if (alive) void api.refreshSchedules();
          },
          (error) => {
            if (alive) {
              scheduleSettings.set(prev);
              fail(error);
            }
          },
        );
        return raw as unknown as ReturnType<NativeRuntime["schedule"]["updateQuietHoursWindow"]>;
      }
      syncScheduleSync();
      return raw as ReturnType<NativeRuntime["schedule"]["updateQuietHoursWindow"]>;
    },
    removeQuietHoursWindow(id: string) {
      if (!runtime) return;
      try {
        runtime.schedule.removeQuietHoursWindow(id, action());
        syncScheduleSync();
      } catch (error) {
        fail(error);
      }
    },
    removeQuietHoursWindowWithUndo(id: string) {
      if (!runtime) return;
      const prev = scheduleSettings();
      const target = prev.quietHours.find((w) => w.id === id);
      if (!target) return;
      const fmtMin = (m: number) =>
        `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
      toastCtrl.scheduleUndoableAction({
        label: t("scheduleQuietDeletedUndo", {
          label: target.label || `${fmtMin(target.startMinute)}–${fmtMin(target.endMinute)}`,
        }),
        undoLabel: t("undo"),
        scope: "management",
        applyOptimistic: () => {
          scheduleSettings.set({
            ...prev,
            quietHours: prev.quietHours.filter((w) => w.id !== id),
          });
        },
        rollback: () => {
          scheduleSettings.set(prev);
        },
        commit: async () => {
          if (!runtime) return;
          await Promise.resolve(runtime.schedule.removeQuietHoursWindow(id, action()));
          if (alive) void api.refreshSchedules();
        },
        onCommitError: (cause) => {
          if (alive) fail(cause);
        },
      });
    },
    inspectScheduleTask(taskId: string) {
      if (!runtime || !taskId) return;
      pushReturnTarget();
      tasksSubView.set("sessions");
      api.openSpace("tasks");
      api.inspectTask(taskId);
    },
    continueScheduledSession(sessionId: string) {
      if (!runtime) return false;
      try {
        runtime.agent.adoptConversationSession(sessionId, action());
        voice?.setContextNote("", true);
        message.set("");
        api.backToFace();
        composeRequestNonce.update((n) => n + 1);
        return true;
      } catch (error) {
        fail(error);
        return false;
      }
    },
    async send(prompt: string, agentOnly = false, traceContext?: TraceContext) {
      if (textTaskRunning() || !runtime || !prompt.trim()) return false;
      api.dismissWakeGuide();
      textTaskRunning.set(true);
      lastSentPrompt.set(prompt.trim());
      messageTone.set("reply");
      message.set("");
      status.set("@looi:runtimeAgentIsThinking");
      let activeSendTaskId: string | undefined;
      let sendSucceeded = false;
      const announcedBackgroundInteractions = new Set<string>();
      const manualOverride = turnModelOverride();
      if (manualOverride) turnModelOverride.set(null);
      try {
        const result = await runtime.agent.run(
          prompt,
          action(),
          (event) => {
            if (!alive) return;
            status.set(event.summary);
            if (event.taskId) activeSendTaskId = event.taskId;
            if (event.interaction && event.taskId) {
              enqueueInteraction({
                ...event.interaction,
                taskId: event.taskId,
                source: "foreground",
              });
              if (
                lifecycle() !== "active" &&
                !announcedBackgroundInteractions.has(event.interaction.id)
              ) {
                announcedBackgroundInteractions.add(event.interaction.id);
                const isZh = effectiveLocale() !== "en-US";
                const summary =
                  event.interaction.kind === "approval"
                    ? isZh
                      ? "前台任务需要你确认权限后继续。"
                      : "Your task needs your approval to continue."
                    : isZh
                      ? "前台任务需要你回答问题后继续。"
                      : "Your task needs your answer to continue.";
                void runtime?.proactive
                  .submit({
                    id: `text_task_${event.taskId}:interaction:${event.interaction.id}`,
                    source: "agent_task",
                    category: "approval_needed",
                    contract: "user_delegated",
                    title: isZh ? "任务等待确认" : "Task awaiting confirmation",
                    rawSummary: summary,
                    spokenCandidate: summary,
                    urgencyHint: "high",
                    followUpExpected: true,
                    expressionHint: "task_warning",
                    taskId: event.taskId,
                  })
                  .catch(() => {});
              }
            }
          },
          {
            agentOnly,
            mode: agentOnly ? "voice" : "text",
            approvalMode: taskApprovalMode(),
            traceContext,
            defaultLanguage: effectiveLocale(),
            ...(manualOverride ? { modelOverride: manualOverride } : {}),
          },
        );
        if (alive) {
          message.set(result.answer);
          status.set("@looi:runtimeStandingBy");
          if (lifecycle() !== "active") {
            const isZh = effectiveLocale() !== "en-US";
            const safeAnswer = runtime.redactSecrets(result.answer).trim();
            const summary =
              safeAnswer.slice(0, 180) ||
              (isZh ? "任务已完成。" : "Task completed.");
            const noticeKey = result.taskId || `handled_${Date.now()}`;
            void runtime?.proactive
              .submit({
                id: `text_task_${noticeKey}:completed`,
                source: "agent_task",
                category: "task_result",
                contract: "user_delegated",
                title: isZh ? "任务已完成" : "Task completed",
                rawSummary: summary,
                spokenCandidate: summary,
                urgencyHint: "normal",
                followUpExpected: false,
                expressionHint: "task_verified",
                ...(result.taskId ? { taskId: result.taskId } : {}),
              })
              .catch(() => {});
          } else if (result.answer.trim() && localTtsState().preferences.readRepliesAloud) {
            void api.speakLocalTts(result.answer).catch(fail);
          }
        }
        if (result.taskId) {
          activeSendTaskId = result.taskId;
          sendSucceeded = true;
        }
        return true;
      } catch (error) {
        if (alive) {
          const code =
            error && typeof error === "object"
              ? ((error as { code?: unknown; failure?: { code?: unknown } }).failure?.code ??
                (error as { code?: unknown }).code)
              : undefined;
          if (code === "ERR_AGENT_CANCELLED") {
            status.set("@looi:runtimeTaskStopped");
          } else {
            fail(error);
            if (lifecycle() !== "active" && activeSendTaskId) {
              const isZh = effectiveLocale() !== "en-US";
              const reason = runtime
                .redactSecrets(uiMessage(nativeErrorReason(error)))
                .slice(0, 140);
              void runtime?.proactive
                .submit({
                  id: `text_task_${activeSendTaskId}:failed`,
                  source: "agent_task",
                  category: "alert",
                  contract: "user_delegated",
                  title: isZh ? "任务执行失败" : "Task failed",
                  rawSummary: reason || (isZh ? "任务执行失败。" : "Task failed."),
                  spokenCandidate: reason || (isZh ? "任务执行失败。" : "Task failed."),
                  urgencyHint: "high",
                  followUpExpected: false,
                  expressionHint: "task_warning",
                  taskId: activeSendTaskId,
                })
                .catch(() => {});
            }
          }
        }
        return false;
      } finally {
        if (activeSendTaskId) {
          intelligentUi.markOriginTaskDone(activeSendTaskId, sendSucceeded);
        }
        if (alive) {
          textTaskRunning.set(false);
          voiceTaskCoordinator?.notifyExternalIdle();
          if (activeSendTaskId) {
            activeTasks.update((items) => items.filter((item) => item.id !== activeSendTaskId));
            clearInteractionsForTask(activeSendTaskId);
          } else if (activeVoiceTaskCount() === 0) {
            clearInteractionsBySource("foreground");
          }
          if (activeTasks().length === 0 && status() === "@looi:runtimeAgentIsThinking") {
            status.set("@looi:runtimeStandingBy");
          }
          syncBodyStatus(runtime.body.status());
        }
      }
    },
    approve(allowed: boolean, target = interaction()) {
      if (!target || !runtime) return;
      try {
        runtime.agent.respond(target.taskId, target.id, {
          outcome: allowed ? "allowed-once" : "rejected",
          userAction: allowed ? action() : undefined,
        });
      } catch (error) {
        fail(error);
      } finally {
        clearInteractionByKey(target.taskId, target.id);
      }
    },
    answer(
      answers: Array<{ id: string; selected: string[]; custom?: string }>,
      target = interaction(),
    ) {
      if (!target || !runtime) return;
      try {
        runtime.agent.respond(target.taskId, target.id, { answers });
      } catch (error) {
        fail(error);
      } finally {
        clearInteractionByKey(target.taskId, target.id);
      }
    },
    async cancelInteractionTask(target = interaction()) {
      if (!target) return;
      const cancelReason = "Cancelled from interaction prompt";
      if (target.source === "foreground") {
        if (!target.taskId) {
          await stop(cancelReason);
          return;
        }
        clearInteractionsForTask(target.taskId);
        const managed = voiceTaskCoordinator?.inspect(target.taskId);
        if (
          managed &&
          (managed.state === "running" ||
            managed.state === "waiting_user" ||
            managed.state === "queued")
        ) {
          try {
            await voiceTaskCoordinator?.cancel(target.taskId, cancelReason);
          } catch (error) {
            if (alive) fail(error);
          }
          return;
        }
        try {
          const stopped = await runtime?.cancelForeground(target.taskId, cancelReason);
          if (alive) {
            status.set(
              stopped?.confirmed
                ? "@looi:runtimeTaskStopped"
                : "@looi:runtimeStopResultUnverified",
            );
          }
        } catch (error) {
          if (alive) fail(error);
        }
        return;
      }
      clearInteractionsForTask(target.taskId);
      if (!runtime) return;
      try {
        await runtime.agent.cancelTask(target.taskId, cancelReason);
        if (alive) syncScheduleSync();
      } catch (error) {
        if (alive) fail(error);
      }
    },
    stop,
  };
  return api;
}
