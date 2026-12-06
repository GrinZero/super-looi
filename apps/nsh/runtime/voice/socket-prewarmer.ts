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

const DEFAULT_PREWARM_TTL_MS = 15_000;

function targetKey(url: string, headers: Record<string, string>): string {
  const sorted = Object.entries(headers).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([url, sorted]);
}

/**
 * Zero-billing naked WebSocket prewarmer for realtime voice sessions.
 *
 * Pre-establishes DNS + TCP + TLS + WebSocket Upgrade only — never writes
 * `session.create`, `session.update`, or audio frames, so zero cloud dialogue
 * billing occurs while waiting for the user to speak. Idle sockets expire
 * automatically after a short TTL (default 15s).
 */
export class VoiceSocketPrewarmer {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private ready?: ReadySocketEntry;
  private inFlight?: InFlightSocketEntry;
  private disposed = false;

  constructor(private readonly options: VoiceSocketPrewarmerOptions) {
    this.ttlMs = Math.max(1_000, options.ttlMs ?? DEFAULT_PREWARM_TTL_MS);
    this.now = options.now ?? (() => Date.now());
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
    if (this.ready) {
      if (this.ready.key === key && this.ready.expiresAt > this.now()) {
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

    const entry: InFlightSocketEntry = {
      key,
      claimed: false,
      aborted: false,
      promise: Promise.resolve(undefined),
    };

    let rawConnect: Promise<VoiceSocket>;
    try {
      rawConnect = this.options.connect(target.url, { headers: { ...target.headers } });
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
        }
        return undefined;
      },
    );

    (entry as { promise: Promise<VoiceSocket | undefined> }).promise = connectPromise;
    this.inFlight = entry;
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
    if (this.disposed) return undefined;
    const key = targetKey(url, headers);
    if (this.ready) {
      const current = this.ready;
      if (current.key === key && current.expiresAt > this.now()) {
        this.ready = undefined;
        if (current.timer) clearTimeout(current.timer);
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
    this.dropReady();
    this.abortInFlight();
  }

  /** Permanently closes the prewarmer and releases all sockets and timers. */
  close(): void {
    this.disposed = true;
    this.invalidate();
  }

  private storeReady(key: string, socket: VoiceSocket): void {
    this.dropReady();
    const expiresAt = this.now() + this.ttlMs;
    const timer = setTimeout(() => {
      if (this.ready?.socket === socket) {
        this.dropReady();
      }
    }, this.ttlMs);
    (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
    this.ready = { key, socket, expiresAt, timer };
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
