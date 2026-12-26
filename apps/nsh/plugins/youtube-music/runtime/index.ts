import type { AgentTool } from "@earendil-works/pi-agent-core";
import type {
  FaceLease,
  MediaAudioFocus,
  MediaPlayerControlAction,
  MediaWebPlayerEvent,
  PluginContext,
  PluginContextSlice,
  PluginDefinition,
  PluginRuntime,
  PluginStorage,
  PluginVoiceTool,
} from "../../../runtime/plugins/contracts.js";
import type {
  YouTubeMusicCommand,
  YouTubeMusicState,
  YouTubePlayMode,
  YouTubeTrack,
} from "../contracts.js";
import { YOUTUBE_MUSIC_PLUGIN_ID, youtubeMusicManifest } from "../manifest.js";
import { buildYouTubeIframePlayerHtml, YOUTUBE_PLAYER_BASE_URL } from "./iframe-html.js";
import { searchYouTubeTracks, type YouTubeFetchLike } from "./search.js";

const STORAGE_VOLUME_KEY = "volume";
const STORAGE_PLAY_MODE_KEY = "playMode";
const DEFAULT_VOLUME = 85;
const DUCKED_VOLUME = 15;
const MAX_PLAYLIST_TRACKS = 50;
const YOUTUBE_LOGIN_URL = "https://music.youtube.com/";

const PLAY_MODE_ORDER: readonly YouTubePlayMode[] = [
  "repeat_all",
  "repeat_one",
  "shuffle",
  "shuffle_repeat",
];

function isValidPlayMode(value: unknown): value is YouTubePlayMode {
  return (
    value === "repeat_all" ||
    value === "repeat_one" ||
    value === "shuffle" ||
    value === "shuffle_repeat"
  );
}

const IFRAME_ERROR_REASONS: Readonly<Record<number, string>> = {
  2: "Invalid YouTube video ID parameter",
  5: "HTML5 player playback error",
  100: "Video not found or removed",
  101: "Video owner disabled embedded playback",
  150: "Video owner disabled embedded playback",
  153: "YouTube embed referrer/origin configuration rejected (Error 153)",
};

function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_VOLUME;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function initialStateFromStorage(storage: PluginStorage): YouTubeMusicState {
  const savedVol = storage.get<number>(STORAGE_VOLUME_KEY);
  const savedMode = storage.get<unknown>(STORAGE_PLAY_MODE_KEY);
  return {
    supported: false,
    status: "idle",
    playMode: isValidPlayMode(savedMode) ? savedMode : "repeat_all",
    currentTrack: null,
    playlist: [],
    queue: [],
    history: [],
    volume: typeof savedVol === "number" ? clampVolume(savedVol) : DEFAULT_VOLUME,
    ducked: false,
    loginSheetOpen: false,
    lastQuery: "",
  };
}

export interface YouTubeMusicRuntimeOptions {
  readonly fetchImpl?: YouTubeFetchLike;
}

class YouTubeMusicRuntime implements PluginRuntime<YouTubeMusicCommand> {
  private playerLoaded = false;
  private contextSlice?: PluginContextSlice;
  private faceLease?: FaceLease;
  private searchGeneration = 0;
  private fallbackCandidates: YouTubeTrack[] = [];
  private triedVideoIds = new Set<string>();
  private shufflePlayedIds = new Set<string>();

  constructor(
    private readonly ctx: PluginContext<YouTubeMusicState>,
    private readonly options?: YouTubeMusicRuntimeOptions,
  ) {}

  async start(): Promise<void> {
    const media = this.ctx.mediaWebPlayer;
    const supported = Boolean(media?.supported());
    const initialFocus = media?.audioFocus() ?? "full";
    this.ctx.setState((prev) => ({
      ...prev,
      supported,
      ducked: initialFocus === "ducked",
    }));

    if (!supported || !media) return;
    media.onEvent((event) => this.handleNativeEvent(event), this.ctx.scope);
    media.onAudioFocusChange((focus) => this.handleAudioFocus(focus), this.ctx.scope);
    media.onControlAction?.((action) => {
      this.runPlayerAction(this.handleStageControlAction(action));
    }, this.ctx.scope);

    this.registerAiTools();
    this.syncAmbientContext();
  }

  async stop(): Promise<void> {
    this.releaseDozingFace();
    await this.stopPlayback(false);
    this.contextSlice?.();
    this.contextSlice = undefined;
  }

  private releaseDozingFace(): void {
    if (!this.faceLease) return;
    try {
      this.faceLease.release();
    } catch {}
    this.faceLease = undefined;
  }

