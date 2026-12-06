import type { VoiceSocket } from "./types.js";

export interface VoiceSocketTarget {
  readonly url: string;
  readonly headers: Record<string, string>;
}

export interface VoiceSocketPrewarmerOptions {
  readonly connect: (
    url: string,
    options: { headers: Record<string, string> },
  ) => Promise<VoiceSocket>;
  /** Idle TTL for a naked prewarmed WebSocket before auto-closing (default 15000ms). */
  readonly ttlMs?: number;
  readonly now?: () => number;
  /** Automatically renew the naked prewarmed socket shortly before TTL expiry (default false). */
  readonly keepWarm?: boolean;
  /** Lead time before TTL expiry to trigger keep-warm renewal (default min(2000ms, ttlMs / 2)). */
  readonly renewLeadMs?: number;
  /** Initial failure backoff delay in ms for keep-warm retries (default 500ms). */
  readonly retryBaseMs?: number;
  /** Maximum failure backoff delay in ms for keep-warm retries (default 30000ms). */
  readonly maxRetryMs?: number;
}

interface ReadySocketEntry {
  readonly key: string;
  readonly socket: VoiceSocket;
  readonly expiresAt: number;
  readonly timer?: ReturnType<typeof setTimeout>;
}

interface InFlightSocketEntry {
  readonly key: string;
  claimed: boolean;
  aborted: boolean;
  readonly promise: Promise<VoiceSocket | undefined>;
}

interface KeepWarmTarget {
  readonly key: string;
  readonly url: string;
  readonly headers: Record<string, string>;
}

const DEFAULT_PREWARM_TTL_MS = 15_000;
const MIN_PREWARM_TTL_MS = 50;
const DEFAULT_RENEW_LEAD_MS = 2_000;
const DEFAULT_RETRY_BASE_MS = 500;
const DEFAULT_MAX_RETRY_MS = 30_000;

function targetKey(url: string, headers: Record<string, string>): string {
  const sorted = Object.entries(headers).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([url, sorted]);
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
}

/**
 * Zero-billing naked WebSocket prewarmer for realtime voice sessions.
 *
 * Pre-establishes DNS + TCP + TLS + WebSocket Upgrade only — never writes
 * `session.create`, `session.update`, or audio frames, so zero cloud dialogue
 * billing occurs while waiting for the user to speak. Idle sockets expire
 * automatically after a short TTL (default 15s) or auto-renew when `keepWarm` is enabled.
 */
export class VoiceSocketPrewarmer {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly keepWarm: boolean;
  private readonly renewLeadMs: number;
  private readonly retryBaseMs: number;
  private readonly maxRetryMs: number;
  private ready?: ReadySocketEntry;
  private inFlight?: InFlightSocketEntry;
  private keepWarmTarget?: KeepWarmTarget;
  private renewTimer?: ReturnType<typeof setTimeout>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private consecutiveFailures = 0;
  private disposed = false;

  constructor(private readonly options: VoiceSocketPrewarmerOptions) {
    this.ttlMs = Math.max(MIN_PREWARM_TTL_MS, options.ttlMs ?? DEFAULT_PREWARM_TTL_MS);
    this.now = options.now ?? (() => Date.now());
    this.keepWarm = options.keepWarm === true;
    this.renewLeadMs = Math.max(10, options.renewLeadMs ?? DEFAULT_RENEW_LEAD_MS);
    this.retryBaseMs = Math.max(10, options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS);
    this.maxRetryMs = Math.max(this.retryBaseMs, options.maxRetryMs ?? DEFAULT_MAX_RETRY_MS);
  }

  /** True when an unexpired naked socket is immediately ready for pickup. */
  get hasReadySocket(): boolean {
    if (!this.ready) return false;
    if (this.ready.expiresAt <= this.now()) {
      this.dropReady();
      return false;
    }
    return true;
  }

  /** True when a prewarm connect is currently in progress. */
  get isPrewarming(): boolean {
    return this.inFlight !== undefined;
  }

  /**
   * Pre-connects a single naked WebSocket for `target` without sending any frames.
   * No-op if an unexpired socket or matching in-flight connect already exists.
   */
  prewarm(target: VoiceSocketTarget): void {
    if (this.disposed) return;
    const key = targetKey(target.url, target.headers);
    if (this.keepWarm) {
      this.keepWarmTarget = { key, url: target.url, headers: { ...target.headers } };
      this.consecutiveFailures = 0;
      this.clearRetryTimer();
    }
    if (this.ready) {
      if (this.ready.key === key && this.ready.expiresAt > this.now()) {
        if (this.keepWarm && !this.renewTimer && !this.inFlight) {
          this.scheduleKeepWarmRenewal(key, this.ready.expiresAt);
        }
        return;
      }
      this.dropReady();
    }
    if (this.inFlight) {
      if (this.inFlight.key === key) {
        return;
      }
      this.abortInFlight();
    }
    this.startConnect(key, target.url, target.headers);
  }

