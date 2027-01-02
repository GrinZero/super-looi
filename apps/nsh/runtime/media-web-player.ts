import type {
  Dispose,
  EffectScope,
  MediaAudioFocus,
  MediaPlaybackPresence,
  MediaPlayerControlAction,
  MediaWebPlayerEvent,
  PluginManifest,
  PluginMediaWebPlayerCapability,
} from "./plugins/contracts.js";
import { PluginKernelError } from "./plugins/errors.js";

/** Worker adapter for the native media_web_player service. */
export interface NativeMediaWebPlayerHost {
  supported(): boolean;
  loadHtml(html: string, baseUrl: string): boolean;
  evalJs(script: string): boolean;
  stop(): boolean;
  openLogin(url: string, title?: string): boolean;
  closeLogin(): boolean;
  drainEventsJson(): string;
}

/** Testable port interface for the generic hidden WebView media player. */
export interface NativeMediaWebPlayerPort {
  supported(): boolean;
  loadHtml(html: string, baseUrl: string): Promise<void> | void;
  evalJs(script: string): Promise<void> | void;
  stop(): Promise<void> | void;
  openLogin(url: string, title?: string): Promise<void> | void;
  closeLogin(): Promise<void> | void;
  drainEvents(): readonly MediaWebPlayerEvent[];
}