  private syncDozingFace(): void {
    const st = this.ctx.getState();
    const shouldDoze =
      Boolean(st.currentTrack) &&
      (st.status === "playing" || st.status === "loading") &&
      !st.ducked;
    if (shouldDoze) {
      if (!this.faceLease && this.ctx.face) {
        this.faceLease = this.ctx.face.acquireLease("background_ambient", this.ctx.scope);
      }
      this.faceLease?.setExpression("sleeping");
    } else {
      this.releaseDozingFace();
    }
  }

  private async handleStageControlAction(action: MediaPlayerControlAction): Promise<void> {
    switch (action.type) {
      case "toggle_play_pause":
        await this.handleCommand({ type: "toggle_play_pause" });
        return;
      case "next":
        await this.playNextTrack(false, "user_next");
        return;
      case "previous":
        await this.playPreviousTrack(false);
        return;
      case "cycle_play_mode":
        this.cyclePlayMode();
        return;
      case "set_play_mode":
        this.setPlayMode(action.mode);
        return;
      case "play_track_id":
        await this.playTrackById(action.trackId, false);
        return;
      case "stop":
        await this.stopPlayback(false);
        return;
    }
  }

  private setPlayMode(mode: YouTubePlayMode): YouTubePlayMode {
    const next = isValidPlayMode(mode) ? mode : "repeat_all";
    this.ctx.storage.set(STORAGE_PLAY_MODE_KEY, next);
    this.shufflePlayedIds.clear();
    const cur = this.ctx.getState().currentTrack;
    if (cur) this.shufflePlayedIds.add(cur.videoId);
    this.ctx.setState((prev) => ({ ...prev, playMode: next }));
    this.syncPresence();
    this.syncAmbientContext();
    return next;
  }

  private cyclePlayMode(): YouTubePlayMode {
    const cur = this.ctx.getState().playMode;
    const idx = PLAY_MODE_ORDER.indexOf(cur);
    const next = PLAY_MODE_ORDER[(idx + 1) % PLAY_MODE_ORDER.length] ?? "repeat_all";
    return this.setPlayMode(next);
  }

  private addToPlaylist(track: YouTubeTrack): void {
    this.ctx.setState((prev) => {
      if (prev.playlist.some((t) => t.videoId === track.videoId)) return prev;
      const next = [...prev.playlist, track].slice(-MAX_PLAYLIST_TRACKS);
      return { ...prev, playlist: next };
    });
  }

  private async playTrackById(trackId: string, requestStandby: boolean): Promise<YouTubeTrack | null> {
    const st = this.ctx.getState();
    const target =
      st.playlist.find((t) => t.videoId === trackId) ??
      st.queue.find((t) => t.videoId === trackId);
    if (!target) return null;
    this.triedVideoIds.clear();
    this.fallbackCandidates = [];
    this.ctx.setState((prev) => ({ ...prev, queue: prev.queue.filter(t => t.videoId !== trackId) }));
    await this.startTrack(target, true, requestStandby);
    return target;
  }

  private effectiveVolume(state = this.ctx.getState()): number {
    return state.ducked ? Math.min(state.volume, DUCKED_VOLUME) : state.volume;
  }

  private async ensurePlayerLoaded(initialVideoId?: string, initialVolume?: number): Promise<boolean> {
    const media = this.ctx.mediaWebPlayer;
    if (!media || !media.supported()) {
      throw Object.assign(
        new Error("ERR_MEDIA_WEB_PLAYER_UNSUPPORTED_HOST: In-app YouTube playback is only supported on iOS"),
        { stage: "media.host", code: "ERR_MEDIA_WEB_PLAYER_UNSUPPORTED_HOST" },
      );
    }
    if (this.playerLoaded) return false;
    await media.loadHtml(
      buildYouTubeIframePlayerHtml(initialVideoId, initialVolume ?? this.effectiveVolume()),
      YOUTUBE_PLAYER_BASE_URL,
    );
    this.playerLoaded = true;
    return true;
  }

  private async evalPlayer(script: string): Promise<void> {
    const media = this.ctx.mediaWebPlayer;
    if (!media || !media.supported()) return;
    await media.evalJs(script);
  }

  private handleAudioFocus(focus: MediaAudioFocus): void {
    const ducked = focus === "ducked";
    const prev = this.ctx.getState();
    if (prev.ducked === ducked) return;
    this.ctx.setState((s) => ({ ...s, ducked }));
    const nextState = this.ctx.getState();
    if (this.playerLoaded && nextState.currentTrack && nextState.status !== "paused") {
      this.applyFocus(nextState);
    }
    this.syncPresence();
    this.syncAmbientContext();
  }