  /**
   * Claims a matching prewarmed (or in-flight) naked socket, if available.
   * Returns `undefined` on miss, expiration, or failed prewarm so the caller
   * performs a normal fresh connection.
   */
  async take(
    url: string,
    headers: Record<string, string>,
  ): Promise<VoiceSocket | undefined> {
    this.stopKeepWarm();
    if (this.disposed) return undefined;
    const key = targetKey(url, headers);
    if (this.ready) {
      const current = this.ready;
      if (current.key === key && current.expiresAt > this.now()) {
        this.ready = undefined;
        if (current.timer) clearTimeout(current.timer);
        if (this.inFlight) this.abortInFlight();
        return current.socket;
      }
      this.dropReady();
    }
    if (this.inFlight) {
      const pending = this.inFlight;
      if (pending.key === key) {
        this.inFlight = undefined;
        pending.claimed = true;
        const socket = await pending.promise;
        if (this.disposed && socket) {
          void socket.close().catch(() => {});
          return undefined;
        }
        return socket;
      }
      this.abortInFlight();
    }
    return undefined;
  }

  /** Closes any idle ready socket and cancels any unclaimed in-flight prewarm. */
  invalidate(): void {
    this.stopKeepWarm();
    this.dropReady();
    this.abortInFlight();
  }

  /** Permanently closes the prewarmer and releases all sockets and timers. */
  close(): void {
    this.disposed = true;
    this.invalidate();
  }

  private startConnect(key: string, url: string, headers: Record<string, string>): void {
    const entry: InFlightSocketEntry = {
      key,
      claimed: false,
      aborted: false,
      promise: Promise.resolve(undefined),
    };

    let rawConnect: Promise<VoiceSocket>;
    try {
      rawConnect = this.options.connect(url, { headers: { ...headers } });
    } catch (error) {
      rawConnect = Promise.reject(error);
    }

    const connectPromise = rawConnect.then(
      (socket) => {
        if (this.inFlight === entry) {
          this.inFlight = undefined;
        }
        if (this.disposed || entry.aborted) {
          void socket.close().catch(() => {});
          return undefined;
        }
        this.consecutiveFailures = 0;
        if (entry.claimed) {
          return socket;
        }
        this.storeReady(key, socket);
        return socket;
      },
      (error) => {
        if (this.inFlight === entry) {
          this.inFlight = undefined;
        }
        if (!entry.claimed && !entry.aborted && !this.disposed) {
          console.warn("Voice naked WebSocket prewarm failed", {
            stage: "voice.prewarm",
            reason: error instanceof Error ? error.message : String(error),
          });
          this.scheduleKeepWarmRetry(key);
        }
        return undefined;
      },
    );

    (entry as { promise: Promise<VoiceSocket | undefined> }).promise = connectPromise;
    this.inFlight = entry;
  }

  private storeReady(key: string, socket: VoiceSocket): void {
    this.dropReady();
    const expiresAt = this.now() + this.ttlMs;
    const timer = setTimeout(() => {
      if (this.ready?.socket === socket) {
        this.dropReady();
      }
    }, this.ttlMs);
    unrefTimer(timer);
    this.ready = { key, socket, expiresAt, timer };
    if (this.keepWarm && this.keepWarmTarget?.key === key) {
      this.scheduleKeepWarmRenewal(key, expiresAt);
    }
  }

  private scheduleKeepWarmRenewal(key: string, expiresAt: number): void {
    this.clearRenewTimer();
    this.clearRetryTimer();
    if (!this.keepWarm || this.disposed || this.keepWarmTarget?.key !== key) return;
    const remainingMs = Math.max(0, expiresAt - this.now());
    const leadMs = Math.min(this.renewLeadMs, Math.floor(this.ttlMs / 2));
    const delayMs = Math.max(10, remainingMs - leadMs);
    const timer = setTimeout(() => {
      if (this.renewTimer === timer) this.renewTimer = undefined;
      this.renewKeepWarm(key);
    }, delayMs);
    unrefTimer(timer);
    this.renewTimer = timer;
  }

  private scheduleKeepWarmRetry(key: string): void {
    this.clearRetryTimer();
    if (!this.keepWarm || this.disposed || this.keepWarmTarget?.key !== key) return;
    this.consecutiveFailures += 1;
    const exponent = Math.min(10, this.consecutiveFailures - 1);
    const delayMs = Math.min(this.maxRetryMs, this.retryBaseMs * (2 ** exponent));
    const timer = setTimeout(() => {
      if (this.retryTimer === timer) this.retryTimer = undefined;
      this.renewKeepWarm(key);
    }, delayMs);
    unrefTimer(timer);
    this.retryTimer = timer;
  }

  private renewKeepWarm(key: string): void {
    if (!this.keepWarm || this.disposed || this.keepWarmTarget?.key !== key) return;
    if (this.inFlight?.key === key) return;
    if (this.inFlight) this.abortInFlight();
    this.startConnect(key, this.keepWarmTarget.url, this.keepWarmTarget.headers);
  }

  private stopKeepWarm(): void {
    this.keepWarmTarget = undefined;
    this.consecutiveFailures = 0;
    this.clearRenewTimer();
    this.clearRetryTimer();
  }

  private clearRenewTimer(): void {
    if (this.renewTimer) clearTimeout(this.renewTimer);
    this.renewTimer = undefined;
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private dropReady(): void {
    const current = this.ready;
    if (!current) return;
    this.ready = undefined;
    if (current.timer) clearTimeout(current.timer);
    void current.socket.close().catch(() => {});
  }

  private abortInFlight(): void {
    const pending = this.inFlight;
    if (!pending) return;
    this.inFlight = undefined;
    pending.aborted = true;
  }
}
