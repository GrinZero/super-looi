import {
  WEREWOLF_PHASE_LABELS,
  WEREWOLF_ROLE_HINTS,
  WEREWOLF_ROLE_LABELS,
  isGodRole,
  isWolfRole,
  type WerewolfAiMvpReview,
  type WerewolfDeathCause,
  type WerewolfJudgeVoiceStatus,
  type WerewolfLanStatus,
  type WerewolfLeaveReason,
  type WerewolfLocale,
  type WerewolfMatchHighlight,
  type WerewolfMatchSummary,
  type WerewolfReplayEvent,
  type WerewolfReplayEventContent,
  type WerewolfReplayVoteKind,
  type WerewolfReplayVoteOutcome,
  type WerewolfMatchRecord,
  type WerewolfNightPromptPublic,
  type WerewolfPhase,
  type WerewolfPresetId,
  type WerewolfPublicEvent,
  type WerewolfPublicState,
  type WerewolfRole,
  type WerewolfRulesConfig,
  type WerewolfSeatPublicView,
  type WerewolfSeerCheckResult,
  type WerewolfSheriffSubphase,
  type WerewolfTimelineRevealEntry,
  type WerewolfVoteTallyItem,
} from "../contracts.js";
import {
  DEFAULT_WEREWOLF_LOCALE,
  defaultSeatNickname,
  isDefaultSeatNickname,
  normalizeWerewolfLocale,
} from "../i18n.js";
import { msgEngineError } from "./i18n-engine-errors.js";
import {
  msgAllDealtCloseEyes,
  msgBattleReportForAi,
  msgConfirmNextSeat,
  msgDayAndEndgame,
  msgDealingStart,
  msgDealingTruth,
  msgLeaveTaskPrompt,
  msgLobbyGreeting,
  msgNightActionTruth,
  msgNightIntro,
  msgNightRoleWake,
  msgPlayerSpeechSummary,
  msgPublicDayContextSummary,
  msgSheriffFlow,
  msgStepBackDeal,
} from "./i18n-runtime.js";
import {
  applyCustomRoleCount,
  buildPresetRules,
  defaultCsprngInt,
  expandDeckFromRoleCounts,
  randomTokenHex,
  shuffleRolesCsprng,
  validateRulesConfig,
  type RandomIntFn,
} from "./presets.js";

export class WerewolfRuleError extends Error {
  readonly stage: string;
  readonly code: string;
  readonly reason: string;

  constructor(stage: string, code: string, reason: string) {
    super(`[stage=${stage} code=${code}] ${reason}`);
    this.name = "WerewolfRuleError";
    this.stage = stage;
    this.code = code;
    this.reason = reason;
  }
}

interface InternalSeatState {
  seat: number;
  nickname: string;
  alive: boolean;
  role: WerewolfRole | null;
  dealtConfirmed: boolean;
  portraitDataUri: string | null;
  isSheriff: boolean;
  signedUpSheriff: boolean;
  isCandidate: boolean;
  droppedOutSheriff: boolean;
  idiotRevealed: boolean;
  canVote: boolean;
  deathDay: number | null;
  deathPhase: WerewolfDeathCause | null;
  poisonedByWitch: boolean;
}

interface PendingNightDeath {
  readonly seat: number;
  readonly poisoned: boolean;
}

interface LeaveTask {
  readonly seat: number;
  readonly reason: WerewolfLeaveReason;
}

export interface CompanionSeatPrivateView {
  readonly locale?: WerewolfLocale;
  readonly revision: number;
  readonly seat: number;
  readonly nickname: string;
  readonly alive: boolean;
  readonly phase: WerewolfPhase;
  readonly phaseLabel: string;
  readonly sheriffSubphase: WerewolfSheriffSubphase | null;
  readonly day: number;
  readonly myRole: WerewolfRole | null;
  readonly myRoleLabel: string | null;
  readonly myRoleHint: string | null;
  readonly dealtConfirmed: boolean;
  readonly isSheriff: boolean;
  readonly canSelfExplode: boolean;
  readonly speakingSeat: number | null;
  readonly speakingRemainingSec: number;
  readonly sheriffSeat: number | null;
  readonly lastJudgeSpeech: string;
  readonly dawnDeathsToday: readonly number[];
  readonly votedCount: number;
  readonly eligibleVoterCount: number;
  readonly lastPublishedTallies: readonly WerewolfVoteTallyItem[];
  readonly seats: ReadonlyArray<{
    readonly seat: number;
    readonly nickname: string;
    readonly alive: boolean;
    readonly isSheriff: boolean;
    readonly isCandidate: boolean;
    readonly idiotRevealed: boolean;
    readonly revealedRole: WerewolfRole | null;
  }>;
  readonly actionPrompt:
    | null
    | {
        readonly kind:
          | "confirm_deal"
          | "guard_pick"
          | "wolf_consensus"
          | "witch_act"
          | "seer_check"
          | "seer_ack"
          | "sheriff_signup"
          | "sheriff_drop"
          | "vote_ballot"
          | "hunter_shoot"
          | "sheriff_transfer"
          | "white_wolf_drag";
        readonly selectableSeats: readonly number[];
        readonly canSkip: boolean;
        readonly selectedTargetSeat?: number | null;
        readonly lastGuardedSeat?: number | null;
        readonly wolfTeammates?: ReadonlyArray<{
          readonly seat: number;
          readonly role: WerewolfRole;
          readonly alive: boolean;
          readonly selectedTarget: number | null | undefined;
        }>;
        readonly witchInfo?: {
          readonly attackedSeat: number | null;
          readonly antidoteAvailable: boolean;
          readonly canSave: boolean;
          readonly canPoison: boolean;
        };
        readonly seerHistory?: ReadonlyArray<{
          readonly day: number;
          readonly targetSeat: number;
          readonly isWolf: boolean;
        }>;
        readonly latestSeerResult?: WerewolfSeerCheckResult | null;
        readonly alreadySubmitted?: boolean;
      };
  /** Private historical seer notes visible ONLY to the Seer's own companion device. */
  readonly mySeerHistory?: ReadonlyArray<{
    readonly day: number;
    readonly targetSeat: number;
    readonly isWolf: boolean;
  }>;
  readonly winner: "good" | "werewolf" | null;
  readonly winReason: string | null;
  readonly publicEvents: readonly WerewolfPublicEvent[];
  readonly aiMvpReviewText: string | null;
}

export interface EngineTransitionOutcome {
  readonly announcement?: string;
  readonly enteredNightRole?: "guard" | "werewolf" | "witch" | "seer" | null;
  /** Internal-only signal for choreography timing mask; NEVER projected to public UI. */
  readonly isDeadRoleDecoy?: boolean;
  readonly enteredNightIntro?: boolean;
  readonly exitedNight?: boolean;
  readonly gameEnded?: boolean;
}

export interface WerewolfEngineOptions {
  readonly locale?: WerewolfLocale;
  readonly initialRules?: WerewolfRulesConfig;
  readonly randomInt?: RandomIntFn;
  readonly now?: () => number;
}

export interface WerewolfMatchCheckpointV1 {
  readonly version: 1;
  readonly savedAtMs: number;
  readonly locale?: WerewolfLocale;
  readonly revision: number;
  readonly phase: WerewolfPhase;
  readonly sheriffSubphase: WerewolfSheriffSubphase | null;
  readonly day: number;
  readonly rules: WerewolfRulesConfig;
  readonly seats: ReadonlyArray<InternalSeatState>;
  readonly dealingCurrentSeat: number | null;
  readonly dealingRevealingSeat: number | null;
  readonly dealingHistorySeats: readonly number[];
  readonly currentNightStepIsDecoy: boolean;
  readonly selectedNightDraftTarget: number | null;
  readonly lastGuardedSeat: number | null;
  readonly currentNightGuardTarget: number | null;
  readonly currentNightWolfVotes: ReadonlyArray<readonly [number, number | null]>;
  readonly currentNightWolfTarget: number | null;
  readonly witchAntidoteAvailable: boolean;
  readonly witchPoisonAvailable: boolean;
  readonly currentNightWitchSave: boolean;
  readonly currentNightWitchPoisonTarget: number | null;
  readonly currentNightSeerChecked: boolean;
  readonly currentNightSeerResult: WerewolfSeerCheckResult | null;
  readonly seerHistory: ReadonlyArray<{
    readonly day: number;
    readonly targetSeat: number;
    readonly isWolf: boolean;
  }>;
  readonly pendingNightDeaths: ReadonlyArray<PendingNightDeath>;
  readonly dawnDeathsToday: readonly number[];
  readonly sheriffSeat: number | null;
  readonly speakingOrder: readonly number[];
  readonly speakingIndex: number;
  readonly speakingSeat: number | null;
  readonly speakingRemainingSec: number;
  readonly timerPaused: boolean;
  readonly leaveQueue: ReadonlyArray<LeaveTask>;
  readonly postLeaveDestination: "day_discussion" | "next_night";
  readonly pkCandidates: readonly number[];
  readonly eligibleVoterSeats: readonly number[];
  readonly currentBallots: ReadonlyArray<readonly [number, number | null]>;
  readonly lastPublishedBallots: Readonly<Record<number, number | null>>;
  readonly lastPublishedTallies: ReadonlyArray<WerewolfVoteTallyItem>;
  readonly eventCounter: number;
  readonly publicEvents: ReadonlyArray<WerewolfPublicEvent>;
  readonly truthTimeline: ReadonlyArray<WerewolfTimelineRevealEntry>;
  readonly winner: "good" | "werewolf" | null;
  readonly winReason: string | null;
  readonly latestMatchHighlight?: WerewolfMatchHighlight | null;
  readonly completedMatch?: WerewolfMatchSummary | null;
  readonly replayEvents?: readonly WerewolfReplayEvent[];
  readonly partialReplayTimeline?: boolean;
  readonly aiMvpReview: WerewolfAiMvpReview;
  readonly lastJudgeSpeech: string;
  readonly lanSeatTokens: ReadonlyArray<readonly [number, string]>;
  readonly mutedByHost: boolean;
}

const DEFAULT_VOICE_STATUS: WerewolfJudgeVoiceStatus = {
  speaking: false,
  mutedByHost: false,
  lastSpokenText: null,
  lastInterruptedReason: null,
  degradedToSubtitles: false,
};

const ACTIVE_CHECKPOINT_PHASES = new Set<WerewolfPhase>([
  "dealing",
  "night_intro",
  "night_guard",
  "night_wolf",
  "night_witch",
  "night_seer",
  "dawn_settle",
  "sheriff_election",
  "dawn_announce",
  "leave_resolution",
  "day_discussion",
  "day_voting",
  "day_pk_speech",
  "day_pk_voting",
]);

export class WerewolfEngine {
  private readonly randomInt: RandomIntFn;
  private readonly now: () => number;

  private locale: WerewolfLocale;
  private revision = 1;
  private phase: WerewolfPhase = "idle";
  private sheriffSubphase: WerewolfSheriffSubphase | null = null;
  private day = 0;
  private rules: WerewolfRulesConfig;
  private seats: InternalSeatState[] = [];

  // Dealing state
  private dealingCurrentSeat: number | null = null;
  private dealingRevealingSeat: number | null = null;
  private dealingHistorySeats: number[] = [];

  // Secret night state (strictly encapsulated)
  private nightGateUnlocked = false;
  private currentNightStepIsDecoy = false;
  private selectedNightDraftTarget: number | null = null;
  private lastGuardedSeat: number | null = null;
  private currentNightGuardTarget: number | null = null;
  private currentNightWolfVotes = new Map<number, number | null>();
  private currentNightWolfTarget: number | null = null;
  private witchAntidoteAvailable = true;
  private witchPoisonAvailable = true;
  private currentNightWitchSave = false;
  private currentNightWitchPoisonTarget: number | null = null;
  private currentNightSeerChecked = false;
  private currentNightSeerResult: WerewolfSeerCheckResult | null = null;
  private seerHistory: Array<{ day: number; targetSeat: number; isWolf: boolean }> = [];

  // Dawn & daytime state
  private pendingNightDeaths: PendingNightDeath[] = [];
  private dawnDeathsToday: number[] = [];
  private sheriffSeat: number | null = null;
  private speakingOrder: number[] = [];
  private speakingIndex = 0;
  private speakingSeat: number | null = null;
  private speakingRemainingSec = 0;
  private timerPaused = false;

  // Leave resolution queue
  private leaveQueue: LeaveTask[] = [];
  private postLeaveDestination: "day_discussion" | "next_night" = "day_discussion";

  // Voting state
  private pkCandidates: number[] = [];
  private eligibleVoterSeats: number[] = [];
  private currentBallots = new Map<number, number | null>();
  private lastPublishedBallots: Record<number, number | null> = {};
  private lastPublishedTallies: WerewolfVoteTallyItem[] = [];

  // Logs & Endgame
  private eventCounter = 0;
  private publicEvents: WerewolfPublicEvent[] = [];
  private truthTimeline: WerewolfTimelineRevealEntry[] = [];
  private replayEvents: WerewolfReplayEvent[] = [];
  private partialReplayTimeline = false;
  private winner: "good" | "werewolf" | null = null;
  private winReason: string | null = null;
  private latestMatchHighlight: WerewolfMatchHighlight | null = null;
  private completedMatch: WerewolfMatchSummary | null = null;
  private aiMvpReview: WerewolfAiMvpReview = {
    status: "idle",
    text: null,
    error: null,
  };
  private lastJudgeSpeech = "";

  constructor(options: WerewolfEngineOptions = {}) {
    this.randomInt = options.randomInt ?? defaultCsprngInt;
    this.now = options.now ?? (() => Date.now());
    this.locale = normalizeWerewolfLocale(options.locale);
    this.rules = options.initialRules ?? buildPresetRules("9p_standard");
    this.rebuildSeats(this.rules.playerCount, true);
  }

  // ===========================================================================
  // State Inspection & Safe Projections
  // ===========================================================================

  getLocale(): WerewolfLocale {
    return this.locale;
  }

  getLastJudgeSpeech(): string {
    return this.lastJudgeSpeech;
  }

  setLocale(nextLocale: WerewolfLocale): boolean {
    const normalized = normalizeWerewolfLocale(nextLocale);
    if (this.locale === normalized) {
      return false;
    }
    const prevLocale = this.locale;
    this.locale = normalized;
    for (const seat of this.seats) {
      if (isDefaultSeatNickname(seat.seat, seat.nickname)) {
        seat.nickname = defaultSeatNickname(seat.seat, normalized);
      }
    }
    if (this.phase === "lobby") {
      if (this.lastJudgeSpeech === msgLobbyGreeting(prevLocale, this.rules.playerCount)) {
        this.lastJudgeSpeech = msgLobbyGreeting(normalized, this.rules.playerCount);
      }
    } else {
      this.lastJudgeSpeech = "";
    }
    this.bumpRevision();
    return true;
  }

  getPhase(): WerewolfPhase {
    return this.phase;
  }

  getDay(): number {
    return this.day;
  }

  getRules(): WerewolfRulesConfig {
    return this.rules;
  }

  getRevision(): number {
    return this.revision;
  }

  isNightPhase(): boolean {
    return (
      this.phase === "night_intro" ||
      this.phase === "night_guard" ||
      this.phase === "night_wolf" ||
      this.phase === "night_witch" ||
      this.phase === "night_seer"
    );
  }

  isCurrentNightStepDecoy(): boolean {
    return this.currentNightStepIsDecoy;
  }

  getDealingCurrentSeat(): number | null {
    return this.dealingCurrentSeat;
  }

  isDealingRevealing(): boolean {
    return this.phase === "dealing" && this.dealingRevealingSeat !== null;
  }