  // WKWebView can ignore setVolume on iOS. Pause the IFrame as well, keeping
  // the user's playback intent independent of temporary voice audio focus.
  private applyFocus(state: YouTubeMusicState): void {
    const action = state.ducked ? "pause" : "resume";
    const volume = this.effectiveVolume(state);
    this.runPlayerAction(this.evalPlayer(
      `if (window.__looiYt) { window.__looiYt.setVolume(${volume}); window.__looiYt.${action}(); }`,
    ));
  }

  private handleNativeEvent(event: MediaWebPlayerEvent): void {
    if (event.kind === "login_opened") {
      this.ctx.setState((prev) => ({ ...prev, loginSheetOpen: true }));
      return;
    }
    if (event.kind === "login_closed") {
      this.ctx.setState((prev) => ({
        ...prev,
        loginSheetOpen: false,
        lastError: undefined,
      }));
      return;
    }
    if (event.kind === "error") {
      const reason = event.message || event.code || "WebView player error";
      if (event.code === "ERR_MEDIA_WEB_PLAYER_NO_VIEW_CONTROLLER" || event.code === "ERR_MEDIA_WEB_PLAYER_INVALID_URL") {
        this.recordError("youtube.login", event.code, reason);
        return;
      }
      if (!this.playerLoaded) return;
      this.recordError("youtube.player", event.code || "ERR_YOUTUBE_WEBVIEW", reason);
      return;
    }
    if (event.kind !== "message" || !event.payload) return;

    const type = event.payload.type;
    if (!this.playerLoaded) return;
    if (type === "ready") {
      const st = this.ctx.getState();
      if (!st.currentTrack) return;
      // Focus, volume and selection can all change before the IFrame API loads.
      const volume = this.effectiveVolume(st);
      const prepare = event.payload.videoId === st.currentTrack.videoId
        ? `window.__looiYt.setVolume(${volume});`
        : `window.__looiYt.play(${JSON.stringify(st.currentTrack.videoId)}, ${volume});`;
      const pause = st.ducked || st.status === "paused" ? "window.__looiYt.pause();" : "";
      this.runPlayerAction(this.evalPlayer(prepare + pause));
      return;
    }

    const videoId = event.payload.videoId;
    if (videoId && videoId !== this.ctx.getState().currentTrack?.videoId) return;
    if (type === "state") {
      const stateCode = typeof event.payload.stateCode === "number" ? event.payload.stateCode : -99;
      // YouTube IFrame states: -1 unstarted, 0 ended, 1 playing, 2 paused, 3 buffering, 5 cued
      const st = this.ctx.getState();
      if (st.status === "paused") {
        if (stateCode === 1) this.runPlayerAction(this.evalPlayer("window.__looiYt.pause();"));
        return;
      }
      if (stateCode === 1) {
        if (st.ducked) this.applyFocus(st);
        const cur = this.ctx.getState().currentTrack;
        if (cur) {
          this.addToPlaylist(cur);
        }
        this.ctx.setState((prev) => ({
          ...prev,
          status: "playing",
          lastError: undefined,
        }));
        this.syncPresence();
        this.syncAmbientContext();
      } else if (stateCode === 2) {
        if (st.ducked || event.payload.requestedPause) return;
        this.ctx.setState((prev) => ({
          ...prev,
          status: prev.currentTrack ? "paused" : "idle",
        }));
        this.syncPresence();
        this.syncAmbientContext();
      } else if (stateCode === 3) {
        this.ctx.setState((prev) => ({
          ...prev,
          status: prev.currentTrack ? "loading" : "idle",
        }));
        this.syncPresence();
      } else if (stateCode === 0) {
        this.runPlayerAction(this.playNextTrack(false, "ended"));
      }
      return;
    }

    if (type === "player_error") {
      const errorCode =
        typeof event.payload.errorCode === "number" ? event.payload.errorCode : -1;
      const customMessage =
        typeof event.payload.message === "string" ? event.payload.message : undefined;
      // If video owner disabled embed (101/150) or video unavailable (100), remove it from playlist
      // and try the next search candidate cleanly.
      const failedTrackId = this.ctx.getState().currentTrack?.videoId;
      if (failedTrackId && (errorCode === 100 || errorCode === 101 || errorCode === 150)) {
        this.ctx.setState((prev) => ({
          ...prev,
          playlist: prev.playlist.filter((t) => t.videoId !== failedTrackId),
        }));
      }
      if ((errorCode === 100 || errorCode === 101 || errorCode === 150) && this.fallbackCandidates.length > 0) {
        const nextCandidate = this.fallbackCandidates.find((t) => !this.triedVideoIds.has(t.videoId));
        if (nextCandidate) {
          this.fallbackCandidates = this.fallbackCandidates.filter(
            (t) => t.videoId !== nextCandidate.videoId,
          );
          this.runPlayerAction(this.startTrack(nextCandidate, false, false));
          return;
        }
      }
      const reason =
        customMessage ||
        IFRAME_ERROR_REASONS[errorCode] ||
        `YouTube IFrame player error code ${errorCode}`;
      this.recordError("youtube.player", `ERR_YOUTUBE_IFRAME_${errorCode}`, reason);
    }
  }

