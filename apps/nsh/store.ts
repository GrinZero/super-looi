import { updatePermissionPrompts, type PendingPluginPermission } from "./runtime/plugins/permission-prompts";
import { preparePluginUi } from "./ui/plugins/registry";
import { VideoAccount, type XiaomiVideoLoginState, type XiaomiVideoAuthState } from "./runtime/video-account";
import type { CameraVideoState } from "./ui/CameraVideo";
export type { XiaomiVideoLoginStep, XiaomiVideoLoginState, XiaomiVideoAuthState } from "./runtime/video-account";
import { nativeErrorReason, uiMessage } from "./runtime/messages";
import { HomePowerState } from "./runtime/home-power-state";
import { bindLocale, resolveLocale, t, translateMessage, type LanguagePreference } from "./i18n";
import { INITIAL_LLM_SNAPSHOT, localizeLlmSnapshot } from "./store-models";
export { INITIAL_LLM_SNAPSHOT };
import { voiceProviderLabel } from "./ui/doubao-voices";
import { clearDynamicFaceRecipe, registerDynamicFaceRecipe } from "./ui/face-recipes";
import { decisionProviders } from "./runtime/decision-catalog";
import { redactSecret } from "./runtime/openai-setup";
import type { PluginViewContext } from "./ui/plugins/ui-contracts";
import {
  Clipboard,
  cleanup,
  colorScheme,
  computed,
  effect,
  lifecycle,
  locale,
  openUrl,
  platform,
  reduceMotion,
  setColorScheme,
  signal,
  Storage,
  windowSize,
} from "nsh";
import {
  AppUpdateHost,
  CalendarHost,
  CredentialVault,
  DeviceCameraHost,
  DeviceMotionHost,
  LanRoomHost,
  NodeCompat,
  ScheduleHost,
  VoiceAudio,
  MiotLoginBrowser,
  XiaomiCameraHost,
  LooiBle,
} from "super-looi/native";
import { connect } from "websocket";
import {
  appendTaskShellOutput,
  areActiveTasksEqual,
  type LiveShellOutputBuffer,
} from "./ui/task-live-model";
import {
  type NativeActiveTaskSummary,
  type NativeShellOutput,
  VoiceRuntime,
  VoiceTaskCoordinator,
  VoiceMemoryObserver,
  type VoiceExpressionRequest,
  type VoiceExpressionResult,
  type CanonicalFaceExpression,
  MiotLoginFlow,
  verifyOpenAiApiKey,
  type OpenAiKeyVerificationFailure,
  type VoiceState,
  type VoiceConfigurationSnapshot,
  type CascadedModelId,
  type CascadedModelsSnapshot,
  type CascadedStageState,
  type CascadedVoiceConfig,
  type CascadedVoiceConfigurationSnapshot,
  openRuntime,
  RobotFaceController,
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
  type NativeStep,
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
  type NativeScheduleHost,
  type CreateWorkItemInput,
  type UpdateWorkItemInput,
  type WorkItem,
  type WorkItemFilter,
  type WorkItemSessionRef,
  type WorkItemSummary,
} from "./generated/looi-runtime.js";
import { buildWorkItemAdvancePrompt } from "./ui/work-item-view-model";
type TraceContext = { traceId: string; parentSpanId?: string; traceName: string; sessionId?: string };