  canBeginFirstNight(): boolean {
    return this.phase === "dealing" && this.seats.every((seat) => seat.dealtConfirmed);
  }

  getSpeakingSeat(): number | null {
    return this.speakingSeat;
  }

  /** Bind delayed recognition results to the match, day and seat that owned the microphone. */
  playerSpeechRecorder(day: number, seat: number, lastWords: boolean): (text: string) => boolean {
    const events = this.replayEvents;
    const summaryLocale = this.locale;
    return (text) => {
      if (this.replayEvents !== events || this.phase === "idle") return false;
      const summary = msgPlayerSpeechSummary(summaryLocale, seat, lastWords, text);
      events.push({ day, round: "day", sequence: events.length + 1, type: "event", visibility: "public", seats: [seat], text: summary });
      this.truthTimeline.push({ day, summary, actors: [seat] });
      this.bumpRevision();
      return true;
    };
  }

  getPlayerCount(): number {
    return this.rules.playerCount;
  }

  getCompletedMatch(): WerewolfMatchSummary | null {
    return this.completedMatch;
  }

  exportCompletedMatch(): WerewolfMatchRecord | null {
    if (!this.completedMatch || this.winReason === null) return null;
    return {
      ...this.completedMatch,
      replay: {
        winReason: this.winReason,
        seats: this.seats.flatMap((seat) => seat.role === null ? [] : [{
          seat: seat.seat,
          nickname: seat.nickname,
          role: seat.role,
          alive: seat.alive,
          isSheriff: seat.isSheriff,
          deathDay: seat.deathDay,
          deathPhase: seat.deathPhase,
        }]),
        events: [...this.replayEvents],
        partialTimeline: this.partialReplayTimeline,
        review: this.aiMvpReview.status === "ready" || this.aiMvpReview.status === "failed"
          ? this.aiMvpReview
          : undefined,
      },
    };
  }

  /**
   * Internal choreography lookup ONLY for active living night role seat(s) when needed
   * inside anti-cheat movement planner; never exposed to public state.
   */
  getInternalLivingRoleSeats(role: "guard" | "werewolf" | "witch" | "seer"): number[] {
    if (role === "werewolf") {
      return this.seats
        .filter((s) => s.alive && s.role !== null && isWolfRole(s.role))
        .map((s) => s.seat);
    }
    return this.seats
      .filter((s) => s.alive && s.role === role)
      .map((s) => s.seat);
  }

  setSeatPortrait(seat: number, dataUri: string | null): void {
    const target = this.requireSeat(seat, "set_seat_portrait");
    target.portraitDataUri = dataUri;
    this.bumpRevision();
  }

  setAiMvpReview(review: WerewolfAiMvpReview): void {
    this.aiMvpReview = review;
    this.bumpRevision();
  }

  tickSpeakerTimer(deltaSeconds = 1): { expired: boolean; remainingSec: number } {
    if (
      this.timerPaused ||
      this.speakingSeat === null ||
      (this.phase !== "day_discussion" &&
        this.phase !== "day_pk_speech" &&
        !(
          this.phase === "sheriff_election" &&
          (this.sheriffSubphase === "speech" || this.sheriffSubphase === "pk_speech")
        ))
    ) {
      return { expired: false, remainingSec: this.speakingRemainingSec };
    }
    this.speakingRemainingSec = Math.max(0, this.speakingRemainingSec - deltaSeconds);
    this.bumpRevision();
    return {
      expired: this.speakingRemainingSec === 0,
      remainingSec: this.speakingRemainingSec,
    };
  }

  projectPublicState(extras: {
    readonly dealingFaceAligned: boolean;
    readonly firstNightStartsAtMs?: number | null;
    readonly previewSessionId: string | null;
    readonly visionAvailable: boolean;
    readonly lan: WerewolfLanStatus;
    readonly hostPaused: boolean;
    readonly voiceStatus?: WerewolfJudgeVoiceStatus;
    readonly hasResumableMatch?: boolean;
  }): Omit<WerewolfPublicState, "matchHistory" | "matchHistoryLoadError" | "matchHistoryVersion"> {
    const claimedSet = new Set(extras.lan.claimedSeats);
    const isGameOver = this.phase === "game_over";

    const publicSeats: WerewolfSeatPublicView[] = this.seats.map((s) => {
      let revealedRole: WerewolfRole | null = null;
      if (isGameOver) {
        revealedRole = s.role;
      } else if (s.idiotRevealed && s.role === "idiot") {
        revealedRole = "idiot";
      } else if (
        this.phase === "dealing" &&
        this.dealingCurrentSeat === s.seat &&
        this.dealingRevealingSeat === s.seat
      ) {
        revealedRole = s.role;
      }

      return {
        seat: s.seat,
        nickname: s.nickname,
        alive: s.alive,
        dealtConfirmed: s.dealtConfirmed,
        lanClaimed: claimedSet.has(s.seat),
        portraitDataUri: s.portraitDataUri,
        isSheriff: s.isSheriff,
        isCandidate: s.isCandidate,
        droppedOutSheriff: s.droppedOutSheriff,
        idiotRevealed: s.idiotRevealed,
        canVote: s.canVote,
        deathDay: s.deathDay,
        deathPhase: s.deathPhase,
        revealedRole,
      };
    });

    const nightPrompt = this.buildPublicNightPrompt();
    const pendingLeave = this.leaveQueue[0] ?? null;

    const votingInProgress =
      this.phase === "day_voting" ||
      this.phase === "day_pk_voting" ||
      (this.phase === "sheriff_election" &&
        (this.sheriffSubphase === "voting" || this.sheriffSubphase === "pk_voting"));

    let votesByVoter: Record<number, number | null> = {};
    let voteTallies: WerewolfVoteTallyItem[] = [];
    if (votingInProgress) {
      if (this.rules.surfaceMode === "on_device") {
        for (const [voter, target] of this.currentBallots.entries()) {
          votesByVoter[voter] = target;
        }
        voteTallies = this.computeTalliesFromBallots(
          this.currentBallots,
          this.phase !== "sheriff_election",
        );
      } else {
        // Secret LAN ballot in progress: hide who voted for whom until finalized.
        votesByVoter = {};
        voteTallies = [];
      }
    } else {
      votesByVoter = { ...this.lastPublishedBallots };
      voteTallies = [...this.lastPublishedTallies];
    }

    return {
      locale: this.locale,
      revision: this.revision,
      phase: this.phase,
      sheriffSubphase: this.sheriffSubphase,
      day: this.day,
      rules: this.rules,
      seats: publicSeats,
      dealingCurrentSeat: this.dealingCurrentSeat,
      dealingRevealingSeat: this.dealingRevealingSeat,
      dealingFaceAligned: extras.dealingFaceAligned,
      firstNightStartsAtMs: extras.firstNightStartsAtMs ?? null,
      previewSessionId: extras.previewSessionId,
      visionAvailable: extras.visionAvailable,
      nightPrompt,
      sheriffSeat: this.sheriffSeat,
      speakingSeat: this.speakingSeat,
      speakingOrder: [...this.speakingOrder],
      speakingRemainingSec: this.speakingRemainingSec,
      timerPaused: this.timerPaused,
      pendingLeaveSeat: pendingLeave?.seat ?? null,
      pendingLeaveReason: pendingLeave?.reason ?? null,
      dawnDeathsToday: [...this.dawnDeathsToday],
      pkCandidates: [...this.pkCandidates],
      votesByVoter,
      voteTallies,
      votedSeats: Array.from(this.currentBallots.keys()).sort((a, b) => a - b),
      eligibleVoterSeats: [...this.eligibleVoterSeats],
      lan: extras.lan,
      publicEvents: [...this.publicEvents],
      winner: this.winner,
      winReason: this.winReason,
      fullTimelineReveal: isGameOver ? [...this.truthTimeline] : [],
      completedMatchId: this.completedMatch?.id ?? null,
      aiMvpReview: this.aiMvpReview,
      hostPaused: extras.hostPaused,
      lastJudgeSpeech: this.lastJudgeSpeech,
      voiceStatus: extras.voiceStatus ?? DEFAULT_VOICE_STATUS,
      hasResumableMatch: extras.hasResumableMatch ?? false,
      canStepBackDeal:
        this.phase === "dealing" && this.dealingHistorySeats.length > 0,
    };
  }

  exportCheckpoint(runtimeExtras: {
    readonly lanSeatTokens: ReadonlyArray<readonly [number, string]>;
    readonly mutedByHost: boolean;
  }): WerewolfMatchCheckpointV1 | null {
    if (!ACTIVE_CHECKPOINT_PHASES.has(this.phase) && !this.completedMatch) {
      return null;
    }
    return structuredClone({
      version: 1 as const,
      savedAtMs: this.now(),
      locale: this.locale,
      revision: this.revision,
      phase: this.phase,
      sheriffSubphase: this.sheriffSubphase,
      day: this.day,
      rules: this.rules,
      // Strip ephemeral camera base64 portraits so persisted SQLite checkpoints stay compact
      seats: this.seats.map((s) => ({ ...s, portraitDataUri: null })),
      dealingCurrentSeat: this.dealingCurrentSeat,
      dealingRevealingSeat: null,
      dealingHistorySeats: this.dealingHistorySeats,
      currentNightStepIsDecoy: this.currentNightStepIsDecoy,
      selectedNightDraftTarget: this.selectedNightDraftTarget,
      lastGuardedSeat: this.lastGuardedSeat,
      currentNightGuardTarget: this.currentNightGuardTarget,
      currentNightWolfVotes: Array.from(this.currentNightWolfVotes.entries()),
      currentNightWolfTarget: this.currentNightWolfTarget,
      witchAntidoteAvailable: this.witchAntidoteAvailable,
      witchPoisonAvailable: this.witchPoisonAvailable,
      currentNightWitchSave: this.currentNightWitchSave,
      currentNightWitchPoisonTarget: this.currentNightWitchPoisonTarget,
      currentNightSeerChecked: this.currentNightSeerChecked,
      currentNightSeerResult: this.currentNightSeerResult,
      seerHistory: this.seerHistory,
      pendingNightDeaths: this.pendingNightDeaths,
      dawnDeathsToday: this.dawnDeathsToday,
      sheriffSeat: this.sheriffSeat,
      speakingOrder: this.speakingOrder,
      speakingIndex: this.speakingIndex,
      speakingSeat: this.speakingSeat,
      speakingRemainingSec: this.speakingRemainingSec,
      timerPaused: this.timerPaused,
      leaveQueue: this.leaveQueue,
      postLeaveDestination: this.postLeaveDestination,
      pkCandidates: this.pkCandidates,
      eligibleVoterSeats: this.eligibleVoterSeats,
      currentBallots: Array.from(this.currentBallots.entries()),
      lastPublishedBallots: this.lastPublishedBallots,
      lastPublishedTallies: this.lastPublishedTallies,
      eventCounter: this.eventCounter,
      publicEvents: this.publicEvents,
      truthTimeline: this.truthTimeline,
      winner: this.winner,
      winReason: this.winReason,
      latestMatchHighlight: this.latestMatchHighlight,
      completedMatch: this.completedMatch,
      replayEvents: this.replayEvents,
      partialReplayTimeline: this.partialReplayTimeline,
      aiMvpReview: this.aiMvpReview,
      lastJudgeSpeech: this.lastJudgeSpeech,
      lanSeatTokens: runtimeExtras.lanSeatTokens,
      mutedByHost: runtimeExtras.mutedByHost,
    });
  }

  restoreCheckpoint(raw: unknown):
    | {
        readonly restored: true;
        readonly lanSeatTokens: ReadonlyArray<readonly [number, string]>;
        readonly mutedByHost: boolean;
      }
    | { readonly restored: false; readonly reason: string } {
    if (!raw || typeof raw !== "object") {
      return { restored: false, reason: "checkpoint_empty_or_non_object" };
    }
    const ck = raw as Partial<WerewolfMatchCheckpointV1>;
    if (ck.version !== 1) {
      return { restored: false, reason: `unsupported_checkpoint_version:${String(ck.version)}` };
    }
    if (!ck.phase || !(ACTIVE_CHECKPOINT_PHASES.has(ck.phase) || (ck.phase === "game_over" && ck.completedMatch))) {
      return { restored: false, reason: `non_active_checkpoint_phase:${String(ck.phase)}` };
    }
    if (!ck.rules || !Array.isArray(ck.seats) || ck.seats.length !== ck.rules.playerCount) {
      return { restored: false, reason: "checkpoint_seat_rule_mismatch" };
    }

    const cloned = structuredClone(ck as WerewolfMatchCheckpointV1);
    if (cloned.locale === "zh-CN" || cloned.locale === "en-US") {
      this.locale = cloned.locale;
    }
    this.revision = Math.max(1, cloned.revision);
    this.phase = cloned.phase;
    this.sheriffSubphase = cloned.sheriffSubphase ?? null;
    this.day = cloned.day;
    this.rules = cloned.rules;
    this.seats = cloned.seats.map((s) => ({ ...s }));
    this.dealingCurrentSeat = cloned.dealingCurrentSeat;
    // Privacy invariant: never flash a secret card or unlocked night gate on cold resume.
    this.dealingRevealingSeat = null;
    this.dealingHistorySeats = [...(cloned.dealingHistorySeats ?? [])];
    this.nightGateUnlocked = false;
    this.currentNightStepIsDecoy = Boolean(cloned.currentNightStepIsDecoy);
    this.selectedNightDraftTarget = cloned.selectedNightDraftTarget ?? null;
    this.lastGuardedSeat = cloned.lastGuardedSeat ?? null;
    this.currentNightGuardTarget = cloned.currentNightGuardTarget ?? null;
    this.currentNightWolfVotes = new Map(cloned.currentNightWolfVotes ?? []);
    this.currentNightWolfTarget = cloned.currentNightWolfTarget ?? null;
    this.witchAntidoteAvailable = Boolean(cloned.witchAntidoteAvailable);
    this.witchPoisonAvailable = Boolean(cloned.witchPoisonAvailable);
    this.currentNightWitchSave = Boolean(cloned.currentNightWitchSave);
    this.currentNightWitchPoisonTarget = cloned.currentNightWitchPoisonTarget ?? null;
    this.currentNightSeerChecked = Boolean(cloned.currentNightSeerChecked);
    this.currentNightSeerResult = cloned.currentNightSeerResult ?? null;
    this.seerHistory = [...(cloned.seerHistory ?? [])];
    this.pendingNightDeaths = [...(cloned.pendingNightDeaths ?? [])];
    this.dawnDeathsToday = [...(cloned.dawnDeathsToday ?? [])];
    this.sheriffSeat = cloned.sheriffSeat ?? null;
    this.speakingOrder = [...(cloned.speakingOrder ?? [])];
    this.speakingIndex = cloned.speakingIndex ?? 0;
    this.speakingSeat = cloned.speakingSeat ?? null;
    this.speakingRemainingSec = cloned.speakingRemainingSec ?? 0;
    this.timerPaused = Boolean(cloned.timerPaused);
    this.leaveQueue = [...(cloned.leaveQueue ?? [])];
    this.postLeaveDestination = cloned.postLeaveDestination ?? "day_discussion";
    this.pkCandidates = [...(cloned.pkCandidates ?? [])];
    this.eligibleVoterSeats = [...(cloned.eligibleVoterSeats ?? [])];
    this.currentBallots = new Map(cloned.currentBallots ?? []);
    this.lastPublishedBallots = { ...(cloned.lastPublishedBallots ?? {}) };
    this.lastPublishedTallies = [...(cloned.lastPublishedTallies ?? [])];
    this.eventCounter = cloned.eventCounter ?? 0;
    this.publicEvents = [...(cloned.publicEvents ?? [])];
    this.truthTimeline = [...(cloned.truthTimeline ?? [])];
    this.winner = cloned.winner ?? null;
    this.winReason = cloned.winReason ?? null;
    this.latestMatchHighlight = cloned.latestMatchHighlight ?? null;
    this.completedMatch = cloned.completedMatch ?? null;
    this.replayEvents = [...(cloned.replayEvents ?? [])];
    this.partialReplayTimeline = cloned.partialReplayTimeline ?? cloned.replayEvents === undefined;
    this.aiMvpReview = cloned.aiMvpReview ?? { status: "idle", text: null, error: null };
    this.lastJudgeSpeech = cloned.lastJudgeSpeech ?? "";
    return {
      restored: true,
      lanSeatTokens: cloned.lanSeatTokens ?? [],
      mutedByHost: Boolean(cloned.mutedByHost),
    };
  }