  private runPlayerAction(action: Promise<unknown>): void {
    void action.catch((error) => {
      if (this.ctx.scope.active) {
        this.recordError(error.stage ?? "youtube.player", error.code ?? "ERR_YOUTUBE_PLAYER", String(error.message ?? error));
      }
    });
  }

  private recordError(stage: string, code: string, reason: string): void {
    const state = this.ctx.getState();
    const login = stage === "youtube.login";
    if (login || (stage === "youtube.search" && state.currentTrack)) {
      // Status reads the host failure for the current track until playback changes.
      if (state.status !== "error") this.ctx.setLastError({ stage, code, reason });
      this.ctx.setState((prev) => ({
        ...prev,
        loginSheetOpen: login ? false : prev.loginSheetOpen,
        lastError: `[${code}] ${reason}`,
      }));
      return;
    }
    this.ctx.setLastError({ stage, code, reason });
    this.playerLoaded = false;
    void this.ctx.mediaWebPlayer?.stop();
    this.ctx.setState((prev) => ({
      ...prev,
      status: "error",
      lastError: `[${code}] ${reason}`,
    }));
    this.syncPresence();
    this.syncAmbientContext();
  }

  private syncPresence(): void {
    this.syncDozingFace();
    const media = this.ctx.mediaWebPlayer;
    if (!media) return;
    const st = this.ctx.getState();
    if (!st.currentTrack || st.status === "idle" || st.status === "error") {
      media.setPlaybackPresence(null);
      return;
    }
    media.setPlaybackPresence({
      status: st.status === "paused" ? "paused" : st.status === "loading" ? "buffering" : "playing",
      title: st.currentTrack.title,
      artist: st.currentTrack.artist,
      ducked: st.ducked,
      sourceLabel: "YouTube Music",
      playMode: st.playMode,
      currentTrackId: st.currentTrack.videoId,
      playlist: st.playlist.map((t) => ({
        id: t.videoId,
        title: t.title,
        artist: t.artist,
        ...(t.durationText ? { durationText: t.durationText } : {}),
      })),
    });
  }

  private syncAmbientContext(): void {
    const st = this.ctx.getState();
    if (!st.currentTrack || st.status === "idle" || st.status === "error") {
      this.contextSlice?.();
      this.contextSlice = undefined;
      return;
    }
    const summary = `YouTube Music is currently ${st.status}: "${st.currentTrack.title}" by ${st.currentTrack.artist} (volume ${st.volume}%, ${st.ducked ? "ducked for voice" : "normal"}, ${st.queue.length} queued). Use control_youtube_music to pause, resume, skip, stop, adjust volume, or exit voice listening. IMPORTANT: While music is playing, active voice listening lowers the music volume; whenever the user finishes talking or tells you to rest/standby/go back to music (e.g. "去歇着", "没事了", "继续听歌", "退下", "拜拜", "go back to music", "that's all"), ALWAYS call control_youtube_music with action="dismiss_voice" so voice exits cleanly and music returns to full volume.`;
    if (this.contextSlice) {
      this.contextSlice.updateSummary(summary);
    } else if (this.ctx.ai) {
      this.contextSlice = this.ctx.ai.useContextSlice({ summary, priority: 25 }, this.ctx.scope);
    }
  }