export type TasksSubView = "checklist" | "sessions";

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
const DEFAULT_CASCADED_CONFIG_SNAPSHOT: CascadedVoiceConfigurationSnapshot = {
  asrMode: "local",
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

/** One owner for the surface. Credentials stay in the native vault/runtime. */
export function createAppStore() {
  const languagePreference = signal<LanguagePreference>("system");
  const effectiveLocale = computed(() => resolveLocale(languagePreference(), locale()));
  bindLocale(effectiveLocale);
  const ready = signal(false),
    textTaskRunning = signal(false),
    activeVoiceTaskCount = signal(0),
    busy = computed(() => textTaskRunning() || activeVoiceTaskCount() > 0),
    status = signal("@looi:runtimeStandingBy"),
    message = signal(""),
    toast = signal(""),
    wakeGuideDismissed = signal(true);
  const foregroundBusy = computed(() => textTaskRunning());
  const TOAST_DURATION_MS = 3200;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  const notify = (text: string) => {
    if (!alive) return;
    if (toastTimer) clearTimeout(toastTimer);
    toast.set(text);
    if (text) {
      toastTimer = setTimeout(() => {
        if (alive) toast.set("");
      }, TOAST_DURATION_MS);
    }
  };
  const voiceState = signal<VoiceState>({
    phase: "idle",
    muted: false,
    wakeEnabled: true,
    wakeAutoTurnEnabled: true,
    wakeAckMode: "voice",
    transcript: "",
    error: "",
  });
  const voiceAudioLevel = signal(0);
  const voiceConfigured = signal(false);
  const voiceConfiguredProviders = signal<Record<string, boolean>>({});
  const voiceKeyHint = signal("");
  const voiceProviderId = signal("doubao");
  const voiceId = signal("");
  const cascadedConfig = signal<CascadedVoiceConfigurationSnapshot>(DEFAULT_CASCADED_CONFIG_SNAPSHOT);
  const cascadedModels = signal<CascadedModelsSnapshot | null>(null);
  const cascadedStage = signal<CascadedStageState>(DEFAULT_CASCADED_STAGE);
  let voice: VoiceRuntime | undefined;
  let unsubscribeCascadedModels: (() => void) | undefined;
  let unsubscribeCascadedStage: (() => void) | undefined;
  let unsubscribeLlmCatalog: (() => void) | undefined;
  const turnModelOverride = signal<TierModelBinding | null>(null);
  const requestedPluginCategory = signal<PluginCategory | "all" | null>(null);
  const syncVoiceConfig = (cfg: VoiceConfigurationSnapshot) => {
    voiceProviderId.set(cfg.providerId);
    voiceConfigured.set(cfg.hasKey);
    voiceConfiguredProviders.set(cfg.configuredProviders);
    voiceKeyHint.set(cfg.keyHint ?? "");
    voiceId.set(cfg.voiceId);
    if (voice) cascadedConfig.set(voice.cascadedConfigSnapshot());
  };
  let voiceTaskCoordinator: VoiceTaskCoordinator | undefined;
  let voiceMemoryObserver: VoiceMemoryObserver | undefined;
  const stopVoiceSessionMotion = () => {
    if (!alive || !runtime) return;
    void runtime.wakeOrientation.preempt("voice_stop").catch(() => {});
    void runtime.body
      .stopNonPluginMotion()
      .then((next) => {
        if (alive) syncBodyStatus(next);
      })
      .catch(() => {});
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
  let cameraHost: XiaomiCameraHost | undefined;
  const xiaomiVideoAuth = signal<XiaomiVideoAuthState>({ authorized: false, account: "", cameraCount: 0 });
  const xiaomiVideoLogin = signal<XiaomiVideoLoginState>({
    step: "credentials", attempt: 0, account: "", region: "cn", error: null, busy: false, canResume: false,
    captchaImage: "", destination: "", smsCountdown: 0,
  });
  const videoAccount = new VideoAccount({
    native: () => cameraHost,
    onChange: () => {
      if (!alive) return;
      const becameAuthorized = !xiaomiVideoAuth().authorized && videoAccount.auth.authorized;
      xiaomiVideoLogin.set({ ...videoAccount.login });
      xiaomiVideoAuth.set({ ...videoAccount.auth });
      if (becameAuthorized) cameraRetry.update(value => value + 1);
    },
    onAuthorized: () => {
      homeSubView.set("services");
    },
  });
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
  const syncHomeDashboard = async (afterCurrent = false): Promise<boolean> => {
    if (homeSyncInFlight) {
      const synced = await homeSyncInFlight;
      return afterCurrent ? syncHomeDashboard(true) : synced;
    }
    if (!alive || !runtime) return false;
    homeSyncInFlight = withHomeLoading(async () => {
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
        homeConnection.set(runtime!.home.connection());
        homePowerState.replaceDashboard(nextDashboard, runtime!.home.connection()?.connectionId ?? null);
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
    });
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
    ready() &&
    lifecycle() === "active" &&
    (activeSpace() === "face" || activeSpace() === "voice") &&
    !homeLoggingIn() &&
    !oauthFlow().running;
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
  const task = signal<NativeTask | undefined>(undefined);
  const activeTasks = signal<NativeActiveTaskSummary[]>([]);
  const shellOutputs = signal<Record<string, LiveShellOutputBuffer>>({});
  const refreshTaskActivity = (historyChanged: boolean) => {
    if (!alive || !runtime) return;
    try {
      if (historyChanged || activeTasks().length > 0) {
        const nextActive = runtime.agent.activeTasks();
        if (!areActiveTasksEqual(activeTasks(), nextActive)) {
          activeTasks.set(nextActive);
        }
      }
      if (activeSpace() !== "tasks") return;
      const page = historyChanged ? runtime.agent.history.page(tasks().offset) : undefined;
      const id = task()?.id ?? (windowSize().width >= 600 ? page?.items[0]?.id : undefined);
      if (id) task.set(runtime.agent.history.details(id));
      if (page) tasks.set(page);
    } catch (error) {
      fail(error);
    }
  };
  const receiveShellOutput = (event: NativeShellOutput) => {
    if (!alive) return;
    shellOutputs.update((previous) => appendTaskShellOutput(previous, event));
  };
  const pendingInteractions = signal<PendingInteractionItem[]>([]);
  const interaction = computed(() => pendingInteractions()[0]);
  const enqueueInteraction = (
    incoming: Omit<PendingInteractionItem, "arrivedAt"> & { arrivedAt?: number },
  ) => {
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
  const driver = new RobotFaceController({
    onStateChange: () => face.set(driver.getState()),
  });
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
  let unsubscribeScheduleInteractions: (() => void) | undefined;
  let scheduleMinuteTimer: ReturnType<typeof setTimeout> | undefined;
  let runtime: NativeRuntime | undefined,
    hostCalendarBridge: CalendarHost | undefined,
    hostScheduleBridge: ScheduleHost | undefined,
    hostCameraBridge: DeviceCameraHost | undefined,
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
    const next: HostSystemPermissionsSnapshot = {
      calendar: normalizeHostPerm(hostCalendarBridge?.permissionStatus()),
      notification: normalizeHostPerm(hostScheduleBridge?.permissionStatus()),
      camera: normalizeHostPerm(hostCameraBridge?.permission()),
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
    message.set(text);
    notify(text);
    status.set("@looi:runtimeCouldNotCompleteTheRequest");
  };
  const notifyBodyError = (error: unknown) => {
    const text = error instanceof Error ? error.message : String(error);
    if (text && !text.includes("cancelled") && text !== "Pulse preempted by stop: user_stop") {
      notify(text);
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
  const syncBodyStatus = (
    next: BodyStatusSnapshot,
    options?: { suppressFeedback?: boolean },
  ) => {
    const prev = bodyStatus();
    const wasDocked = prev.connected && prev.isDocked;
    const nowDocked = next.connected && next.isDocked;
    bodyStatus.set(next);
    if (options?.suppressFeedback || !alive || lifecycle() !== "active") {
      return;
    }
    if (!wasDocked && nowDocked) {
      flashDockExpression("dock_snap", 1800);
      notify(uiMessage("dockAttachedToast"));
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
  const stop = async () => {
    clearInteractionsBySource("foreground");
    void stopBodyNow();
    try {
      const hadVoiceTasks = Boolean(voiceTaskCoordinator?.hasActiveTask);
      if (hadVoiceTasks) {
        await voiceTaskCoordinator?.cancelAll();
      }
      if (textTaskRunning() || !hadVoiceTasks) {
        const stopped = await runtime?.cancelForeground();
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
    void runtime?.schedule.setForegroundActive(active);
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
      void stopBodyNow();
      if (voiceState().phase !== "idle") voice?.stop();
      else voice?.stopIdleCue();
      driver.setHostPresence({
        systemCritical: "sleeping",
        dockTransient: null,
        conversational: null,
        idle: "neutral",
      });
      if (lifecycle() === "background" && busy()) void stop();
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
  effect(() => {
    if (!ready() || !voice) return;
    const state = voiceState();
    if (lifecycle() !== "active" || homeLoggingIn() || oauthFlow().running) {
      standbyArmed = false;
      voice.stopStandby();
      if (state.phase !== "idle") voice.stop();
      else voice.stopIdleCue();
      return;
    }
    const space = activeSpace();
    if (space !== "face" && space !== "voice") {
      if (state.broadcast) return;
      if (state.phase === "standby" || state.phase === "permission" || (state.phase === "idle" && standbyArmed)) {
        standbyArmed = false;
        voice.stopStandby();
      } else if (state.phase !== "idle") {
        standbyArmed = false;
        voice.stop();
      }
      return;
    }
    if (space === "face" && state.purpose === "preview") {
      standbyArmed = false;
      voice.endSession();
    } else if (state.wakeEnabled && state.phase === "idle") {
      standbyArmed = true;
      void voice.enterStandby();
      voice.prewarm();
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
  const isBodyConnected = computed(() => bodyStatus().connected);
  effect(() => {
    const cfg = bodyConfiguration();
    const watchingPairedBle =
      cfg.mode === "real_ble" &&
      cfg.autoConnect &&
      Boolean(cfg.savedDeviceId);
    if (
      !ready() ||
      lifecycle() !== "active" ||
      (!watchingPairedBle && activeSpace() !== "body" && !isBodyConnected())
    ) {
      return;
    }
    const timer = setInterval(() => {
      if (alive && runtime && !bodyStatus().scanning) {
        syncBodyStatus(runtime.body.status());
      }
    }, 250);
    return () => clearInterval(timer);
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
    void syncHomeDashboard();
    const timer = setInterval(() => {
      if (alive && runtime && !homeLoggingIn()) {
        void syncHomeDashboard();
      }
    }, pollMs);
    return () => clearInterval(timer);
  });
  void (async () => {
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
      const vault = new CredentialVault();
      try {
        cameraHost = new XiaomiCameraHost();
        void videoAccount.initialize();
      } catch (error) {
        xiaomiVideoLogin.update(state => ({ ...state, error: String(error) }));
      }
      const opened = await openRuntime(new NodeCompat(), vault, {
        connect,
        preparePluginUi,
        platform: platform.os,
      });
      if (!alive) {
        await opened.close();
        return;
      }
      runtime = opened;
      opened.agent.setDefaultApprovalMode(taskApprovalMode());
      opened.plugins.attachFaceController(driver);
      opened.plugins.setDeviceCameraForegroundActive(lifecycle() === "active");
      try {
        const camHost = new DeviceCameraHost();
        hostCameraBridge = camHost;
        opened.plugins.attachNativeDeviceCamera(camHost);
      } catch {}
      opened.plugins.setDeviceMotionForegroundActive(lifecycle() === "active");
      try {
        opened.plugins.attachNativeDeviceMotion(new DeviceMotionHost());
      } catch {}
      opened.plugins.setLanRoomForegroundActive(lifecycle() === "active");
      try {
        opened.plugins.attachNativeLanRoom(new LanRoomHost());
      } catch {}
      try {
        const calHost = new CalendarHost();
        hostCalendarBridge = calHost;
        opened.plugins.attachNativeSystemCalendarHost(calHost);
      } catch {}
      try {
        const updateHost = new AppUpdateHost();
        opened.updates.attachNativeInstaller({
          appInfo: () => {
            const raw = updateHost.appInfo();
            if (!raw) return null;
            try {
              const parsed = JSON.parse(raw) as { version?: string; build?: number };
              if (typeof parsed.version === "string" && parsed.version.trim()) {
                return {
                  version: parsed.version.trim(),
                  build: typeof parsed.build === "number" && parsed.build >= 1 ? parsed.build : 1,
                };
              }
            } catch {
              return null;
            }
            return null;
          },
          canRequestPackageInstalls: () => {
            const state = updateHost.canRequestPackageInstalls();
            return state === "granted" || state === "denied" ? state : "unavailable";
          },
          openInstallPermissionSettings: () => updateHost.openInstallPermissionSettings(),
          installApk: async (virtualPath) => {
            const raw = await updateHost.installApk(virtualPath);
            return JSON.parse(raw) as { status: "launched" | "permission_required" };
          },
        });
      } catch {}
      appUpdate.set(opened.updates.snapshot());
      unsubscribeAppUpdate = opened.updates.subscribe((snap) => {
        if (alive) appUpdate.set(snap);
      });
      opened.plugins.setForegroundActive(lifecycle() === "active");
      plugins.set(opened.plugins.snapshots());
      if (opened.plugins.watchesDevelopmentPackages) {
        let stopped = false;
        let timer: ReturnType<typeof setTimeout>;
        const poll = async () => {
          await refreshPluginCatalog();
          if (!stopped) timer = setTimeout(poll, 1200);
        };
        stopDevelopmentPoll = () => { stopped = true; clearTimeout(timer); };
        void poll();
      } else if (activeSpace() === "plugins") void refreshPluginCatalog();
      activeStage.set(opened.plugins.activeStagePresentation());
      resumableStage.set(opened.plugins.resumableStage());
      unsubscribePlugins = opened.plugins.subscribe(event => {
        if (!alive) return;
        if (event.type === "permission_changed") {
          permissionPrompts.update(items => updatePermissionPrompts(items, event));
        }
        if (event.type === "state_changed") {
          if (!event.snapshot.enabled || event.snapshot.installed === false) {
            permissionPrompts.update(items => items.filter(item => item.pluginId !== event.pluginId));
          }
          plugins.update(current => {
            const idx = current.findIndex(item => item.id === event.pluginId);
            if (idx < 0) return [...current, event.snapshot];
            const next = [...current];
            next[idx] = event.snapshot;
            return next;
          });
        }
        if (event.type === "stage_changed") {
          lastStageBackExitArmMs = 0;
          activeStage.set(
            event.pluginId && event.presentation
              ? {
                  pluginId: event.pluginId,
                  ...(event.revision !== undefined ? { revision: event.revision } : {}),
                  presentation: event.presentation,
                }
              : null,
          );
          resumableStage.set(opened.plugins.resumableStage());
        }
        if (event.type === "resumable_changed") {
          resumableStage.set(event.resumable);
        }
        if (event.type === "auth_challenge") {
          const current = plugins().find(item => item.id === event.pluginId);
          if (current?.enabled && current.auth?.state === "authorizing" && current.auth.sessionId === event.sessionId) void openUrl(event.url).catch(error => { if (alive) setPluginUiError(event.pluginId, String(error)); });
        }
      });
      unsubscribeTaskActivity = opened.agent.history.subscribe(refreshTaskActivity);
      unsubscribeShellOutput = opened.agent.subscribeShellOutput(receiveShellOutput);
      unsubscribeWorkItems = opened.workItems.subscribe((event) => {
        if (!alive) return;
        const preferred =
          event.kind === "created"
            ? event.workItemId
            : event.kind === "deleted" && selectedWorkItemId() === event.workItemId
              ? undefined
              : selectedWorkItemId();
        refreshWorkItemsState(preferred);
        if (event.kind === "updated") {
          const item = opened.workItems.get(event.workItemId);
          if (item && (item.state === "needs_user" || item.state === "done")) {
            const isNeedsUser = item.state === "needs_user";
            const summary =
              (isNeedsUser ? item.blocker || item.nextAction : item.summary) ||
              item.activities.at(-1)?.summary ||
              item.title;
            void opened.proactive.submit({
              id: `work_item_${item.id}_${item.state}_${item.updatedAt}`,
              source: "work_item",
              category: isNeedsUser ? "approval_needed" : "task_result",
              contract: isNeedsUser ? "user_delegated" : "rule_watch",
              dedupeKey: `work_item:${item.id}:${item.state}`,
              title: item.title,
              rawSummary: summary,
              spokenCandidate: isNeedsUser
                ? `工作项 ${item.title} 需要你确认一下：${summary}`
                : `工作项 ${item.title} 已经完成了：${summary}`,
              contextReceipt: `[WorkItem ${item.id} (${item.state})] ${item.title}: ${summary}`,
              urgencyHint: isNeedsUser ? "high" : "normal",
              followUpExpected: isNeedsUser,
              expressionHint: isNeedsUser ? "task_warning" : "task_verified",
            });
          }
        }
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
      unsubscribeScheduleInteractions = opened.schedule.subscribeInteractions((event) => {
        if (!alive) return;
        if (event.type === "requested") {
          enqueueInteraction({
            ...event.interaction,
            taskId: event.taskId,
            source: "schedule",
            ruleId: event.ruleId,
            ruleTitle: event.ruleTitle,
            runId: event.runId,
          });
          const label = event.ruleTitle || t("scheduleUntitledRule");
          const isApproval = event.interaction.kind === "approval";
          void opened.proactive.submit({
            id: `schedule_interaction_${event.taskId}_${event.interaction.id}`,
            source: "interaction",
            category: "approval_needed",
            contract: "user_delegated",
            dedupeKey: `interaction:${event.taskId}:${event.interaction.id}`,
            title: label,
            rawSummary: isApproval
              ? `后台任务「${label}」需要你在屏幕上审批确认`
              : `后台任务「${label}」有个问题需要你确认`,
            spokenCandidate: isApproval
              ? `后台任务 ${label} 需要你在屏幕上确认权限，确认后我继续。`
              : `后台任务 ${label} 有个问题需要你看一下屏幕。`,
            contextReceipt: `[Schedule Interaction (${event.interaction.kind})] ${label}`,
            urgencyHint: "high",
            followUpExpected: true,
            expressionHint: "task_warning",
            taskId: event.taskId,
            ...(event.ruleId ? { ruleId: event.ruleId } : {}),
            ...(event.runId ? { runId: event.runId } : {}),
          });
        } else {
          clearInteractionByKey(event.taskId, event.interactionId);
        }
      });
      unsubscribeScheduleActivity = opened.schedule.subscribeActivity((event) => {
        if (!alive) return;
        syncScheduleSync();
        if (event.kind === "rule_created" && event.rule?.origin === "agent_inferred") {
          notify(
            t("scheduleAutoFollowUpToast", {
              title: event.rule.title || t("scheduleUntitledRule"),
            }),
          );
          return;
        }
        if (event.kind !== "run_settled" || !event.run) return;
        const run = event.run;
        const ruleTitle = event.rule?.title || run.ruleTitle || t("scheduleUntitledRule");
        const errorText = run.error
          ? `[stage=${run.error.stage}${run.error.code !== undefined ? ` code=${run.error.code}` : ""}] ${run.error.reason}`
          : "";
        const rawSummary = run.summary?.trim() || errorText || ruleTitle;
        const redactedSummary = opened.redactSecrets(rawSummary);
        const clippedSummary =
          redactedSummary.length > 220
            ? `${redactedSummary.slice(0, 217)}...`
            : redactedSummary;
        const contextNote = `[Scheduled Task: ${ruleTitle}] ${clippedSummary}`;
        const importance = run.importance ?? "silent";
        if (importance === "silent") {
          voice?.setContextNote(contextNote, true);
          return;
        }
        // When backgrounded and ScheduleRuntime already posted the native OS notification,
        // only record the voice context receipt here to avoid duplicate OS notifications.
        if (lifecycle() !== "active" && event.notificationPosted) {
          voice?.setContextNote(contextNote, false);
          return;
        }
        const isFailure = run.status === "failed" || run.status === "result_unconfirmed";
        const isUserOneShot =
          event.rule?.origin === "user" && event.rule.trigger.kind === "once";
        const contract = isUserOneShot
          ? "user_explicit"
          : event.rule?.origin === "agent_inferred"
            ? "agent_inferred"
            : "rule_watch";
        const spokenCandidate =
          event.spokenSummary?.trim() ||
          (isUserOneShot ? clippedSummary : undefined);
        void opened.proactive.submit({
          id: `schedule_${run.id}`,
          source: "schedule",
          category: isFailure ? "alert" : isUserOneShot ? "reminder" : "task_result",
          contract,
          dedupeKey: event.rule ? `schedule:${event.rule.id}:${run.status}` : undefined,
          threadKey: event.rule ? `schedule:${event.rule.id}` : undefined,
          title: ruleTitle,
          rawSummary: clippedSummary,
          ...(spokenCandidate ? { spokenCandidate } : {}),
          contextReceipt: contextNote,
          urgencyHint: isFailure ? "high" : isUserOneShot ? "high" : "normal",
          followUpExpected: Boolean(event.followUpExpected || isFailure),
          expressionHint: isFailure ? "task_warning" : "task_verified",
          ...(run.taskId ? { taskId: run.taskId } : {}),
          ...(event.rule ? { ruleId: event.rule.id } : {}),
          runId: run.id,
          ...(run.sessionId ? { sessionId: run.sessionId } : {}),
        });
      });
      let deferInitialScheduleDrain = true;
      const scheduleHost = new ScheduleHost();
      hostScheduleBridge = scheduleHost;
      refreshSystemPermissions(false);
      const deferredScheduleHost: NativeScheduleHost = {
        permissionStatus: () => scheduleHost.permissionStatus(),
        requestPermission: () => scheduleHost.requestPermission(),
        exactAlarmStatus: () => scheduleHost.exactAlarmStatus(),
        openExactAlarmSettings: () => scheduleHost.openExactAlarmSettings(),
        syncUpcomingAlarms: (alarmsJson) => scheduleHost.syncUpcomingAlarms(alarmsJson),
        cancelAlarm: (ruleId) => scheduleHost.cancelAlarm(ruleId),
        syncQuietHours: (quietSnapshotJson) => scheduleHost.syncQuietHours(quietSnapshotJson),
        postNotification: (payloadJson) => scheduleHost.postNotification(payloadJson),
        setAndroidKeepAlive: (active, hasRunningCheck, nextTriggerAtMs) =>
          scheduleHost.setAndroidKeepAlive(active, hasRunningCheck, nextTriggerAtMs),
        beginIosBackgroundGrace: (label) => scheduleHost.beginIosBackgroundGrace(label),
        endIosBackgroundGrace: (handle) => scheduleHost.endIosBackgroundGrace(handle),
        drainEvents: () => (deferInitialScheduleDrain ? [] : scheduleHost.drainEvents()),
        setForeground: (active) => scheduleHost.setForeground(active),
        dispose: () => scheduleHost.dispose?.(),
      };
      try {
        await opened.schedule.attachNative(deferredScheduleHost, {
          foregroundActive: lifecycle() === "active",
        });
      } catch (error) {
        if (alive) fail(error);
      } finally {
        deferInitialScheduleDrain = false;
      }
      try {
        const initialSnap = await opened.schedule.snapshot();
        if (alive) {
          applyScheduleData(initialSnap, initialSnap.permissionStatus);
        }
      } catch (error) {
        if (alive) fail(error);
      }
      if (alive) {
        void syncNativeScheduleOnForeground(opened);
      }
      if (cameraHost) opened.home.attachCamera(cameraHost);
      opened.body.setForegroundActive(lifecycle() === "active");
      try {
        opened.body.attachNativeBle(new LooiBle());
      } catch {}
      bodyConfiguration.set(opened.body.configuration());
      syncBodyStatus(opened.body.status(), { suppressFeedback: true });
      voiceTaskCoordinator = new VoiceTaskCoordinator({
        defaultLanguage: effectiveLocale,
        maxConcurrentTasks: 3,
        maxQueuedTasks: 3,
        sendRunningTaskMessage: (taskId, message, behavior) => {
          if (!runtime) throw new Error("@looi:runtimeRuntimeUnavailable");
          return runtime.agent.sendMessage(taskId, message, behavior, action());
        },
        runTask: async (prompt, hooks, traceContext) => {
          if (!alive || !runtime || !prompt.trim()) {
            throw new Error("@looi:runtimeATaskIsRunningTryAgainLater");
          }
          api.dismissWakeGuide();
          activeVoiceTaskCount.update((count) => count + 1);
          let activeVoiceTaskId: string | undefined;
          try {
            const result = await runtime.agent.run(
              prompt,
              action(),
              (event) => {
                if (!alive) return;
                if (event.taskId) activeVoiceTaskId = event.taskId;
                if (event.interaction && event.taskId) {
                  enqueueInteraction({
                    ...event.interaction,
                    taskId: event.taskId,
                    source: "foreground",
                  });
                }
                hooks.onStep(event);
              },
              {
                agentOnly: true,
                mode: "voice",
                approvalMode: taskApprovalMode(),
                traceContext,
                defaultLanguage: effectiveLocale(),
              },
            );
            return { answer: result.answer, taskId: result.taskId };
          } finally {
            if (alive) {
              activeVoiceTaskCount.update((count) => Math.max(0, count - 1));
              if (activeVoiceTaskId) clearInteractionsForTask(activeVoiceTaskId);
              else if (activeVoiceTaskCount() === 0 && !textTaskRunning()) {
                clearInteractionsBySource("foreground");
              }
              syncBodyStatus(runtime.body.status());
            }
          }
        },
        cancelRunningTask: async (taskId) => {
          if (taskId) {
            clearInteractionsForTask(taskId);
          } else {
            clearInteractionsBySource("foreground");
            void stopBodyNow();
          }
          try {
            const stopped = await runtime?.cancelForeground(taskId);
            if (alive) {
              status.set(
                stopped?.confirmed
                  ? "@looi:runtimeTaskStopped"
                  : "@looi:runtimeStopResultUnverified",
              );
            }
            return Boolean(stopped?.confirmed);
          } catch (error) {
            if (alive) fail(error);
            return false;
          }
        },
        onNotice: (notice) => {
          if (!alive) return;
          let task: ReturnType<typeof opened.agent.history.details> | undefined;
          if (notice.taskId) {
            try {
              task = opened.agent.history.details(notice.taskId);
            } catch {
              task = undefined;
            }
          }
          const traceContext = task?.trace ? {
            traceId: task.trace.traceId,
            parentSpanId: task.trace.spanId,
            traceName: notice.traceContext?.traceName ?? "agent.run",
            sessionId: notice.traceContext?.sessionId ?? task.sessionId,
          } : notice.traceContext;
          if (traceContext) opened.tracer.start("voice.notice", "span", traceContext, {
            "langfuse.observation.input": notice,
          }).end({ "langfuse.observation.output": { status: "queued" } });
          const isInteraction = notice.id.includes(":interaction:");
          const isFailed = notice.id.endsWith(":failed");
          void opened.proactive.submit({
            id: `voice_task_${notice.id}`,
            source: "voice_task",
            category: isInteraction
              ? "approval_needed"
              : isFailed
                ? "alert"
                : "task_result",
            contract: "user_delegated",
            title: isInteraction ? "后台任务等待确认" : "语音委派任务结果",
            rawSummary: notice.spokenText,
            spokenCandidate: notice.spokenText,
            contextReceipt: notice.contextNote,
            urgencyHint: isInteraction || isFailed ? "high" : "normal",
            followUpExpected: isInteraction || isFailed,
            expressionHint: isInteraction || isFailed ? "task_warning" : "task_verified",
            ...(notice.taskId ? { taskId: notice.taskId } : {}),
            ...(traceContext ? { traceContext } : {}),
          });
        },
        onContextNote: (note) => {
          if (alive) voice?.setContextNote(note);
        },
        onTasksChanged: () => {
          if (alive) voice?.refreshAmbientContext(true);
        },
      });
      voiceMemoryObserver = new VoiceMemoryObserver({
        stateDirectory: opened.memoryStateDirectory,
        completeSmallLlm: (req) => opened.completeSidecarSmallLlm(req),
        onMemoryUpdated: () => {
          if (alive) voice?.refreshAmbientContext(true);
        },
        onError: (err) => {
          console.warn("Voice sidecar memory extraction failed", err);
        },
      });
      voice = new VoiceRuntime({
        vault,
        conversationId: () => opened.agent.voiceConversationId(),
        defaultLanguage: effectiveLocale,
        tracer: opened.tracer,
        llmModelManager: () => opened.agent.models,
        cascadedModelsDir: "/home/voice-models",
        wakeAckCacheDir: "/home/voice-wake-ack",
        audio: new VoiceAudio(),
        canAutoStandby,
        connect,
        onState: (state) => {
          if (!alive) return;
          const previousError = voiceState().error;
          voiceState.set(state);
          if (state.phase !== "listening" && state.phase !== "speaking") {
            voiceAudioLevel.set(0);
            driver.updateAudioLevel(0);
            face.set(driver.getState());
          }
          if (state.error && state.error !== previousError && activeSpace() !== "voice") {
            notify(state.error);
          }
        },
        onAudioLevel: (level) => {
          if (alive) {
            voiceAudioLevel.set(level);
            driver.updateAudioLevel(level);
            face.set(driver.getState());
          }
        },
        taskBridge: voiceTaskCoordinator,
        home: () => opened.home.voiceHome(),
        schedule: () => runtime?.schedule.voiceSchedule(),
        isQuietHoursNow: () => Boolean(runtime?.schedule.isQuietHoursNow()),
        idleSleepMs: 25_000,
        ambientContext: () =>
          runtime ? runtime.voiceAmbientContext(voiceTaskCoordinator?.recentTasks()) : "",
        setExpression: (request) => applyVoiceExpression(request),
        expressionResolver: {
          resolveWithDecision: (input) => opened.decideVoiceExpressionWithJev(input),
          resolveWithSmallLlm: (input) => opened.completeSidecarSmallLlm(input),
        },
        onUserSpeechStarted: ({ interruptedSpeaking }) =>
          handleVoiceUserSpeechStarted(interruptedSpeaking),
        onWakeDetected: (event) => {
          opened.wakeOrientation.onWakeDetected(event);
        },
        onConversationUpdated: (conversationId, messages) => {
          voiceMemoryObserver?.observe(conversationId, messages);
        },
        onConversationActivity: () => opened.agent.touchVoiceConversation(),
        onSessionEnd: () => {
          clearVoiceExpression();
          clearInterruptedExpression();
          void voiceMemoryObserver?.flush();
          stopVoiceSessionMotion();
        },
        initialPluginContext: () => opened.plugins.ambientVoiceContext(),
        pluginVoiceTools: () => opened.plugins.voiceTools(),
        evaluateVoiceToolCall: (call) => opened.plugins.evaluateVoiceToolCall(call),
        evaluateVoiceUserTurn: (text) => opened.plugins.evaluateVoiceUserTurn(text),
        assembleVoiceTurn: (text) => opened.plugins.assembleVoiceTurn(text),
        controlBody: async (actionName, durationMs, extra) => {
          if (!alive || !runtime) {
            throw new Error("@looi:runtimeLocalRuntimeIsNotReady");
          }
          const receipt = await runtime.body.control(
            {
              action: actionName as BodyControlAction,
              ...(durationMs !== undefined ? { durationMs } : {}),
              ...(extra?.headDegrees !== undefined ? { headDegrees: extra.headDegrees } : {}),
              ...(extra?.brightness !== undefined ? { brightness: extra.brightness } : {}),
              ...(extra?.speed !== undefined ? { speed: extra.speed } : {}),
              ...(extra?.turn !== undefined ? { turn: extra.turn } : {}),
            },
            "voice_realtime",
          );
          if (alive) syncBodyStatus(runtime.body.status());
          return receipt;
        },
        stopVoiceMotion: async () => {
          if (!alive || !runtime) return;
          const next = await runtime.body.stopNonPluginMotion();
          if (alive) syncBodyStatus(next);
        },
        redactSecrets: (text) => (runtime ? runtime.redactSecrets(text) : text),
      });
      opened.proactive.attachForegroundBridge({
        isForegroundActive: () => alive && lifecycle() === "active",
        voicePhase: () => voice?.snapshot().phase ?? "idle",
        voicePurpose: () => voice?.snapshot().purpose,
        exclusiveStagePluginId: () => activeStage()?.pluginId ?? null,
        announceProactive: (request) =>
          voice
            ? voice.announceProactive(request)
            : Promise.resolve({
                completed: false,
                channel: "none",
                interruptedReason: "voice_unavailable",
              }),
        recordContext: (note, syncActiveSession) => {
          if (alive) voice?.setContextNote(note, syncActiveSession);
        },
        showVisual: ({ title, body, isWarning }) => {
          if (!alive || lifecycle() !== "active") return;
          flashScheduleExpression(isWarning ? "task_warning" : "task_verified", 2200);
          notify(
            title && body && body !== title
              ? t("scheduleRunNotifyToast", { title, summary: body })
              : body || title,
          );
        },
      });
      opened.plugins.setAiBridge({
        prepareBroadcast: async (pluginId, options) => (alive && voice ? voice.prepareBroadcast(pluginId, options) : false),
        releaseBroadcast: (pluginId) => voice?.releaseBroadcast(pluginId),
        speak: ({
          pluginId,
          spokenText,
          contextNote,
          delivery,
          capturePolicy,
          verbatim,
          respectQuietHours,
          holdAliveMs,
          closeToStandbyOnComplete,
          signal,
        }) =>
          voice
            ? voice.speak({
                pluginId,
                spokenText,
                contextNote,
                delivery,
                capturePolicy,
                verbatim,
                respectQuietHours,
                holdAliveMs,
                closeToStandbyOnComplete,
                signal,
              })
            : Promise.resolve({ completed: false, interruptedReason: "voice_unavailable" }),
        listenUntil: async (deadlineMs, signal, onTranscript, pluginId) => {
          if (alive && !voice && onTranscript) {
            throw Object.assign(new Error("语音服务尚未就绪"), { stage: "voice.listen", code: "ERR_VOICE_UNAVAILABLE" });
          }
          if (alive) await voice?.listenUntil(deadlineMs, signal, onTranscript, pluginId);
        },
        onVoiceContextUpdated: (summaryPrompt) => {
          if (alive) voice?.setPluginContext(summaryPrompt, true);
        },
        onVoiceToolsUpdated: () => {
          if (alive) voice?.refreshPluginVoiceTools();
        },
      });
      void opened.plugins.startStartupPlugins().finally(() => {
        if (alive) {
          plugins.set(opened.plugins.snapshots());
          activeStage.set(opened.plugins.activeStagePresentation());
          resumableStage.set(opened.plugins.resumableStage());
        }
      });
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
            if (alive) {
              homeDevices.set(await opened.home.list());
            }
          } catch {}
        });
      }
      ready.set(true);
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
        status.set("@looi:runtimeLocalStorageUnavailable");
        fail(error);
      }
    }
  })();
  cleanup(() => {
    alive = false;
    unsubscribeTaskActivity?.();
    unsubscribeShellOutput?.();
    unsubscribeWorkItems?.();
    unsubscribeScheduleActivity?.();
    runtime?.proactive.attachForegroundBridge(null);
    unsubscribeScheduleInteractions?.();
    stopDevelopmentPoll();
    unsubscribePlugins?.();
    unsubscribeAppUpdate?.();
    if (startupUpdateTimer) clearTimeout(startupUpdateTimer);
    unsubscribeCascadedModels?.();
    unsubscribeCascadedStage?.();
    unsubscribeLlmCatalog?.();
    if (toastTimer) clearTimeout(toastTimer);
    if (dockExpressionTimer) clearTimeout(dockExpressionTimer);
    if (scheduleExpressionTimer) clearTimeout(scheduleExpressionTimer);
    if (voiceExpressionTimer) clearTimeout(voiceExpressionTimer);
    if (interruptedExpressionTimer) clearTimeout(interruptedExpressionTimer);
    if (scheduleMinuteTimer) clearTimeout(scheduleMinuteTimer);
    voiceTaskCoordinator?.markExternallyCancelled();
    voiceMemoryObserver?.close();
    homeLogin?.cancel();
    runtime?.agent.models.cancelOAuth();
    runtime?.plugins.attachFaceController(undefined);
    driver.attachRecipeSyncBridge(undefined);
    voice?.close();
    driver.dispose();
    void runtime?.close().catch(() => {});
  });

  const api = {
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
      slot: "StageCanvas" | "StageCompanion" | "StageCapsule" | "StageDrawer",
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
    setInspectedPluginId(id: string | null) {
      inspectedPluginId.set(id);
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
    appUpdate: () => appUpdate(),
    pluginsCheckingUpdates: () => pluginsCheckingUpdates(),
    pluginsUpdatingAll: () => pluginsUpdatingAll(),
    availablePluginUpdateCount: () => availablePluginUpdateCount(),
    hostUpgradeRequiredPluginCount: () => hostUpgradeRequiredPluginCount(),
    hasAppUpdateNotice: () => hasAppUpdateNotice(),
    reportExternalError: (msg: string) => notify(msg),
    async checkAppUpdate() {
      if (!runtime) return;
      const snap = await runtime.updates.checkForUpdate({ manual: true });
      if (alive) appUpdate.set(snap);
    },
    skipAppUpdate(version: string) {
      if (!runtime) return;
      appUpdate.set(runtime.updates.skipVersion(version));
    },
    unskipAppUpdate() {
      if (!runtime) return;
      appUpdate.set(runtime.updates.unskipVersion());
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
        if (!opened && alive) notify(`openUrl ${targetUrl}: ${t("linkNoHandler")}`);
      } catch (error) {
        if (alive) notify(error instanceof Error ? error.message : String(error));
      }
    },
    async checkPluginUpdates() {
      await refreshPluginCatalog(true);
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
      inspectedPluginId.set(null);
      api.openSpace("settings");
    },
    setPluginEnabled: (id: string, enabled: boolean) => pluginAction(id, host => host.plugins.setEnabled(id, enabled, action())),
    sendPluginCommand: <TCommand = unknown, TResult = unknown>(id: string, command: TCommand) =>
      pluginAction<TResult>(
        id,
        host => host.plugins.sendCommand<TCommand, TResult>(id, command, action()),
        { allowConcurrent: true },
      ),
    beginPluginLogin: (id: string) => pluginAction(id, host => host.plugins.beginLogin(id, action())),
    cancelPluginLogin: (id: string) => pluginAction(id, host => host.plugins.cancelLogin(id)),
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
            inspectedPluginId.set(id);
          },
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
      activeSpace.set(space);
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
      activeSpace.set("face");
    },
    goBack(): boolean {
      const space = activeSpace();
      if (space === "face") {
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
        inspectedPluginId.set(null);
        return true;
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
      if (!hostCalendarBridge) return false;
      return await hostCalendarBridge.openSettings();
    },
    async requestSystemPermission(kind: HostSystemPermissionKind) {
      const current = systemPermissions()[kind];
      if (current === "denied") {
        await hostCalendarBridge?.openSettings();
        return refreshSystemPermissions(true)[kind];
      }
      if (kind === "calendar") {
        await hostCalendarBridge?.requestPermission();
      } else if (kind === "notification") {
        await hostScheduleBridge?.requestPermission();
        if (runtime) void syncNativeScheduleOnForeground(runtime);
      } else if (kind === "camera") {
        await hostCameraBridge?.requestPermission();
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
      try {
        const updated = runtime.agent.setMemoryDreamEnabled(enabled, action());
        memoryDreamEnabled.set(updated.enabled);
      } catch (error) {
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
    saveDecisionSettings(input: Parameters<NativeRuntime["decision"]["save"]>[0]) {
      if (!runtime) throw new Error("@looi:runtimeLocalStorageIsNotReady");
      decisionSettings.set(runtime.decision.save(input));
      notify("@looi:runtimeModelSettingsSavedAndApplied");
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
      const verified = await verifyOpenAiApiKey(trimmedKey);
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
    async refreshProviderModels(providerId: string) {
      if (!runtime) return;
      modelRefreshCounts.set({ ...modelRefreshCounts(), [providerId]: (modelRefreshCounts()[providerId] ?? 0) + 1 });
      try {
        llmSnapshot.set(await runtime.agent.models.refreshModels(providerId));
      } catch {
        llmSnapshot.set(runtime.agent.models.snapshot());
      } finally {
        modelRefreshCounts.set({ ...modelRefreshCounts(), [providerId]: modelRefreshCounts()[providerId] - 1 });
      }
    },
    async saveProviderApiKey(
      input: Parameters<NativeRuntime["agent"]["models"]["saveApiKey"]>[0],
    ) {
      if (!runtime) throw new Error("@looi:runtimeLocalStorageIsNotReady");
      const snap = await runtime.agent.models.saveApiKey(input, action());
      llmSnapshot.set(snap);
      decisionSettings.set(runtime.decision.snapshot());
      const refreshedVoice = voice?.refreshCredentials(canAutoStandby(), input.providerId);
      if (refreshedVoice) syncVoiceConfig(refreshedVoice);
      else {
        voiceConfigured.set(false);
        voiceConfiguredProviders.set({});
        voiceKeyHint.set("");
      }
      if (input.providerId !== "custom") {
        await api.refreshProviderModels(input.providerId);
      }
      status.set("@looi:runtimeStandingBy");
      notify("@looi:runtimeModelSettingsSavedAndApplied");
    },
    async selectActiveModel(
      providerId: string,
      modelId: string,
      addCustomModel?: boolean,
    ) {
      try {
        if (!runtime) throw new Error("@looi:runtimeLocalStorageIsNotReady");
        const snap = await runtime.agent.models.selectActive(
          { providerId, modelId, addCustomModel },
          action(),
        );
        llmSnapshot.set(snap);
        notify(uiMessage("switchedModel", { model: modelId }));
      } catch (error) {
        fail(error);
      }
    },
    turnModelOverride: () => turnModelOverride(),
    setTurnModelOverride(binding: TierModelBinding | null) {
      turnModelOverride.set(binding);
    },
    affectedTiersForPlugin(pluginId: string): AgentModelTier[] {
      if (!runtime) return [];
      return runtime.agent.models.getAffectedTiersForPlugin(pluginId).affectedTiers;
    },
    async setTierModel(tier: AgentModelTier, binding: TierModelBinding) {
      try {
        if (!runtime) throw new Error("@looi:runtimeLocalStorageIsNotReady");
        const snap = await runtime.agent.models.setTierModel(
          { tier, binding },
          action(),
        );
        llmSnapshot.set(snap);
        notify(t("tierBindingSaved", { tier: t(tier === "main" ? "tierMainTitle" : tier === "subagent" ? "tierSubagentTitle" : "tierSmallTitle") }));
      } catch (error) {
        fail(error);
      }
    },
    async clearTierModel(tier: AgentModelTier) {
      try {
        if (!runtime) throw new Error("@looi:runtimeLocalStorageIsNotReady");
        const snap = await runtime.agent.models.clearTierModel(tier, action());
        llmSnapshot.set(snap);
        notify(t("tierBindingCleared", { tier: t(tier === "main" ? "tierMainTitle" : tier === "subagent" ? "tierSubagentTitle" : "tierSmallTitle") }));
      } catch (error) {
        fail(error);
      }
    },
    async setTierFallbackPolicy(tier: AgentModelTier, policy?: TierFallbackPolicy) {
      try {
        if (!runtime) throw new Error("@looi:runtimeLocalStorageIsNotReady");
        const snap = await runtime.agent.models.setTierFallbackPolicy(
          { tier, policy },
          action(),
        );
        llmSnapshot.set(snap);
      } catch (error) {
        fail(error);
      }
    },
    async removeProviderCredential(providerId: string) {
      try {
        if (!runtime) throw new Error("@looi:runtimeLocalStorageIsNotReady");
        const snap = await runtime.agent.models.removeCredential(
          providerId,
          action(),
        );
        llmSnapshot.set(snap);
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
          const failure = error as { stage?: string; code?: string | number } | null;
          const detail = failure?.stage && failure.code !== undefined
            ? `[${failure.stage} · ${failure.code}] ${text}`
            : text;
          oauthFlow.set({
            ...oauthFlow(),
            running: false,
            error: detail,
          });
          fail(detail);
        }
      }
    },
    submitProviderOAuthCallback(callbackUrl: string) {
      try {
        if (!runtime) throw new Error("@looi:runtimeLocalRuntimeIsNotReady");
        runtime.agent.models.submitOAuthCallback(callbackUrl);
        oauthFlow.set({ ...oauthFlow(), error: "" });
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        oauthFlow.set({ ...oauthFlow(), error: text });
        notify(text);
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
    selectVoiceProvider(providerId: string) {
      if (!voice) {
        voiceProviderId.set(providerId);
        return;
      }
      syncVoiceConfig(voice.selectProvider(providerId));
      voiceState.set(voice.snapshot());
    },
    cascadedConfig: () => cascadedConfig(),
    cascadedModels: () => cascadedModels(),
    cascadedStage: () => cascadedStage(),
    async releaseCascadedModelMemory() {
      if (!voice) throw new Error("@looi:runtimeVoiceIsNotReady");
      await voice.releaseCascadedModelMemory();
    },
    updateCascadedConfig(patch: Partial<CascadedVoiceConfig>) {
      if (!voice) throw new Error("@looi:runtimeVoiceIsNotReady");
      syncVoiceConfig(voice.setCascadedConfig(patch));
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
      try {
        await voice?.start();
      } catch (error) {
        fail(error);
      }
    },
    async previewVoice(voiceIdDraft?: string) {
      try {
        await voice?.preview({ voiceId: voiceIdDraft });
      } catch (error) {
        fail(error);
      }
    },
    async retryVoiceWake() {
      if (voice) standbyArmed = true;
      await voice?.enterStandby();
    },
    async restartVoiceSession() {
      api.dismissWakeGuide();
      try {
        await voice?.restartSession();
      } catch (error) {
        fail(error);
      }
    },
    stopVoice() {
      voice?.endSession();
      void stopBodyNow();
    },
    setWakeEnabled(enabled: boolean) {
      wakePreferenceTouched = true;
      if (!voice) {
        voiceState.update((previous) => ({ ...previous, wakeEnabled: enabled }));
        return;
      }
      try {
        voice.setWakeEnabled(enabled, {
          autoStandby: canAutoStandby(),
        });
      }
      catch (error) { fail(error); }
    },
    setWakeAutoTurnEnabled(enabled: boolean) {
      wakeAutoTurnTouched = true;
      runtime?.wakeOrientation.setEnabled(enabled);
      if (!voice) {
        voiceState.update((previous) => ({ ...previous, wakeAutoTurnEnabled: enabled }));
        return;
      }
      try {
        voice.setWakeAutoTurnEnabled(enabled);
      }
      catch (error) { fail(error); }
    },
    setWakeAckMode(mode: "voice" | "chime" | "off") {
      wakeAckModeTouched = true;
      if (!voice) {
        voiceState.update((previous) => ({ ...previous, wakeAckMode: mode }));
        return;
      }
      try {
        voice.setWakeAckMode(mode);
      }
      catch (error) { fail(error); }
    },
    muteVoice(value: boolean) {
      voice?.mute(value);
    },
    interruptVoice() {
      voice?.interrupt();
      void stopBodyNow();
    },
    configureVoice(key: string) {
      if (!voice) throw new Error("@looi:runtimeVoiceIsNotReady");
      voice.configure(key);
      syncVoiceConfig(voice.configuration());
    },
    clearVoiceCredentials() {
      if (!voice) throw new Error("@looi:runtimeVoiceIsNotReady");
      voice.clearCredentials();
      syncVoiceConfig(voice.configuration());
    },
    configureVoiceId(id: string) {
      if (!voice) throw new Error("@looi:runtimeVoiceIsNotReady");
      voice.configureVoiceId(id);
      syncVoiceConfig(voice.configuration());
    },
    agentToolInventory: () => ({
      voice: voice?.toolInventory(),
      foreground: runtime?.agent.taskToolInventory(true),
      background: runtime?.agent.taskToolInventory(false),
    }),
    ready: () => ready(),
    busy: () => busy(),
    toast: () => translateMessage(toast()),
    notify,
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
      videoAccount.start(homeConfiguration().region || "cn");
      homeSubView.set("video_login");
    },
    cancelXiaomiVideoLogin() {
      videoAccount.cancel();
      homeSubView.set("services");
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
      if (!sessionId || !cameraHost) return;
      const enabled = audio !== "waiting" && audio !== "playing";
      try {
        cameraHost.setPreviewAudio(sessionId, enabled);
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
      const audioState = cameraHost?.previewAudioState(event.sessionId) ?? "off";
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
      voice?.stop();
      homeDevices.set({});
      try {
        const connection = await homeLogin.start(region, action());
        homeConnection.set(connection);
        if (connection.configured && connection.connectionId) {
          homeDevices.set(await runtime.home.list());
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
          homeDevices.set(await runtime!.home.list());
        } finally {
          await syncHomeDashboard();
        }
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
            homeDevices.set(await runtime!.home.list());
          } catch {}
          await syncHomeDashboard();
        });
      } finally {
        if (alive) homeRefreshing.set(false);
      }
    },
    async setHomeSourceEnabled(source: HomeSourceId, enabled: boolean) {
      stopHomeCamera();
      if (!runtime) throw new Error("@looi:runtimeLocalRuntimeIsNotReady");
      await withHomeLoading(async () => {
        try {
          homeConnection.set(await runtime!.home.setSourceEnabled(source, enabled, action()));
          if (runtime!.home.connection()?.healthy) {
            homeDevices.set(await runtime!.home.list());
          } else {
            homeDevices.set({});
          }
        } finally {
          await syncHomeDashboard();
        }
      });
    },
    async setHomeApplianceLayout(
      applianceId: string,
      patch: { span?: TileSpan; order?: number },
    ) {
      if (!runtime) return;
      try {
        runtime.home.setApplianceLayout(applianceId, patch);
        await syncHomeDashboard();
      } catch (error) {
        if (alive) fail(error);
      }
    },
    async reorderHomeAppliances(orders: Array<{ id: string; order: number }>) {
      if (!runtime || orders.length === 0) return;
      try {
        for (const item of orders) {
          runtime.home.setApplianceLayout(item.id, { order: item.order });
        }
        await syncHomeDashboard();
      } catch (error) {
        if (alive) fail(error);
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
    async controlRoomPower(roomName: string, turnOn: boolean) {
      if (!runtime) return;
      const room = homeDashboard().rooms.find((r) => r.name === roomName);
      if (!room) return;
      const targets = turnOn
        ? room.roomPowerEntities.turnOnIds
        : room.roomPowerEntities.turnOffIds;
      for (const entityId of targets) {
        const domain = entityId.split(".")[0] || "switch";
        try {
          await runtime.home.controlAppliance(
            {
              entity_id: entityId,
              domain,
              service: turnOn ? "turn_on" : "turn_off",
              service_data: {},
            },
            action(),
          );
        } catch {}
      }
      if (alive) {
        try {
          homeDevices.set(await runtime.home.list());
        } catch {}
        await syncHomeDashboard();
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
      const modeChanged =
        next.mode !== undefined && next.mode !== bodyConfiguration().mode;
      try {
        const snap = await runtime.body.configure(next, action());
        if (alive) {
          bodyConfiguration.set(runtime.body.configuration());
          syncBodyStatus(snap, { suppressFeedback: modeChanged });
        }
      } catch (error) {
        if (alive) notifyBodyError(error);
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
      clearInteractionsForTask(taskId);
      try {
        const managed = voiceTaskCoordinator?.inspect(taskId);
        if (
          managed &&
          (managed.state === "running" ||
            managed.state === "waiting_user" ||
            managed.state === "queued")
        ) {
          const result = await voiceTaskCoordinator!.cancel(taskId);
          if (alive) {
            refreshTaskActivity(true);
            if (result.cancelled) notify(t("taskLiveCancelledNotice"));
          }
          return result.cancelled;
        }
        const stopped = await runtime.agent.cancelTask(taskId);
        if (alive) {
          refreshTaskActivity(true);
          syncScheduleSync();
          if (stopped.confirmed) notify(t("taskLiveCancelledNotice"));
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
    refreshTasks(offset = 0) {
      if (!runtime) return;
      try {
        const currentId = task()?.id;
        const page = runtime.agent.history.page(offset);
        const preferredId =
          currentId && (offset === tasks().offset || page.items.some((item) => item.id === currentId))
            ? currentId
            : windowSize().width >= 600
              ? page.items[0]?.id
              : undefined;
        const selectedTask = preferredId ? runtime.agent.history.details(preferredId) : undefined;
        tasks.set(page);
        task.set(selectedTask);
      } catch (error) {
        fail(error);
      }
    },
    inspectTask(id: string) {
      if (!runtime) return;
      try {
        task.set(runtime.agent.history.details(id));
      } catch (error) {
        fail(error);
      }
    },
    closeTask() {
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
      const prepared = runtime.traceExport.prepareClipboardExport(taskId);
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
      const written = runtime.traceExport.writeWorkspaceExport(taskId);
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
        const created = runtime.workItems.create(input, action());
        const currentFilter = workItemFilter();
        if (
          (currentFilter === "done" && created.state !== "done" && created.state !== "cancelled") ||
          (currentFilter === "needs_user" && created.state !== "needs_user") ||
          (currentFilter === "active" && (created.state === "done" || created.state === "cancelled"))
        ) {
          workItemFilter.set("all");
        }
        refreshWorkItemsState(created.id);
        return created;
      } catch (error) {
        fail(error);
        return undefined;
      }
    },
    updateWorkItem(id: string, patch: UpdateWorkItemInput) {
      if (!runtime) return undefined;
      try {
        const updated = runtime.workItems.update(id, patch, action());
        refreshWorkItemsState(id);
        return updated;
      } catch (error) {
        fail(error);
        return undefined;
      }
    },
    toggleWorkItemCriterion(id: string, criterionId: string, done: boolean) {
      if (!runtime) return undefined;
      try {
        const updated = runtime.workItems.toggleCriterion(id, criterionId, done, action());
        refreshWorkItemsState(id);
        return updated;
      } catch (error) {
        fail(error);
        return undefined;
      }
    },
    addWorkItemCriterion(id: string, text: string) {
      if (!runtime) return undefined;
      try {
        const updated = runtime.workItems.addCriterion(id, text, action());
        refreshWorkItemsState(id);
        return updated;
      } catch (error) {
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
        tasksSubView.set("sessions");
        api.openSpace("tasks");
        api.inspectTask(ref.id);
        return;
      }
      if (ref.kind === "schedule_rule") {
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
    async refreshSchedules() {
      if (!runtime) return;
      markSpaceRefreshed("schedules");
      try {
        const snap = await runtime.schedule.snapshot();
        applyScheduleData(snap, snap.permissionStatus);
      } catch (error) {
        if (alive) fail(error);
      }
    },
    createScheduleRule(input: CreateScheduleRuleInput) {
      if (!runtime) throw new Error("@looi:runtimeLocalStorageIsNotReady");
      const created = runtime.schedule.createRule(input, action());
      selectedScheduleRuleId.set(created.rule.id);
      syncScheduleSync();
      return created;
    },
    updateScheduleRule(id: string, patch: UpdateScheduleRuleInput) {
      if (!runtime) throw new Error("@looi:runtimeLocalStorageIsNotReady");
      const updated = runtime.schedule.updateRule(id, patch, action());
      selectedScheduleRuleId.set(updated.id);
      syncScheduleSync();
      return updated;
    },
    setScheduleRuleEnabled(id: string, enabled: boolean) {
      if (!runtime) return;
      try {
        runtime.schedule.setRuleEnabled(id, enabled, action());
        syncScheduleSync();
      } catch (error) {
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
      try {
        runtime.schedule.updateSettings({ autoFollowUpEnabled: enabled }, action());
        syncScheduleSync();
      } catch (error) {
        fail(error);
      }
    },
    setQuietHoursEnabled(enabled: boolean) {
      if (!runtime) return;
      try {
        runtime.schedule.setQuietHoursEnabled(enabled, action());
        syncScheduleSync();
      } catch (error) {
        fail(error);
      }
    },
    addQuietHoursWindow(input: Omit<QuietHoursWindow, "id"> & { id?: string }) {
      if (!runtime) throw new Error("@looi:runtimeLocalStorageIsNotReady");
      const next = runtime.schedule.addQuietHoursWindow(input, action());
      syncScheduleSync();
      return next;
    },
    updateQuietHoursWindow(id: string, patch: Partial<Omit<QuietHoursWindow, "id">>) {
      if (!runtime) throw new Error("@looi:runtimeLocalStorageIsNotReady");
      const next = runtime.schedule.updateQuietHoursWindow(id, patch, action());
      syncScheduleSync();
      return next;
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
    inspectScheduleTask(taskId: string) {
      if (!runtime || !taskId) return;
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
      message.set("");
      status.set("@looi:runtimeAgentIsThinking");
      let activeSendTaskId: string | undefined;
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
          }
        }
        return false;
      } finally {
        if (alive) {
          textTaskRunning.set(false);
          if (activeSendTaskId) clearInteractionsForTask(activeSendTaskId);
          else if (activeVoiceTaskCount() === 0) clearInteractionsBySource("foreground");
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
        clearInteractionByKey(target.taskId, target.id);
      } catch (error) {
        fail(error);
      }
    },
    answer(
      answers: Array<{ id: string; selected: string[]; custom?: string }>,
      target = interaction(),
    ) {
      if (!target || !runtime) return;
      try {
        runtime.agent.respond(target.taskId, target.id, { answers });
        clearInteractionByKey(target.taskId, target.id);
      } catch (error) {
        fail(error);
      }
    },
    async cancelInteractionTask(target = interaction()) {
      if (!target) return;
      if (target.source === "foreground") {
        if (!target.taskId) {
          await stop();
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
            await voiceTaskCoordinator?.cancel(target.taskId);
          } catch (error) {
            if (alive) fail(error);
          }
          return;
        }
        try {
          const stopped = await runtime?.cancelForeground(target.taskId);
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
        await runtime.agent.cancelTask(target.taskId);
        if (alive) syncScheduleSync();
      } catch (error) {
        if (alive) fail(error);
      }
    },
    stop,
  };
  return api;
}