  projectCompanionSeatView(
    seatNumber: number,
    localeOverride?: WerewolfLocale,
  ): CompanionSeatPrivateView {
    const viewLocale = localeOverride ? normalizeWerewolfLocale(localeOverride) : this.locale;
    const me = this.requireSeat(seatNumber, "companion_view");
    const isGameOver = this.phase === "game_over";
    const myRole = this.phase === "idle" || this.phase === "lobby" ? null : me.role;

    const seatsSummary = this.seats.map((s) => ({
      seat: s.seat,
      nickname: s.nickname,
      alive: s.alive,
      isSheriff: s.isSheriff,
      isCandidate: s.isCandidate,
      idiotRevealed: s.idiotRevealed,
      revealedRole: isGameOver
        ? s.role
        : s.idiotRevealed && s.role === "idiot"
          ? ("idiot" as const)
          : null,
    }));

    return {
      locale: viewLocale,
      revision: this.revision,
      seat: me.seat,
      nickname: me.nickname,
      alive: me.alive,
      phase: this.phase,
      phaseLabel: WEREWOLF_PHASE_LABELS[this.phase][viewLocale],
      sheriffSubphase: this.sheriffSubphase,
      day: this.day,
      myRole,
      myRoleLabel: myRole ? WEREWOLF_ROLE_LABELS[myRole][viewLocale] : null,
      myRoleHint: myRole ? WEREWOLF_ROLE_HINTS[myRole][viewLocale] : null,
      dealtConfirmed: me.dealtConfirmed,
      isSheriff: me.isSheriff,
      canSelfExplode:
        me.alive &&
        me.role !== null &&
        isWolfRole(me.role) &&
        (this.phase === "sheriff_election" ||
          this.phase === "dawn_announce" ||
          this.phase === "day_discussion"),
      speakingSeat: this.speakingSeat,
      speakingRemainingSec: this.speakingRemainingSec,
      sheriffSeat: this.sheriffSeat,
      lastJudgeSpeech: this.lastJudgeSpeech,
      dawnDeathsToday: [...this.dawnDeathsToday],
      votedCount: this.currentBallots.size,
      eligibleVoterCount: this.eligibleVoterSeats.length,
      lastPublishedTallies: [...this.lastPublishedTallies],
      seats: seatsSummary,
      actionPrompt: this.buildCompanionActionPrompt(me),
      mySeerHistory:
        myRole === "seer" && this.seerHistory.length > 0
          ? [...this.seerHistory]
          : undefined,
      winner: this.winner,
      winReason: this.winReason,
      publicEvents: this.publicEvents.slice(-12),
      aiMvpReviewText: this.aiMvpReview.text,
    };
  }

  /**
   * 100% public-only daytime context summary for `ctx.ai.useContextSlice`.
   * Contains ZERO secret role or night action data.
   */
  exportPublicDayContextSummary(): string {
    return msgPublicDayContextSummary(this.locale, {
      day: this.day,
      phase: this.phase,
      living: this.seats.filter((s) => s.alive).map((s) => ({ seat: s.seat, nickname: s.nickname })),
      eliminated: this.seats
        .filter((s) => !s.alive)
        .map((s) => ({ seat: s.seat, deathDay: s.deathDay, deathPhase: s.deathPhase })),
      sheriffSeat: this.sheriffSeat,
      speakingSeat: this.speakingSeat,
      speakingRemainingSec: this.speakingRemainingSec,
      recentEvents: this.publicEvents.slice(-8),
    });
  }

  /**
   * Full truth export for AI Judge MVP commentary ONLY after `phase === "game_over"`.
   */
  exportMatchBattleReportForAi(): string {
    if (this.phase !== "game_over") {
      throw new WerewolfRuleError(
        "mvp_report",
        "ERR_WEREWOLF_MATCH_NOT_OVER",
        msgEngineError(this.locale, { type: "match_not_over_report" }),
      );
    }
    return msgBattleReportForAi(this.locale, {
      winner: this.winner,
      winReason: this.winReason,
      playerCount: this.rules.playerCount,
      winMode: this.rules.winMode,
      seats: this.seats,
      truthTimeline: this.truthTimeline,
    });
  }

  // ===========================================================================
  // Lobby & Dealing Transitions
  // ===========================================================================

  openLobby(presetId?: WerewolfPresetId): EngineTransitionOutcome {
    if (presetId && presetId !== "custom") {
      this.rules = buildPresetRules(presetId, {
        surfaceMode: this.rules.surfaceMode,
        motionMode: this.rules.motionMode,
      });
    }
    this.resetMatchFields();
    this.phase = "lobby";
    this.rebuildSeats(this.rules.playerCount, true);
    const announcement = msgLobbyGreeting(this.locale, this.rules.playerCount);
    this.lastJudgeSpeech = announcement;
    this.bumpRevision();
    return { announcement };
  }

  exitToIdle(): void {
    this.resetMatchFields();
    this.phase = "idle";
    this.lastJudgeSpeech = "";
    this.bumpRevision();
  }

  selectPreset(presetId: WerewolfPresetId): void {
    this.assertLobbyEditable("select_preset");
    if (presetId === "custom") {
      this.rules = { ...this.rules, presetId: "custom" };
    } else {
      this.rules = buildPresetRules(presetId, {
        surfaceMode: this.rules.surfaceMode,
        motionMode: this.rules.motionMode,
      });
      this.rebuildSeats(this.rules.playerCount, true);
    }
    this.bumpRevision();
  }

  updateRules(patch: Partial<WerewolfRulesConfig>): void {
    // Allow switching motionMode or surfaceMode safely in lobby (and motionMode anytime).
    if (this.phase !== "idle" && this.phase !== "lobby" && this.phase !== "game_over") {
      const allowedLiveKeys = new Set(["motionMode", "speechSeconds"]);
      const illegal = Object.keys(patch).filter((k) => !allowedLiveKeys.has(k));
      if (illegal.length > 0) {
        throw new WerewolfRuleError(
          "update_rules",
          "ERR_WEREWOLF_RULES_LOCKED_IN_MATCH",
          msgEngineError(this.locale, { type: "rules_locked_in_match", illegal }),
        );
      }
    }
    const nextRules: WerewolfRulesConfig = {
      ...this.rules,
      ...patch,
      roleCounts: patch.roleCounts
        ? { ...this.rules.roleCounts, ...patch.roleCounts }
        : this.rules.roleCounts,
    };
    this.rules = nextRules;
    if (
      (this.phase === "idle" || this.phase === "lobby") &&
      nextRules.playerCount !== this.seats.length
    ) {
      this.rebuildSeats(nextRules.playerCount, true);
    }
    this.bumpRevision();
  }

  setRoleCount(role: WerewolfRole, count: number): void {
    this.assertLobbyEditable("set_role_count");
    this.rules = applyCustomRoleCount(this.rules, role, count);
    if (this.rules.playerCount !== this.seats.length) {
      this.rebuildSeats(this.rules.playerCount, true);
    }
    this.bumpRevision();
  }

  setSeatNickname(seat: number, nickname: string): void {
    const target = this.requireSeat(seat, "set_seat_nickname");
    const trimmed = nickname.trim().slice(0, 16);
    target.nickname = trimmed || defaultSeatNickname(seat, this.locale);
    this.bumpRevision();
  }

  startDealing(options?: {
    readonly fixedRolesBySeat?: Readonly<Record<number, WerewolfRole>>;
  }): EngineTransitionOutcome {
    if (this.phase !== "lobby" && this.phase !== "idle" && this.phase !== "game_over") {
      throw new WerewolfRuleError(
        "start_dealing",
        "ERR_WEREWOLF_INVALID_PHASE",
        msgEngineError(this.locale, { type: "cannot_redeal_phase", phase: this.phase }),
      );
    }
    const check = validateRulesConfig(this.rules, this.locale);
    if (!check.valid) {
      throw new WerewolfRuleError(check.stage, check.code, check.reason);
    }

    if (options?.fixedRolesBySeat) {
      for (let seat = 1; seat <= this.rules.playerCount; seat += 1) {
        if (!options.fixedRolesBySeat[seat]) {
          throw new WerewolfRuleError(
            "start_dealing",
            "ERR_WEREWOLF_INCOMPLETE_FIXED_DECK",
            msgEngineError(this.locale, { type: "incomplete_fixed_deck", seat }),
          );
        }
      }
    }

    this.resetMatchFields();
    this.rebuildSeats(this.rules.playerCount, true);

    if (options?.fixedRolesBySeat) {
      for (const s of this.seats) {
        s.role = options.fixedRolesBySeat[s.seat]!;
      }
    } else {
      const deck = expandDeckFromRoleCounts(this.rules.roleCounts);
      const shuffled = shuffleRolesCsprng(deck, this.randomInt);
      for (let i = 0; i < this.seats.length; i += 1) {
        this.seats[i]!.role = shuffled[i]!;
      }
    }

    this.day = 1;
    this.phase = "dealing";
    this.dealingCurrentSeat = 1;
    this.dealingRevealingSeat = null;
    this.recordTruth(
      1,
      msgDealingTruth(
        this.locale,
        this.seats.map((s) => ({ seat: s.seat, role: s.role! })),
      ),
      this.seats.map((s) => s.seat),
    );
    const announcement = msgDealingStart(
      this.locale,
      this.rules.surfaceMode === "lan_companion",
    );
    this.addPublicEvent(announcement);
    this.lastJudgeSpeech = announcement;
    this.bumpRevision();
    return { announcement };
  }

  setDealReveal(seat: number, revealing: boolean): void {
    if (this.phase !== "dealing") {
      throw new WerewolfRuleError(
        "set_deal_reveal",
        "ERR_WEREWOLF_INVALID_PHASE",
        msgEngineError(this.locale, { type: "deal_reveal_phase" }),
      );
    }
    if (this.dealingCurrentSeat !== seat) {
      throw new WerewolfRuleError(
        "set_deal_reveal",
        "ERR_WEREWOLF_WRONG_DEALING_SEAT",
        msgEngineError(this.locale, {
          type: "deal_reveal_wrong_seat",
          expected: this.dealingCurrentSeat,
          actual: seat,
        }),
      );
    }
    this.dealingRevealingSeat = revealing ? seat : null;
    this.bumpRevision();
  }

  confirmSeatDealt(seat: number): EngineTransitionOutcome {
    if (this.phase !== "dealing") {
      throw new WerewolfRuleError(
        "confirm_seat_dealt",
        "ERR_WEREWOLF_INVALID_PHASE",
        msgEngineError(this.locale, { type: "not_in_dealing" }),
      );
    }
    const target = this.requireSeat(seat, "confirm_seat_dealt");
    // In on_device mode enforce sequential order; in lan_companion allow parallel phone confirmations!
    if (
      this.rules.surfaceMode === "on_device" &&
      this.dealingCurrentSeat !== null &&
      this.dealingCurrentSeat !== seat
    ) {
      throw new WerewolfRuleError(
        "confirm_seat_dealt",
        "ERR_WEREWOLF_WRONG_DEALING_SEAT",
        msgEngineError(this.locale, {
          type: "confirm_deal_wrong_seat",
          expected: this.dealingCurrentSeat,
        }),
      );
    }

    if (target.dealtConfirmed) return {};
    target.dealtConfirmed = true;
    this.dealingHistorySeats.push(seat);
    if (this.dealingRevealingSeat === seat) {
      this.dealingRevealingSeat = null;
    }

    const nextUnconfirmed = this.seats.find((s) => !s.dealtConfirmed);
    this.dealingCurrentSeat = nextUnconfirmed ? nextUnconfirmed.seat : null;
    this.bumpRevision();

    if (!nextUnconfirmed) {
      const announcement = msgAllDealtCloseEyes(this.locale);
      this.lastJudgeSpeech = announcement;
      return { announcement };
    }
    const announcement = msgConfirmNextSeat(this.locale, nextUnconfirmed.seat);
    this.lastJudgeSpeech = announcement;
    return { announcement };
  }

  stepBackDeal(): EngineTransitionOutcome {
    if (this.phase !== "dealing") {
      throw new WerewolfRuleError(
        "step_back_deal",
        "ERR_WEREWOLF_INVALID_PHASE",
        msgEngineError(this.locale, { type: "step_back_phase" }),
      );
    }
    const prevSeat = this.dealingHistorySeats.pop();
    if (prevSeat === undefined) {
      throw new WerewolfRuleError(
        "step_back_deal",
        "ERR_WEREWOLF_CANNOT_STEP_BACK",
        msgEngineError(this.locale, { type: "step_back_first_seat" }),
      );
    }
    const target = this.requireSeat(prevSeat, "step_back_deal");
    target.dealtConfirmed = false;
    this.dealingCurrentSeat = prevSeat;
    this.dealingRevealingSeat = null;
    const announcement = msgStepBackDeal(this.locale, prevSeat);
    this.lastJudgeSpeech = announcement;
    this.bumpRevision();
    return { announcement };
  }

  beginFirstNight(): EngineTransitionOutcome {
    if (this.phase !== "dealing") {
      throw new WerewolfRuleError(
        "begin_first_night",
        "ERR_WEREWOLF_INVALID_PHASE",
        msgEngineError(this.locale, { type: "begin_night_phase" }),
      );
    }
    if (!this.canBeginFirstNight()) {
      throw new WerewolfRuleError(
        "begin_first_night",
        "ERR_WEREWOLF_DEALING_INCOMPLETE",
        msgEngineError(this.locale, { type: "dealing_incomplete" }),
      );
    }
    this.dealingCurrentSeat = null;
    this.dealingRevealingSeat = null;
    this.dealingHistorySeats = [];
    return this.enterNight(1);
  }

  // ===========================================================================
  // Night Phases & Anti-Cheat Decoy Progression
  // ===========================================================================

  setNightGate(unlocked: boolean): void {
    if (!this.isNightPhase() || this.phase === "night_intro") {
      this.nightGateUnlocked = false;
      this.bumpRevision();
      return;
    }
    // Never unlock private data during a dead-role decoy window!
    if (this.currentNightStepIsDecoy) {
      this.nightGateUnlocked = false;
      this.bumpRevision();
      return;
    }
    this.nightGateUnlocked = unlocked;
    this.bumpRevision();
  }

  selectNightTarget(targetSeat: number | null): void {
    if (!this.isNightPhase()) {
      throw new WerewolfRuleError(
        "select_night_target",
        "ERR_WEREWOLF_INVALID_PHASE",
        msgEngineError(this.locale, { type: "not_night_phase" }),
      );
    }
    this.selectedNightDraftTarget = targetSeat;
    this.bumpRevision();
  }

  advanceFromNightIntro(): EngineTransitionOutcome {
    if (this.phase !== "night_intro") {
      throw new WerewolfRuleError(
        "advance_night_intro",
        "ERR_WEREWOLF_INVALID_PHASE",
        msgEngineError(this.locale, { type: "not_night_intro" }),
      );
    }
    return this.enterNextNightRoleAfter("night_intro");
  }

