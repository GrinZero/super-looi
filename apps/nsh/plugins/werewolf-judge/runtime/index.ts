import type {
  Dispose,
  EffectScope,
  LanRoomSession,
  PluginContext,
  PluginContextSlice,
  PluginDefinition,
  PluginFailure,
  PluginRuntime,
  PluginStagePresentation,
  PluginStorage,
  PluginVoiceTool,
} from "../../../runtime/plugins/contracts.js";
import {
  PERSON_TRACKER_SERVICE_ID,
  type PersonTrackerService,
} from "../../vision-person-tracker/contracts.js";
import {
  WEREWOLF_PLUGIN_ID,
  type WerewolfAiMvpReview,
  type WerewolfCommand,
  type WerewolfLanStatus,
  type WerewolfLocale,
  type WerewolfMatchRecord,
  type WerewolfReplaySource,
  type WerewolfPhase,
  type WerewolfPresetId,
  type WerewolfPublicState,
  type WerewolfRole,
  type WerewolfRulesConfig,
} from "../contracts.js";
import { normalizeWerewolfLocale } from "../i18n.js";
import {
  msgAllDealtCloseEyes,
  msgEndgameMvpPrompt,
  msgLobbyGreeting,
  msgNightRoleClose,
  msgResumableSubtitle,
  msgRuntimeText,
} from "./i18n-runtime.js";
import { werewolfJudgeManifest } from "../manifest.js";
import {
  WerewolfChoreographer,
  defaultAbortableSleep,
  resolveStagePresentation,
} from "./choreography.js";
import {
  WerewolfEngine,
  WerewolfRuleError,
  type EngineTransitionOutcome,
  type WerewolfMatchCheckpointV1,
} from "./engine.js";
import {
  LanCompanionController,
  type CompanionSeatActionPayload,
} from "./lan-companion.js";
import { buildPresetRules, type RandomIntFn } from "./presets.js";
import {
  WerewolfSpatialDirector,
  extractMvpSeatFromReview,
} from "./spatial-director.js";
import { JudgeSpeechCoordinator } from "./speech-coordinator.js";

const STORAGE_RULES_KEY = "rules_v1";
const STORAGE_LOCALE_KEY = "locale_v1";
const STORAGE_MATCH_CHECKPOINT_KEY = "match_checkpoint_v1";
const STORAGE_MATCH_HISTORY_KEY = "match_history_v1";
const FIRST_NIGHT_COUNTDOWN_MS = 10_000;

type MatchHistoryState = Pick<WerewolfPublicState, "matchHistory" | "matchHistoryLoadError">;

interface MatchHistory {
  readonly records: readonly WerewolfMatchRecord[];
  readonly state: MatchHistoryState;
}

function projectMatchHistory(
  records: readonly WerewolfMatchRecord[],
  error: PluginFailure | null = null,
): MatchHistory {
  return {
    records,
    state: {
      matchHistory: records.map(({ replay: _replay, ...summary }) => summary),
      matchHistoryLoadError: error,
    },
  };
}

function readMatchHistory(storage: PluginStorage): MatchHistory {
  try {
    return projectMatchHistory(storage.get<readonly WerewolfMatchRecord[]>(STORAGE_MATCH_HISTORY_KEY) ?? []);
  } catch (error) {
    return projectMatchHistory([], toPluginFailure(error, "history.read", "ERR_WEREWOLF_HISTORY_READ"));
  }
}

type ReadReplayCommand = Extract<WerewolfCommand, { type: "read_match_replay" }>;
type MatchCommand = Exclude<WerewolfCommand, ReadReplayCommand>;

interface TerminalMatch {
  readonly record: WerewolfMatchRecord;
  readonly battleReport: string;
}

function isMatchActivePhase(phase: WerewolfPhase): boolean {
  return phase !== "idle" && phase !== "lobby" && phase !== "game_over";
}

const DIRECT_LOBBY_TRIGGER_RE =
  /^(?:(?:hey[\s,，]+)?(?:looi|洛伊|露伊|法官)[\s,，:：]+)?天黑[\s,，、~～-]*请闭眼(?:吧|啦|呀|啊)?[.!?。！？~～]*$/iu;

function isDirectLobbyTriggerPhrase(text: string): boolean {
  return DIRECT_LOBBY_TRIGGER_RE.test(text.trim());
}

function shouldRunSpeakerClock(
  phase: WerewolfPhase,
  sheriffSubphase: WerewolfPublicState["sheriffSubphase"],
): boolean {
  return (
    phase === "day_discussion" ||
    phase === "day_pk_speech" ||
    (phase === "sheriff_election" &&
      (sheriffSubphase === "speech" || sheriffSubphase === "pk_speech"))
  );
}

export interface WerewolfJudgePluginOptions {
  readonly locale?: WerewolfLocale;
  readonly randomInt?: RandomIntFn;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly nightIntroDelayMs?: number;
  readonly speakerTickMs?: number;
  readonly fixedRolesBySeat?: Readonly<Record<number, WerewolfRole>>;
  readonly autoAdvanceNightIntro?: boolean;
  readonly onTimingMaskScheduled?: (info: {
    readonly role: "guard" | "witch" | "seer";
    readonly plannedDelayMs: number;
  }) => void;
  readonly onDecoySweepExecuted?: (info: {
    readonly pulses: ReadonlyArray<{
      readonly speed: 0;
      readonly turn: number;
      readonly durationMs: number;
    }>;
  }) => void;
}

function readStoredRules(storage: PluginStorage): WerewolfRulesConfig {
  const saved = storage.get<Partial<WerewolfRulesConfig>>(STORAGE_RULES_KEY);
  const base = buildPresetRules("9p_standard");
  if (!saved || typeof saved !== "object") {
    return base;
  }
  const presetId = saved.presetId;
  if (
    presetId === "6p_joy" ||
    presetId === "9p_standard" ||
    presetId === "12p_guard" ||
    presetId === "12p_idiot"
  ) {
    const presetBase = buildPresetRules(presetId, {
      surfaceMode: saved.surfaceMode === "lan_companion" ? "lan_companion" : "on_device",
      motionMode:
        saved.motionMode === "stationary_gaze" || saved.motionMode === "embodied_approach"
          ? saved.motionMode
          : "embodied_patrol",
    });
    return {
      ...presetBase,
      hasSheriff: typeof saved.hasSheriff === "boolean" ? saved.hasSheriff : presetBase.hasSheriff,
      sameGuardSameSaveDies:
        typeof saved.sameGuardSameSaveDies === "boolean"
          ? saved.sameGuardSameSaveDies
          : presetBase.sameGuardSameSaveDies,
      witchSelfSaveMode:
        saved.witchSelfSaveMode === "first_night_only" ||
        saved.witchSelfSaveMode === "never" ||
        saved.witchSelfSaveMode === "any_night"
          ? saved.witchSelfSaveMode
          : presetBase.witchSelfSaveMode,
      speechSeconds:
        typeof saved.speechSeconds === "number" &&
        saved.speechSeconds >= 15 &&
        saved.speechSeconds <= 300
          ? saved.speechSeconds
          : presetBase.speechSeconds,
    };
  }
  return base;
}

function toPluginFailure(
  error: unknown,
  defaultStage: string,
  defaultCode = "ERR_WEREWOLF_RUNTIME",
): PluginFailure {
  if (error instanceof WerewolfRuleError) {
    return {
      stage: error.stage,
      code: error.code,
      reason: error.reason,
    };
  }
  if (error && typeof error === "object") {
    const rec = error as { stage?: unknown; code?: unknown; reason?: unknown; message?: unknown };
    const stage = typeof rec.stage === "string" && rec.stage ? rec.stage : defaultStage;
    const code =
      typeof rec.code === "string" || typeof rec.code === "number"
        ? rec.code
        : defaultCode;
    const reason =
      typeof rec.reason === "string" && rec.reason
        ? rec.reason
        : typeof rec.message === "string" && rec.message
          ? rec.message
          : String(error);
    return { stage, code, reason };
  }
  return {
    stage: defaultStage,
    code: defaultCode,
    reason: String(error),
  };
}

function rethrowWithStage(error: unknown, defaultStage: string, defaultCode?: string): never {
  if (error instanceof WerewolfRuleError) {
    throw error;
  }
  const failure = toPluginFailure(error, defaultStage, defaultCode);
  throw Object.assign(
    error instanceof Error
      ? error
      : new Error(`[stage=${failure.stage} code=${String(failure.code)}] ${failure.reason}`),
    {
      stage: failure.stage,
      code: failure.code,
      reason: failure.reason,
    },
  );
}

