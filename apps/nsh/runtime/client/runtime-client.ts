/**
 * Ultra-thin RPC & coalesced-event client running inside UI VM #1.
 * Connects to the process-global singleton Runtime VM #2 via `LooiRuntimeHost`
 * without loading SQLite, `pi-agent-core`, or any backend orchestration on the UI thread.
 */

import type {
  RuntimeDeltaEvent,
  RuntimeHealthSnapshot,
  RuntimeHydrationPayload,
  RuntimeUiRequest,
} from "../rpc/protocol.js";

export interface NativeRuntimeHostPort {
  start(bootOptionsJson?: string): Promise<void>;
  startWithSource?(source: string, bootOptionsJson?: string): Promise<void>;
  call(method: string, paramsJson: string): Promise<string>;
  onEvents(listener: (batchJson: string) => void): () => void;
  onUiRequest(listener: (reqJson: string) => void): () => void;
  replyUiRequest(requestId: string, resultJson: string): void;
  health(): string;
  restart(): Promise<void>;
  shutdown(): void;
}

export interface RuntimeClientUiHandlers {
  openUrl?: (url: string) => void | Promise<void>;
  onDelta?: (event: RuntimeDeltaEvent) => void;
  onRehydrated?: (snapshot: RuntimeHydrationPayload) => void;
  onCrashed?: (reason: string, restarts: number) => void;
}

const MAX_RPC_CAUSE_DEPTH = 4;

function hydrateErrorObject(parsed: Record<string, unknown>, depth: number): Error {
  const message =
    typeof parsed.message === "string"
      ? parsed.message
      : typeof parsed.reason === "string"
        ? parsed.reason
        : JSON.stringify(parsed);
  const err = new Error(message);
  if (typeof parsed.name === "string") err.name = parsed.name;
  if (parsed.stage !== undefined) (err as any).stage = parsed.stage;
  if (parsed.code !== undefined) (err as any).code = parsed.code;
  if (parsed.reason !== undefined) (err as any).reason = parsed.reason;
  if (typeof parsed.line === "number" && Number.isFinite(parsed.line)) (err as any).line = parsed.line;
  if (typeof parsed.column === "number" && Number.isFinite(parsed.column)) (err as any).column = parsed.column;
  if (typeof parsed.siteId === "number" && Number.isFinite(parsed.siteId)) (err as any).siteId = parsed.siteId;
  if (parsed.cause && typeof parsed.cause === "object" && depth < MAX_RPC_CAUSE_DEPTH) {
    (err as any).cause = hydrateErrorObject(parsed.cause as Record<string, unknown>, depth + 1);
  }
  return err;
}

function deserializeRpcError(raw: string): Error {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object") {
      return hydrateErrorObject(parsed as Record<string, unknown>, 0);
    }
    return new Error(raw);
  } catch {
    return new Error(raw);
  }
}

export class RuntimeClient {
  private stopEvents?: () => void;
  private stopUiRequests?: () => void;
  private disposed = false;
  private recovering = false;

  constructor(
    private readonly host: NativeRuntimeHostPort,
    private readonly handlers: RuntimeClientUiHandlers = {},
  ) {}

  async connect(bootOptions?: Record<string, unknown>): Promise<RuntimeHydrationPayload> {
    this.attachListeners();
    await this.host.start(bootOptions ? JSON.stringify(bootOptions) : undefined);
    return await this.hydrate();
  }

  async hydrate(): Promise<RuntimeHydrationPayload> {
    const payload = await this.call<RuntimeHydrationPayload>("runtime.hydrate", {});
    this.handlers.onRehydrated?.(payload);
    return payload;
  }

  async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    try {
      const raw = await this.host.call(method, JSON.stringify(params));
      return JSON.parse(raw) as T;
    } catch (error) {
      throw deserializeRpcError(error instanceof Error ? error.message : String(error));
    }
  }

  health(): RuntimeHealthSnapshot {
    try {
      return JSON.parse(this.host.health()) as RuntimeHealthSnapshot;
    } catch {
      return {
        status: "stopped",
        alive: false,
        restarts: 0,
        subscribers: 0,
      };
    }
  }

  async restartAndRehydrate(): Promise<RuntimeHydrationPayload> {
    await this.host.restart();
    return await this.hydrate();
  }

  /**
   * Detaches UI subscriptions on surface teardown without stopping the process-global
   * Runtime VM #2 so background Layer 3 tasks and schedules continue uninterrupted.
   */
  detach(): void {
    this.disposed = true;
    this.stopEvents?.();
    this.stopEvents = undefined;
    this.stopUiRequests?.();
    this.stopUiRequests = undefined;
  }

  /** Explicitly terminates Runtime VM #2 (used only by tests or explicit app exit). */
  shutdown(): void {
    this.detach();
    this.host.shutdown();
  }

  private attachListeners(): void {
    this.stopEvents?.();
    this.stopUiRequests?.();

    this.stopEvents = this.host.onEvents((batchJson) => {
      if (this.disposed) return;
      let events: RuntimeDeltaEvent[];
      try {
        events = JSON.parse(batchJson) as RuntimeDeltaEvent[];
      } catch {
        return;
      }
      for (const ev of events) {
        if (ev.type === "runtime.events_lagged") {
          void this.hydrate().catch(() => {});
          continue;
        }
        if (ev.type === "runtime.crashed") {
          this.handlers.onCrashed?.(ev.reason, ev.restarts);
          void this.autoRecover();
          continue;
        }
        if (ev.type === "ui.open_url") {
          void this.handlers.openUrl?.(ev.url);
          continue;
        }
        this.handlers.onDelta?.(ev);
      }
    });

    this.stopUiRequests = this.host.onUiRequest((reqJson) => {
      if (this.disposed) return;
      void this.handleUiRequest(reqJson);
    });
  }

  private async autoRecover(): Promise<void> {
    if (this.disposed || this.recovering) return;
    const h = this.health();
    if (h.restarts >= 3) return;
    this.recovering = true;
    try {
      await this.restartAndRehydrate();
    } catch {
      // Surfacing via onCrashed / health() without silent infinite loop.
    } finally {
      this.recovering = false;
    }
  }

  private async handleUiRequest(reqJson: string): Promise<void> {
    let req: RuntimeUiRequest;
    try {
      req = JSON.parse(reqJson) as RuntimeUiRequest;
    } catch {
      return;
    }
    try {
      if (req.method === "ui.openUrl") {
        await this.handlers.openUrl?.(String(req.payload.url ?? ""));
        this.host.replyUiRequest(req.id, JSON.stringify({ value: true }));
        return;
      }
      this.host.replyUiRequest(
        req.id,
        JSON.stringify({ error: `Unsupported UI request: ${req.method}` }),
      );
    } catch (error) {
      this.host.replyUiRequest(
        req.id,
        JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }
}

export async function connectRuntimeClient(
  host: NativeRuntimeHostPort,
  handlers: RuntimeClientUiHandlers = {},
  bootOptions?: Record<string, unknown>,
): Promise<{ client: RuntimeClient; initial: RuntimeHydrationPayload }> {
  const client = new RuntimeClient(host, handlers);
  const initial = await client.connect(bootOptions);
  return { client, initial };
}