  /**
   * Invoked automatically by choreography after the `6–9s` jittered timing mask
   * when the current night role on the board is secretly dead.
   */
  advanceDecoyNightStep(): EngineTransitionOutcome {
    if (
      this.phase !== "night_guard" &&
      this.phase !== "night_witch" &&
      this.phase !== "night_seer"
    ) {
      throw new WerewolfRuleError(
        "advance_decoy_night_step",
        "ERR_WEREWOLF_INVALID_PHASE",
        msgEngineError(this.locale, { type: "decoy_unsupported_phase", phase: this.phase }),
      );
    }
    if (!this.currentNightStepIsDecoy) {
      throw new WerewolfRuleError(
        "advance_decoy_night_step",
        "ERR_WEREWOLF_NOT_DECOY_STEP",
        msgEngineError(this.locale, { type: "not_decoy_step" }),
      );
    }
    const from = this.phase;
    return this.enterNextNightRoleAfter(from);
  }

  submitGuardAction(targetSeat: number | null, actorSeat?: number): EngineTransitionOutcome {
    this.assertPhase("night_guard", "submit_guard_action");
    if (this.currentNightStepIsDecoy) {
      return this.advanceDecoyNightStep();
    }
    if (actorSeat !== undefined) {
      this.assertActorHasRole(actorSeat, "guard", "submit_guard_action");
    }
    if (targetSeat !== null) {
      const target = this.requireLivingSeat(targetSeat, "submit_guard_action");
      if (this.lastGuardedSeat !== null && target.seat === this.lastGuardedSeat) {
        throw new WerewolfRuleError(
          "submit_guard_action",
          "ERR_WEREWOLF_CONSECUTIVE_GUARD",
          msgEngineError(this.locale, { type: "consecutive_guard", lastSeat: this.lastGuardedSeat }),
        );
      }
      this.currentNightGuardTarget = target.seat;
      this.recordTruth(
        this.day,
        msgNightActionTruth(this.locale, { type: "guard", targetSeat: target.seat }),
        [target.seat],
      );
    } else {
      this.currentNightGuardTarget = null;
      this.recordTruth(
        this.day,
        msgNightActionTruth(this.locale, { type: "guard", targetSeat: null }),
        [],
      );
    }
    this.lastGuardedSeat = this.currentNightGuardTarget;
    this.nightGateUnlocked = false;
    return this.enterNextNightRoleAfter("night_guard");
  }

  /**
   * LAN companion per-wolf target vote; auto-advances when all living wolves reach consensus
   * and `confirm` is true (or `submitWolfAction` is invoked directly on-device).
   */
  submitWolfCompanionVote(
    wolfSeat: number,
    targetSeat: number | null,
    confirm = true,
  ): EngineTransitionOutcome | null {
    this.assertPhase("night_wolf", "submit_wolf_companion_vote");
    const actor = this.requireLivingSeat(wolfSeat, "submit_wolf_companion_vote");
    if (!actor.role || !isWolfRole(actor.role)) {
      throw new WerewolfRuleError(
        "submit_wolf_companion_vote",
        "ERR_WEREWOLF_NOT_A_WOLF",
        msgEngineError(this.locale, { type: "not_a_wolf_vote", seat: wolfSeat }),
      );
    }
    if (targetSeat !== null) {
      this.requireLivingSeat(targetSeat, "submit_wolf_companion_vote");
    }
    this.currentNightWolfVotes.set(wolfSeat, targetSeat);
    this.selectedNightDraftTarget = targetSeat;
    this.bumpRevision();

    if (!confirm) return null;

    const livingWolves = this.getInternalLivingRoleSeats("werewolf");
    const allVoted = livingWolves.every((s) => this.currentNightWolfVotes.has(s));
    if (!allVoted) return null;

    const firstChoice = this.currentNightWolfVotes.get(livingWolves[0]!);
    const unanimous = livingWolves.every(
      (s) => this.currentNightWolfVotes.get(s) === firstChoice,
    );
    if (!unanimous) return null;

    return this.submitWolfAction(firstChoice ?? null);
  }

  submitWolfAction(targetSeat: number | null): EngineTransitionOutcome {
    this.assertPhase("night_wolf", "submit_wolf_action");
    if (targetSeat !== null) {
      this.requireLivingSeat(targetSeat, "submit_wolf_action");
      this.currentNightWolfTarget = targetSeat;
      this.recordTruth(
        this.day,
        msgNightActionTruth(this.locale, { type: "wolf", targetSeat }),
        [targetSeat],
      );
    } else {
      this.currentNightWolfTarget = null;
      this.recordTruth(
        this.day,
        msgNightActionTruth(this.locale, { type: "wolf", targetSeat: null }),
        [],
      );
    }
    this.nightGateUnlocked = false;
    return this.enterNextNightRoleAfter("night_wolf");
  }

  submitWitchAction(
    options: { readonly save: boolean; readonly poisonTargetSeat: number | null },
    actorSeat?: number,
  ): EngineTransitionOutcome {
    this.assertPhase("night_witch", "submit_witch_action");
    if (this.currentNightStepIsDecoy) {
      return this.advanceDecoyNightStep();
    }
    if (actorSeat !== undefined) {
      this.assertActorHasRole(actorSeat, "witch", "submit_witch_action");
    }

    const { save, poisonTargetSeat } = options;
    if (save && poisonTargetSeat !== null) {
      throw new WerewolfRuleError(
        "submit_witch_action",
        "ERR_WEREWOLF_DUAL_POTION_FORBIDDEN",
        msgEngineError(this.locale, { type: "witch_dual_potion" }),
      );
    }

    if (save) {
      if (!this.witchAntidoteAvailable) {
        throw new WerewolfRuleError(
          "submit_witch_action",
          "ERR_WEREWOLF_NO_ANTIDOTE",
          msgEngineError(this.locale, { type: "witch_no_antidote" }),
        );
      }
      if (this.currentNightWolfTarget === null) {
        throw new WerewolfRuleError(
          "submit_witch_action",
          "ERR_WEREWOLF_NO_WOLF_VICTIM",
          msgEngineError(this.locale, { type: "witch_no_victim" }),
        );
      }
      if (!this.canWitchSaveTarget(this.currentNightWolfTarget)) {
        throw new WerewolfRuleError(
          "submit_witch_action",
          "ERR_WEREWOLF_SELF_SAVE_FORBIDDEN",
          msgEngineError(this.locale, { type: "witch_self_save_forbidden" }),
        );
      }
      this.witchAntidoteAvailable = false;
      this.currentNightWitchSave = true;
      this.recordTruth(
        this.day,
        msgNightActionTruth(this.locale, {
          type: "witch_save",
          targetSeat: this.currentNightWolfTarget,
        }),
        [this.currentNightWolfTarget],
      );
    }

    if (poisonTargetSeat !== null) {
      if (!this.witchPoisonAvailable) {
        throw new WerewolfRuleError(
          "submit_witch_action",
          "ERR_WEREWOLF_NO_POISON",
          msgEngineError(this.locale, { type: "witch_no_poison" }),
        );
      }
      const victim = this.requireLivingSeat(poisonTargetSeat, "submit_witch_action");
      this.witchPoisonAvailable = false;
      this.currentNightWitchPoisonTarget = victim.seat;
      this.recordTruth(
        this.day,
        msgNightActionTruth(this.locale, { type: "witch_poison", targetSeat: victim.seat }),
        [victim.seat],
      );
    }

    if (!save && poisonTargetSeat === null) {
      this.recordTruth(this.day, msgNightActionTruth(this.locale, { type: "witch_pass" }), []);
    }

    this.nightGateUnlocked = false;
    return this.enterNextNightRoleAfter("night_witch");
  }

  submitSeerCheck(targetSeat: number, actorSeat?: number): WerewolfSeerCheckResult {
    this.assertPhase("night_seer", "submit_seer_check");
    if (this.currentNightStepIsDecoy) {
      throw new WerewolfRuleError(
        "submit_seer_check",
        "ERR_WEREWOLF_SEER_DEAD",
        msgEngineError(this.locale, { type: "seer_dead" }),
      );
    }
    const seerSeats = this.getInternalLivingRoleSeats("seer");
    const seerSeat = seerSeats[0] ?? null;
    if (actorSeat !== undefined && actorSeat !== seerSeat) {
      throw new WerewolfRuleError(
        "submit_seer_check",
        "ERR_WEREWOLF_WRONG_ROLE",
        msgEngineError(this.locale, { type: "not_seer", seat: actorSeat }),
      );
    }
    if (this.currentNightSeerChecked && this.currentNightSeerResult) {
      return this.currentNightSeerResult;
    }
    const target = this.requireLivingSeat(targetSeat, "submit_seer_check");
    if (target.seat === seerSeat) {
      throw new WerewolfRuleError(
        "submit_seer_check",
        "ERR_WEREWOLF_INVALID_SEER_TARGET",
        msgEngineError(this.locale, { type: "seer_self_check" }),
      );
    }
    const isWolf = target.role !== null && isWolfRole(target.role);
    const result: WerewolfSeerCheckResult = { targetSeat: target.seat, isWolf };
    this.currentNightSeerChecked = true;
    this.currentNightSeerResult = result;
    this.seerHistory.push({ day: this.day, targetSeat: target.seat, isWolf });
    this.recordTruth(
      this.day,
      msgNightActionTruth(this.locale, { type: "seer", targetSeat: target.seat, isWolf }),
      [target.seat],
    );
    this.bumpRevision();
    return result;
  }

  finishSeerTurn(actorSeat?: number): EngineTransitionOutcome {
    this.assertPhase("night_seer", "finish_seer_turn");
    if (this.currentNightStepIsDecoy) {
      return this.advanceDecoyNightStep();
    }
    if (actorSeat !== undefined) {
      this.assertActorHasRole(actorSeat, "seer", "finish_seer_turn");
    }
    this.nightGateUnlocked = false;
    this.currentNightSeerResult = null;
    return this.enterNextNightRoleAfter("night_seer");
  }

  // ===========================================================================
  // Sheriff Election, Dawn Death Announcement, Leave Resolution & Day Voting
  // ===========================================================================

  toggleSheriffCandidate(seat: number): void {
    if (this.phase !== "sheriff_election" || this.sheriffSubphase !== "signup") {
      throw new WerewolfRuleError(
        "toggle_sheriff_candidate",
        "ERR_WEREWOLF_INVALID_PHASE",
        msgEngineError(this.locale, { type: "not_sheriff_signup" }),
      );
    }
    const player = this.requireLivingSeat(seat, "toggle_sheriff_candidate");
    player.isCandidate = !player.isCandidate;
    player.signedUpSheriff = player.isCandidate;
    this.bumpRevision();
  }

  lockSheriffCandidates(): EngineTransitionOutcome {
    if (this.phase !== "sheriff_election" || this.sheriffSubphase !== "signup") {
      throw new WerewolfRuleError(
        "lock_sheriff_candidates",
        "ERR_WEREWOLF_INVALID_PHASE",
        msgEngineError(this.locale, { type: "not_sheriff_signup" }),
      );
    }
    const candidates = this.seats.filter((s) => s.alive && s.isCandidate).map((s) => s.seat);
    if (candidates.length === 0) {
      this.sheriffSubphase = null;
      this.addPublicEvent(msgSheriffFlow(this.locale, { type: "no_signup" }));
      this.recordTruth(this.day, msgSheriffFlow(this.locale, { type: "no_signup_truth" }), []);
      return this.enterDawnAnnounce();
    }
    if (candidates.length === 1) {
      const winnerSeat = candidates[0]!;
      this.assignSheriff(winnerSeat);
      this.sheriffSubphase = null;
      this.addPublicEvent(msgSheriffFlow(this.locale, { type: "sole_candidate", seat: winnerSeat }), {
        seats: [winnerSeat],
      });
      this.recordTruth(
        this.day,
        msgSheriffFlow(this.locale, { type: "sole_candidate_truth", seat: winnerSeat }),
        [winnerSeat],
      );
      return this.enterDawnAnnounce();
    }

    // 2+ candidates: check if everyone signed up (0 off-badge voters -> standard rule: if nobody drops out during speech, 0 voters -> badge lost).
    const ordered = this.buildRandomOrderedSeats(candidates);
    this.sheriffSubphase = "speech";
    this.startSpeechQueue(ordered);
    const announcement = msgSheriffFlow(this.locale, {
      type: "start_speech",
      candidates,
      firstSeat: ordered[0]!,
    });
    this.addPublicEvent(announcement);
    this.lastJudgeSpeech = announcement;
    this.bumpRevision();
    return { announcement };
  }

  sheriffDropOut(seat: number): EngineTransitionOutcome {
    if (
      this.phase !== "sheriff_election" ||
      (this.sheriffSubphase !== "speech" && this.sheriffSubphase !== "signup")
    ) {
      throw new WerewolfRuleError(
        "sheriff_drop_out",
        "ERR_WEREWOLF_INVALID_PHASE",
        msgEngineError(this.locale, { type: "sheriff_drop_phase" }),
      );
    }
    const target = this.requireSeat(seat, "sheriff_drop_out");
    if (!target.isCandidate) {
      throw new WerewolfRuleError(
        "sheriff_drop_out",
        "ERR_WEREWOLF_NOT_CANDIDATE",
        msgEngineError(this.locale, { type: "not_sheriff_candidate", seat }),
      );
    }
    target.isCandidate = false;
    target.droppedOutSheriff = true;
    this.addPublicEvent(msgSheriffFlow(this.locale, { type: "dropout_event", seat }), { seats: [seat] });
    this.recordTruth(this.day, msgSheriffFlow(this.locale, { type: "dropout_truth", seat }), [seat]);

    const remaining = this.seats.filter((s) => s.alive && s.isCandidate).map((s) => s.seat);
    if (remaining.length === 0) {
      this.sheriffSubphase = null;
      this.clearSpeechState();
      this.addPublicEvent(msgSheriffFlow(this.locale, { type: "all_dropped" }));
      return this.enterDawnAnnounce();
    }
    if (remaining.length === 1) {
      const sole = remaining[0]!;
      this.assignSheriff(sole);
      this.sheriffSubphase = null;
      this.clearSpeechState();
      this.addPublicEvent(msgSheriffFlow(this.locale, { type: "sole_remaining", seat: sole }), {
        seats: [sole],
      });
      return this.enterDawnAnnounce();
    }

    // Remove dropped candidate from speakingOrder if they had not finished speaking
    this.speakingOrder = this.speakingOrder.filter((s) => s !== seat);
    if (this.speakingSeat === seat) {
      if (this.speakingIndex >= this.speakingOrder.length) {
        return this.beginSheriffVoting("voting", remaining);
      }
      this.speakingSeat = this.speakingOrder[this.speakingIndex] ?? null;
      this.speakingRemainingSec = this.rules.speechSeconds;
    } else {
      const activeIdx = this.speakingSeat ? this.speakingOrder.indexOf(this.speakingSeat) : -1;
      if (activeIdx >= 0) this.speakingIndex = activeIdx;
    }

    this.bumpRevision();
    return {
      announcement: msgSheriffFlow(this.locale, {
        type: "dropout_continue",
        droppedSeat: seat,
        nextSeat: this.speakingSeat!,
      }),
    };
  }