function isNoiseOnlyUtterance(text: string): boolean {
  const stripped = text.replace(/[\s,.!?;:，。！？；：、…~～\-—'"“”‘’()（）]/g, "");
  return stripped.length <= 3;
}

export function werewolfJudgeDefinition(
  options: WerewolfJudgePluginOptions = {},
): PluginDefinition<WerewolfPublicState, WerewolfCommand> {
  return {
    manifest: werewolfJudgeManifest,
    initialState: (storage) => {
      const rules = readStoredRules(storage);
      const initialLocale =
        options.locale !== undefined
          ? normalizeWerewolfLocale(options.locale)
          : normalizeWerewolfLocale(storage.get(STORAGE_LOCALE_KEY));
      const bootstrapEngine = new WerewolfEngine({
        locale: initialLocale,
        initialRules: rules,
        randomInt: options.randomInt,
        now: options.now,
      });
      const savedCheckpoint = storage.get<WerewolfMatchCheckpointV1 | undefined>(
        STORAGE_MATCH_CHECKPOINT_KEY,
      );
      let restoredPaused = false;
      let restoredClaims: number[] = [];
      let mutedByHost = false;
      if (savedCheckpoint && !savedCheckpoint.completedMatch) {
        const result = bootstrapEngine.restoreCheckpoint(savedCheckpoint);
        if (result.restored) {
          restoredPaused = true;
          restoredClaims = result.lanSeatTokens.map(([seat]) => seat).sort((a, b) => a - b);
          mutedByHost = result.mutedByHost;
        }
      }
      const bootstrapState = bootstrapEngine.projectPublicState({
        dealingFaceAligned: false,
        previewSessionId: null,
        visionAvailable: false,
        lan: {
          active: false,
          baseUrl: null,
          lanIpv4: null,
          port: null,
          claimedSeats: restoredClaims,
          error: null,
        },
        hostPaused: restoredPaused,
        hasResumableMatch: isMatchActivePhase(bootstrapEngine.getPhase()),
      });
      return {
        ...bootstrapState,
        ...readMatchHistory(storage).state,
        matchHistoryVersion: 0,
        voiceStatus: {
          ...bootstrapState.voiceStatus,
          mutedByHost,
          lastSpokenText: bootstrapState.lastJudgeSpeech || null,
        },
      };
    },
    create: (ctx) => new WerewolfJudgePluginRuntime(ctx, options),
  };
}

export class WerewolfJudgePluginRuntime
  implements PluginRuntime<WerewolfCommand, WerewolfPublicState | WerewolfMatchRecord>
{
  private readonly engine: WerewolfEngine;
  private readonly choreographer: WerewolfChoreographer;
  private readonly spatialDirector: WerewolfSpatialDirector;
  private readonly lanCompanion: LanCompanionController;
  private readonly speechCoordinator: JudgeSpeechCoordinator;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly nightIntroDelayMs: number;
  private readonly speakerTickMs: number;
  private locale: WerewolfLocale;

  private personTracker: PersonTrackerService | null = null;
  private dealingTrackScope: EffectScope | null = null;
  private previewSessionId: string | null = null;
  private dealingFaceAligned = false;

  private matchStageScope: EffectScope | null = null;
  private stagePresentationDispose: Dispose | null = null;
  private lastPresentationJson = "";

  private nightScope: EffectScope | null = null;
  private nightTaskAbort: AbortController | null = null;
  private nightSweepAbort: AbortController | null = null;

  private dayContext: { scope: EffectScope; slice: PluginContextSlice } | null = null;

  private lanScope: EffectScope | null = null;
  private lanSession: LanRoomSession | null = null;
  private lanError: string | null = null;
  private lastLanPort: number | undefined = undefined;

  private speakerInterval: ReturnType<typeof setInterval> | null = null;
  private firstNightCountdown: {
    readonly startsAtMs: number;
    readonly timer: ReturnType<typeof setTimeout>;
    readonly listening: AbortController;
  } | null = null;
  private hostPaused = false;
  private playerSpeech?: { key: string; listening: AbortController; latest: string; failed: boolean };
  private closingNightRole: Promise<void> | null = null;
  private appForegroundActive = true;
  private readonly pendingMvpReviews = new Map<string, symbol>();
  private history: MatchHistory;
  private matchHistoryVersion = 0;
  private terminalMatch: TerminalMatch | null = null;
  private terminalCheckpoint: WerewolfMatchCheckpointV1 | null = null;
  private archivedMatchId: string | null = null;
  private opQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly ctx: PluginContext<WerewolfPublicState>,
    private readonly options: WerewolfJudgePluginOptions = {},
  ) {
    const initialRules = readStoredRules(ctx.storage);
    this.history = readMatchHistory(ctx.storage);
    this.sleep = options.sleep ?? defaultAbortableSleep;
    this.nightIntroDelayMs = options.nightIntroDelayMs ?? 1200;
    this.speakerTickMs = options.speakerTickMs ?? 1000;
    this.locale =
      options.locale !== undefined
        ? normalizeWerewolfLocale(options.locale)
        : normalizeWerewolfLocale(ctx.storage.get(STORAGE_LOCALE_KEY));

    this.engine = new WerewolfEngine({
      locale: this.locale,
      initialRules,
      randomInt: options.randomInt,
      now: options.now,
    });

    this.choreographer = new WerewolfChoreographer({
      face: ctx.face,
      body: ctx.body,
      pluginScope: ctx.scope,
      randomInt: options.randomInt,
      sleep: this.sleep,
      onTimingMaskScheduled: options.onTimingMaskScheduled,
      onDecoySweepExecuted: options.onDecoySweepExecuted,
    });

    this.spatialDirector = new WerewolfSpatialDirector({
      choreographer: this.choreographer,
      getBody: () => this.ctx.body,
      getTracker: () => this.personTracker,
      getPlayerCount: () => this.engine.getPlayerCount(),
      getMotionMode: () => this.engine.getRules().motionMode,
      getSurfaceMode: () => this.engine.getRules().surfaceMode,
      isDealingRevealing: () => this.engine.isDealingRevealing(),
      isStageInteractive: () => !this.hostPaused && this.appForegroundActive,
      ensureServoLease: async () => {
        await this.ensureMatchStageMounted();
      },
      setSeatPortrait: (seat, uri) => {
        if (seat >= 1 && seat <= this.engine.getPlayerCount()) {
          this.engine.setSeatPortrait(seat, uri);
        }
      },
      onPreviewSessionChange: (previewId) => {
        this.previewSessionId = previewId;
      },
      onFaceAlignedChange: (aligned) => {
        this.dealingFaceAligned = aligned;
      },
      onStateChange: () => {
        this.syncPublicState();
      },
    });

    this.lanCompanion = new LanCompanionController({
      engine: this.engine,
      getLocale: () => this.locale,
      onClaimsChanged: () => {
        this.persistCheckpoint();
        this.syncPublicState();
      },
      onAuthenticatedAction: async (seat, payload) => {
        await this.enqueueOperation(() => this.handleCompanionAction(seat, payload));
      },
    });

    this.speechCoordinator = new JudgeSpeechCoordinator({
      ai: ctx.ai,
      pluginId: WEREWOLF_PLUGIN_ID,
      getLocale: () => this.locale,
      isPaused: () => this.hostPaused || !this.appForegroundActive,
      sleep: (ms, signal) => this.sleep(ms, signal),
      onStatusChange: () => {
        this.syncPublicState();
      },
      onSpeechFailure: (failure) => {
        this.ctx.setLastError(failure);
      },
    });
  }

  async start(): Promise<void> {
    // 1. Soft dependency on `vision.person-tracker`
    this.ctx.services.whenAvailable<PersonTrackerService>(
      PERSON_TRACKER_SERVICE_ID,
      (service, depScope) => {
        this.personTracker = service;
        this.spatialDirector.syncFromTracker();
        this.syncDealingCameraSubscription();
        this.syncPublicState();
        depScope.onDispose(() => {
          if (this.personTracker === service) {
            this.personTracker = null;
            this.previewSessionId = null;
            this.dealingFaceAligned = false;
            this.spatialDirector.freezeMotion("tracker_disposed");
            void this.stopDealingCameraSubscription();
            this.syncPublicState();
          }
        });
      },
      this.ctx.scope,
    );

    // 1b. Dock/undock safety synchronization so re-docking during dealing never twists the base unexpectedly
    this.spatialDirector.initDockedState(this.ctx.body?.status().isDocked ?? null);
    this.ctx.body?.subscribeStatus((bodyStatus) => {
      this.spatialDirector.handleBodyStatusChange(bodyStatus.isDocked, this.engine.getPhase());
    }, this.ctx.scope);

    // 2. Host top-right "Exit Stage" synchronization
    this.ctx.stage?.onHostExit(() => {
      this.hostPaused = true;
      this.spatialDirector.freezeMotion("host_exit");
      this.speechCoordinator.bumpEpoch();
      this.cancelActiveNightTask();
      void this.enqueueOperation(() => this.handleHostStageExited());
    }, this.ctx.scope);

    // 3. Foreground/background synchronization for leases, checkpoint & LAN recovery
    this.ctx.onAppForegroundChange?.((active) => {
      this.appForegroundActive = active;
      if (!active) {
        this.speechCoordinator.bumpEpoch();
        this.cancelActiveNightTask();
      }
      void this.enqueueOperation(() => this.handleForegroundChanged(active));
    }, this.ctx.scope);

    // 4. Register daytime voice tools and consume start/direct-lobby phrases.
    this.ctx.ai?.useContribution(
      {
        voiceTools: this.buildVoiceTools(),
      },
      this.ctx.scope,
    );
    this.ctx.ai?.interceptUserTurn(async ({ channel, text }) => {
      const countdown = this.firstNightCountdown;
      if (
        countdown &&
        channel === "voice" &&
        /^(?:(?:looi|洛伊)[\s,，]+)?(?:开始游戏|(?:start|begin)(?:\s+the)?\s+game)[.!?。！？]*$/iu.test(
          text.trim(),
        )
      ) {
        await this.finishFirstNightCountdown(countdown.timer);
        return { decision: "handled" };
      }
      if (
        channel === "voice" &&
        this.engine.getPhase() === "lobby" &&
        !this.hostPaused &&
        this.spatialDirector.hasUsableSeatMap() &&
        /^(?:(?:looi|洛伊|法官)[\s,，]+)?(?:对齐\s*[1一]\s*号|align\s+seat\s*(?:1|one))[.!?。！？]*$/iu.test(
          text.trim(),
        )
      ) {
        await this.enqueueOperation(() => this.spatialDirector.alignSeatOne());
        const reply =
          this.locale === "en-US"
            ? "Seat 1 aligned. Tabletop seat map is ready."
            : "已对齐 1 号方位，上局座位图可以直接复用。";
        return {
          decision: "handled",
          spokenReply: this.speechCoordinator.isMutedByHost() ? undefined : reply,
          answer: reply,
        };
      }
      if (isDirectLobbyTriggerPhrase(text)) {
        return this.handleDirectLobbyTrigger();
      }
      return;
    }, this.ctx.scope);

    // 5. Restore cold-boot match checkpoint non-intrusively into hostPaused state
    const savedCheckpoint = this.ctx.storage.get<WerewolfMatchCheckpointV1 | undefined>(
      STORAGE_MATCH_CHECKPOINT_KEY,
    );
    if (savedCheckpoint) {
      const outcome = this.engine.restoreCheckpoint(savedCheckpoint);
      if (outcome.restored) {
        this.locale = this.engine.getLocale();
        this.hostPaused = true;
        if (this.engine.getCompletedMatch()) {
          try {
            const recovered = this.unarchivedMatch();
            this.clearCheckpoint();
            if (recovered && !recovered.replay?.review) void this.generateEndgameMvpReview();
            this.engine.exitToIdle();
            this.hostPaused = false;
          } catch (error) {
            this.ctx.setLastError(
              toPluginFailure(error, "history.recover", "ERR_WEREWOLF_HISTORY_RECOVERY"),
            );
          }
        } else {
          this.lanCompanion.restoreSeatTokens(outcome.lanSeatTokens);
        }
        if (this.hostPaused) {
          this.speechCoordinator.restoreMutedByHost(outcome.mutedByHost);
          this.speechCoordinator.seedSubtitle(savedCheckpoint.lastJudgeSpeech ?? "");
        }
      }
    }

    this.ctx.scope.onDispose(async () => {
      this.stopSpeakerClock();
      this.speechCoordinator.bumpEpoch();
      this.ctx.stage?.setResumableSession(null);
      await this.teardownAllSubScopes({ clearLanTokens: false });
    });

    this.syncSpeakerClockForCurrentPhase();
    if (this.history.state.matchHistoryLoadError) {
      this.ctx.setLastError(this.history.state.matchHistoryLoadError);
    }
    this.syncPublicState();
  }

  async stop(): Promise<void> {
    this.hostPaused = true;
    this.spatialDirector.freezeMotion("plugin_stop");
    this.stopFirstNightCountdown();
    this.cancelActiveNightTask();
    this.stopSpeakerClock();
    this.speechCoordinator.bumpEpoch();
    await this.opQueue;
    this.persistCheckpoint();
    this.ctx.stage?.setResumableSession(null);
    await this.teardownAllSubScopes({ clearLanTokens: false });
    this.engine.exitToIdle();
    this.hostPaused = false;
    this.syncPublicState();
  }

  async configure(values: Record<string, string>): Promise<void> {
    const patch: Partial<WerewolfRulesConfig> = {};
    if (values.presetId === "6p_joy" || values.presetId === "9p_standard" || values.presetId === "12p_guard" || values.presetId === "12p_idiot") {
      this.engine.selectPreset(values.presetId);
    }
    if (values.surfaceMode === "on_device" || values.surfaceMode === "lan_companion") {
      (patch as { surfaceMode?: WerewolfRulesConfig["surfaceMode"] }).surfaceMode =
        values.surfaceMode;
    }
    if (
      values.motionMode === "embodied_patrol" ||
      values.motionMode === "embodied_approach" ||
      values.motionMode === "stationary_gaze"
    ) {
      (patch as { motionMode?: WerewolfRulesConfig["motionMode"] }).motionMode =
        values.motionMode;
    }
    if (Object.keys(patch).length > 0) {
      this.engine.updateRules(patch);
    }
    this.persistRules();
    this.syncPublicState();
  }

  handleCommand(command: ReadReplayCommand): Promise<WerewolfMatchRecord>;
  handleCommand(command: MatchCommand): Promise<WerewolfPublicState>;
  handleCommand(command: WerewolfCommand): Promise<WerewolfPublicState | WerewolfMatchRecord>;
  async handleCommand(command: WerewolfCommand): Promise<WerewolfPublicState | WerewolfMatchRecord> {
    if (command.type === "set_judge_voice_muted" && command.muted) {
      this.speechCoordinator.setMutedByHost(true);
    } else if (command.type === "exit_to_idle" || command.type === "abort_match_to_lobby") {
      this.hostPaused = true;
      this.spatialDirector.freezeMotion(command.type);
      this.speechCoordinator.bumpEpoch();
      this.cancelActiveNightTask();
    } else if (command.type === "cancel_tabletop_scan") {
      this.spatialDirector.cancelTabletopScan();
    } else if (command.type === "set_deal_reveal" && command.revealing) {
      this.spatialDirector.freezeMotion("deal_reveal_immediate");
    } else if (
      command.type === "fallback_to_center_pivot" ||
      command.type === "step_back_deal" ||
      command.type === "start_dealing" ||
      command.type === "play_again"
    ) {
      // Preempt any in-flight scan/calibration/approach immediately so opQueue unblocks without waiting.
      this.spatialDirector.freezeMotion(command.type);
    }
    return this.enqueueOperation(async () => {
      try {
        if (command.type === "read_match_replay") {
          return this.readReplay(command.source);
        }
        this.ctx.setLastError(undefined);
        await this.dispatchCommand(command);
        return this.ctx.getState();
      } catch (error) {
        const failure = toPluginFailure(error, `command:${command.type}`);
        this.ctx.setLastError(failure);
        return rethrowWithStage(error, failure.stage);
      }
    });
  }

  private enqueueOperation<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.opQueue.then(() => fn());
    this.opQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // ===========================================================================
  // Command Dispatch
  // ===========================================================================

  private async handleDirectLobbyTrigger(): Promise<
    | {
        readonly decision: "handled";
        readonly spokenReply?: string;
        readonly answer: string;
      }
    | undefined
  > {
    if (isMatchActivePhase(this.engine.getPhase()) && !this.hostPaused) {
      return undefined;
    }
    const result = await this.enqueueOperation(async () => {
      const currentPhase = this.engine.getPhase();
      if (isMatchActivePhase(currentPhase) && !this.hostPaused) {
        return undefined;
      }
      this.ctx.setLastError(undefined);
      try {
        if (currentPhase === "lobby") {
          await this.dispatchCommand({ type: "resume_stage" });
          return { reply: msgLobbyGreeting(this.locale, this.ctx.getState().rules.playerCount) };
        }
        if (isMatchActivePhase(currentPhase)) {
          await this.dispatchCommand({ type: "resume_stage" });
          return { reply: msgRuntimeText(this.locale, "resumed_active_match") };
        }
        await this.openLobbyFlow(undefined, { announce: false });
        return { reply: msgLobbyGreeting(this.locale, this.ctx.getState().rules.playerCount) };
      } catch (error) {
        const failure = toPluginFailure(error, "voice:werewolf_direct_lobby");
        this.ctx.setLastError(failure);
        return rethrowWithStage(error, failure.stage);
      }
    });
    if (!result) return undefined;
    return {
      decision: "handled",
      spokenReply: this.speechCoordinator.isMutedByHost() ? undefined : result.reply,
      answer: result.reply,
    };
  }

  private async openLobbyFlow(
    presetId?: WerewolfPresetId,
    options?: { readonly announce?: boolean },
  ): Promise<void> {
    this.clearCheckpoint();
    this.stopFirstNightCountdown();
    this.hostPaused = false;
    this.speechCoordinator.bumpEpoch();
    this.cancelActiveNightTask();
    this.lanCompanion.clearAllClaims();
    const outcome = this.engine.openLobby(presetId);
    this.persistRules();
    this.lanCompanion.pruneOutOfRangeClaims(this.engine.getPlayerCount());
    this.syncResumableSession();
    await this.ensureMatchStageMounted();
    if (this.engine.getRules().surfaceMode === "lan_companion") {
      await this.ensureLanRoomOpen();
    } else if (this.lanSession) {
      await this.closeLanRoom({ clearTokens: true });
    }
    if (options?.announce === false) {
      if (outcome.announcement) {
        this.speechCoordinator.seedSubtitle(outcome.announcement);
      }
      await this.applyPostTransitionEffects({ ...outcome, announcement: undefined });
      return;
    }
    await this.applyPostTransitionEffects(outcome);
  }

  private applyLocale(nextLocale: WerewolfLocale): void {
    const normalized = normalizeWerewolfLocale(nextLocale);
    this.ctx.storage.set(STORAGE_LOCALE_KEY, normalized);
    const localeChanged = this.locale !== normalized;
    this.locale = normalized;
    const engineChanged = this.engine.setLocale(normalized);
    if (!localeChanged && !engineChanged) {
      return;
    }
    this.speechCoordinator.syncOnLocaleChange(this.engine.getLastJudgeSpeech());
    if (this.dayContext?.scope.active) {
      void this.disposeDayContext();
    }
    this.syncLifecycleScopesForCurrentPhase();
    this.syncResumableSession();
    this.persistCheckpoint();
    this.syncPublicState();
  }

  private async dispatchCommand(command: MatchCommand): Promise<void> {
    switch (command.type) {
      case "set_locale": {
        this.applyLocale(command.locale);
        return;
      }

      case "open_lobby": {
        if (command.locale) {
          this.applyLocale(command.locale);
        }
        await this.openLobbyFlow(command.presetId, { announce: true });
        return;
      }

      case "abort_match_to_lobby": {
        this.clearCheckpoint();
        this.stopFirstNightCountdown();
        this.hostPaused = false;
        this.spatialDirector.resetMatchMotionState();
        this.speechCoordinator.bumpEpoch();
        this.cancelActiveNightTask();
        this.stopSpeakerClock();
        this.lanCompanion.clearAllClaims();
        const outcome = this.engine.openLobby();
        this.syncResumableSession();
        await this.ensureMatchStageMounted();
        if (this.engine.getRules().surfaceMode === "lan_companion") {
          await this.ensureLanRoomOpen();
        }
        await this.applyPostTransitionEffects(outcome);
        return;
      }

      case "resume_stage": {
        if (command.locale) {
          this.applyLocale(command.locale);
        }
        this.hostPaused = false;
        this.syncResumableSession();
        if (this.engine.getPhase() === "idle") {
          const outcome = this.engine.openLobby();
          await this.ensureMatchStageMounted();
          if (this.engine.getRules().surfaceMode === "lan_companion") {
            await this.ensureLanRoomOpen();
          }
          await this.applyPostTransitionEffects(outcome);
          return;
        }
        await this.ensureMatchStageMounted();
        await this.resumeActivePhaseSideEffects();
        return;
      }

      case "exit_to_idle": {
        this.clearCheckpoint();
        this.hostPaused = false;
        this.spatialDirector.resetMatchMotionState();
        this.speechCoordinator.resetForIdle();
        this.cancelActiveNightTask();
        this.stopSpeakerClock();
        await this.teardownAllSubScopes({ clearLanTokens: true });
        this.engine.exitToIdle();
        this.syncResumableSession();
        this.syncPublicState();
        return;
      }

      case "select_preset": {
        this.engine.selectPreset(command.presetId);
        this.lanCompanion.pruneOutOfRangeClaims(this.engine.getPlayerCount());
        this.persistRules();
        this.syncPublicState();
        return;
      }

      case "update_rules": {
        this.engine.updateRules(command.patch);
        this.lanCompanion.pruneOutOfRangeClaims(this.engine.getPlayerCount());
        this.persistRules();
        if (
          command.patch.surfaceMode === "lan_companion" &&
          this.engine.getPhase() !== "idle"
        ) {
          await this.ensureLanRoomOpen();
        } else if (
          command.patch.surfaceMode === "on_device" &&
          this.lanSession &&
          (this.engine.getPhase() === "idle" || this.engine.getPhase() === "lobby")
        ) {
          await this.closeLanRoom({ clearTokens: true });
        }
        this.syncPublicState();
        this.syncStagePresentation();
        return;
      }

      case "set_role_count": {
        this.engine.setRoleCount(command.role, command.count);
        this.lanCompanion.pruneOutOfRangeClaims(this.engine.getPlayerCount());
        this.persistRules();
        this.syncPublicState();
        return;
      }

      case "set_seat_nickname": {
        this.engine.setSeatNickname(command.seat, command.nickname);
        this.persistCheckpoint();
        this.syncPublicState();
        return;
      }

      case "toggle_lan_room": {
        if (command.enabled) {
          await this.ensureLanRoomOpen({ keepExistingTokens: true });
        } else {
          await this.closeLanRoom({ clearTokens: true });
        }
        this.persistCheckpoint();
        this.syncPublicState();
        return;
      }

      case "refresh_lan_address": {
        if (this.lanSession) {
          try {
            if (this.lanSession.refreshAddressesAsync) {
              const info = await this.lanSession.refreshAddressesAsync();
              if (info.port > 0) {
                this.lastLanPort = info.port;
              }
            } else {
              this.lanSession.refreshAddresses();
            }
            this.lanError = null;
          } catch (error) {
            const failure = toPluginFailure(error, "lan_refresh", "ERR_LAN_ROOM_REFRESH_FAILED");
            this.lanError = `[stage=${failure.stage} code=${String(failure.code)}] ${failure.reason}`;
            this.syncPublicState();
            throw error;
          }
        }
        this.syncPublicState();
        return;
      }

      case "release_lan_seat": {
        this.lanCompanion.releaseSeatToken(command.seat);
        this.persistCheckpoint();
        this.syncPublicState();
        return;
      }

      case "start_dealing": {
        this.clearCheckpoint();
        this.hostPaused = false;
        this.spatialDirector.resetMatchMotionState();
        this.speechCoordinator.bumpEpoch();
        this.cancelActiveNightTask();
        this.stopSpeakerClock();
        await this.ensureMatchStageMounted();
        if (this.engine.getRules().surfaceMode === "lan_companion") {
          await this.ensureLanRoomOpen({ keepExistingTokens: true });
        }
        const outcome = this.engine.startDealing(
          this.options.fixedRolesBySeat
            ? { fixedRolesBySeat: this.options.fixedRolesBySeat }
            : undefined,
        );
        this.spatialDirector.syncFromTracker();
        this.syncDealingCameraSubscription();
        await this.applyPostTransitionEffects(outcome);
        const firstSeat = this.engine.getDealingCurrentSeat();
        if (firstSeat !== null) {
          void this.focusDealingSeat(firstSeat, false);
        }
        return;
      }

      case "capture_seat_portrait": {
        await this.capturePortraitForSeat(command.seat);
        this.syncPublicState();
        return;
      }

      case "calibrate_base": {
        await this.spatialDirector.calibrateBase();
        return;
      }

      case "start_tabletop_scan": {
        await this.spatialDirector.startTabletopScan();
        return;
      }

      case "cancel_tabletop_scan": {
        this.spatialDirector.cancelTabletopScan();
        return;
      }

      case "align_seat_one": {
        await this.spatialDirector.alignSeatOne();
        return;
      }

      case "swap_seat_anchors": {
        this.spatialDirector.swapSeatAnchors(command.seatA, command.seatB);
        this.persistCheckpoint();
        return;
      }

      case "set_seat_one_anchor": {
        this.spatialDirector.setSeatOneAnchor(command.seat);
        this.persistCheckpoint();
        return;
      }

      case "assign_scan_candidate": {
        this.spatialDirector.assignCandidateToSeat(command.candidateId, command.seat);
        this.persistCheckpoint();
        return;
      }

      case "dismiss_scan_candidate": {
        this.spatialDirector.dismissCandidate(command.candidateId);
        return;
      }

      case "clear_seat_map": {
        this.spatialDirector.clearSeatMap();
        this.persistCheckpoint();
        return;
      }

      case "resume_blocked_approach": {
        await this.spatialDirector.resumeBlockedApproach();
        return;
      }

      case "fallback_to_center_pivot": {
        this.engine.updateRules({ motionMode: "embodied_patrol" });
        this.persistRules();
        this.spatialDirector.resetAfterFallbackToCenterPivot();
        const dealingSeat = this.engine.getDealingCurrentSeat();
        if (this.engine.getPhase() === "dealing" && dealingSeat !== null) {
          void this.focusDealingSeat(dealingSeat, false);
        }
        return;
      }

      case "set_deal_reveal": {
        this.engine.setDealReveal(command.seat, command.revealing);
        if (command.revealing) {
          this.spatialDirector.freezeMotion("deal_reveal");
          void this.choreographer.stopWheelPivot().catch(() => {});
        }
        this.syncPublicState();
        return;
      }

      case "confirm_seat_dealt": {
        const stateBefore = this.ctx.getState();
        const seatView = stateBefore.seats[command.seat - 1];
        const shouldAutoCapture = Boolean(
          this.personTracker && seatView && !seatView.portraitDataUri,
        );
        const outcome = this.engine.confirmSeatDealt(command.seat);
        this.dealingFaceAligned = false;
        if (shouldAutoCapture) {
          void this.capturePortraitForSeat(
            command.seat,
            () => this.engine.getPhase() === "dealing",
          )
            .then((applied) => {
              if (applied) {
                this.persistCheckpoint();
                this.syncPublicState();
              }
            })
            .catch(() => {});
        }
        const nextDealingSeat = this.engine.getDealingCurrentSeat();
        if (nextDealingSeat !== null) {
          void this.focusDealingSeat(nextDealingSeat, true);
        } else if (this.spatialDirector.isDockedAwayFromCenter()) {
          void this.spatialDirector.ensureReturnedToCenter().catch(() => {});
        }
        await this.applyPostTransitionEffects(outcome, { dealingSeatPrompt: true });
        return;
      }

      case "step_back_deal": {
        this.spatialDirector.freezeMotion("step_back_deal");
        const outcome = this.engine.stepBackDeal();
        this.dealingFaceAligned = false;
        this.syncDealingCameraSubscription();
        await this.applyPostTransitionEffects(outcome, { dealingSeatPrompt: true });
        const prevDealingSeat = this.engine.getDealingCurrentSeat();
        if (prevDealingSeat !== null) {
          void this.focusDealingSeat(prevDealingSeat, false);
        }
        return;
      }

      case "replay_last_speech": {
        const voiceStatus = this.speechCoordinator.status();
        if (!voiceStatus.lastSpokenText) {
          throw new WerewolfRuleError(
            "replay_last_speech",
            "ERR_NO_JUDGE_SPEECH",
            msgRuntimeText(this.locale, "no_judge_speech"),
          );
        }
        if (voiceStatus.mutedByHost) {
          throw new WerewolfRuleError(
            "replay_last_speech",
            "ERR_JUDGE_VOICE_MUTED",
            msgRuntimeText(this.locale, "judge_voice_muted"),
          );
        }
        if (this.playerSpeech?.failed) this.stopPlayerSpeech();
        void this.speechCoordinator.replayLast(this.engine.getPhase() === "dealing").catch((err) => {
          this.ctx.setLastError(
            toPluginFailure(err, "replay_last_speech", "ERR_JUDGE_SPEECH_FAILED"),
          );
        });
        return;
      }

      case "set_judge_voice_muted": {
        this.speechCoordinator.setMutedByHost(command.muted);
        if (
          !command.muted &&
          !this.hostPaused &&
          this.appForegroundActive &&
          this.engine.getPhase() !== "idle"
        ) {
          void this.speechCoordinator.warmConnection({ force: true, reportError: false });
        }
        this.persistCheckpoint();
        this.syncPublicState();
        return;
      }

      case "begin_first_night": {
        if (this.hostPaused || !this.appForegroundActive) {
          throw new WerewolfRuleError(
            "begin_first_night",
            "ERR_WEREWOLF_HOST_PAUSED",
            msgRuntimeText(this.locale, "return_to_stage"),
          );
        }
        if (this.spatialDirector.isDockedAwayFromCenter()) {
          await this.spatialDirector.ensureReturnedToCenter();
        }
        this.spatialDirector.markNightDecoyActive();
        await this.speechCoordinator.finishDealingPrompt();
        const outcome = this.engine.beginFirstNight();
        this.stopFirstNightCountdown();
        await this.stopDealingCameraSubscription();
        await this.applyPostTransitionEffects(outcome);
        return;
      }

      case "set_night_gate": {
        this.engine.setNightGate(command.unlocked);
        if (command.unlocked && !this.hostPaused && this.appForegroundActive) {
          void this.speechCoordinator.warmConnection({ force: false, reportError: false });
        }
        this.syncPublicState();
        return;
      }

      case "select_night_target": {
        this.engine.selectNightTarget(command.targetSeat);
        this.syncPublicState();
        return;
      }

      case "submit_guard_action": {
        const outcome = this.engine.submitGuardAction(command.targetSeat);
        await this.finishLivingNightRoleStep(msgNightRoleClose(this.locale, "guard"), outcome);
        return;
      }

      case "submit_wolf_action": {
        const outcome = this.engine.submitWolfAction(command.targetSeat);
        await this.finishLivingNightRoleStep(msgNightRoleClose(this.locale, "werewolf"), outcome);
        return;
      }

      case "submit_witch_action": {
        const outcome = this.engine.submitWitchAction({
          save: command.save,
          poisonTargetSeat: command.poisonTargetSeat,
        });
        await this.finishLivingNightRoleStep(msgNightRoleClose(this.locale, "witch"), outcome);
        return;
      }

      case "submit_seer_check": {
        this.engine.submitSeerCheck(command.targetSeat);
        this.persistCheckpoint();
        this.syncPublicState();
        return;
      }

      case "finish_seer_turn": {
        const outcome = this.engine.finishSeerTurn();
        await this.finishLivingNightRoleStep(msgNightRoleClose(this.locale, "seer"), outcome);
        return;
      }

      case "toggle_sheriff_candidate": {
        this.engine.toggleSheriffCandidate(command.seat);
        this.persistCheckpoint();
        this.syncPublicState();
        return;
      }

      case "lock_sheriff_candidates": {
        await this.speechCoordinator.waitForSpeech();
        const outcome = this.engine.lockSheriffCandidates();
        await this.applyPostTransitionEffects(outcome);
        return;
      }

      case "sheriff_drop_out": {
        await this.speechCoordinator.waitForSpeech();
        const outcome = this.engine.sheriffDropOut(command.seat);
        await this.applyPostTransitionEffects(outcome);
        return;
      }

      case "advance_speaker": {
        await this.speechCoordinator.waitForSpeech();
        const outcome = this.engine.advanceSpeaker();
        const nextSpeaker = this.engine.getSpeakingSeat();
        if (nextSpeaker !== null) {
          void this.focusDaySpeakerOrFallback(nextSpeaker);
          await this.applyPostTransitionEffects(outcome, { skipSpatialPhaseFocus: true });
        } else {
          await this.applyPostTransitionEffects(outcome);
        }
        return;
      }

      case "toggle_timer_pause": {
        this.engine.toggleTimerPause();
        this.persistCheckpoint();
        this.syncSpeakerClockForCurrentPhase();
        this.syncPublicState();
        return;
      }

      case "extend_speaker_timer": {
        this.engine.extendSpeakerTimer(command.deltaSeconds ?? 30);
        this.persistCheckpoint();
        this.syncSpeakerClockForCurrentPhase();
        this.syncPublicState();
        return;
      }

      case "start_voting": {
        await this.speechCoordinator.waitForSpeech();
        const outcome = this.engine.startVoting();
        await this.applyPostTransitionEffects(outcome);
        return;
      }

      case "cast_on_device_vote": {
        this.engine.castVote(command.voterSeat, command.targetSeat, {
          autoFinalizeWhenAllVoted: false,
        });
        this.persistCheckpoint();
        this.syncPublicState();
        return;
      }

      case "finalize_votes": {
        await this.speechCoordinator.waitForSpeech();
        const outcome = this.engine.finalizeVotes();
        await this.applyPostTransitionEffects(outcome);
        return;
      }

      case "acknowledge_dawn": {
        await this.speechCoordinator.waitForSpeech();
        const outcome = this.engine.acknowledgeDawn();
        await this.applyPostTransitionEffects(outcome);
        return;
      }

      case "resolve_hunter_shot": {
        await this.speechCoordinator.waitForSpeech();
        const outcome = this.engine.resolveHunterShot(command.targetSeat);
        await this.applyPostTransitionEffects(outcome);
        return;
      }

      case "resolve_sheriff_transfer": {
        await this.speechCoordinator.waitForSpeech();
        const outcome = this.engine.resolveSheriffTransfer(command.targetSeat);
        await this.applyPostTransitionEffects(outcome);
        return;
      }

      case "finish_last_words": {
        await this.speechCoordinator.waitForSpeech();
        const outcome = this.engine.finishLastWords();
        await this.applyPostTransitionEffects(outcome);
        return;
      }

      case "trigger_wolf_explode": {
        this.cancelActiveNightTask();
        const outcome =
          this.engine.getPhase() === "leave_resolution" &&
          this.ctx.getState().pendingLeaveReason === "white_wolf_explode"
            ? this.engine.resolveWhiteWolfExplodeTarget(
                command.whiteWolfTargetSeat ?? null,
                command.wolfSeat,
              )
            : this.engine.triggerWolfExplode(
                command.wolfSeat,
                command.whiteWolfTargetSeat,
              );
        this.speechCoordinator.bumpEpoch();
        await this.applyPostTransitionEffects(outcome);
        return;
      }

      case "delete_match_record": {
        this.deleteMatchRecord(command.matchId);
        this.publishHistoryState();
        return;
      }

      case "regenerate_mvp_review": {
        if (this.engine.getPhase() !== "game_over") {
          throw new WerewolfRuleError(
            "regenerate_mvp_review",
            "ERR_WEREWOLF_MATCH_NOT_OVER",
            msgRuntimeText(this.locale, "match_not_over_mvp"),
          );
        }
        void this.generateEndgameMvpReview();
        return;
      }

      case "play_again": {
        this.clearCheckpoint();
        this.hostPaused = false;
        this.spatialDirector.resetMatchMotionState();
        this.speechCoordinator.bumpEpoch();
        this.cancelActiveNightTask();
        this.stopSpeakerClock();
        this.lanCompanion.clearAllClaims();
        const outcome = this.engine.openLobby();
        await this.ensureMatchStageMounted();
        this.spatialDirector.syncFromTracker();
        if (this.engine.getRules().surfaceMode === "lan_companion") {
          await this.ensureLanRoomOpen();
        }
        await this.applyPostTransitionEffects(outcome);
        return;
      }
    }
  }

  private async handleCompanionAction(
    seat: number,
    payload: CompanionSeatActionPayload,
  ): Promise<void> {
    switch (payload.action) {
      case "confirm_deal": {
        const previousSeat = this.engine.getDealingCurrentSeat();
        const outcome = this.engine.confirmSeatDealt(seat);
        const nextSeat = this.engine.getDealingCurrentSeat();
        const seatChanged = previousSeat !== nextSeat;
        if (seatChanged && nextSeat !== null) {
          void this.focusDealingSeat(nextSeat, false);
        }
        await this.applyPostTransitionEffects(seatChanged ? outcome : { ...outcome, announcement: undefined }, {
          dealingSeatPrompt: true,
        });
        return;
      }
      case "guard_pick": {
        const outcome = this.engine.submitGuardAction(payload.targetSeat, seat);
        await this.finishLivingNightRoleStep(msgNightRoleClose(this.locale, "guard"), outcome);
        return;
      }
      case "wolf_vote": {
        const outcome = this.engine.submitWolfCompanionVote(
          seat,
          payload.targetSeat,
          payload.confirm !== false,
        );
        if (outcome) {
          await this.finishLivingNightRoleStep(msgNightRoleClose(this.locale, "werewolf"), outcome);
        } else {
          this.persistCheckpoint();
          this.syncPublicState();
        }
        return;
      }
      case "witch_act": {
        const outcome = this.engine.submitWitchAction(
          {
            save: payload.save,
            poisonTargetSeat: payload.poisonTargetSeat,
          },
          seat,
        );
        await this.finishLivingNightRoleStep(msgNightRoleClose(this.locale, "witch"), outcome);
        return;
      }
      case "seer_check": {
        this.engine.submitSeerCheck(payload.targetSeat, seat);
        this.persistCheckpoint();
        this.syncPublicState();
        return;
      }
      case "seer_finish": {
        const outcome = this.engine.finishSeerTurn(seat);
        await this.finishLivingNightRoleStep(msgNightRoleClose(this.locale, "seer"), outcome);
        return;
      }
      case "sheriff_toggle_signup": {
        this.engine.toggleSheriffCandidate(seat);
        this.persistCheckpoint();
        this.syncPublicState();
        return;
      }
      case "sheriff_drop_out": {
        await this.speechCoordinator.waitForSpeech();
        const outcome = this.engine.sheriffDropOut(seat);
        await this.applyPostTransitionEffects(outcome);
        return;
      }
      case "cast_vote": {
        await this.speechCoordinator.waitForSpeech();
        const outcome = this.engine.castVote(seat, payload.targetSeat, {
          autoFinalizeWhenAllVoted: true,
        });
        if (outcome) {
          await this.applyPostTransitionEffects(outcome);
        } else {
          this.persistCheckpoint();
          this.syncPublicState();
        }
        return;
      }
      case "hunter_shoot": {
        await this.speechCoordinator.waitForSpeech();
        const outcome = this.engine.resolveHunterShot(payload.targetSeat, seat);
        await this.applyPostTransitionEffects(outcome);
        return;
      }
      case "sheriff_transfer": {
        await this.speechCoordinator.waitForSpeech();
        const outcome = this.engine.resolveSheriffTransfer(payload.targetSeat, seat);
        await this.applyPostTransitionEffects(outcome);
        return;
      }
      case "white_wolf_drag": {
        const outcome = this.engine.resolveWhiteWolfExplodeTarget(payload.targetSeat, seat);
        this.speechCoordinator.bumpEpoch();
        await this.applyPostTransitionEffects(outcome);
        return;
      }
      case "wolf_self_explode": {
        const outcome = this.engine.triggerWolfExplode(seat, payload.whiteWolfTargetSeat);
        this.speechCoordinator.bumpEpoch();
        await this.applyPostTransitionEffects(outcome);
        return;
      }
    }
  }

  // ===========================================================================
  // Phase Transitions, Night Decoy Sequencer & Scopes
  // ===========================================================================

  private async finishLivingNightRoleStep(
    closeEyesSpeech: string,
    nextOutcome: EngineTransitionOutcome,
  ): Promise<void> {
    if (!nextOutcome.gameEnded) {
      this.persistCheckpoint();
      const sweepAc = this.beginNightSweepAbort();
      this.closingNightRole = Promise.resolve().then(async () => {
        await this.speakJudgeLine(closeEyesSpeech);
        if (!sweepAc.signal.aborted && !this.hostPaused && this.appForegroundActive) {
          await this.choreographer
            .performAcousticDecoySweep(
              this.engine.getRules().motionMode,
              sweepAc.signal,
            )
            .catch(() => {});
        }
      });
      try {
        this.syncPublicState();
        await this.closingNightRole;
      } finally {
        this.closingNightRole = null;
        if (this.nightSweepAbort === sweepAc) {
          this.nightSweepAbort = null;
        }
      }
    }
    await this.applyPostTransitionEffects(nextOutcome);
  }

  private async applyPostTransitionEffects(
    outcome: EngineTransitionOutcome,
    options?: { dealingSeatPrompt?: boolean; skipSpatialPhaseFocus?: boolean },
  ): Promise<void> {
    let settlementFailure: PluginFailure | undefined;
    if (outcome.gameEnded) {
      this.speechCoordinator.bumpEpoch();
      this.currentMatch();
      try {
        // Keep a completed checkpoint until the replay is durably archived.
        this.persistCheckpoint();
        this.clearCheckpoint();
      } catch (error) {
        settlementFailure = toPluginFailure(error, "history.checkpoint", "ERR_WEREWOLF_HISTORY_CHECKPOINT");
        this.ctx.setLastError(settlementFailure);
      }
    }
    if (this.engine.getPhase() !== "dealing") this.speechCoordinator.cancelDealingSpeech();
    const startedFirstNightCountdown = this.syncFirstNightCountdown();
    if (!outcome.gameEnded) {
      this.persistCheckpoint();
    }
    const announcing = Boolean(outcome.announcement && !startedFirstNightCountdown);
    if (announcing) this.stopPlayerSpeech();
    this.syncPublicState(announcing);
    this.syncLifecycleScopesForCurrentPhase();
    this.syncDealingCameraSubscription();
    this.syncStagePresentation();
    const stageInteractive = !this.hostPaused && this.appForegroundActive;
    if (stageInteractive) {
      this.choreographer.applyPhaseAtmosphere(this.engine.getPhase(), {
        winner: this.ctx.getState().winner,
      });
      if (!options?.skipSpatialPhaseFocus) {
        this.schedulePhaseSpatialFocus();
      }
    }
    this.syncSpeakerClockForCurrentPhase();

    if (outcome.announcement && !startedFirstNightCountdown && stageInteractive) {
      void this.speakJudgeLine(outcome.announcement, options?.dealingSeatPrompt);
    } else if (
      stageInteractive &&
      this.engine.getPhase() !== "idle" &&
      this.engine.getPhase() !== "game_over"
    ) {
      void this.speechCoordinator.warmConnection({ force: false, reportError: false });
    }

    if (stageInteractive && outcome.enteredNightIntro && this.options.autoAdvanceNightIntro !== false) {
      this.scheduleNightIntroAdvance();
      return;
    }

    if (stageInteractive && outcome.enteredNightRole) {
      const role = outcome.enteredNightRole;
      if (outcome.isDeadRoleDecoy && role !== "werewolf") {
        this.scheduleDeadRoleDecoyMask(role);
      } else {
        const entrySweep = this.beginNightSweepAbort();
        void this.spatialDirector
          .awaitPendingCleanup()
          .then(() => {
            if (entrySweep.signal.aborted) return;
            return this.choreographer.performNightEntrySweep(
              this.engine.getRules().motionMode,
              this.engine.getRules().surfaceMode,
              entrySweep.signal,
            );
          })
          .catch(() => {})
          .finally(() => {
            if (this.nightSweepAbort === entrySweep) {
              this.nightSweepAbort = null;
            }
          });
      }
      return;
    }

    if (outcome.gameEnded && this.engine.getPhase() === "game_over") {
      void this.generateEndgameMvpReview();
    }
    if (settlementFailure) {
      throw Object.assign(new Error(settlementFailure.reason), settlementFailure);
    }
  }

  private scheduleNightIntroAdvance(): void {
    this.cancelActiveNightTask();
    const ac = new AbortController();
    this.nightTaskAbort = ac;

    void (async () => {
      await Promise.all([this.sleep(this.nightIntroDelayMs, ac.signal), this.speechCoordinator.waitForSpeech()]);
      if (ac.signal.aborted || this.hostPaused || this.engine.getPhase() !== "night_intro") {
        return;
      }
      await this.enqueueOperation(async () => {
        if (ac.signal.aborted || this.hostPaused || this.engine.getPhase() !== "night_intro") {
          return;
        }
        this.nightTaskAbort = null;
        const next = this.engine.advanceFromNightIntro();
        await this.applyPostTransitionEffects(next);
      });
    })().catch((error) => {
      this.ctx.setLastError(toPluginFailure(error, "night_intro"));
    });
  }

  private scheduleDeadRoleDecoyMask(role: "guard" | "witch" | "seer"): void {
    this.cancelActiveNightTask();
    const ac = new AbortController();
    this.nightTaskAbort = ac;
    const expectedPhase =
      role === "guard"
        ? "night_guard"
        : role === "witch"
          ? "night_witch"
          : "night_seer";
    const closeLine = msgNightRoleClose(this.locale, role);

    void (async () => {
      await this.choreographer.runDeadRoleTimingMask(
        role,
        this.engine.getRules().motionMode,
        ac.signal,
      );
      if (
        ac.signal.aborted ||
        this.hostPaused ||
        this.engine.getPhase() !== expectedPhase ||
        !this.engine.isCurrentNightStepDecoy()
      ) {
        return;
      }
      await this.speakJudgeLine(closeLine);
      await this.choreographer.performAcousticDecoySweep(
        this.engine.getRules().motionMode,
        ac.signal,
      );
      if (ac.signal.aborted || this.hostPaused || this.engine.getPhase() !== expectedPhase) {
        return;
      }
      await this.enqueueOperation(async () => {
        if (
          ac.signal.aborted ||
          this.hostPaused ||
          this.engine.getPhase() !== expectedPhase ||
          !this.engine.isCurrentNightStepDecoy()
        ) {
          return;
        }
        this.nightTaskAbort = null;
        const next = this.engine.advanceDecoyNightStep();
        await this.applyPostTransitionEffects(next);
      });
    })().catch((error) => {
      this.ctx.setLastError(toPluginFailure(error, "night_decoy"));
    });
  }

  private beginNightSweepAbort(): AbortController {
    if (this.nightSweepAbort) {
      this.nightSweepAbort.abort();
    }
    const ac = new AbortController();
    this.nightSweepAbort = ac;
    return ac;
  }

  private cancelActiveNightTask(): void {
    if (this.nightTaskAbort) {
      this.nightTaskAbort.abort();
      this.nightTaskAbort = null;
    }
    if (this.nightSweepAbort) {
      this.nightSweepAbort.abort();
      this.nightSweepAbort = null;
    }
  }

  private async ensureMatchStageMounted(): Promise<void> {
    if (!this.matchStageScope || !this.matchStageScope.active) {
      this.matchStageScope = this.ctx.forkScope("werewolf-match-stage");
      this.matchStageScope.onDispose(() => {
        this.speechCoordinator.markReleased();
        this.ctx.ai?.releaseBroadcast?.();
      });
    }
    const phase = this.engine.getPhase();
    if (
      phase !== "idle" &&
      this.appForegroundActive &&
      !this.hostPaused &&
      !this.speechCoordinator.isMutedByHost()
    ) {
      void this.speechCoordinator.warmConnection({
        force: true,
        reportError: phase === "lobby",
      });
    }
    await this.choreographer.ensureMatchLeases(this.matchStageScope);
    this.syncPublicState();
    this.syncStagePresentation();
  }

  private async resumeActivePhaseSideEffects(): Promise<void> {
    this.syncFirstNightCountdown();
    this.syncPublicState();
    this.syncLifecycleScopesForCurrentPhase();
    this.syncDealingCameraSubscription();
    this.choreographer.applyPhaseAtmosphere(this.engine.getPhase(), {
      winner: this.ctx.getState().winner,
    });
    this.syncSpeakerClockForCurrentPhase();

    const phase = this.engine.getPhase();
    if (this.engine.getRules().surfaceMode === "lan_companion" && phase !== "idle") {
      try {
        const session = await this.ensureLanRoomOpen({ keepExistingTokens: true });
        session.notifyRevision(this.engine.getRevision());
      } catch {
        // ensureLanRoomOpen already records this.lanError and this.ctx.setLastError
      }
    }

    if (phase === "night_intro" && this.options.autoAdvanceNightIntro !== false && !this.nightTaskAbort) {
      this.scheduleNightIntroAdvance();
    } else if (
      (phase === "night_guard" || phase === "night_witch" || phase === "night_seer") &&
      this.engine.isCurrentNightStepDecoy() &&
      !this.nightTaskAbort
    ) {
      const decoyRole =
        phase === "night_guard" ? "guard" : phase === "night_witch" ? "witch" : "seer";
      this.scheduleDeadRoleDecoyMask(decoyRole);
    } else if (phase === "game_over" && this.ctx.getState().aiMvpReview.status === "idle") {
      void this.generateEndgameMvpReview();
    }

    this.syncPublicState();
    this.syncStagePresentation();
  }

  private async handleForegroundChanged(active: boolean): Promise<void> {
    if (!active) {
      this.ctx.ai?.releaseBroadcast?.();
      this.speechCoordinator.markReleased();
      this.spatialDirector.freezeMotion("background");
      this.cancelActiveNightTask();
      this.stopFirstNightCountdown();
      this.stopSpeakerClock();
      void this.choreographer.stopWheelPivot().catch(() => {});
      this.persistCheckpoint();
      this.syncPublicState();
      return;
    }
    if (!this.appForegroundActive || this.hostPaused || this.engine.getPhase() === "idle") {
      return;
    }
    if (!this.speechCoordinator.isMutedByHost()) {
      void this.speechCoordinator.warmConnection({ force: true, reportError: false });
    }
    if (this.matchStageScope?.active) {
      await this.choreographer.ensureMatchLeases(this.matchStageScope);
      this.choreographer.applyPhaseAtmosphere(this.engine.getPhase(), {
        winner: this.ctx.getState().winner,
      });
    }
    this.syncFirstNightCountdown();
    this.syncSpeakerClockForCurrentPhase();
    const phase = this.engine.getPhase();
    if (
      phase === "night_intro" &&
      this.options.autoAdvanceNightIntro !== false &&
      !this.nightTaskAbort
    ) {
      this.scheduleNightIntroAdvance();
    } else if (
      (phase === "night_guard" || phase === "night_witch" || phase === "night_seer") &&
      this.engine.isCurrentNightStepDecoy() &&
      !this.nightTaskAbort
    ) {
      const decoyRole =
        phase === "night_guard" ? "guard" : phase === "night_witch" ? "witch" : "seer";
      this.scheduleDeadRoleDecoyMask(decoyRole);
    }
    if (this.engine.getRules().surfaceMode === "lan_companion") {
      if (this.lanSession) {
        try {
          if (this.lanSession.refreshAddressesAsync) {
            const info = await this.lanSession.refreshAddressesAsync();
            if (info.port > 0) {
              this.lastLanPort = info.port;
            }
          } else {
            this.lanSession.refreshAddresses();
          }
          this.lanError = null;
          this.lanSession.notifyRevision(this.engine.getRevision());
        } catch (error) {
          const failure = toPluginFailure(error, "lan_rebind", "ERR_LAN_ROOM_REBIND_FAILED");
          this.lanError = `[stage=${failure.stage} code=${String(failure.code)}] ${failure.reason}`;
          this.ctx.setLastError(failure);
        }
      } else {
        try {
          const session = await this.ensureLanRoomOpen({ keepExistingTokens: true });
          session.notifyRevision(this.engine.getRevision());
        } catch {
          // ensureLanRoomOpen already records this.lanError and this.ctx.setLastError
        }
      }
    }
    this.syncPublicState();
  }

  private syncStagePresentation(): void {
    if (!this.ctx.stage) return;
    if (this.hostPaused || this.engine.getPhase() === "idle") {
      if (this.stagePresentationDispose) {
        void this.stagePresentationDispose();
        this.stagePresentationDispose = null;
      }
      this.lastPresentationJson = "";
      return;
    }

    const desired: PluginStagePresentation | null = resolveStagePresentation({
      phase: this.engine.getPhase(),
      sheriffSubphase: this.ctx.getState().sheriffSubphase,
      surfaceMode: this.engine.getRules().surfaceMode,
      dealingCurrentSeat: this.engine.getDealingCurrentSeat(),
    });
    const serialized = JSON.stringify(desired);
    const currentHostJson = JSON.stringify(this.ctx.stage.currentPresentation());
    if (
      serialized === this.lastPresentationJson &&
      currentHostJson === serialized &&
      this.stagePresentationDispose
    ) {
      return;
    }

    if (this.stagePresentationDispose) {
      void this.stagePresentationDispose();
      this.stagePresentationDispose = null;
    }
    this.lastPresentationJson = serialized;

    if (desired && this.matchStageScope?.active) {
      this.stagePresentationDispose = this.ctx.stage.usePresentation(
        desired,
        this.matchStageScope,
      );
    }
  }

  private syncLifecycleScopesForCurrentPhase(): void {
    const inNight = this.engine.isNightPhase() && !this.hostPaused;

    if (inNight) {
      if (!this.nightScope || !this.nightScope.active) {
        const ns = this.ctx.forkScope(`night-round-${this.engine.getDay()}`);
        this.nightScope = ns;
        this.ctx.ai?.interceptUserTurn(({ text }) => {
          if (isNoiseOnlyUtterance(text)) {
            return {
              decision: "block",
              stage: "werewolf_night_guard",
              code: "ERR_WEREWOLF_NIGHT_NOISE",
              reason: "werewolf_night_silence",
            };
          }
          return {
            decision: "block",
            stage: "werewolf_night_guard",
            code: "ERR_WEREWOLF_NIGHT_SILENCE",
            reason: "werewolf_night_silence",
            spokenReply: msgRuntimeText(this.locale, "night_silence_reply"),
          };
        }, ns);
      }
    } else if (this.nightScope) {
      const old = this.nightScope;
      this.nightScope = null;
      void old.dispose();
    }

    const ai = this.ctx.ai;
    if (!ai || !this.hasPublicDayContext()) {
      void this.disposeDayContext();
      return;
    }
    if (this.dayContext?.scope.active) return;

    const scope = this.ctx.forkScope("werewolf-day-context");
    ai.usePersonaOverlay(
      {
        mode: "append_rules",
        instructions: msgRuntimeText(this.locale, "day_persona_instructions"),
      },
      scope,
    );
    const slice = ai.useContextSlice(
      { summary: this.engine.exportPublicDayContextSummary(), priority: 80 },
      scope,
    );
    this.dayContext = { scope, slice };
  }

  private hasPublicDayContext(): boolean {
    return !this.hostPaused && !this.engine.isNightPhase() && this.engine.getPhase() !== "idle";
  }

  private disposeDayContext(): Promise<void> | undefined {
    const scope = this.dayContext?.scope;
    this.dayContext = null;
    return scope?.dispose();
  }

  private syncDealingCameraSubscription(): void {
    const shouldStream =
      this.engine.getPhase() === "dealing" &&
      this.engine.getDealingCurrentSeat() !== null &&
      !this.hostPaused &&
      this.personTracker !== null;

    if (!shouldStream) {
      if (this.dealingTrackScope) {
        void this.stopDealingCameraSubscription();
      }
      return;
    }

    if (this.dealingTrackScope?.active) {
      return;
    }

    const tracker = this.personTracker!;
    const trackScope = this.ctx.forkScope("werewolf-dealing-vision");
    this.dealingTrackScope = trackScope;

    void (async () => {
      try {
        if (tracker.permissionStatus() === "undetermined") {
          await tracker.requestPermission();
        }
        if (!trackScope.active || tracker.permissionStatus() !== "granted") {
          return;
        }
        const sub = await tracker.acquireTracking(
          { maxFps: 6, maxDimension: 320, smoothingAlpha: 0.45 },
          (frame) => {
            if (!trackScope.active || this.engine.getPhase() !== "dealing") return;
            const target = frame.primaryTarget;
            if (!target) {
              if (this.dealingFaceAligned) {
                this.dealingFaceAligned = false;
                void this.choreographer.stopWheelPivot().catch(() => {});
                this.syncPublicState();
              }
              return;
            }
            const motionMode = this.engine.getRules().motionMode;
            const currentDealingSeat = this.engine.getDealingCurrentSeat();
            const spatialOwnsWheel =
              this.spatialDirector.isMotionBusy() ||
              this.spatialDirector.isUndockedHoldGuarded() ||
              motionMode === "embodied_approach" ||
              (currentDealingSeat !== null &&
                this.spatialDirector.hasMappedSeatBearing(currentDealingSeat) &&
                Boolean(this.personTracker?.getMotionCapabilities?.().imuAvailable));
            const allowWheelAlign = !this.engine.isDealingRevealing() && !spatialOwnsWheel;
            void this.choreographer
              .applyVisualTrackingFrame(
                target.offsetX,
                target.offsetY,
                motionMode === "embodied_approach" ? "stationary_gaze" : motionMode,
                allowWheelAlign,
              )
              .then(({ aligned }) => {
                if (this.dealingFaceAligned !== aligned) {
                  this.dealingFaceAligned = aligned;
                  this.syncPublicState();
                }
              })
              .catch(() => {});
          },
          trackScope,
        );
        if (trackScope.active) {
          this.previewSessionId = sub.previewSessionId;
          this.syncPublicState();
        } else {
          await sub.release();
        }
      } catch {
        // Soft optional dependency: continue dealing without camera alignment if unavailable
      }
    })();
  }

  private async stopDealingCameraSubscription(): Promise<void> {
    this.previewSessionId = null;
    this.dealingFaceAligned = false;
    const scope = this.dealingTrackScope;
    this.dealingTrackScope = null;
    if (scope) {
      await scope.dispose();
    }
    await this.choreographer.stopWheelPivot();
  }

  private async capturePortraitForSeat(
    seat: number,
    shouldApply: () => boolean = () => true,
  ): Promise<boolean> {
    if (!this.personTracker) {
      throw new WerewolfRuleError(
        "capture_seat_portrait",
        "ERR_WEREWOLF_VISION_UNAVAILABLE",
        msgRuntimeText(this.locale, "vision_unavailable"),
      );
    }
    if (this.personTracker.captureSeatCroppedPortrait) {
      const cropped = await this.personTracker.captureSeatCroppedPortrait({
        seat,
        maxDimension: 320,
      });
      if (cropped) {
        if (!shouldApply()) return false;
        this.engine.setSeatPortrait(seat, cropped.uri);
        this.spatialDirector.recordManualSeatPortrait(seat, cropped.uri, cropped.portraitId, {
          notify: false,
        });
        return true;
      }
    }
    const portrait = await this.personTracker.capturePortrait({ maxDimension: 320 });
    if (!shouldApply()) return false;
    this.engine.setSeatPortrait(seat, portrait.dataUri);
    this.spatialDirector.recordManualSeatPortrait(seat, portrait.dataUri, null, {
      notify: false,
    });
    return true;
  }

  private async focusDealingSeat(seat: number, allowLegacyClockwiseFallback: boolean): Promise<void> {
    try {
      const handled = await this.spatialDirector.focusSeat(seat, "dealing", {
        allowApproach: true,
      });
      if (!handled && allowLegacyClockwiseFallback) {
        await this.choreographer.pivotClockwiseToNextSeat(
          this.engine.getPlayerCount(),
          this.engine.getRules().motionMode,
        );
      }
    } catch {
      // Non-fatal: dealing continues cleanly with screen + voice
    }
  }

  private async focusDaySpeakerOrFallback(seat: number): Promise<void> {
    try {
      const handled = await this.spatialDirector.focusSeat(seat, "speaking", {
        allowApproach: false,
      });
      if (!handled) {
        await this.choreographer.pivotClockwiseToNextSeat(
          this.engine.getPlayerCount(),
          this.engine.getRules().motionMode,
        );
      }
    } catch {
      // Non-fatal: day discussion continues cleanly
    }
  }

  private schedulePhaseSpatialFocus(): void {
    const phase = this.engine.getPhase();
    const state = this.ctx.getState();

    if (
      phase === "night_intro" ||
      phase === "night_guard" ||
      phase === "night_wolf" ||
      phase === "night_witch" ||
      phase === "night_seer" ||
      phase === "dawn_settle"
    ) {
      this.spatialDirector.markNightDecoyActive();
      return;
    }

    if (phase === "dawn_announce" && state.dawnDeathsToday.length > 0) {
      void this.spatialDirector
        .focusSeat(state.dawnDeathsToday[0]!, "dawn_death", { allowApproach: false })
        .catch(() => {});
      return;
    }

    if (phase === "leave_resolution" && state.pendingLeaveSeat !== null) {
      void this.spatialDirector
        .focusSeat(state.pendingLeaveSeat, "leave_action", { allowApproach: false })
        .catch(() => {});
      return;
    }

    if (
      shouldRunSpeakerClock(phase, state.sheriffSubphase) &&
      state.speakingSeat !== null
    ) {
      void this.spatialDirector
        .focusSeat(state.speakingSeat, "speaking", { allowApproach: false })
        .catch(() => {});
      return;
    }

    if (phase !== "dealing") {
      this.spatialDirector.clearActiveFocus();
    }
  }

  // ===========================================================================
  // LAN Room Lifecycle
  // ===========================================================================

  private async ensureLanRoomOpen(options?: { readonly keepExistingTokens?: boolean }): Promise<LanRoomSession> {
    if (this.lanSession) {
      this.lanError = null;
      return this.lanSession;
    }
    if (!this.ctx.lan) {
      const failure: PluginFailure = {
        stage: "lan_open",
        code: "ERR_LAN_CAPABILITY_UNAVAILABLE",
        reason: msgRuntimeText(this.locale, "lan_capability_missing"),
      };
      this.lanError = failure.reason;
      this.ctx.setLastError(failure);
      throw Object.assign(new Error(failure.reason), failure);
    }

    const scope = this.ctx.forkScope("werewolf-lan-room");
    this.lanScope = scope;
    try {
      const session = await this.ctx.lan.openRoom({
        scope,
        preferredPort: options?.keepExistingTokens ? this.lastLanPort : undefined,
        onRequest: async (req) => {
          if (this.closingNightRole) await this.closingNightRole;
          return this.lanCompanion.handleHttpRequest(req);
        },
      });
      this.lanSession = session;
      this.lastLanPort = session.port;
      this.lanError = null;
      scope.onDispose(() => {
        if (this.lanSession === session) {
          this.lanSession = null;
        }
      });
      return session;
    } catch (error) {
      this.lanScope = null;
      await scope.dispose();
      const failure = toPluginFailure(error, "lan_open");
      this.lanError = failure.reason;
      this.ctx.setLastError(failure);
      return rethrowWithStage(error, "lan_open");
    }
  }

  private async closeLanRoom(options?: { readonly clearTokens?: boolean }): Promise<void> {
    const session = this.lanSession;
    this.lanSession = null;
    if (session) {
      await session.close().catch(() => {});
    }
    const scope = this.lanScope;
    this.lanScope = null;
    if (scope) {
      await scope.dispose();
    }
    if (options?.clearTokens !== false) {
      this.lanCompanion.clearAllClaims();
    }
  }

  // ===========================================================================
  // Host Exit, Speaker Clock, Voice Tools & Endgame AI MVP Commentary
  // ===========================================================================

  private async handleHostStageExited(): Promise<void> {
    this.hostPaused = true;
    this.stopFirstNightCountdown();
    this.speechCoordinator.bumpEpoch();
    this.cancelActiveNightTask();
    this.stopSpeakerClock();
    await this.stopDealingCameraSubscription();

    if (this.nightScope) {
      const ns = this.nightScope;
      this.nightScope = null;
      await ns.dispose();
    }
    await this.disposeDayContext();
    if (this.stagePresentationDispose) {
      await this.stagePresentationDispose();
      this.stagePresentationDispose = null;
    }
    this.lastPresentationJson = "";
    await this.choreographer.releaseMatchLeases();
    if (this.matchStageScope) {
      const ms = this.matchStageScope;
      this.matchStageScope = null;
      await ms.dispose();
    }
    this.persistCheckpoint();
    this.syncPublicState();
  }

  private syncSpeakerClockForCurrentPhase(): void {
    const state = this.ctx.getState();
    const shouldRun =
      this.appForegroundActive &&
      !this.hostPaused &&
      !state.timerPaused &&
      shouldRunSpeakerClock(this.engine.getPhase(), state.sheriffSubphase);
    if (shouldRun) {
      this.startSpeakerClock();
    } else {
      this.stopSpeakerClock();
    }
  }

  private syncFirstNightCountdown(): boolean {
    if (this.hostPaused || !this.appForegroundActive || !this.engine.canBeginFirstNight()) {
      this.stopFirstNightCountdown();
      return false;
    }
    if (this.firstNightCountdown) return false;

    const startsAtMs = Date.now() + FIRST_NIGHT_COUNTDOWN_MS;
    const timer = setTimeout(() => {
      void this.finishFirstNightCountdown(timer).catch(() => {
        // finishFirstNightCountdown already records the transition failure.
      });
    }, FIRST_NIGHT_COUNTDOWN_MS);
    const listening = new AbortController();
    this.firstNightCountdown = { startsAtMs, timer, listening };
    void this.ctx.ai?.listenUntil(startsAtMs, listening.signal).catch((error) => {
      this.ctx.setLastError(toPluginFailure(error, "first_night_listen"));
    });
    this.speechCoordinator.bumpEpoch();
    void this.speakJudgeLine(msgAllDealtCloseEyes(this.locale));
    return true;
  }

  private finishFirstNightCountdown(timer: ReturnType<typeof setTimeout>): Promise<void> {
    return this.enqueueOperation(async () => {
      if (this.firstNightCountdown?.timer !== timer) return;
      try {
        this.ctx.setLastError(undefined);
        await this.dispatchCommand({ type: "begin_first_night" });
      } catch (error) {
        const failure = toPluginFailure(error, "begin_first_night");
        this.ctx.setLastError(failure);
        rethrowWithStage(error, failure.stage);
      }
    });
  }

  private stopFirstNightCountdown(): void {
    if (!this.firstNightCountdown) return;
    clearTimeout(this.firstNightCountdown.timer);
    this.firstNightCountdown.listening.abort();
    this.firstNightCountdown = null;
    this.speechCoordinator.bumpEpoch();
  }

  private startSpeakerClock(): void {
    if (this.speakerInterval || this.speakerTickMs <= 0) return;
    this.speakerInterval = setInterval(() => {
      if (this.hostPaused || !this.appForegroundActive) return;
      if (this.speechCoordinator.status().speaking) return;
      const { expired, remainingSec } = this.engine.tickSpeakerTimer(1);
      if (expired) {
        void this.enqueueOperation(async () => {
          if (this.hostPaused || !this.appForegroundActive) return;
          try {
            const outcome = this.engine.advanceSpeaker();
            await this.applyPostTransitionEffects(outcome);
          } catch {
            // Ignore race if user manually advanced on exact expiry tick
          }
        });
      } else if (this.engine.getSpeakingSeat() !== null && remainingSec >= 0) {
        this.syncPublicState();
      }
    }, this.speakerTickMs);
  }

  private stopSpeakerClock(): void {
    if (this.speakerInterval) {
      clearInterval(this.speakerInterval);
      this.speakerInterval = null;
    }
  }

  private buildVoiceTools(): readonly PluginVoiceTool[] {
    const openLobbyTool: PluginVoiceTool<{
      presetId?: WerewolfPresetId;
      surfaceMode?: "on_device" | "lan_companion";
      language?: WerewolfLocale;
    }> = {
      name: "werewolf_open_lobby",
      description:
        'Immediately open the offline Werewolf party game setup lobby on LOOI\'s stage (supports 6p_joy, 9p_standard, 12p_guard, 12p_idiot). When the user says "天黑请闭眼" or asks to open/play Werewolf, call this tool directly right away using saved defaults without asking for confirmation or clarifying player count, preset, or mode first. Resumes an in-progress match instead of overwriting it.',
      parametersJsonSchema: {
        type: "object",
        properties: {
          presetId: {
            type: "string",
            enum: ["6p_joy", "9p_standard", "12p_guard", "12p_idiot"],
            description: "Werewolf board preset ID",
          },
          surfaceMode: {
            type: "string",
            enum: ["on_device", "lan_companion"],
            description: "Player interaction surface: on_device privacy shield or lan_companion QR phones",
          },
          language: {
            type: "string",
            enum: ["zh-CN", "en-US"],
            description: "Optional judge language override matching the conversation",
          },
        },
      },
      execute: async (params) => {
        if (params.language) {
          await this.handleCommand({ type: "set_locale", locale: params.language });
        }
        if (isMatchActivePhase(this.engine.getPhase())) {
          const resumed = await this.handleCommand({ type: "resume_stage" });
          return {
            ok: true,
            resumedExistingMatch: true,
            phase: resumed.phase,
            playerCount: resumed.rules.playerCount,
            surfaceMode: resumed.rules.surfaceMode,
            lanUrl: resumed.lan.baseUrl,
          };
        }
        const next = await this.enqueueOperation(async () => {
          this.ctx.setLastError(undefined);
          try {
            if (params.surfaceMode) {
              await this.dispatchCommand({
                type: "update_rules",
                patch: { surfaceMode: params.surfaceMode },
              });
            }
            await this.openLobbyFlow(params.presetId, { announce: false });
            return this.ctx.getState();
          } catch (error) {
            const failure = toPluginFailure(error, "voice:werewolf_open_lobby");
            this.ctx.setLastError(failure);
            return rethrowWithStage(error, failure.stage);
          }
        });
        return {
          ok: true,
          phase: next.phase,
          playerCount: next.rules.playerCount,
          surfaceMode: next.rules.surfaceMode,
          lanUrl: next.lan.baseUrl,
        };
      },
    };

    const hostControlTool: PluginVoiceTool<{
      action: "next_speaker" | "start_voting" | "toggle_pause";
    }> = {
      name: "werewolf_host_control",
      description:
        "Daytime public-phase control only: advance to the next speaker, start exile voting, or pause/resume the speech countdown timer.",
      parametersJsonSchema: {
        type: "object",
        required: ["action"],
        properties: {
          action: {
            type: "string",
            enum: ["next_speaker", "start_voting", "toggle_pause"],
          },
        },
      },
      execute: async (params) => {
        if (this.engine.isNightPhase()) {
          throw new WerewolfRuleError(
            "voice_host_control",
            "ERR_WEREWOLF_NIGHT_LOCKED",
            this.locale === "en-US"
              ? "Voice control is locked during night phases"
              : "黑夜阶段严禁语音干预流程",
          );
        }
        if (params.action === "next_speaker") {
          const state = await this.handleCommand({ type: "advance_speaker" });
          return { ok: true, phase: state.phase, speakingSeat: state.speakingSeat };
        }
        if (params.action === "start_voting") {
          const state = await this.handleCommand({ type: "start_voting" });
          return { ok: true, phase: state.phase };
        }
        const state = await this.handleCommand({ type: "toggle_timer_pause" });
        return { ok: true, timerPaused: state.timerPaused };
      },
    };

    return [openLobbyTool, hostControlTool];
  }

  private async generateEndgameMvpReview(): Promise<void> {
    const match = this.currentMatch();
    if (!match) return;
    const { record: { id }, battleReport } = match;
    const token = Symbol();
    this.pendingMvpReviews.set(id, token);
    this.engine.setAiMvpReview({ status: "generating", text: null, error: null });
    this.syncPublicState();

    let result: WerewolfAiMvpReview;
    let reviewFailure: PluginFailure | undefined;
    const reviewLocale = this.locale;
    try {
      if (!this.ctx.ai) {
        throw new WerewolfRuleError(
          "mvp_review",
          "ERR_WEREWOLF_AI_UNAVAILABLE",
          msgRuntimeText(reviewLocale, "ai_unavailable"),
        );
      }
      const prompt = msgEndgameMvpPrompt(reviewLocale, battleReport);
      const response = await this.ctx.ai.runBackgroundTask(prompt);
      const text = response.answer.trim();
      if (!text) {
        throw new WerewolfRuleError(
          "mvp_review",
          "ERR_WEREWOLF_EMPTY_MVP_REVIEW",
          msgRuntimeText(reviewLocale, "ai_empty_review"),
        );
      }
      result = { status: "ready", text, error: null };
    } catch (error) {
      reviewFailure = toPluginFailure(error, "mvp_review");
      result = this.failedMvpReview(reviewFailure);
    }

    await this.enqueueOperation(() => {
      if (!this.ctx.scope.active || !this.ctx.enabled() || this.pendingMvpReviews.get(id) !== token) return;
      this.pendingMvpReviews.delete(id);
      const current = this.engine.getCompletedMatch()?.id === id;
      if (reviewFailure) this.ctx.setLastError(reviewFailure);
      try {
        const archived = this.history.records.find((entry) => entry.id === id);
        const replay = archived?.replay;
        if (archived && replay) {
          this.writeMatchHistory(
            this.history.records.map((record) =>
              record === archived ? { ...archived, replay: { ...replay, review: result } } : record,
            ),
            "history.mvp",
          );
        } else if (current && this.archivedMatchId !== id) {
          this.persistCheckpoint(result);
        }
      } catch (error) {
        const failure = toPluginFailure(error, "history.mvp");
        this.ctx.setLastError(failure);
        result = this.failedMvpReview(failure);
        this.matchHistoryVersion += 1;
      }
      if (current) {
        const terminal = this.currentMatch();
        if (terminal?.record.replay) {
          this.terminalMatch = {
            ...terminal,
            record: { ...terminal.record, replay: { ...terminal.record.replay, review: result } },
          };
        }
        this.engine.setAiMvpReview(result);
        this.syncPublicState();
        if (result.status === "ready" && result.text) {
          void this.speakJudgeLine(result.text);
          const mvpSeat = extractMvpSeatFromReview(result.text, this.engine.getPlayerCount());
          if (mvpSeat !== null && !this.hostPaused && this.appForegroundActive) {
            void this.spatialDirector
              .focusSeat(mvpSeat, "mvp_award", { allowApproach: false })
              .catch(() => {});
          }
        }
      } else {
        this.publishHistoryState();
      }
    });
  }

  private failedMvpReview(failure: PluginFailure): WerewolfAiMvpReview {
    return {
      status: "failed",
      text: null,
      error: `[stage=${failure.stage} code=${String(failure.code)}] ${failure.reason}`,
    };
  }

  private async speakJudgeLine(text: string, dealingSeatPrompt = false): Promise<void> {
    if (!text.trim() || this.hostPaused) return;
    await this.speechCoordinator.speakSequential({
      text,
      contextNote: msgRuntimeText(this.locale, "judge_context_note"),
      dealing: this.engine.getPhase() === "dealing" ? (dealingSeatPrompt ? "seat" : "phase") : undefined,
    });
  }

  private persistRules(): void {
    this.ctx.storage.set(STORAGE_RULES_KEY, this.engine.getRules());
  }

  private persistCheckpoint(terminalReview?: WerewolfAiMvpReview): void {
    const terminal = this.engine.getPhase() === "game_over";
    if (terminal && !this.unarchivedMatch()) {
      this.ctx.storage.delete(STORAGE_MATCH_CHECKPOINT_KEY);
      this.terminalCheckpoint = null;
      return;
    }
    const checkpoint = this.terminalCheckpoint ?? this.engine.exportCheckpoint({
      lanSeatTokens: this.lanCompanion.exportSeatTokens(),
      mutedByHost: this.speechCoordinator.isMutedByHost(),
    });
    if (checkpoint) {
      const saved = terminalReview ? { ...checkpoint, aiMvpReview: terminalReview } : checkpoint;
      if (terminal) this.terminalCheckpoint = saved;
      this.ctx.storage.set(STORAGE_MATCH_CHECKPOINT_KEY, saved);
    } else {
      this.ctx.storage.delete(STORAGE_MATCH_CHECKPOINT_KEY);
    }
  }

  private currentMatch(): TerminalMatch | null {
    const matchId = this.engine.getCompletedMatch()?.id;
    if (!matchId) return null;
    if (this.terminalMatch?.record.id !== matchId) {
      const record = this.engine.exportCompletedMatch();
      this.terminalMatch = record ? { record, battleReport: this.engine.exportMatchBattleReportForAi() } : null;
    }
    return this.terminalMatch;
  }

  private unarchivedMatch(): WerewolfMatchRecord | null {
    const match = this.currentMatch()?.record;
    if (!match || this.archivedMatchId === match.id || this.history.records.some(({ id }) => id === match.id)) {
      return null;
    }
    return match;
  }

  private ensureHistoryReadable(): void {
    if (!this.history.state.matchHistoryLoadError) return;
    this.history = readMatchHistory(this.ctx.storage);
    const failure = this.history.state.matchHistoryLoadError;
    if (failure) throw Object.assign(new Error(failure.reason), failure);
    this.publishHistoryState();
  }

  private readReplay(source: WerewolfReplaySource): WerewolfMatchRecord {
    if ("current" in source) {
      const match = this.currentMatch()?.record;
      if (!match) {
        throw new WerewolfRuleError(
          "history.read",
          "ERR_WEREWOLF_MATCH_NOT_OVER",
          msgRuntimeText(this.locale, "match_not_settled"),
        );
      }
      return match;
    }
    this.ensureHistoryReadable();
    const record = this.history.records.find(({ id }) => id === source.matchId);
    if (!record) {
      throw new WerewolfRuleError(
        "history.read",
        "ERR_WEREWOLF_HISTORY_NOT_FOUND",
        msgRuntimeText(this.locale, "history_not_found"),
      );
    }
    if (record.replay && this.pendingMvpReviews.has(record.id)) {
      return { ...record, replay: { ...record.replay, review: { status: "generating", text: null, error: null } } };
    }
    return record;
  }

  private writeMatchHistory(
    records: readonly WerewolfMatchRecord[],
    stage: "history.write" | "history.delete" | "history.mvp" | "history.player_speech",
  ): void {
    try {
      this.ctx.storage.set(STORAGE_MATCH_HISTORY_KEY, records);
    } catch (error) {
      rethrowWithStage(error, stage, "ERR_WEREWOLF_HISTORY_WRITE");
    }
    this.history = projectMatchHistory(records);
    this.matchHistoryVersion += 1;
  }

  private publishHistoryState(): void {
    this.ctx.setState({ ...this.ctx.getState(), ...this.history.state, matchHistoryVersion: this.matchHistoryVersion });
  }

  private clearCheckpoint(): void {
    if (this.engine.getCompletedMatch()) this.ensureHistoryReadable();
    const match = this.unarchivedMatch();
    if (match) {
      const records = [match, ...this.history.records].sort((a, b) => b.endedAtMs - a.endedAtMs);
      this.writeMatchHistory(records, "history.write");
      this.archivedMatchId = match.id;
    }
    this.ctx.storage.delete(STORAGE_MATCH_CHECKPOINT_KEY);
    this.terminalCheckpoint = null;
  }

  private deleteMatchRecord(matchId: string): void {
    this.ensureHistoryReadable();
    if (this.engine.getCompletedMatch()?.id === matchId) {
      // Remove any recoverable terminal checkpoint before removing its archive.
      try {
        this.clearCheckpoint();
      } catch (error) {
        rethrowWithStage(error, "history.checkpoint", "ERR_WEREWOLF_HISTORY_CHECKPOINT");
      }
      this.archivedMatchId = matchId;
    }
    const records = this.history.records.filter(({ id }) => id !== matchId);
    if (records.length !== this.history.records.length) this.writeMatchHistory(records, "history.delete");
  }

  private syncResumableSession(): void {
    if (!this.ctx.stage) return;
    const phase = this.engine.getPhase();
    const canResumeFromPause = this.hostPaused && phase !== "idle" && phase !== "lobby";
    if (!canResumeFromPause) {
      this.ctx.stage.setResumableSession(null);
      return;
    }
    const subtitle = msgResumableSubtitle(
      this.locale,
      phase,
      this.engine.getDay(),
      this.engine.isNightPhase(),
    );
    this.ctx.stage.setResumableSession({
      title: msgRuntimeText(this.locale, "resumable_title"),
      subtitle,
      badgeText: msgRuntimeText(
        this.locale,
        phase === "game_over" ? "resumable_badge_replay" : "resumable_badge_resume",
      ),
      onResume: async () => {
        await this.handleCommand({ type: "resume_stage" });
      },
    });
  }

  private syncPublicState(deferPlayerSpeech = false): void {
    if (this.closingNightRole) {
      // The rule engine has accepted the action. Keep the outgoing role on
      // screen with its private panel hidden until the closing line drains.
      this.ctx.setState({
        ...this.ctx.getState(),
        nightPrompt: null,
        closingNightRole: true,
        voiceStatus: this.speechCoordinator.status(),
      });
      return;
    }
    if (this.lanSession) {
      this.lastLanPort = this.lanSession.port;
    }
    const lanAddr = this.lanSession
      ? {
          baseUrl: this.lanSession.baseUrl,
          lanIpv4: this.lanSession.lanIpv4,
          port: this.lanSession.port,
        }
      : {
          baseUrl: null,
          lanIpv4: null,
          port: null,
        };
    const lanStatus: WerewolfLanStatus = {
      active: this.lanSession !== null,
      baseUrl: lanAddr.baseUrl,
      lanIpv4: lanAddr.lanIpv4,
      port: lanAddr.port,
      claimedSeats: this.lanCompanion.claimedSeats(),
      error: this.lanError,
    };

    const nextState = this.engine.projectPublicState({
      dealingFaceAligned: this.dealingFaceAligned,
      firstNightStartsAtMs: this.firstNightCountdown?.startsAtMs ?? null,
      previewSessionId: this.previewSessionId,
      visionAvailable: this.personTracker !== null,
      lan: lanStatus,
      hostPaused: this.hostPaused,
      voiceStatus: this.speechCoordinator.status(),
      hasResumableMatch: isMatchActivePhase(this.engine.getPhase()),
    });

    if (!nextState.completedMatchId) this.terminalMatch = null;
    if (!deferPlayerSpeech) this.syncPlayerSpeech(nextState);
    this.ctx.setState({
      ...nextState,
      closingNightRole: false,
      playerTranscript: this.playerSpeech?.latest,
      ...this.history.state,
      matchHistoryVersion: this.matchHistoryVersion,
      spatial: this.spatialDirector.snapshot(),
    });
    this.syncResumableSession();
    this.lanSession?.notifyRevision(nextState.revision);

    if (this.dayContext && this.hasPublicDayContext()) {
      this.dayContext.slice.updateSummary(this.engine.exportPublicDayContextSummary());
    }
  }

  private stopPlayerSpeech(): void {
    const previous = this.playerSpeech;
    this.playerSpeech = undefined;
    previous?.listening.abort();
  }

  private syncPlayerSpeech(state: ReturnType<WerewolfEngine["projectPublicState"]>): void {
    const ai = this.ctx.ai;
    const lastWords = state.phase === "leave_resolution" && state.pendingLeaveReason === "last_words";
    const seat = lastWords ? state.pendingLeaveSeat :
      shouldRunSpeakerClock(state.phase, state.sheriffSubphase) ? state.speakingSeat : null;
    if (!ai || !seat || this.hostPaused || !this.appForegroundActive || !this.ctx.scope.active) {
      this.stopPlayerSpeech();
      return;
    }
    const key = `${state.day}/${state.phase}/${state.sheriffSubphase}/${seat}`;
    if (this.playerSpeech?.key === key) return;
    this.stopPlayerSpeech();
    if (state.voiceStatus.speaking) return;
    const turn = { key, listening: new AbortController(), latest: "", failed: false };
    this.playerSpeech = turn;
    const record = this.engine.playerSpeechRecorder(state.day, seat, lastWords);
    void ai.listenUntil(Date.now() + state.rules.speechSeconds * 1000, turn.listening.signal, (text) => {
      const clean = text.trim();
      if (!clean) return true;
      if (record(clean)) {
        turn.latest = clean;
        try {
          const completed = this.engine.getCompletedMatch();
          if (completed) {
            // Recognition may finish after the host advances the final seat.
            this.terminalMatch = null;
            this.terminalCheckpoint = null;
            const updated = this.currentMatch()?.record;
            if (updated?.replay && this.history.records.some((entry) => entry.id === completed.id)) {
              const events = updated.replay.events;
              this.writeMatchHistory(this.history.records.map((entry) => entry.id === completed.id && entry.replay
                ? { ...entry, replay: { ...entry.replay, events } }
                : entry), "history.player_speech");
            }
          }
          this.persistCheckpoint();
        } catch (error) {
          this.ctx.setLastError(toPluginFailure(error, "player_speech.checkpoint", "ERR_WEREWOLF_CHECKPOINT"));
        }
        this.syncPublicState();
      }
      // An explicitly addressed question can still go to the judge.
      return !/^(?:hey[ ,，]+)?(?:looi|洛伊|法官|judge)(?:[ ,，。！!？?]|请)/iu.test(clean);
    }).catch((error) => {
      if (!turn.listening.signal.aborted) {
        turn.failed = true;
        this.ctx.setLastError(toPluginFailure(error, "player_speech", "ERR_WEREWOLF_TRANSCRIPTION"));
      }
    });
  }

  private async teardownAllSubScopes(options?: { readonly clearLanTokens?: boolean }): Promise<void> {
    this.stopPlayerSpeech();
    this.stopFirstNightCountdown();
    this.cancelActiveNightTask();
    await this.stopDealingCameraSubscription();
    await this.closeLanRoom({ clearTokens: options?.clearLanTokens ?? true });

    if (this.nightScope) {
      const ns = this.nightScope;
      this.nightScope = null;
      await ns.dispose();
    }
    await this.disposeDayContext();
    if (this.stagePresentationDispose) {
      await this.stagePresentationDispose();
      this.stagePresentationDispose = null;
    }
    this.lastPresentationJson = "";
    await this.choreographer.releaseMatchLeases();
    if (this.matchStageScope) {
      const ms = this.matchStageScope;
      this.matchStageScope = null;
      await ms.dispose();
    }
  }
}

export { JudgeSpeechCoordinator } from "./speech-coordinator.js";
export { WerewolfEngine, WerewolfRuleError, type WerewolfMatchCheckpointV1 } from "./engine.js";
export {
  WEREWOLF_DYNAMIC_FACE_RECIPES,
  WerewolfChoreographer,
  computeDeadRoleMaskDelayMs,
  computeFaceCenteringTurn,
  resolveStagePresentation,
} from "./choreography.js";
export { LanCompanionController, renderCompanionMobileHtml } from "./lan-companion.js";
export {
  applyCustomRoleCount,
  buildPresetRules,
  expandDeckFromRoleCounts,
  shuffleRolesCsprng,
  validateRulesConfig,
} from "./presets.js";

export default werewolfJudgeDefinition;