  private async startTrack(
    track: YouTubeTrack,
    pushPreviousToHistory: boolean,
    requestStandby: boolean,
  ): Promise<void> {
    this.triedVideoIds.add(track.videoId);
    this.shufflePlayedIds.add(track.videoId);
    const prev = this.ctx.getState();
    const nextHistory =
      pushPreviousToHistory && prev.currentTrack
        ? [...prev.history.slice(-19), prev.currentTrack]
        : prev.history;
    this.ctx.setLastError(undefined);
    this.ctx.setState((s) => ({
      ...s,
      status: "loading",
      currentTrack: track,
      history: nextHistory,
      lastError: undefined,
    }));
    const vol = this.effectiveVolume();
    const freshlyLoaded = await this.ensurePlayerLoaded(track.videoId, vol);
    if (!freshlyLoaded) {
      await this.evalPlayer(
        `window.__looiYt && window.__looiYt.play(${JSON.stringify(track.videoId)}, ${vol});`,
      );
    }
    this.syncPresence();
    this.syncAmbientContext();
    if (requestStandby) {
      this.ctx.mediaWebPlayer?.requestVoiceStandby();
    }
  }

  async playQuery(
    query: string,
    options?: { readonly enqueue?: boolean; readonly volume?: number; readonly requestStandby?: boolean },
  ): Promise<
    | {
        readonly ok: true;
        readonly action: "buffering" | "enqueued";
        readonly track: YouTubeTrack;
        readonly queueLength: number;
      }
    | { readonly ok: false; readonly stage: string; readonly code: string; readonly reason: string }
  > {
    const generation = ++this.searchGeneration;
    const trimmed = query.trim();
    this.ctx.setState((prev) => ({ ...prev, lastQuery: trimmed }));
    if (typeof options?.volume === "number") {
      await this.setVolume(options.volume);
    }

    const search = await searchYouTubeTracks(trimmed, {
      limit: 6,
      fetchImpl: this.options?.fetchImpl,
    });
    if (!this.ctx.scope.active || generation !== this.searchGeneration) {
      return { ok: false, stage: "youtube.search", code: "ERR_SEARCH_CANCELLED", reason: "Search superseded" };
    }
    if (!search.ok) {
      this.recordError(search.failure.stage, search.failure.code, search.failure.reason);
      return { ok: false, ...search.failure };
    }

    const [primary, ...alternates] = search.tracks;
    if (!primary) {
      const failure = {
        stage: "youtube.search",
        code: "ERR_YOUTUBE_NO_RESULTS",
        reason: `No YouTube tracks found for "${trimmed}"`,
      };
      this.recordError(failure.stage, failure.code, failure.reason);
      return { ok: false, ...failure };
    }

    const current = this.ctx.getState();
    if (options?.enqueue && current.currentTrack) {
      this.addToPlaylist(primary);
      const alreadyQueued = current.queue.some((t) => t.videoId === primary.videoId);
      const nextQueue = alreadyQueued ? current.queue : [...current.queue, primary];
      this.ctx.setState((prev) => ({ ...prev, queue: nextQueue }));
      this.syncPresence();
      this.syncAmbientContext();
      return {
        ok: true,
        action: "enqueued",
        track: primary,
        queueLength: nextQueue.length,
      };
    }

    this.triedVideoIds.clear();
    this.fallbackCandidates = [...alternates];
    try {
      await this.startTrack(primary, true, options?.requestStandby ?? true);
      return {
        ok: true,
        action: "buffering",
        track: primary,
        queueLength: this.ctx.getState().queue.length,
      };
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
          ? (error as { code: string }).code
          : "ERR_YOUTUBE_PLAY_FAILED";
      const stage =
        error && typeof error === "object" && "stage" in error && typeof (error as { stage?: unknown }).stage === "string"
          ? (error as { stage: string }).stage
          : "youtube.player";
      const reason = error instanceof Error ? error.message : String(error);
      this.recordError(stage, code, reason);
      return { ok: false, stage, code, reason };
    }
  }

  async pausePlayback(): Promise<void> {
    if (this.playerLoaded) {
      await this.evalPlayer("window.__looiYt && window.__looiYt.pause();");
    }
    this.ctx.setState((prev) => ({
      ...prev,
      status: prev.currentTrack ? "paused" : "idle",
    }));
    this.syncPresence();
    this.syncAmbientContext();
  }

  async resumePlayback(requestStandby = true): Promise<void> {
    const st = this.ctx.getState();
    if (!st.currentTrack) return;
    if (!this.playerLoaded) {
      await this.startTrack(st.currentTrack, false, requestStandby);
      return;
    }
    const vol = this.effectiveVolume(st);
    await this.evalPlayer(
      `window.__looiYt && window.__looiYt.setVolume(${vol}); window.__looiYt && window.__looiYt.resume();`,
    );
    this.ctx.setState((prev) => ({ ...prev, status: "playing", lastError: undefined }));
    this.syncPresence();
    this.syncAmbientContext();
    if (requestStandby) {
      this.ctx.mediaWebPlayer?.requestVoiceStandby();
    }
  }