  advanceSpeaker(): EngineTransitionOutcome {
    if (this.phase === "sheriff_election") {
      if (this.sheriffSubphase !== "speech" && this.sheriffSubphase !== "pk_speech") {
        throw new WerewolfRuleError(
          "advance_speaker",
          "ERR_WEREWOLF_INVALID_PHASE",
          msgEngineError(this.locale, { type: "not_sheriff_speech" }),
        );
      }
      this.speakingIndex += 1;
      if (this.speakingIndex < this.speakingOrder.length) {
        this.speakingSeat = this.speakingOrder[this.speakingIndex]!;
        this.speakingRemainingSec = this.rules.speechSeconds;
        const announcement = msgSheriffFlow(this.locale, {
          type: "next_candidate_speaker",
          seat: this.speakingSeat,
        });
        this.lastJudgeSpeech = announcement;
        this.bumpRevision();
        return { announcement };
      }
      const candidates =
        this.sheriffSubphase === "pk_speech"
          ? [...this.pkCandidates]
          : this.seats.filter((s) => s.alive && s.isCandidate).map((s) => s.seat);
      return this.beginSheriffVoting(
        this.sheriffSubphase === "pk_speech" ? "pk_voting" : "voting",
        candidates,
      );
    }

    if (this.phase === "day_discussion") {
      this.speakingIndex += 1;
      if (this.speakingIndex < this.speakingOrder.length) {
        this.speakingSeat = this.speakingOrder[this.speakingIndex]!;
        this.speakingRemainingSec = this.rules.speechSeconds;
        const announcement = msgDayAndEndgame(this.locale, {
          type: "day_speaker_next",
          seat: this.speakingSeat,
        });
        this.lastJudgeSpeech = announcement;
        this.bumpRevision();
        return { announcement };
      }
      return this.startVoting();
    }

    if (this.phase === "day_pk_speech") {
      this.speakingIndex += 1;
      if (this.speakingIndex < this.speakingOrder.length) {
        this.speakingSeat = this.speakingOrder[this.speakingIndex]!;
        this.speakingRemainingSec = this.rules.speechSeconds;
        const announcement = msgDayAndEndgame(this.locale, {
          type: "day_pk_speaker_next",
          seat: this.speakingSeat,
        });
        this.lastJudgeSpeech = announcement;
        this.bumpRevision();
        return { announcement };
      }
      return this.beginDayPkVoting();
    }

    throw new WerewolfRuleError(
      "advance_speaker",
      "ERR_WEREWOLF_INVALID_PHASE",
      msgEngineError(this.locale, { type: "no_speech_queue_phase", phase: this.phase }),
    );
  }

  toggleTimerPause(): boolean {
    this.timerPaused = !this.timerPaused;
    this.bumpRevision();
    return this.timerPaused;
  }

  extendSpeakerTimer(deltaSeconds = 30): number {
    if (
      this.speakingSeat === null ||
      (this.phase !== "day_discussion" &&
        this.phase !== "day_pk_speech" &&
        !(
          this.phase === "sheriff_election" &&
          (this.sheriffSubphase === "speech" || this.sheriffSubphase === "pk_speech")
        ))
    ) {
      throw new WerewolfRuleError(
        "extend_speaker_timer",
        "ERR_WEREWOLF_NO_ACTIVE_SPEAKER",
        msgEngineError(this.locale, { type: "no_active_speaker" }),
      );
    }
    const clampedDelta = Math.max(5, Math.min(120, Math.round(deltaSeconds)));
    this.speakingRemainingSec = Math.min(300, this.speakingRemainingSec + clampedDelta);
    this.bumpRevision();
    return this.speakingRemainingSec;
  }

  acknowledgeDawn(): EngineTransitionOutcome {
    this.assertPhase("dawn_announce", "acknowledge_dawn");
    return this.proceedAfterDawnAnnounce();
  }

  startVoting(): EngineTransitionOutcome {
    if (this.phase !== "day_discussion" && this.phase !== "dawn_announce") {
      throw new WerewolfRuleError(
        "start_voting",
        "ERR_WEREWOLF_INVALID_PHASE",
        msgEngineError(this.locale, { type: "cannot_start_voting", phase: this.phase }),
      );
    }
    this.clearSpeechState();
    this.phase = "day_voting";
    this.pkCandidates = [];
    this.currentBallots.clear();
    this.eligibleVoterSeats = this.seats
      .filter((s) => s.alive && s.canVote)
      .map((s) => s.seat);
    const announcement = msgDayAndEndgame(this.locale, { type: "start_day_voting" });
    this.addPublicEvent(announcement);
    this.lastJudgeSpeech = announcement;
    this.bumpRevision();
    return { announcement };
  }

  castVote(
    voterSeat: number,
    targetSeat: number | null,
    options?: { readonly autoFinalizeWhenAllVoted?: boolean },
  ): EngineTransitionOutcome | null {
    const isSheriffVote =
      this.phase === "sheriff_election" &&
      (this.sheriffSubphase === "voting" || this.sheriffSubphase === "pk_voting");
    const isDayVote = this.phase === "day_voting" || this.phase === "day_pk_voting";

    if (!isSheriffVote && !isDayVote) {
      throw new WerewolfRuleError(
        "cast_vote",
        "ERR_WEREWOLF_INVALID_PHASE",
        msgEngineError(this.locale, { type: "not_voting_phase", phase: this.phase }),
      );
    }

    if (!this.eligibleVoterSeats.includes(voterSeat)) {
      throw new WerewolfRuleError(
        "cast_vote",
        "ERR_WEREWOLF_INELIGIBLE_VOTER",
        msgEngineError(this.locale, { type: "ineligible_voter", seat: voterSeat }),
      );
    }

    if (targetSeat !== null) {
      const validTargets = this.getValidVoteTargets();
      if (!validTargets.includes(targetSeat)) {
        throw new WerewolfRuleError(
          "cast_vote",
          "ERR_WEREWOLF_INVALID_VOTE_TARGET",
          msgEngineError(this.locale, {
            type: "invalid_vote_target",
            seat: targetSeat,
            valid: validTargets,
          }),
        );
      }
    }

    this.currentBallots.set(voterSeat, targetSeat);
    this.bumpRevision();

    if (
      options?.autoFinalizeWhenAllVoted &&
      this.eligibleVoterSeats.length > 0 &&
      this.eligibleVoterSeats.every((s) => this.currentBallots.has(s))
    ) {
      return this.finalizeVotes();
    }
    return null;
  }

  finalizeVotes(): EngineTransitionOutcome {
    const isSheriffVote =
      this.phase === "sheriff_election" &&
      (this.sheriffSubphase === "voting" || this.sheriffSubphase === "pk_voting");
    const isDayVote = this.phase === "day_voting" || this.phase === "day_pk_voting";

    if (!isSheriffVote && !isDayVote) {
      throw new WerewolfRuleError(
        "finalize_votes",
        "ERR_WEREWOLF_INVALID_PHASE",
        msgEngineError(this.locale, { type: "cannot_finalize_phase", phase: this.phase }),
      );
    }

    // Default uncast eligible voters to abstain (`null`) when host finalizes tally.
    for (const voter of this.eligibleVoterSeats) {
      if (!this.currentBallots.has(voter)) {
        this.currentBallots.set(voter, null);
      }
    }

    if (isSheriffVote) {
      return this.finalizeSheriffVotes();
    }

    return this.finalizeDayExileVotes();
  }

  resolveHunterShot(targetSeat: number | null, actorSeat?: number): EngineTransitionOutcome {
    const task = this.requireLeaveTask("hunter_shoot", "resolve_hunter_shot");
    if (actorSeat !== undefined && actorSeat !== task.seat) {
      throw new WerewolfRuleError(
        "resolve_hunter_shot",
        "ERR_WEREWOLF_WRONG_ACTOR",
        msgEngineError(this.locale, { type: "wrong_hunter", seat: task.seat }),
      );
    }
    const victim =
      targetSeat !== null ? this.requireLivingSeat(targetSeat, "resolve_hunter_shot") : null;
    if (victim && victim.seat === task.seat) {
      throw new WerewolfRuleError(
        "resolve_hunter_shot",
        "ERR_WEREWOLF_INVALID_HUNTER_TARGET",
        msgEngineError(this.locale, { type: "hunter_self_shot" }),
      );
    }
    this.leaveQueue.shift();

    if (victim !== null) {
      this.killSeat(victim.seat, "hunter_shot");
      const msg = msgDayAndEndgame(this.locale, {
        type: "hunter_shot",
        hunterSeat: task.seat,
        victimSeat: victim.seat,
      });
      this.addPublicEvent(msg, { seats: [task.seat, victim.seat] });
      this.recordTruth(this.day, msg, [task.seat, victim.seat]);

      if (this.evaluateAndEnterGameOverIfFinished()) {
        return { announcement: this.lastJudgeSpeech, gameEnded: true };
      }

      // If shot victim held the Sheriff badge, enqueue badge transfer at front!
      if (victim.seat === this.sheriffSeat) {
        this.leaveQueue.unshift({ seat: victim.seat, reason: "sheriff_badge" });
      }
    } else {
      const msg = msgDayAndEndgame(this.locale, {
        type: "hunter_hold",
        hunterSeat: task.seat,
      });
      this.addPublicEvent(msg, { seats: [task.seat] });
      this.recordTruth(this.day, msg, [task.seat]);
    }

    return this.advanceLeaveQueue();
  }

  resolveSheriffTransfer(targetSeat: number | null, actorSeat?: number): EngineTransitionOutcome {
    const task = this.requireLeaveTask("sheriff_badge", "resolve_sheriff_transfer");
    if (actorSeat !== undefined && actorSeat !== task.seat) {
      throw new WerewolfRuleError(
        "resolve_sheriff_transfer",
        "ERR_WEREWOLF_WRONG_ACTOR",
        msgEngineError(this.locale, { type: "wrong_sheriff", seat: task.seat }),
      );
    }
    const heir =
      targetSeat !== null ? this.requireLivingSeat(targetSeat, "resolve_sheriff_transfer") : null;
    if (heir && heir.idiotRevealed) {
      throw new WerewolfRuleError(
        "resolve_sheriff_transfer",
        "ERR_WEREWOLF_IDIOT_CANNOT_BE_SHERIFF",
        msgEngineError(this.locale, { type: "idiot_cannot_be_sheriff" }),
      );
    }
    this.leaveQueue.shift();

    if (heir !== null) {
      this.assignSheriff(heir.seat);
      const msg = msgDayAndEndgame(this.locale, {
        type: "sheriff_transfer",
        fromSeat: task.seat,
        toSeat: heir.seat,
      });
      this.addPublicEvent(msg, { highlight: "badge_transfer", seats: [task.seat, heir.seat] });
      this.recordTruth(this.day, msg, [task.seat, heir.seat]);
    } else {
      this.clearSheriff();
      const msg = msgDayAndEndgame(this.locale, {
        type: "sheriff_tear",
        seat: task.seat,
      });
      this.addPublicEvent(msg, { seats: [task.seat] });
      this.recordTruth(this.day, msg, [task.seat]);
    }

    return this.advanceLeaveQueue();
  }

  finishLastWords(): EngineTransitionOutcome {
    const task = this.requireLeaveTask("last_words", "finish_last_words");
    this.leaveQueue.shift();
    const text = msgDayAndEndgame(this.locale, {
      type: "last_words_done",
      seat: task.seat,
    });
    this.recordTruth(this.day, text, [task.seat]);
    this.addReplayEvent("day", { type: "event", visibility: "public", text, seats: [task.seat] });
    return this.advanceLeaveQueue();
  }

  triggerWolfExplode(
    wolfSeat: number,
    whiteWolfTargetSeat?: number | null,
  ): EngineTransitionOutcome {
    const allowedPhases: readonly WerewolfPhase[] = [
      "sheriff_election",
      "dawn_announce",
      "day_discussion",
    ];
    if (!allowedPhases.includes(this.phase)) {
      throw new WerewolfRuleError(
        "trigger_wolf_explode",
        "ERR_WEREWOLF_EXPLODE_PHASE_FORBIDDEN",
        msgEngineError(this.locale, { type: "explode_phase_forbidden", phase: this.phase }),
      );
    }

    const wolf = this.requireLivingSeat(wolfSeat, "trigger_wolf_explode");
    if (!wolf.role || !isWolfRole(wolf.role)) {
      throw new WerewolfRuleError(
        "trigger_wolf_explode",
        "ERR_WEREWOLF_NOT_A_WOLF",
        msgEngineError(this.locale, { type: "not_wolf_explode", seat: wolfSeat }),
      );
    }

    const wasDuringSheriffElection = this.phase === "sheriff_election";
    const isWhiteWolfKing = wolf.role === "white_wolf_king";

    // Validate optional white-wolf target BEFORE mutating state if provided!
    if (!wasDuringSheriffElection && isWhiteWolfKing && whiteWolfTargetSeat != null) {
      if (whiteWolfTargetSeat === wolfSeat) {
        throw new WerewolfRuleError(
          "trigger_wolf_explode",
          "ERR_WEREWOLF_INVALID_WHITE_WOLF_TARGET",
          msgEngineError(this.locale, { type: "wwk_self_drag" }),
        );
      }
      this.requireLivingSeat(whiteWolfTargetSeat, "trigger_wolf_explode");
    }

    this.clearSpeechState();
    this.leaveQueue = [];
    this.killSeat(wolfSeat, "wolf_explode");

    if (wasDuringSheriffElection) {
      this.sheriffSubphase = null;
      this.clearSheriff();
      for (const s of this.seats) {
        s.isCandidate = false;
      }
      // Apply Night 1 pending casualties immediately since Sheriff election was swallowed!
      const nightDeathsApplied = this.applyPendingNightDeaths();
      const nightDeathSeats = nightDeathsApplied.map((d) => d.seat);
      const nightMsg =
        nightDeathSeats.length > 0
          ? msgDayAndEndgame(this.locale, { type: "dawn_truth_deaths", seats: nightDeathSeats })
          : msgDayAndEndgame(this.locale, { type: "dawn_truth_peaceful" });
      const msg = msgDayAndEndgame(this.locale, {
        type: "explode_sheriff",
        wolfSeat,
        nightDeaths: nightDeathSeats,
      });
      this.addPublicEvent(msg, { seats: [wolfSeat, ...nightDeathSeats] });
      this.addReplayEvent("night", {
        type: "dawn",
        visibility: "public",
        text: nightMsg,
        seats: nightDeathSeats,
        highlight: nightDeathSeats.length === 0 ? "peaceful_night" : undefined,
      });
      this.recordTruth(this.day, msg, [wolfSeat, ...nightDeathSeats]);

      if (this.evaluateAndEnterGameOverIfFinished()) {
        return { announcement: this.lastJudgeSpeech, gameEnded: true };
      }

      // Check if any Night 1 casualty was an unpoisoned Hunter!
      for (const casualty of nightDeathsApplied) {
        const seatObj = this.seats[casualty.seat - 1]!;
        if (seatObj.role === "hunter" && !casualty.poisoned) {
          this.leaveQueue.push({ seat: casualty.seat, reason: "hunter_shoot" });
        }
      }
      this.postLeaveDestination = "next_night";
      if (this.leaveQueue.length > 0) {
        this.phase = "leave_resolution";
        const nextTask = this.leaveQueue[0]!;
        const announcement = msgDayAndEndgame(this.locale, {
          type: "explode_sheriff_leave",
          prefix: msg,
          nextSeat: nextTask.seat,
        });
        this.lastJudgeSpeech = announcement;
        this.bumpRevision();
        return { announcement };
      }
      return this.enterNight(
        this.day + 1,
        msgDayAndEndgame(this.locale, {
          type: "explode_sheriff_next_night",
          prefix: msg,
          nextDay: this.day + 1,
        }),
      );
    }

    // Outside sheriff election
    if (wolfSeat === this.sheriffSeat) {
      this.leaveQueue.push({ seat: wolfSeat, reason: "sheriff_badge" });
    }

    if (isWhiteWolfKing) {
      if (whiteWolfTargetSeat === undefined) {
        // Prompt UI / companion for White Wolf King target selection
        this.addPublicEvent(
          msgDayAndEndgame(this.locale, { type: "wwk_explode_prompt_event", wolfSeat }),
        );
        this.recordTruth(
          this.day,
          msgDayAndEndgame(this.locale, { type: "wwk_explode_prompt_truth", wolfSeat }),
          [wolfSeat],
        );
        if (this.evaluateAndEnterGameOverIfFinished()) {
          return { announcement: this.lastJudgeSpeech, gameEnded: true };
        }
        this.leaveQueue.unshift({ seat: wolfSeat, reason: "white_wolf_explode" });
        this.postLeaveDestination = "next_night";
        this.phase = "leave_resolution";
        const announcement = msgDayAndEndgame(this.locale, {
          type: "wwk_explode_prompt_speech",
          wolfSeat,
        });
        this.lastJudgeSpeech = announcement;
        this.bumpRevision();
        return { announcement };
      }
      if (whiteWolfTargetSeat !== null) {
        this.applyWhiteWolfDragTarget(wolfSeat, whiteWolfTargetSeat);
      } else {
        const msg = msgDayAndEndgame(this.locale, { type: "wwk_explode_skip", wolfSeat });
        this.addPublicEvent(msg, { seats: [wolfSeat] });
        this.recordTruth(this.day, msg, [wolfSeat]);
      }
    } else {
      const msg = msgDayAndEndgame(this.locale, { type: "wolf_explode", wolfSeat });
      this.addPublicEvent(msg, { seats: [wolfSeat] });
      this.recordTruth(this.day, msg, [wolfSeat]);
    }

    if (this.evaluateAndEnterGameOverIfFinished()) {
      return { announcement: this.lastJudgeSpeech, gameEnded: true };
    }

    this.postLeaveDestination = "next_night";
    if (this.leaveQueue.length > 0) {
      this.phase = "leave_resolution";
      const announcement = msgDayAndEndgame(this.locale, {
        type: "leave_next_seat",
        seat: this.leaveQueue[0]!.seat,
      });
      this.lastJudgeSpeech = announcement;
      this.bumpRevision();
      return { announcement };
    }

    return this.enterNight(this.day + 1);
  }