function parseEventsJson(raw: string): MediaWebPlayerEvent[] {
  if (!raw || raw === "[]") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: MediaWebPlayerEvent[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const kind = obj.kind;
      if (kind !== "message" && kind !== "login_opened" && kind !== "login_closed" && kind !== "error") {
        continue;
      }
      out.push({
        kind,
        ...(obj.payload && typeof obj.payload === "object"
          ? { payload: obj.payload as Record<string, unknown> }
          : {}),
        ...(typeof obj.message === "string" ? { message: obj.message } : {}),
        ...(typeof obj.code === "string" ? { code: obj.code } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Adapts the Rust `MediaWebPlayerHost` into `NativeMediaWebPlayerPort`. */
export function createNativeMediaWebPlayerPort(
  host: NativeMediaWebPlayerHost,
): NativeMediaWebPlayerPort {
  return {
    supported: () => Boolean(host.supported()),
    loadHtml: (html, baseUrl) => {
      host.loadHtml(html, baseUrl);
    },
    evalJs: (script) => {
      host.evalJs(script);
    },
    stop: () => {
      host.stop();
    },
    openLogin: (url, title) => {
      host.openLogin(url, title);
    },
    closeLogin: () => {
      host.closeLogin();
    },
    drainEvents: () => parseEventsJson(host.drainEventsJson()),
  };
}

const EVENT_POLL_INTERVAL_MS = 100;

/**
 * Mediates the generic native hidden WebView media player, shared-cookie login sheet,
 * voice audio-focus ducking, voice standby handoff, and Now Playing stage presence.
 */
export class MediaWebPlayerBroker {
  private port: NativeMediaWebPlayerPort | null = null;
  private closed = false;
  private loginPending = false;
  private focus: MediaAudioFocus = "full";
  private presence: MediaPlaybackPresence | null = null;
  private presenceOwnerPluginId: string | null = null;
  private playerOwnerPluginId: string | null = null;
  private voiceStandbyHandler?: () => void;
  private pollTimer?: ReturnType<typeof setInterval>;

  private readonly eventListeners = new Set<(event: MediaWebPlayerEvent) => void>();
  private readonly focusListeners = new Set<(focus: MediaAudioFocus) => void>();
  private readonly presenceListeners = new Set<(presence: MediaPlaybackPresence | null) => void>();
  private readonly controlListeners = new Set<(action: MediaPlayerControlAction) => void>();

  attachNativePort(port: NativeMediaWebPlayerPort | null): void {
    if (this.closed) return;
    this.port = port;
    this.syncPolling();
  }

  supported(): boolean {
    if (this.closed || !this.port) return false;
    try {
      return Boolean(this.port.supported());
    } catch {
      return false;
    }
  }

  audioFocus(): MediaAudioFocus {
    return this.focus;
  }

  setAudioFocus(next: MediaAudioFocus): void {
    if (this.closed || this.focus === next) return;
    this.focus = next;
    for (const listener of Array.from(this.focusListeners)) {
      try {
        listener(next);
      } catch {}
    }
  }

  setVoiceStandbyHandler(handler?: () => void): void {
    this.voiceStandbyHandler = handler;
  }

  requestVoiceStandby(): void {
    if (this.closed) return;
    try {
      this.voiceStandbyHandler?.();
    } catch {}
  }

  playbackPresence(): MediaPlaybackPresence | null {
    return this.presence;
  }

  setPlaybackPresence(pluginId: string, next: MediaPlaybackPresence | null): void {
    if (this.closed) return;
    if (next === null) {
      if (this.presenceOwnerPluginId && this.presenceOwnerPluginId !== pluginId) {
        return;
      }
      this.presenceOwnerPluginId = null;
      if (this.presence === null) return;
      this.presence = null;
    } else {
      this.presenceOwnerPluginId = pluginId;
      this.presence = { ...next };
    }
    for (const listener of Array.from(this.presenceListeners)) {
      try {
        listener(this.presence);
      } catch {}
    }
  }

  onPlaybackPresenceChange(listener: (presence: MediaPlaybackPresence | null) => void): Dispose {
    this.presenceListeners.add(listener);
    return () => {
      this.presenceListeners.delete(listener);
    };
  }

  subscribeEvents(listener: (event: MediaWebPlayerEvent) => void): Dispose {
    this.eventListeners.add(listener);
    this.syncPolling();
    return () => {
      this.eventListeners.delete(listener);
      this.syncPolling();
    };
  }

  subscribeAudioFocus(listener: (focus: MediaAudioFocus) => void): Dispose {
    this.focusListeners.add(listener);
    return () => {
      this.focusListeners.delete(listener);
    };
  }

  subscribeControlActions(listener: (action: MediaPlayerControlAction) => void): Dispose {
    this.controlListeners.add(listener);
    return () => {
      this.controlListeners.delete(listener);
    };
  }

  dispatchControlAction(action: MediaPlayerControlAction): void {
    if (this.closed) return;
    for (const listener of Array.from(this.controlListeners)) {
      try {
        listener(action);
      } catch {}
    }
  }

  /** Manually drain native events (also invoked by the 100ms poll timer and tests). */
  pumpEvents(): void {
    if (this.closed || !this.port || this.eventListeners.size === 0) return;
    let events: readonly MediaWebPlayerEvent[];
    try {
      events = this.port.drainEvents();
    } catch {
      return;
    }
    if (!events.length) return;
    for (const event of events) {
      if (event.kind === "login_closed" || event.code === "ERR_MEDIA_WEB_PLAYER_NO_VIEW_CONTROLLER" ||
          event.code === "ERR_MEDIA_WEB_PLAYER_INVALID_URL") {
        this.loginPending = false;
        this.syncPolling();
      }
      for (const listener of Array.from(this.eventListeners)) {
        try {
          listener(event);
        } catch {}
      }
    }
  }

  private requirePort(stage: string, pluginId: string): NativeMediaWebPlayerPort {
    if (this.closed || !this.port || !this.supported()) {
      throw new PluginKernelError({
        stage,
        code: "ERR_MEDIA_WEB_PLAYER_UNSUPPORTED_HOST",
        pluginId,
        reason: "Native MediaWebPlayerHost is unavailable on this platform",
      });
    }
    return this.port;
  }

  async loadHtml(pluginId: string, html: string, baseUrl: string): Promise<void> {
    const port = this.requirePort("media.web_player.loadHtml", pluginId);
    if (baseUrl !== "https://com.superlooi.app/") {
      throw new PluginKernelError({
        stage: "media.web_player.loadHtml",
        code: "ERR_MEDIA_WEB_PLAYER_ORIGIN",
        pluginId,
        reason: "The player must use the app origin",
      });
    }
    this.playerOwnerPluginId = pluginId;
    this.syncPolling();
    try {
      await port.loadHtml(html, baseUrl);
    } catch (error) {
      this.playerOwnerPluginId = null;
      this.syncPolling();
      throw new PluginKernelError({
        stage: "media.web_player.loadHtml",
        code: "ERR_MEDIA_WEB_PLAYER_LOAD_FAILED",
        pluginId,
        reason: error instanceof Error ? error.message : String(error),
        cause: error,
      });
    }
  }

  async evalJs(pluginId: string, script: string): Promise<void> {
    const port = this.requirePort("media.web_player.evalJs", pluginId);
    try {
      await port.evalJs(script);
    } catch (error) {
      throw new PluginKernelError({
        stage: "media.web_player.evalJs",
        code: "ERR_MEDIA_WEB_PLAYER_EVAL_FAILED",
        pluginId,
        reason: error instanceof Error ? error.message : String(error),
        cause: error,
      });
    }
  }

  async stop(pluginId: string): Promise<void> {
    this.setPlaybackPresence(pluginId, null);
    if (this.playerOwnerPluginId && this.playerOwnerPluginId !== pluginId) {
      return;
    }
    this.playerOwnerPluginId = null;
    this.syncPolling();
    if (this.closed || !this.port) return;
    try {
      await this.port.stop();
    } catch {}
  }

  async openLogin(pluginId: string, url: string, title?: string): Promise<void> {
    const port = this.requirePort("media.web_player.openLogin", pluginId);
    try {
      await port.openLogin(url, title);
      this.loginPending = true;
      this.syncPolling();
    } catch (error) {
      throw new PluginKernelError({
        stage: "media.web_player.openLogin",
        code: "ERR_MEDIA_WEB_PLAYER_LOGIN_FAILED",
        pluginId,
        reason: error instanceof Error ? error.message : String(error),
        cause: error,
      });
    }
  }

  async closeLogin(): Promise<void> {
    if (this.closed || !this.port) return;
    try {
      await this.port.closeLogin();
    } catch {}
  }

  private syncPolling(): void {
    const shouldPoll = !this.closed && this.port && this.eventListeners.size > 0 &&
      (this.playerOwnerPluginId !== null || this.loginPending);
    if (shouldPoll && !this.pollTimer) {
      this.pollTimer = setInterval(() => this.pumpEvents(), EVENT_POLL_INTERVAL_MS);
      (this.pollTimer as ReturnType<typeof setInterval> & { unref?: () => void }).unref?.();
    } else if (!shouldPoll && this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    try {
      void this.port?.closeLogin();
      void this.port?.stop();
    } catch {}
    this.presence = null;
    this.presenceOwnerPluginId = null;
    this.eventListeners.clear();
    this.focusListeners.clear();
    this.presenceListeners.clear();
    this.controlListeners.clear();
    this.port = null;
  }
}

/** Creates a permission-gated `PluginMediaWebPlayerCapability` bound to the plugin's `EffectScope`. */
export function createMediaWebPlayerCapability(
  manifest: PluginManifest,
  pluginScope: EffectScope,
  broker: MediaWebPlayerBroker,
): PluginMediaWebPlayerCapability | undefined {
  // The player can execute scripts in a persistent WebKit data store.
  if (manifest.id !== "youtube-music" || !manifest.author.verified ||
      !manifest.permissions.includes("media.web_player")) {
    return undefined;
  }

  pluginScope.onDispose(() => {
    void broker.closeLogin();
    void broker.stop(manifest.id);
  });

  return {
    supported: () => pluginScope.active && broker.supported(),
    loadHtml: (html, baseUrl) => broker.loadHtml(manifest.id, html, baseUrl),
    evalJs: (script) => broker.evalJs(manifest.id, script),
    stop: () => broker.stop(manifest.id),
    openLogin: (url, title) => broker.openLogin(manifest.id, url, title),
    closeLogin: () => broker.closeLogin(),
    onEvent: (listener, scope) => {
      const dispose = broker.subscribeEvents(listener);
      const targetScope = scope ?? pluginScope;
      targetScope.onDispose(dispose);
      return dispose;
    },
    audioFocus: () => broker.audioFocus(),
    onAudioFocusChange: (listener, scope) => {
      const dispose = broker.subscribeAudioFocus(listener);
      const targetScope = scope ?? pluginScope;
      targetScope.onDispose(dispose);
      return dispose;
    },
    setPlaybackPresence: (presence) => {
      if (pluginScope.active) broker.setPlaybackPresence(manifest.id, presence);
    },
    onControlAction: (listener, scope) => {
      const dispose = broker.subscribeControlActions(listener);
      const targetScope = scope ?? pluginScope;
      targetScope.onDispose(dispose);
      return dispose;
    },
    requestVoiceStandby: () => {
      if (pluginScope.active) broker.requestVoiceStandby();
    },
  };
}