  async playNextTrack(
    requestStandby = true,
    reason: "ended" | "user_next" = "user_next",
  ): Promise<YouTubeTrack | null> {
    const st = this.ctx.getState();

    // Single-track repeat on natural end
    if (reason === "ended" && st.playMode === "repeat_one" && st.currentTrack) {
      this.triedVideoIds.clear();
      this.fallbackCandidates = [];
      await this.startTrack(st.currentTrack, false, requestStandby);
      return st.currentTrack;
    }

    // Explicitly enqueued tracks take priority
    if (st.queue.length > 0) {
      const [next, ...rest] = st.queue;
      this.ctx.setState((prev) => ({ ...prev, queue: rest }));
      if (!next) return null;
      this.triedVideoIds.clear();
      this.fallbackCandidates = [];
      await this.startTrack(next, true, requestStandby);
      return next;
    }

    // Playlist navigation based on playMode
    if (st.playlist.length === 0) {
      await this.stopPlayback(false);
      return null;
    }

    const currentIdx = st.currentTrack
      ? st.playlist.findIndex((t) => t.videoId === st.currentTrack!.videoId)
      : -1;

    if (st.playMode === "shuffle" || st.playMode === "shuffle_repeat") {
      let unplayed = st.playlist.filter((t) => !this.shufflePlayedIds.has(t.videoId));
      if (unplayed.length === 0) {
        if (st.playMode === "shuffle" && reason === "ended") {
          await this.stopPlayback(false);
          return null;
        }
        this.shufflePlayedIds.clear();
        unplayed =
          st.playlist.length > 1 && st.currentTrack
            ? st.playlist.filter((t) => t.videoId !== st.currentTrack!.videoId)
            : [...st.playlist];
      }
      const picked = unplayed[Math.floor(Math.random() * unplayed.length)] ?? st.playlist[0]!;
      this.triedVideoIds.clear();
      this.fallbackCandidates = [];
      await this.startTrack(picked, true, requestStandby);
      return picked;
    }

    // repeat_all (or user_next in repeat_one)
    if (st.playlist.length === 1 && reason === "ended" && st.playMode !== "repeat_all") {
      await this.stopPlayback(false);
      return null;
    }
    const nextIdx = currentIdx >= 0 ? (currentIdx + 1) % st.playlist.length : 0;
    const nextTrack = st.playlist[nextIdx]!;
    this.triedVideoIds.clear();
    this.fallbackCandidates = [];
    await this.startTrack(nextTrack, true, requestStandby);
    return nextTrack;
  }

  async playPreviousTrack(requestStandby = true): Promise<YouTubeTrack | null> {
    const st = this.ctx.getState();
    if (st.history.length > 0) {
      const prevTrack = st.history[st.history.length - 1]!;
      const nextHistory = st.history.slice(0, -1);
      const nextQueue = st.currentTrack ? [st.currentTrack, ...st.queue] : st.queue;
      this.ctx.setState((s) => ({ ...s, history: nextHistory, queue: nextQueue }));
      this.triedVideoIds.clear();
      this.fallbackCandidates = [];
      await this.startTrack(prevTrack, false, requestStandby);
      return prevTrack;
    }
    if (st.playlist.length > 1 && st.currentTrack) {
      const idx = st.playlist.findIndex((t) => t.videoId === st.currentTrack!.videoId);
      const prevIdx = idx > 0 ? idx - 1 : st.playlist.length - 1;
      const prevTrack = st.playlist[prevIdx]!;
      this.triedVideoIds.clear();
      this.fallbackCandidates = [];
      await this.startTrack(prevTrack, false, requestStandby);
      return prevTrack;
    }
    return null;
  }

  async stopPlayback(clearQueue = false): Promise<void> {
    ++this.searchGeneration;
    this.shufflePlayedIds.clear();
    if (this.playerLoaded) {
      await this.evalPlayer("window.__looiYt && window.__looiYt.stop();").catch(() => {});
    }
    this.playerLoaded = false;
    await this.ctx.mediaWebPlayer?.stop().catch(() => {});
    this.ctx.setState((prev) => ({
      ...prev,
      status: "idle",
      currentTrack: null,
      ...(clearQueue ? { queue: [] } : {}),
      lastError: undefined,
    }));
    this.syncPresence();
    this.syncAmbientContext();
  }