  resolveWhiteWolfExplodeTarget(
    targetSeat: number | null,
    actorSeat?: number,
  ): EngineTransitionOutcome {
    const task = this.requireLeaveTask(
      "white_wolf_explode",
      "resolve_white_wolf_explode_target",
    );
    if (actorSeat !== undefined && actorSeat !== task.seat) {
      throw new WerewolfRuleError(
        "resolve_white_wolf_explode_target",
        "ERR_WEREWOLF_WRONG_ACTOR",
        msgEngineError(this.locale, { type: "wrong_white_wolf", seat: task.seat }),
      );
    }
    const victim =
      targetSeat !== null
        ? this.requireLivingSeat(targetSeat, "resolve_white_wolf_explode_target")
        : null;
    this.leaveQueue.shift();

    if (victim !== null) {
      this.applyWhiteWolfDragTarget(task.seat, victim.seat);
    } else {
      const msg = msgDayAndEndgame(this.locale, { type: "wwk_skip_drag", wolfSeat: task.seat });
      this.addPublicEvent(msg, { seats: [task.seat] });
      this.recordTruth(this.day, msg, [task.seat]);
    }

    if (this.evaluateAndEnterGameOverIfFinished()) {
      return { announcement: this.lastJudgeSpeech, gameEnded: true };
    }
    return this.advanceLeaveQueue();
  }

  // ===========================================================================
  // Internal State Machine Helpers
  // ===========================================================================

  private applyWhiteWolfDragTarget(wolfSeat: number, victimSeat: number): void {
    const victim = this.requireLivingSeat(victimSeat, "white_wolf_drag");
    this.killSeat(victim.seat, "wolf_explode");
    const msg = msgDayAndEndgame(this.locale, {
      type: "wwk_drag",
      wolfSeat,
      victimSeat: victim.seat,
    });
    this.addPublicEvent(msg, { seats: [wolfSeat, victim.seat] });
    this.recordTruth(this.day, msg, [wolfSeat, victim.seat]);

    if (victim.seat === this.sheriffSeat) {
      this.leaveQueue.push({ seat: victim.seat, reason: "sheriff_badge" });
    }
    if (victim.role === "hunter" && !victim.poisonedByWitch) {
      this.leaveQueue.push({ seat: victim.seat, reason: "hunter_shoot" });
    }
  }

  private enterNight(nextDay: number, customPrefix?: string): EngineTransitionOutcome {
    this.day = nextDay;
    this.phase = "night_intro";
    this.sheriffSubphase = null;
    this.nightGateUnlocked = false;
    this.currentNightStepIsDecoy = false;
    this.selectedNightDraftTarget = null;
    this.currentNightGuardTarget = null;
    this.currentNightWolfVotes.clear();
    this.currentNightWolfTarget = null;
    this.currentNightWitchSave = false;
    this.currentNightWitchPoisonTarget = null;
    this.currentNightSeerChecked = false;
    this.currentNightSeerResult = null;
    this.pendingNightDeaths = [];
    this.dawnDeathsToday = [];
    this.pkCandidates = [];
    this.currentBallots.clear();
    this.eligibleVoterSeats = [];
    this.clearSpeechState();

    const nightText = msgNightIntro(this.locale, this.day);
    const announcement = customPrefix ?? nightText.speech;
    this.addPublicEvent(nightText.event);
    this.lastJudgeSpeech = announcement;
    this.bumpRevision();
    return {
      announcement,
      enteredNightIntro: true,
    };
  }

  private boardHasRole(role: "guard" | "witch" | "seer"): boolean {
    return (this.rules.roleCounts[role] ?? 0) > 0;
  }

  private enterNextNightRoleAfter(
    completed: "night_intro" | "night_guard" | "night_wolf" | "night_witch" | "night_seer",
  ): EngineTransitionOutcome {
    this.nightGateUnlocked = false;
    this.selectedNightDraftTarget = null;
    this.currentNightStepIsDecoy = false;

    const sequence: Array<"guard" | "werewolf" | "witch" | "seer"> = [
      "guard",
      "werewolf",
      "witch",
      "seer",
    ];
    const indexMap: Record<typeof completed, number> = {
      night_intro: -1,
      night_guard: 0,
      night_wolf: 1,
      night_witch: 2,
      night_seer: 3,
    };
    const startIdx = indexMap[completed] + 1;

    for (let i = startIdx; i < sequence.length; i += 1) {
      const role = sequence[i]!;
      if (role !== "werewolf" && !this.boardHasRole(role)) {
        continue;
      }

      const livingHolders = this.getInternalLivingRoleSeats(role);
      const isDecoy = role !== "werewolf" && livingHolders.length === 0;
      this.currentNightStepIsDecoy = isDecoy;

      switch (role) {
        case "guard":
          this.phase = "night_guard";
          this.lastJudgeSpeech = msgNightRoleWake(this.locale, "guard");
          break;
        case "werewolf":
          this.phase = "night_wolf";
          this.lastJudgeSpeech = msgNightRoleWake(this.locale, "werewolf");
          break;
        case "witch":
          this.phase = "night_witch";
          this.lastJudgeSpeech = msgNightRoleWake(this.locale, "witch");
          break;
        case "seer":
          this.phase = "night_seer";
          this.lastJudgeSpeech = msgNightRoleWake(this.locale, "seer");
          break;
      }
      this.bumpRevision();
      return {
        announcement: this.lastJudgeSpeech,
        enteredNightRole: role,
        isDeadRoleDecoy: isDecoy,
      };
    }

    // All night roles completed -> settle dawn!
    return this.settleNightIntoDawn();
  }

  private settleNightIntoDawn(): EngineTransitionOutcome {
    this.phase = "dawn_settle";
    this.currentNightStepIsDecoy = false;
    this.nightGateUnlocked = false;

    const casualties = new Map<number, { poisoned: boolean }>();
    const bitten = this.currentNightWolfTarget;

    if (bitten !== null && this.seats[bitten - 1]?.alive) {
      const wasGuarded =
        this.currentNightGuardTarget !== null && this.currentNightGuardTarget === bitten;
      const wasSaved = this.currentNightWitchSave;

      let wolfKillSucceeds = true;
      if (wasGuarded && wasSaved) {
        wolfKillSucceeds = this.rules.sameGuardSameSaveDies;
        if (wolfKillSucceeds) {
          this.recordTruth(
            this.day,
            msgNightActionTruth(this.locale, { type: "clash_dies", targetSeat: bitten }),
            [bitten],
          );
        } else {
          this.recordTruth(
            this.day,
            msgNightActionTruth(this.locale, { type: "clash_lives", targetSeat: bitten }),
            [bitten],
          );
        }
      } else if (wasGuarded || wasSaved) {
        wolfKillSucceeds = false;
      }

      if (wolfKillSucceeds) {
        casualties.set(bitten, { poisoned: false });
      }
    }

    const poisoned = this.currentNightWitchPoisonTarget;
    if (poisoned !== null && this.seats[poisoned - 1]?.alive) {
      casualties.set(poisoned, { poisoned: true });
    }

    this.pendingNightDeaths = Array.from(casualties.entries())
      .sort(([a], [b]) => a - b)
      .map(([seat, meta]) => ({ seat, poisoned: meta.poisoned }));

    // Standard Tournament Rule: On Day 1 with Sheriff enabled, run Sheriff Election BEFORE announcing Night 1 deaths!
    if (this.day === 1 && this.rules.hasSheriff) {
      this.phase = "sheriff_election";
      this.sheriffSubphase = "signup";
      for (const s of this.seats) {
        s.isCandidate = false;
        s.signedUpSheriff = false;
        s.droppedOutSheriff = false;
      }
      const announcement = msgSheriffFlow(this.locale, { type: "signup_open" });
      this.addPublicEvent(announcement);
      this.lastJudgeSpeech = announcement;
      this.bumpRevision();
      return {
        announcement,
        exitedNight: true,
      };
    }

    const outcome = this.enterDawnAnnounce();
    return {
      ...outcome,
      exitedNight: true,
    };
  }

  private applyPendingNightDeaths(): PendingNightDeath[] {
    const applied = [...this.pendingNightDeaths];
    this.pendingNightDeaths = [];
    this.dawnDeathsToday = applied.map((d) => d.seat);
    for (const d of applied) {
      const seatObj = this.seats[d.seat - 1]!;
      seatObj.poisonedByWitch = d.poisoned;
      this.killSeat(d.seat, "night");
    }
    return applied;
  }

  private enterDawnAnnounce(): EngineTransitionOutcome {
    const deaths = this.applyPendingNightDeaths();
    this.phase = "dawn_announce";
    this.sheriffSubphase = null;

    const deathSeats = deaths.map((d) => d.seat);
    const deathText =
      deaths.length === 0
        ? msgDayAndEndgame(this.locale, { type: "dawn_peaceful", day: this.day })
        : msgDayAndEndgame(this.locale, {
            type: "dawn_deaths",
            day: this.day,
            seats: deathSeats,
          });
    this.addPublicEvent(deathText, {
      dawn: true,
      highlight: deaths.length === 0 ? "peaceful_night" : undefined,
      seats: deathSeats,
    });
    this.recordTruth(
      this.day,
      deaths.length === 0
        ? msgDayAndEndgame(this.locale, { type: "dawn_truth_peaceful" })
        : msgDayAndEndgame(this.locale, { type: "dawn_truth_deaths", seats: deathSeats }),
      deathSeats,
    );
    this.lastJudgeSpeech = deathText;

    if (this.evaluateAndEnterGameOverIfFinished()) {
      return { announcement: this.lastJudgeSpeech, gameEnded: true };
    }

    // Queue night-death leave tasks:
    // 1. Sheriff badge transfer if Sheriff died in the night
    // 2. Unpoisoned Hunter shoot
    // 3. Night 1 last words (standard rule: Day 1 night deaths have last words; Day 2+ night deaths do not)
    this.leaveQueue = [];
    for (const d of deaths) {
      const seatObj = this.seats[d.seat - 1]!;
      if (d.seat === this.sheriffSeat) {
        this.leaveQueue.push({ seat: d.seat, reason: "sheriff_badge" });
      }
      if (seatObj.role === "hunter" && !d.poisoned) {
        this.leaveQueue.push({ seat: d.seat, reason: "hunter_shoot" });
      }
      if (this.day === 1) {
        this.leaveQueue.push({ seat: d.seat, reason: "last_words" });
      }
    }
    this.postLeaveDestination = "day_discussion";
    this.bumpRevision();

    // Auto-transition into leave_resolution if tasks exist, else remain on dawn_announce briefly or enter day_discussion on acknowledgeDawn / auto-flow.
    if (this.leaveQueue.length > 0) {
      return this.proceedAfterDawnAnnounce();
    }
    return this.enterDayDiscussion(deathText);
  }

  private proceedAfterDawnAnnounce(): EngineTransitionOutcome {
    if (this.leaveQueue.length > 0) {
      this.phase = "leave_resolution";
      const task = this.leaveQueue[0]!;
      const announcement = `${this.lastJudgeSpeech} ${this.describeLeaveTaskPrompt(task)}`;
      this.lastJudgeSpeech = announcement;
      this.bumpRevision();
      return { announcement };
    }
    return this.enterDayDiscussion();
  }

  private advanceLeaveQueue(): EngineTransitionOutcome {
    if (this.evaluateAndEnterGameOverIfFinished()) {
      return { announcement: this.lastJudgeSpeech, gameEnded: true };
    }
    if (this.leaveQueue.length > 0) {
      this.phase = "leave_resolution";
      const next = this.leaveQueue[0]!;
      const announcement = this.describeLeaveTaskPrompt(next);
      this.lastJudgeSpeech = announcement;
      this.bumpRevision();
      return { announcement };
    }
    if (this.postLeaveDestination === "next_night") {
      return this.enterNight(this.day + 1);
    }
    return this.enterDayDiscussion();
  }

  private describeLeaveTaskPrompt(task: LeaveTask): string {
    return msgLeaveTaskPrompt(this.locale, task.seat, task.reason);
  }

  private enterDayDiscussion(prefix?: string): EngineTransitionOutcome {
    this.phase = "day_discussion";
    this.sheriffSubphase = null;
    const order = this.computeDaySpeakingOrder();
    this.startSpeechQueue(order);
    const speakHint =
      order.length > 0
        ? msgDayAndEndgame(this.locale, { type: "day_speaker_start", seat: order[0]! })
        : "";
    const announcement = [prefix, speakHint].filter(Boolean).join(" ");
    this.lastJudgeSpeech = announcement;
    this.bumpRevision();
    return { announcement };
  }

  private beginSheriffVoting(
    subphase: "voting" | "pk_voting",
    candidates: readonly number[],
  ): EngineTransitionOutcome {
    this.clearSpeechState();
    this.sheriffSubphase = subphase;
    this.pkCandidates = [...candidates];
    this.currentBallots.clear();

    // Off-badge players who never signed up for Sheriff vote for Sheriff.
    const offBadgeVoters = this.seats
      .filter((s) => s.alive && s.canVote && !s.signedUpSheriff)
      .map((s) => s.seat);

    if (offBadgeVoters.length === 0) {
      // Everyone signed up on-badge -> nobody off-badge to vote -> badge lost!
      this.sheriffSubphase = null;
      this.pkCandidates = [];
      for (const s of this.seats) {
        s.isCandidate = false;
      }
      this.addPublicEvent(msgSheriffFlow(this.locale, { type: "all_on_badge" }));
      this.recordTruth(this.day, msgSheriffFlow(this.locale, { type: "all_on_badge_truth" }), []);
      return this.enterDawnAnnounce();
    }

    this.eligibleVoterSeats = offBadgeVoters;
    const announcement = msgSheriffFlow(this.locale, {
      type: "start_voting",
      voters: offBadgeVoters,
    });
    this.addPublicEvent(announcement);
    this.lastJudgeSpeech = announcement;
    this.bumpRevision();
    return { announcement };
  }

