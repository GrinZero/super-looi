import { extractPluginFailure, PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { EffectScope } from "../../../runtime/plugins/contracts.js";
import type { PluginWebSocketConnection } from "../../../runtime/plugins/shared-types.js";
import type { FeishuConnectionState } from "../contracts.js";
import type { FeishuClient, FeishuWsClientConfig } from "./client.js";
import {
  createAckFrame,
  createPingFrame,
  decodeFrame,
  encodeFrame,
  FrameFragmentAssembler,
  getFrameHeader,
  PBBP2_METHOD_CONTROL,
  PBBP2_METHOD_DATA,
} from "./pbbp2.js";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

const DETERMINISTIC_AUTH_CODES = new Set<string | number>([
  10003,
  10014,
  1000040343,
  20001,
  99991664,
  99991672,
  401,
  403,
  "ERR_PLUGIN_SCOPE_DISPOSED",
  "ERR_PLUGIN_INVALID_URL",
]);

const RECONNECT_BACKOFF_MS = [3_000, 6_000, 12_000, 30_000] as const;
const MAX_DEDUPE_IDS = 500;

export class FeishuLongConnection {
  private readonly assembler: FrameFragmentAssembler;
  private readonly seenEventIds: string[] = [];
  private readonly seenEventSet = new Set<string>();
  private readonly now: () => number;

  private stopped = true;
  private runLoopPromise?: Promise<void>;
  private activeScope?: EffectScope;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private wakeReconnectWait?: () => void;
  private seqCounter = 1n;
  private state: FeishuConnectionState = "stopped";
  private clientConfig: FeishuWsClientConfig = {};

  constructor(
    private readonly options: {
      client: FeishuClient;
      connectWebSocket: (
        url: string,
        options?: { readonly headers?: Record<string, string> },
        scope?: EffectScope,
      ) => Promise<PluginWebSocketConnection>;
      scope: EffectScope;
      onStateChange: (state: FeishuConnectionState) => void;
      onEvent: (event: Record<string, unknown>) => Promise<void> | void;
      onError: (stage: string, code: string | number | undefined, reason: string) => void;
      now?: () => number;
    },
  ) {
    this.now = options.now ?? (() => Date.now());
    this.assembler = new FrameFragmentAssembler({ now: this.now });
    options.scope.onDispose(() => {
      this.stopped = true;
      this.clearHeartbeat();
      this.clearReconnectTimer();
      this.assembler.clear();
    });
  }

  getState(): FeishuConnectionState {
    return this.state;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.setState("connecting");
    this.runLoopPromise = this.connectLoop().finally(() => {
      this.runLoopPromise = undefined;
    });
  }

  async stop(targetState: FeishuConnectionState = "stopped"): Promise<void> {
    this.stopped = true;
    this.clearHeartbeat();
    this.clearReconnectTimer();
    this.assembler.clear();
    if (this.activeScope) {
      await this.activeScope.dispose().catch(() => {});
      this.activeScope = undefined;
    }
    this.setState(targetState);
    if (this.runLoopPromise) {
      await this.runLoopPromise.catch(() => {});
    }
  }

  notifyForegroundActive(active: boolean): void {
    if (!active || this.stopped) return;
    if (this.state === "reconnecting" && this.wakeReconnectWait) {
      this.wakeReconnectWait();
    }
  }

  private setState(next: FeishuConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    this.options.onStateChange(next);
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    const wake = this.wakeReconnectWait;
    this.wakeReconnectWait = undefined;
    wake?.();
  }

  private recordSeenEvent(id: string): boolean {
    if (!id) return false;
    if (this.seenEventSet.has(id)) {
      return true;
    }
    this.seenEventSet.add(id);
    this.seenEventIds.push(id);
    if (this.seenEventIds.length > MAX_DEDUPE_IDS) {
      const evicted = this.seenEventIds.shift();
      if (evicted !== undefined) {
        this.seenEventSet.delete(evicted);
      }
    }
    return false;
  }

  private isDeterministicError(code: string | number | undefined): boolean {
    if (code === undefined) return false;
    if (DETERMINISTIC_AUTH_CODES.has(code)) return true;
    if (typeof code === "string" && /^\d+$/.test(code)) {
      return DETERMINISTIC_AUTH_CODES.has(Number(code));
    }
    return false;
  }

  private computeReconnectDelayMs(attempt: number): number {
    const baseMs = RECONNECT_BACKOFF_MS[Math.min(attempt, RECONNECT_BACKOFF_MS.length - 1)]!;
    const minFromServer =
      typeof this.clientConfig.ReconnectInterval === "number" && this.clientConfig.ReconnectInterval > 0
        ? Math.min(60_000, this.clientConfig.ReconnectInterval * 1000)
        : 0;
    const effectiveBase = attempt === 0 ? Math.max(baseMs, minFromServer) : baseMs;
    const maxJitter =
      typeof this.clientConfig.ReconnectNonce === "number" && this.clientConfig.ReconnectNonce > 0
        ? Math.min(effectiveBase * 0.25, this.clientConfig.ReconnectNonce * 1000)
        : effectiveBase * 0.2;
    return Math.round(effectiveBase + Math.random() * maxJitter);
  }

  private async waitReconnectDelay(delayMs: number): Promise<void> {
    if (this.stopped || !this.options.scope.active) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        this.clearReconnectTimer();
        resolve();
      };
      this.wakeReconnectWait = done;
      this.reconnectTimer = setTimeout(done, delayMs);
    });
  }

  private startHeartbeat(conn: PluginWebSocketConnection, serviceId: number, connScope: EffectScope): void {
    this.clearHeartbeat();
    const rawIntervalSec = this.clientConfig.PingInterval ?? 120;
    const clampedSec = Math.max(5, Math.min(300, rawIntervalSec));
    this.heartbeatTimer = setInterval(() => {
      if (this.stopped || !this.activeScope?.active) return;
      const seqId = this.seqCounter++;
      const frame = createPingFrame(serviceId, seqId);
      void Promise.resolve(conn.write(encodeFrame(frame))).catch((error) => {
        const failure = extractPluginFailure(error, "feishu.ws.heartbeat", "ERR_FEISHU_WS_PING_FAILED");
        this.options.onError(failure.stage, failure.code, failure.reason);
        if (connScope.active) {
          void connScope.dispose().catch(() => {});
        }
      });
    }, clampedSec * 1000);
  }

  private async connectLoop(): Promise<void> {
    let attempt = 0;

    while (!this.stopped && this.options.scope.active) {
      let connScope: EffectScope | undefined;
      try {
        this.setState(attempt === 0 ? "connecting" : "reconnecting");
        const endpoint = await this.options.client.fetchWsEndpoint();
        if (this.stopped || !this.options.scope.active) return;

        this.clientConfig = endpoint.clientConfig;
        connScope = this.options.scope.fork("feishu-ws-attempt");
        this.activeScope = connScope;

        const conn = await this.options.connectWebSocket(endpoint.url, undefined, connScope);
        if (this.stopped || !this.options.scope.active) {
          await connScope.dispose().catch(() => {});
          return;
        }

        attempt = 0;
        this.setState("connected");
        this.startHeartbeat(conn, endpoint.serviceId, connScope);

        while (!this.stopped && this.options.scope.active && connScope.active) {
          const incoming = await conn.read();
          if (incoming === null) {
            throw new PluginKernelError({
              stage: "feishu.ws.read",
              code: conn.closeCode ?? "ERR_FEISHU_WS_CLOSED",
              pluginId: "feishu",
              reason: conn.closeReason || "Feishu WebSocket connection closed by remote",
            });
          }

          const rawBytes =
            typeof incoming === "string" ? TEXT_ENCODER.encode(incoming) : incoming;
          const frame = decodeFrame(rawBytes);

          if (frame.method === PBBP2_METHOD_CONTROL) {
            const typeHeader = getFrameHeader(frame, "type");
            if (typeHeader === "pong" && frame.payload && frame.payload.byteLength > 0) {
              try {
                const cfg = JSON.parse(TEXT_DECODER.decode(frame.payload)) as FeishuWsClientConfig;
                const prevInterval = this.clientConfig.PingInterval;
                this.clientConfig = { ...this.clientConfig, ...cfg };
                if (cfg.PingInterval && cfg.PingInterval !== prevInterval) {
                  this.startHeartbeat(conn, endpoint.serviceId, connScope);
                }
              } catch {
                // Ignore non-JSON pong payload.
              }
            }
            continue;
          }

          if (frame.method !== PBBP2_METHOD_DATA) {
            continue;
          }

          const merged = this.assembler.push(frame);
          if (!merged) {
            continue;
          }

          const startedAt = this.now();
          let decodedPayload: Record<string, unknown> | undefined;
          try {
            const parsed = JSON.parse(TEXT_DECODER.decode(merged)) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              decodedPayload = parsed as Record<string, unknown>;
            }
          } catch (error) {
            const failure = extractPluginFailure(
              error,
              "feishu.ws.payload",
              "ERR_FEISHU_EVENT_INVALID_JSON",
            );
            this.options.onError(failure.stage, failure.code, failure.reason);
          }

          // Acknowledge immediately within Feishu's 3-second deadline before dispatching async work.
          const bizRtMs = Math.max(0, this.now() - startedAt);
          await conn.write(encodeFrame(createAckFrame(frame, bizRtMs, 200)));

          if (!decodedPayload) {
            continue;
          }

          const header = decodedPayload.header as { event_id?: unknown } | undefined;
          const event = decodedPayload.event as { message?: { message_id?: unknown } } | undefined;
          const dedupeKey =
            (typeof header?.event_id === "string" && header.event_id) ||
            (typeof event?.message?.message_id === "string" && event.message.message_id) ||
            getFrameHeader(frame, "message_id") ||
            "";

          if (dedupeKey && this.recordSeenEvent(dedupeKey)) {
            continue;
          }

          if (this.stopped || !this.options.scope.active || !connScope.active) {
            continue;
          }

          void Promise.resolve(this.options.onEvent(decodedPayload)).catch((error) => {
            const failure = extractPluginFailure(
              error,
              "feishu.event.dispatch",
              "ERR_FEISHU_EVENT_DISPATCH",
            );
            this.options.onError(failure.stage, failure.code, failure.reason);
          });
        }
      } catch (error) {
        if (this.stopped || !this.options.scope.active) {
          return;
        }
        const failure = extractPluginFailure(error, "feishu.ws.connect", "ERR_FEISHU_WS_FAILED");
        this.options.onError(failure.stage, failure.code, failure.reason);
        if (this.isDeterministicError(failure.code)) {
          this.stopped = true;
          this.setState("error");
          return;
        }
        this.setState("reconnecting");
        const delayMs = this.computeReconnectDelayMs(attempt++);
        await this.waitReconnectDelay(delayMs);
      } finally {
        this.clearHeartbeat();
        if (connScope) {
          if (this.activeScope === connScope) {
            this.activeScope = undefined;
          }
          await connScope.dispose().catch(() => {});
        }
      }
    }

    if (this.stopped && this.state !== "error") {
      this.setState("stopped");
    }
  }
}