  async setVolume(volume: number): Promise<number> {
    const clamped = clampVolume(volume);
    this.ctx.storage.set(STORAGE_VOLUME_KEY, clamped);
    this.ctx.setState((prev) => ({ ...prev, volume: clamped }));
    if (this.playerLoaded) {
      const vol = this.effectiveVolume();
      await this.evalPlayer(`window.__looiYt && window.__looiYt.setVolume(${vol});`);
    }
    this.syncAmbientContext();
    return clamped;
  }

  async handleCommand(command: YouTubeMusicCommand): Promise<unknown> {
    switch (command.type) {
      case "open_login":
        await this.ctx.mediaWebPlayer?.openLogin(YOUTUBE_LOGIN_URL, "YouTube Music");
        return { ok: true };
      case "close_login":
        await this.ctx.mediaWebPlayer?.closeLogin();
        return { ok: true };
      case "play_query":
        return await this.playQuery(command.query, {
          enqueue: command.enqueue,
          requestStandby: !command.enqueue,
        });
      case "toggle_play_pause": {
        const st = this.ctx.getState();
        if (st.status === "playing" || st.status === "loading") {
          await this.pausePlayback();
        } else if (st.currentTrack) {
          await this.resumePlayback(true);
        }
        return { ok: true, status: this.ctx.getState().status };
      }
      case "pause":
        await this.pausePlayback();
        return { ok: true };
      case "resume":
        await this.resumePlayback(true);
        return { ok: true };
      case "next": {
        const track = await this.playNextTrack(true);
        return { ok: true, track };
      }
      case "previous": {
        const track = await this.playPreviousTrack(true);
        return { ok: true, track };
      }
      case "stop":
        await this.stopPlayback(false);
        return { ok: true };
      case "set_volume": {
        const volume = await this.setVolume(command.volume);
        return { ok: true, volume };
      }
      case "set_play_mode": {
        const playMode = this.setPlayMode(command.mode);
        return { ok: true, playMode };
      }
      case "cycle_play_mode": {
        const playMode = this.cyclePlayMode();
        return { ok: true, playMode };
      }
      case "play_track_id": {
        const track = await this.playTrackById(command.trackId, true);
        return { ok: Boolean(track), track };
      }
      case "play_queue_index": {
        const st = this.ctx.getState();
        const idx = command.index;
        if (idx < 0 || idx >= st.queue.length) return { ok: false };
        const track = await this.playTrackById(st.queue[idx]!.videoId, true);
        return { ok: Boolean(track), track };
      }
      case "clear_queue":
        this.ctx.setState((prev) => ({ ...prev, queue: [] }));
        this.syncAmbientContext();
        return { ok: true };
      default:
        return { ok: false };
    }
  }

  private async executeControl(params: {
    action?: string;
    volume?: number;
    play_mode?: string;
  }): Promise<Record<string, unknown>> {
    const action = String(params.action ?? "status").trim().toLowerCase();
    switch (action) {
      case "pause":
        await this.pausePlayback();
        return { ok: true, status: this.ctx.getState().status, currentTrack: this.ctx.getState().currentTrack };
      case "resume":
        await this.resumePlayback(true);
        return { ok: true, status: this.ctx.getState().status, currentTrack: this.ctx.getState().currentTrack };
      case "next": {
        const track = await this.playNextTrack(true, "user_next");
        return { ok: true, status: this.ctx.getState().status, currentTrack: track };
      }
      case "previous": {
        const track = await this.playPreviousTrack(true);
        return { ok: true, status: this.ctx.getState().status, currentTrack: track };
      }
      case "stop":
        await this.stopPlayback(false);
        return { ok: true, status: "idle" };
      case "dismiss_voice":
        this.ctx.mediaWebPlayer?.requestVoiceStandby();
        return {
          ok: true,
          dismissedVoice: true,
          status: this.ctx.getState().status,
          currentTrack: this.ctx.getState().currentTrack,
        };
      case "set_play_mode": {
        const mode = isValidPlayMode(params.play_mode) ? params.play_mode : this.cyclePlayMode();
        const playMode = isValidPlayMode(params.play_mode) ? this.setPlayMode(mode) : mode;
        return { ok: true, playMode };
      }
      case "set_volume": {
        const vol = await this.setVolume(typeof params.volume === "number" ? params.volume : DEFAULT_VOLUME);
        return { ok: true, volume: vol, ducked: this.ctx.getState().ducked };
      }
      case "status":
      default: {
        const st = this.ctx.getState();
        const failure = st.status === "error" ? this.ctx.getLastError() : undefined;
        return {
          ok: st.status !== "error",
          ...(failure ? { stage: failure.stage, code: failure.code, reason: failure.reason } : {}),
          supported: st.supported,
          status: st.status,
          playMode: st.playMode,
          currentTrack: st.currentTrack,
          playlistLength: st.playlist.length,
          queueLength: st.queue.length,
          volume: st.volume,
          ducked: st.ducked,
        };
      }
    }
  }