  private finalizeSheriffVotes(): EngineTransitionOutcome {
    const tallies = this.computeTalliesFromBallots(this.currentBallots, false);
    const kind = this.sheriffSubphase === "voting" ? "sheriff" : "sheriff_pk";

    const topScore = tallies[0]?.weightedVotes ?? 0;
    const topTargets =
      topScore > 0
        ? tallies.filter((t) => Math.abs(t.weightedVotes - topScore) < 1e-6).map((t) => t.targetSeat)
        : [];

    if (topTargets.length === 1) {
      const elected = topTargets[0]!;
      this.publishBallotsSnapshot(tallies, kind, "elected", [elected]);
      this.assignSheriff(elected);
      for (const s of this.seats) {
        s.isCandidate = false;
      }
      this.sheriffSubphase = null;
      this.pkCandidates = [];
      const msg = msgSheriffFlow(this.locale, { type: "elected", seat: elected });
      this.addPublicEvent(msg, { seats: [elected] });
      this.recordTruth(this.day, msg, [elected]);
      return this.enterDawnAnnounce();
    }

    // Tie or 0 votes
    const tiedCandidates =
      topTargets.length > 1
        ? topTargets
        : this.pkCandidates.length > 0
          ? [...this.pkCandidates]
          : this.seats.filter((s) => s.alive && s.isCandidate).map((s) => s.seat);

    if (this.sheriffSubphase === "voting" && tiedCandidates.length > 1) {
      this.publishBallotsSnapshot(tallies, kind, "runoff", tiedCandidates);
      this.sheriffSubphase = "pk_speech";
      this.pkCandidates = tiedCandidates;
      const ordered = this.buildRandomOrderedSeats(tiedCandidates);
      this.startSpeechQueue(ordered);
      const announcement = msgSheriffFlow(this.locale, {
        type: "runoff",
        tied: tiedCandidates,
        firstSeat: ordered[0]!,
      });
      this.addPublicEvent(announcement, { highlight: "sheriff_tie", seats: tiedCandidates });
      this.lastJudgeSpeech = announcement;
      this.bumpRevision();
      return { announcement };
    }

    // Second tie in pk_voting -> badge lost!
    this.publishBallotsSnapshot(tallies, kind, "badge_lost", tiedCandidates);
    this.clearSheriff();
    for (const s of this.seats) {
      s.isCandidate = false;
    }
    this.sheriffSubphase = null;
    this.pkCandidates = [];
    const msg = msgSheriffFlow(this.locale, { type: "tied_again_badge_lost" });
    this.addPublicEvent(msg);
    this.recordTruth(this.day, msg, []);
    return this.enterDawnAnnounce();
  }

  private beginDayPkVoting(): EngineTransitionOutcome {
    this.clearSpeechState();
    this.phase = "day_pk_voting";
    this.currentBallots.clear();

    const pkSet = new Set(this.pkCandidates);
    const offBenchVoters = this.seats
      .filter((s) => s.alive && s.canVote && !pkSet.has(s.seat))
      .map((s) => s.seat);

    // If all eligible living voters are tied on the PK bench, all eligible living voters vote.
    this.eligibleVoterSeats =
      offBenchVoters.length > 0
        ? offBenchVoters
        : this.seats.filter((s) => s.alive && s.canVote).map((s) => s.seat);

    const announcement = msgDayAndEndgame(this.locale, {
      type: "begin_day_pk_voting",
      candidates: this.pkCandidates,
    });
    this.addPublicEvent(announcement);
    this.lastJudgeSpeech = announcement;
    this.bumpRevision();
    return { announcement };
  }

  private finalizeDayExileVotes(): EngineTransitionOutcome {
    const tallies = this.computeTalliesFromBallots(this.currentBallots, true);
    const kind = this.phase === "day_voting" ? "exile" : "exile_pk";

    const topScore = tallies[0]?.weightedVotes ?? 0;
    const topTargets =
      topScore > 0
        ? tallies.filter((t) => Math.abs(t.weightedVotes - topScore) < 1e-6).map((t) => t.targetSeat)
        : [];

    if (topTargets.length === 0) {
      this.publishBallotsSnapshot(tallies, kind, "no_votes", []);
      const msg = msgDayAndEndgame(this.locale, { type: "exile_all_abstain" });
      this.addPublicEvent(msg);
      this.recordTruth(this.day, msg, []);
      return this.enterNight(
        this.day + 1,
        msgDayAndEndgame(this.locale, {
          type: "enter_night_prefix",
          prefix: msg,
          nextDay: this.day + 1,
        }),
      );
    }

    if (topTargets.length === 1) {
      const exiled = this.seats[topTargets[0]! - 1]!;

      // Check Idiot immunity!
      if (exiled.role === "idiot" && !exiled.idiotRevealed) {
        this.publishBallotsSnapshot(tallies, kind, "idiot_revealed", [exiled.seat]);
        exiled.idiotRevealed = true;
        exiled.canVote = false;
        if (exiled.seat === this.sheriffSeat) {
          this.clearSheriff();
        }
        const msg = msgDayAndEndgame(this.locale, {
          type: "idiot_revealed",
          seat: exiled.seat,
          score: topScore,
        });
        this.addPublicEvent(msg, { seats: [exiled.seat] });
        this.recordTruth(this.day, msg, [exiled.seat]);
        return this.enterNight(
          this.day + 1,
          `${msg} ${msgNightIntro(this.locale, this.day + 1).speech}`,
        );
      }

      this.publishBallotsSnapshot(tallies, kind, "exiled", [exiled.seat]);
      this.killSeat(exiled.seat, "vote");
      const msg = msgDayAndEndgame(this.locale, {
        type: "exiled",
        seat: exiled.seat,
        score: topScore,
      });
      this.addPublicEvent(msg, { seats: [exiled.seat] });
      this.recordTruth(this.day, msg, [exiled.seat]);

      if (this.evaluateAndEnterGameOverIfFinished()) {
        return { announcement: this.lastJudgeSpeech, gameEnded: true };
      }

      this.leaveQueue = [];
      if (exiled.seat === this.sheriffSeat) {
        this.leaveQueue.push({ seat: exiled.seat, reason: "sheriff_badge" });
      }
      if (exiled.role === "hunter") {
        // Exiled by daytime vote -> Hunter ALWAYS has gun (`canShoot = true`)
        this.leaveQueue.push({ seat: exiled.seat, reason: "hunter_shoot" });
      }
      this.leaveQueue.push({ seat: exiled.seat, reason: "last_words" });
      this.postLeaveDestination = "next_night";
      this.phase = "leave_resolution";
      const announcement = `${msg} ${this.describeLeaveTaskPrompt(this.leaveQueue[0]!)}`;
      this.lastJudgeSpeech = announcement;
      this.bumpRevision();
      return { announcement };
    }

    // Tie (`topTargets.length > 1`)
    if (this.phase === "day_voting") {
      this.publishBallotsSnapshot(tallies, kind, "runoff", topTargets);
      this.phase = "day_pk_speech";
      this.pkCandidates = topTargets;
      const ordered = this.buildRandomOrderedSeats(topTargets);
      this.startSpeechQueue(ordered);
      const announcement = msgDayAndEndgame(this.locale, {
        type: "exile_runoff",
        tied: topTargets,
        score: topScore,
        firstSeat: ordered[0]!,
      });
      this.addPublicEvent(announcement, { highlight: "day_tie", seats: topTargets });
      this.recordTruth(this.day, announcement, topTargets);
      this.bumpRevision();
      return { announcement };
    }

    // Second tie in `day_pk_voting` -> peaceful day!
    this.publishBallotsSnapshot(tallies, kind, "tied_again", topTargets);
    this.pkCandidates = [];
    const msg = msgDayAndEndgame(this.locale, {
      type: "exile_tied_again",
      tied: topTargets,
    });
    this.addPublicEvent(msg, { seats: topTargets });
    this.recordTruth(this.day, msg, topTargets);
    return this.enterNight(
      this.day + 1,
      msgDayAndEndgame(this.locale, {
        type: "enter_night_prefix",
        prefix: msg,
        nextDay: this.day + 1,
      }),
    );
  }

  private evaluateAndEnterGameOverIfFinished(): boolean {
    const livingWolves = this.seats.filter(
      (s) => s.alive && s.role !== null && isWolfRole(s.role),
    ).length;
    const livingGods = this.seats.filter(
      (s) => s.alive && s.role !== null && isGodRole(s.role),
    ).length;
    const livingVillagers = this.seats.filter(
      (s) => s.alive && s.role === "villager",
    ).length;

    let winner: "good" | "werewolf" | null = null;
    let reason: string | null = null;

    if (livingWolves === 0) {
      winner = "good";
      reason = msgDayAndEndgame(this.locale, { type: "win_reason_good" });
    } else if (this.rules.winMode === "slaughter_all") {
      if (livingGods + livingVillagers === 0) {
        winner = "werewolf";
        reason = msgDayAndEndgame(this.locale, { type: "win_reason_slaughter_all" });
      }
    } else {
      if (livingGods === 0) {
        winner = "werewolf";
        reason = msgDayAndEndgame(this.locale, { type: "win_reason_gods_out" });
      } else if (livingVillagers === 0) {
        winner = "werewolf";
        reason = msgDayAndEndgame(this.locale, { type: "win_reason_villagers_out" });
      }
    }

    if (!winner || !reason) {
      return false;
    }

    this.completedMatch = {
      id: randomTokenHex(),
      endedAtMs: this.now(),
      presetId: this.rules.presetId,
      playerCount: this.rules.playerCount,
      winner,
      day: this.day,
      highlight: this.latestMatchHighlight,
    };
    this.phase = "game_over";
    this.sheriffSubphase = null;
    this.winner = winner;
    this.winReason = reason;
    this.leaveQueue = [];
    this.clearSpeechState();
    this.nightGateUnlocked = false;
    this.addPublicEvent(msgDayAndEndgame(this.locale, { type: "game_over_event", reason }));
    this.recordTruth(
      this.day,
      msgDayAndEndgame(this.locale, { type: "game_over_truth", reason }),
      [],
    );
    this.lastJudgeSpeech = msgDayAndEndgame(this.locale, { type: "game_over_speech", reason });
    this.bumpRevision();
    return true;
  }

  private computeTalliesFromBallots(
    ballots: ReadonlyMap<number, number | null>,
    applySheriffWeight: boolean,
  ): WerewolfVoteTallyItem[] {
    const grouped = new Map<number, { weightedVotes: number; voterSeats: number[] }>();
    for (const [voter, target] of ballots.entries()) {
      if (target === null) continue;
      const weight =
        applySheriffWeight && this.sheriffSeat !== null && voter === this.sheriffSeat
          ? 1.5
          : 1.0;
      const item = grouped.get(target) ?? { weightedVotes: 0, voterSeats: [] };
      item.weightedVotes = Math.round((item.weightedVotes + weight) * 10) / 10;
      item.voterSeats.push(voter);
      grouped.set(target, item);
    }

    return Array.from(grouped.entries())
      .map(([targetSeat, info]) => ({
        targetSeat,
        weightedVotes: info.weightedVotes,
        voterSeats: info.voterSeats.sort((a, b) => a - b),
      }))
      .sort((a, b) => b.weightedVotes - a.weightedVotes || a.targetSeat - b.targetSeat);
  }

  private publishBallotsSnapshot(
    tallies: readonly WerewolfVoteTallyItem[],
    kind: WerewolfReplayVoteKind,
    outcome: WerewolfReplayVoteOutcome,
    seats: readonly number[],
  ): void {
    const snapshot: Record<number, number | null> = {};
    for (const [voter, target] of this.currentBallots.entries()) {
      snapshot[voter] = target;
    }
    this.lastPublishedBallots = snapshot;
    this.lastPublishedTallies = [...tallies];
    this.addReplayEvent("day", { type: "ballot", kind, outcome, seats, votes: snapshot, tallies });

    const abstained = Array.from(this.currentBallots.entries())
      .filter(([, target]) => target === null)
      .map(([voter]) => voter)
      .sort((a, b) => a - b);
    const logLine = msgDayAndEndgame(this.locale, {
      type: "ballot_summary",
      tallies,
      abstained,
    });
    this.addPublicEvent(logLine, { skipReplay: true });
    this.recordTruth(this.day, logLine, []);
  }

  private buildPublicNightPrompt(): WerewolfNightPromptPublic | null {
    if (
      this.phase !== "night_guard" &&
      this.phase !== "night_wolf" &&
      this.phase !== "night_witch" &&
      this.phase !== "night_seer"
    ) {
      return null;
    }

    const activeRole =
      this.phase === "night_guard"
        ? "guard"
        : this.phase === "night_wolf"
          ? "werewolf"
          : this.phase === "night_witch"
            ? "witch"
            : "seer";

    const unlocked = this.nightGateUnlocked && !this.currentNightStepIsDecoy;
    const livingSeats = this.seats.filter((s) => s.alive).map((s) => s.seat);

    if (!unlocked) {
      return {
        activeRole,
        gateUnlocked: false,
        selectableSeats: [],
        selectedTargetSeat: null,
        canEmptyTarget: activeRole !== "seer",
        witchContext: null,
        seerResult: null,
        seerHistory: [],
        lastGuardedSeat: null,
        wolfTeammateSeats: [],
      };
    }

    if (activeRole === "guard") {
      return {
        activeRole: "guard",
        gateUnlocked: true,
        selectableSeats: livingSeats.filter((s) => s !== this.lastGuardedSeat),
        selectedTargetSeat: this.selectedNightDraftTarget,
        canEmptyTarget: true,
        witchContext: null,
        seerResult: null,
        seerHistory: [],
        lastGuardedSeat: this.lastGuardedSeat,
        wolfTeammateSeats: [],
      };
    }

    if (activeRole === "werewolf") {
      return {
        activeRole: "werewolf",
        gateUnlocked: true,
        selectableSeats: livingSeats,
        selectedTargetSeat: this.selectedNightDraftTarget,
        canEmptyTarget: true,
        witchContext: null,
        seerResult: null,
        seerHistory: [],
        lastGuardedSeat: null,
        wolfTeammateSeats: this.getInternalLivingRoleSeats("werewolf"),
      };
    }

    if (activeRole === "witch") {
      const attackedSeat = this.witchAntidoteAvailable ? this.currentNightWolfTarget : null;
      const canSave =
        this.witchAntidoteAvailable &&
        this.currentNightWolfTarget !== null &&
        this.canWitchSaveTarget(this.currentNightWolfTarget);
      return {
        activeRole: "witch",
        gateUnlocked: true,
        selectableSeats: this.witchPoisonAvailable ? livingSeats : [],
        selectedTargetSeat: this.selectedNightDraftTarget,
        canEmptyTarget: true,
        witchContext: {
          attackedSeat,
          antidoteAvailable: this.witchAntidoteAvailable,
          canSave,
          canPoison: this.witchPoisonAvailable,
          saveSelected: false,
          poisonTargetSeat: this.selectedNightDraftTarget,
        },
        seerResult: null,
        seerHistory: [],
        lastGuardedSeat: null,
        wolfTeammateSeats: [],
      };
    }

    const seerSeat = this.getInternalLivingRoleSeats("seer")[0] ?? null;
    return {
      activeRole: "seer",
      gateUnlocked: true,
      selectableSeats: livingSeats.filter((s) => s !== seerSeat),
      selectedTargetSeat: this.selectedNightDraftTarget,
      canEmptyTarget: false,
      witchContext: null,
      seerResult: this.currentNightSeerResult,
      seerHistory: [...this.seerHistory],
      lastGuardedSeat: null,
      wolfTeammateSeats: [],
    };
  }

  private buildCompanionActionPrompt(
    me: InternalSeatState,
  ): CompanionSeatPrivateView["actionPrompt"] {
    if (this.phase === "dealing" && !me.dealtConfirmed) {
      return {
        kind: "confirm_deal",
        selectableSeats: [],
        canSkip: false,
      };
    }

    if (this.phase === "night_guard" && me.alive && me.role === "guard") {
      const living = this.seats.filter((s) => s.alive).map((s) => s.seat);
      return {
        kind: "guard_pick",
        selectableSeats: living.filter((s) => s !== this.lastGuardedSeat),
        canSkip: true,
        lastGuardedSeat: this.lastGuardedSeat,
      };
    }

    if (this.phase === "night_wolf" && me.alive && me.role && isWolfRole(me.role)) {
      const living = this.seats.filter((s) => s.alive).map((s) => s.seat);
      const teammates = this.seats
        .filter((s) => s.role !== null && isWolfRole(s.role))
        .map((s) => ({
          seat: s.seat,
          role: s.role!,
          alive: s.alive,
          selectedTarget: this.currentNightWolfVotes.get(s.seat),
        }));
      return {
        kind: "wolf_consensus",
        selectableSeats: living,
        canSkip: true,
        selectedTargetSeat: this.currentNightWolfVotes.get(me.seat) ?? null,
        wolfTeammates: teammates,
        alreadySubmitted: this.currentNightWolfVotes.has(me.seat),
      };
    }

    if (this.phase === "night_witch" && me.alive && me.role === "witch") {
      const living = this.seats.filter((s) => s.alive).map((s) => s.seat);
      const attackedSeat = this.witchAntidoteAvailable ? this.currentNightWolfTarget : null;
      const canSave =
        this.witchAntidoteAvailable &&
        this.currentNightWolfTarget !== null &&
        this.canWitchSaveTarget(this.currentNightWolfTarget);
      return {
        kind: "witch_act",
        selectableSeats: this.witchPoisonAvailable ? living : [],
        canSkip: true,
        witchInfo: {
          attackedSeat,
          antidoteAvailable: this.witchAntidoteAvailable,
          canSave,
          canPoison: this.witchPoisonAvailable,
        },
      };
    }

    if (this.phase === "night_seer" && me.alive && me.role === "seer") {
      if (this.currentNightSeerChecked) {
        return {
          kind: "seer_ack",
          selectableSeats: [],
          canSkip: false,
          seerHistory: [...this.seerHistory],
          latestSeerResult: this.currentNightSeerResult,
        };
      }
      const living = this.seats
        .filter((s) => s.alive && s.seat !== me.seat)
        .map((s) => s.seat);
      return {
        kind: "seer_check",
        selectableSeats: living,
        canSkip: false,
        seerHistory: [...this.seerHistory],
      };
    }

    if (this.phase === "sheriff_election" && me.alive) {
      if (this.sheriffSubphase === "signup") {
        return {
          kind: "sheriff_signup",
          selectableSeats: [],
          canSkip: true,
          alreadySubmitted: me.isCandidate,
        };
      }
      if (this.sheriffSubphase === "speech" && me.isCandidate) {
        return {
          kind: "sheriff_drop",
          selectableSeats: [],
          canSkip: true,
        };
      }
      if (
        (this.sheriffSubphase === "voting" || this.sheriffSubphase === "pk_voting") &&
        this.eligibleVoterSeats.includes(me.seat)
      ) {
        return {
          kind: "vote_ballot",
          selectableSeats: this.getValidVoteTargets(),
          canSkip: true,
          selectedTargetSeat: this.currentBallots.get(me.seat) ?? null,
          alreadySubmitted: this.currentBallots.has(me.seat),
        };
      }
    }

    if (
      (this.phase === "day_voting" || this.phase === "day_pk_voting") &&
      this.eligibleVoterSeats.includes(me.seat)
    ) {
      return {
        kind: "vote_ballot",
        selectableSeats: this.getValidVoteTargets(),
        canSkip: true,
        selectedTargetSeat: this.currentBallots.get(me.seat) ?? null,
        alreadySubmitted: this.currentBallots.has(me.seat),
      };
    }

    if (this.phase === "leave_resolution" && this.leaveQueue[0]?.seat === me.seat) {
      const task = this.leaveQueue[0]!;
      const livingOthers = this.seats
        .filter((s) => s.alive && s.seat !== me.seat)
        .map((s) => s.seat);
      if (task.reason === "hunter_shoot") {
        return {
          kind: "hunter_shoot",
          selectableSeats: livingOthers,
          canSkip: true,
        };
      }
      if (task.reason === "sheriff_badge") {
        return {
          kind: "sheriff_transfer",
          selectableSeats: livingOthers.filter((s) => !this.seats[s - 1]!.idiotRevealed),
          canSkip: true,
        };
      }
      if (task.reason === "white_wolf_explode") {
        return {
          kind: "white_wolf_drag",
          selectableSeats: livingOthers,
          canSkip: true,
        };
      }
    }

    return null;
  }

  private canWitchSaveTarget(attackedSeat: number): boolean {
    const witchSeats = this.getInternalLivingRoleSeats("witch");
    const witchSeat = witchSeats[0] ?? null;
    if (attackedSeat !== witchSeat) {
      return true;
    }
    switch (this.rules.witchSelfSaveMode) {
      case "any_night":
        return true;
      case "first_night_only":
        return this.day === 1;
      case "never":
        return false;
    }
  }

  private getValidVoteTargets(): number[] {
    if (this.phase === "sheriff_election") {
      if (this.sheriffSubphase === "pk_voting") {
        return [...this.pkCandidates];
      }
      return this.seats.filter((s) => s.alive && s.isCandidate).map((s) => s.seat);
    }
    if (this.phase === "day_pk_voting") {
      return [...this.pkCandidates];
    }
    return this.seats.filter((s) => s.alive).map((s) => s.seat);
  }

  private computeDaySpeakingOrder(): number[] {
    const living = this.seats.filter((s) => s.alive).map((s) => s.seat);
    if (living.length === 0) return [];

    const n = this.seats.length;
    const anchorDeath = this.dawnDeathsToday[0] ?? null;
    const startSeat = anchorDeath !== null ? (anchorDeath % n) + 1 : living[this.randomInt(living.length)]!;

    const ordered: number[] = [];
    for (let offset = 0; offset < n; offset += 1) {
      const candidate = ((startSeat - 1 + offset) % n) + 1;
      if (living.includes(candidate) && candidate !== this.sheriffSeat) {
        ordered.push(candidate);
      }
    }
    // Living Sheriff always speaks LAST ("归票位")
    if (this.sheriffSeat !== null && living.includes(this.sheriffSeat)) {
      ordered.push(this.sheriffSeat);
    }
    return ordered;
  }

  private buildRandomOrderedSeats(seats: readonly number[]): number[] {
    if (seats.length <= 1) return [...seats];
    const sorted = [...seats].sort((a, b) => a - b);
    const startIdx = this.randomInt(sorted.length);
    const clockwise = this.randomInt(2) === 0;
    const result: number[] = [];
    for (let i = 0; i < sorted.length; i += 1) {
      const idx = clockwise
        ? (startIdx + i) % sorted.length
        : (startIdx - i + sorted.length) % sorted.length;
      result.push(sorted[idx]!);
    }
    return result;
  }

  private startSpeechQueue(order: readonly number[]): void {
    if (order.length > 0) {
      const kind = this.phase === "sheriff_election"
        ? this.sheriffSubphase === "pk_speech" ? "sheriff_pk" : "sheriff"
        : this.phase === "day_pk_speech" ? "exile_pk" : "discussion";
      this.addReplayEvent("day", { type: "speaking_order", kind, seats: [...order] });
    }
    this.speakingOrder = [...order];
    this.speakingIndex = 0;
    this.speakingSeat = order[0] ?? null;
    this.speakingRemainingSec = order.length > 0 ? this.rules.speechSeconds : 0;
    this.timerPaused = false;
  }

  private clearSpeechState(): void {
    this.speakingOrder = [];
    this.speakingIndex = 0;
    this.speakingSeat = null;
    this.speakingRemainingSec = 0;
    this.timerPaused = false;
  }

  private assignSheriff(seat: number): void {
    for (const s of this.seats) {
      s.isSheriff = s.seat === seat;
    }
    this.sheriffSeat = seat;
  }

  private clearSheriff(): void {
    for (const s of this.seats) {
      s.isSheriff = false;
    }
    this.sheriffSeat = null;
  }

  private killSeat(seat: number, cause: WerewolfDeathCause): void {
    const target = this.seats[seat - 1]!;
    target.alive = false;
    target.deathDay = this.day;
    target.deathPhase = cause;
    target.isCandidate = false;
  }

  private rebuildSeats(count: number, preserveMeta: boolean): void {
    const prevBySeat = new Map(this.seats.map((s) => [s.seat, s]));
    const next: InternalSeatState[] = [];
    for (let i = 1; i <= count; i += 1) {
      const prev = preserveMeta ? prevBySeat.get(i) : undefined;
      next.push({
        seat: i,
        nickname: prev?.nickname ?? defaultSeatNickname(i, this.locale),
        alive: true,
        role: null,
        dealtConfirmed: false,
        portraitDataUri: prev?.portraitDataUri ?? null,
        isSheriff: false,
        signedUpSheriff: false,
        isCandidate: false,
        droppedOutSheriff: false,
        idiotRevealed: false,
        canVote: true,
        deathDay: null,
        deathPhase: null,
        poisonedByWitch: false,
      });
    }
    this.seats = next;
  }

  private resetMatchFields(): void {
    this.sheriffSubphase = null;
    this.day = 0;
    this.dealingCurrentSeat = null;
    this.dealingRevealingSeat = null;
    this.dealingHistorySeats = [];
    this.nightGateUnlocked = false;
    this.currentNightStepIsDecoy = false;
    this.selectedNightDraftTarget = null;
    this.lastGuardedSeat = null;
    this.currentNightGuardTarget = null;
    this.currentNightWolfVotes.clear();
    this.currentNightWolfTarget = null;
    this.witchAntidoteAvailable = true;
    this.witchPoisonAvailable = true;
    this.currentNightWitchSave = false;
    this.currentNightWitchPoisonTarget = null;
    this.currentNightSeerChecked = false;
    this.currentNightSeerResult = null;
    this.seerHistory = [];
    this.pendingNightDeaths = [];
    this.dawnDeathsToday = [];
    this.sheriffSeat = null;
    this.clearSpeechState();
    this.leaveQueue = [];
    this.postLeaveDestination = "day_discussion";
    this.pkCandidates = [];
    this.eligibleVoterSeats = [];
    this.currentBallots.clear();
    this.lastPublishedBallots = {};
    this.lastPublishedTallies = [];
    this.publicEvents = [];
    this.truthTimeline = [];
    this.replayEvents = [];
    this.partialReplayTimeline = false;
    this.winner = null;
    this.winReason = null;
    this.latestMatchHighlight = null;
    this.completedMatch = null;
    this.aiMvpReview = { status: "idle", text: null, error: null };
  }

  private addReplayEvent(
    round: WerewolfReplayEvent["round"],
    event: WerewolfReplayEventContent,
  ): void {
    this.replayEvents.push({ ...event, day: this.day, round, sequence: this.replayEvents.length + 1 });
  }

  private isReplayNight(): boolean {
    return this.phase.startsWith("night_") || this.phase === "dawn_settle";
  }

  private addPublicEvent(text: string, options: {
    readonly highlight?: WerewolfMatchHighlight["kind"];
    readonly dawn?: boolean;
    readonly seats?: readonly number[];
    readonly skipReplay?: boolean;
  } = {}): void {
    const { highlight, dawn, seats = [], skipReplay } = options;
    if (highlight) {
      this.latestMatchHighlight = { kind: highlight, day: this.day };
    }
    this.eventCounter += 1;
    this.publicEvents.push({
      id: `ev-${this.eventCounter}`,
      day: this.day,
      phase: this.phase,
      text,
      timestampMs: this.now(),
    });
    if (this.day > 0 && this.phase !== "game_over" && !skipReplay) {
      const round = this.phase === "dealing" ? "deal" : dawn || this.isReplayNight() ? "night" : "day";
      this.addReplayEvent(round, { type: dawn ? "dawn" : "event", visibility: "public", text, seats, highlight });
    }
  }

  private recordTruth(day: number, summary: string, actors: readonly number[]): void {
    this.truthTimeline.push({
      day,
      summary,
      actors: [...actors],
    });
    if (this.isReplayNight()) {
      this.addReplayEvent("night", { type: "event", visibility: "postgame", text: summary, seats: [...actors] });
    }
  }

  private assertLobbyEditable(stage: string): void {
    if (this.phase !== "idle" && this.phase !== "lobby" && this.phase !== "game_over") {
      throw new WerewolfRuleError(
        stage,
        "ERR_WEREWOLF_MATCH_IN_PROGRESS",
        msgEngineError(this.locale, { type: "match_in_progress_preset" }),
      );
    }
  }

  private assertPhase(expected: WerewolfPhase, stage: string): void {
    if (this.phase !== expected) {
      throw new WerewolfRuleError(
        stage,
        "ERR_WEREWOLF_INVALID_PHASE",
        msgEngineError(this.locale, { type: "phase_mismatch", expected, actual: this.phase }),
      );
    }
  }

  private assertActorHasRole(seat: number, expected: WerewolfRole, stage: string): void {
    const actor = this.requireLivingSeat(seat, stage);
    if (actor.role !== expected) {
      throw new WerewolfRuleError(
        stage,
        "ERR_WEREWOLF_WRONG_ROLE",
        msgEngineError(this.locale, { type: "wrong_role", seat, expected }),
      );
    }
  }

  private requireSeat(seat: number, stage: string): InternalSeatState {
    if (!Number.isInteger(seat) || seat < 1 || seat > this.seats.length) {
      throw new WerewolfRuleError(
        stage,
        "ERR_WEREWOLF_INVALID_SEAT",
        msgEngineError(this.locale, { type: "invalid_seat", seat, max: this.seats.length }),
      );
    }
    return this.seats[seat - 1]!;
  }

  private requireLivingSeat(seat: number, stage: string): InternalSeatState {
    const target = this.requireSeat(seat, stage);
    if (!target.alive) {
      throw new WerewolfRuleError(
        stage,
        "ERR_WEREWOLF_SEAT_ALREADY_OUT",
        msgEngineError(this.locale, { type: "seat_already_out", seat }),
      );
    }
    return target;
  }

  private requireLeaveTask(reason: WerewolfLeaveReason, stage: string): LeaveTask {
    if (this.phase !== "leave_resolution" || this.leaveQueue.length === 0) {
      throw new WerewolfRuleError(
        stage,
        "ERR_WEREWOLF_NO_PENDING_LEAVE_TASK",
        msgEngineError(this.locale, { type: "no_pending_leave" }),
      );
    }
    const top = this.leaveQueue[0]!;
    if (top.reason !== reason) {
      throw new WerewolfRuleError(
        stage,
        "ERR_WEREWOLF_LEAVE_TASK_MISMATCH",
        msgEngineError(this.locale, {
          type: "leave_mismatch",
          actual: top.reason,
          seat: top.seat,
          expected: reason,
        }),
      );
    }
    return top;
  }

  private bumpRevision(): void {
    this.revision += 1;
  }
}