  private registerAiTools(): void {
    if (!this.ctx.ai) return;

    const voiceTools: PluginVoiceTool[] = [
      {
        name: "play_youtube_music",
        description:
          "Search YouTube Music and start playback or enqueue a song. A buffering receipt confirms submission only. Use control_youtube_music with status to check playback or get the final error. LOOI automatically enters standby.",
        parametersJsonSchema: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Song title, artist, or mood to search on YouTube Music (e.g. '周杰伦 晴天' or 'lofi beats').",
            },
            action: {
              type: "string",
              enum: ["play_now", "enqueue"],
              description: "Whether to play immediately (default) or add to the Up Next queue.",
            },
            volume: {
              type: "number",
              description: "Optional playback volume from 0 to 100.",
            },
          },
          required: ["query"],
        },
        execute: async (params) => {
          const query = typeof params.query === "string" ? params.query : "";
          const enqueue = params.action === "enqueue";
          const volume = typeof params.volume === "number" ? params.volume : undefined;
          return await this.playQuery(query, { enqueue, volume, requestStandby: !enqueue });
        },
      },
      {
        name: "control_youtube_music",
        description:
          "Control the in-app background YouTube Music player: pause, resume, next, previous, stop, set_volume, set_play_mode (repeat_all, repeat_one, shuffle, shuffle_repeat), status, or dismiss_voice (exit active voice listening and restore full music volume when the user says 去歇着 / 没事了 or asks you to rest or return to music).",
        parametersJsonSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: [
                "pause",
                "resume",
                "next",
                "previous",
                "stop",
                "set_volume",
                "set_play_mode",
                "status",
                "dismiss_voice",
              ],
              description: "Playback control action.",
            },
            volume: {
              type: "number",
              description: "Target volume (0-100), used when action is set_volume.",
            },
            play_mode: {
              type: "string",
              enum: ["repeat_all", "repeat_one", "shuffle", "shuffle_repeat"],
              description: "Playback loop/shuffle mode, used when action is set_play_mode.",
            },
          },
          required: ["action"],
        },
        execute: async (params) =>
          await this.executeControl({
            action: typeof params.action === "string" ? params.action : "status",
            volume: typeof params.volume === "number" ? params.volume : undefined,
            play_mode: typeof params.play_mode === "string" ? params.play_mode : undefined,
          }),
      },
    ];

    const taskTools = (): readonly AgentTool<any>[] => [
      {
        name: "play_youtube_music",
        label: "Play YouTube Music",
        description: voiceTools[0]!.description,
        parameters: voiceTools[0]!.parametersJsonSchema as any,
        execute: async (_id, params: { query: string; action?: "play_now" | "enqueue"; volume?: number }) => {
          const result = await this.playQuery(params.query, {
            enqueue: params.action === "enqueue",
            volume: params.volume,
            requestStandby: params.action !== "enqueue",
          });
          return {
            content: [{ type: "text", text: JSON.stringify(result) }],
            details: result,
          };
        },
      },
      {
        name: "control_youtube_music",
        label: "Control YouTube Music",
        description: voiceTools[1]!.description,
        parameters: voiceTools[1]!.parametersJsonSchema as any,
        execute: async (_id, params: { action: string; volume?: number }) => {
          const result = await this.executeControl(params);
          return {
            content: [{ type: "text", text: JSON.stringify(result) }],
            details: result,
          };
        },
      },
    ];

    this.ctx.ai.useContribution({ voiceTools, taskTools }, this.ctx.scope);
  }
}

export function youtubeMusicDefinition(
  options?: YouTubeMusicRuntimeOptions,
): PluginDefinition<YouTubeMusicState, YouTubeMusicCommand> {
  return {
    manifest: youtubeMusicManifest,
    initialState: initialStateFromStorage,
    create: (ctx) => new YouTubeMusicRuntime(ctx, options),
  };
}

export { YOUTUBE_MUSIC_PLUGIN_ID, youtubeMusicManifest };
export default youtubeMusicDefinition;
