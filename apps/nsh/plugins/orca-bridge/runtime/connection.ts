import { randomUUID } from "node:crypto";
import {
  BridgeProtocolError,
  HEARTBEAT_INTERVAL_MS,
  ReplayWindow,
  decodePairingCode,
  extractBridgeError,
  importAesGcmKey,
  openFrame,
  sealFrame,
  validateBridgeEnvelope,
  validateWireFrame,
  type BridgeEnvelope,
  type BridgeEventName,
} from "@super-looi/orca-bridge-protocol";
import type {
  EffectScope,
  PluginNetworkCapability,
  PluginSecretCapability,
  PluginWebSocketConnection,
} from "../../../runtime/plugins/contracts.js";
import type { OrcaBridgeConnectionState } from "../contracts.js";
import {
  parseTargetAddress,
  performAuthHandshake,
  performPairHandshake,
  type PairedMacTarget,
} from "./handshake.js";

export type { PairedMacTarget };

const SECRET_DEVICE_KEY = "device_key";
const RECONNECT_BACKOFF_MS = [2_000, 4_000, 8_000, 15_000, 30_000] as const;

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class OrcaBridgeConnection {
  private connScope?: EffectScope;
  private ws?: PluginWebSocketConnection;
  private sessionKey?: CryptoKey;
  private target?: PairedMacTarget;
  private state: OrcaBridgeConnectionState = "unpaired";
  private stopped = true;
  private foregroundActive = true;
  private inboundReplay = new ReplayWindow();
  private outboundSeq = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private reconnectResolve?: () => void;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private lastPongAt = 0;
  private readonly pendingPings = new Map<string, number>();
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private loopGen = 0;
  private activeSessionId = `orca_conn_${randomUUID()}`;

  constructor(
    private readonly options: {
      readonly scope: EffectScope;
      readonly mobileDeviceId: string;
      readonly mobileDeviceName: string;
      readonly platform: string;
      readonly network?: PluginNetworkCapability;
      readonly secrets?: PluginSecretCapability;
      readonly loadTarget: () => PairedMacTarget | undefined;
      readonly saveTarget: (target: PairedMacTarget | undefined) => void;
      readonly onStateChange: (
        state: OrcaBridgeConnectionState,
        meta?: {
          readonly pairedTargetRejected?: boolean;
          readonly rttMs?: number | null;
          readonly disconnectReason?: "offline_backgrounded" | "user_disconnect" | "unpaired" | "shutdown" | "protocol_error";
          readonly error?: { readonly stage: string; readonly code: string; readonly reason: string };
        },
      ) => void;
      readonly onMacEvent: (event: BridgeEventName, payload: Record<string, unknown>) => void;
      readonly onInboundRequest: (
        method: string,
        params: Record<string, unknown>,
        sessionId: string,
      ) => Promise<unknown>;
    },
  ) {
    this.target = options.loadTarget();
    options.scope.onDispose(() => {
      void this.disconnectInternal("shutdown", false);
    });
  }

  getConnectionState(): OrcaBridgeConnectionState {
    return this.state;
  }

  getSessionId(): string {
    return this.activeSessionId;
  }

  isPaired(): boolean {
    return Boolean(this.target && this.options.secrets?.get(SECRET_DEVICE_KEY));
  }

  async restoreIfPaired(): Promise<void> {
    const savedKey = this.options.secrets?.get(SECRET_DEVICE_KEY);
    if (!this.target || !savedKey) {
      this.setState("unpaired");
      return;
    }
    this.sessionKey = await importAesGcmKey(savedKey);
    this.startLoop();
  }

  async pairWithCode(code: string): Promise<PairedMacTarget> {
    const pairing = decodePairingCode(code);
    if (!this.options.network || !this.options.secrets) {
      throw new BridgeProtocolError({
        stage: "orca_bridge.pair",
        code: "ERR_CAPABILITY_UNAVAILABLE",
        reason: "Plugin requires network.websocket and storage.secrets capabilities",
      });
    }
    await this.disconnectInternal("user_disconnect", false);
    this.setState("connecting");

    const initialKey = await importAesGcmKey(pairing.initialKeyB64);
    const pairScope = this.options.scope.fork("pair");
    let ws: PluginWebSocketConnection | undefined;
    try {
      ws = await this.options.network.connectWebSocket(`ws://${pairing.host}:${pairing.port}`, undefined, pairScope);
      const { target, deviceKeyB64 } = await performPairHandshake({
        ws,
        pairing,
        initialKey,
        mobileDeviceId: this.options.mobileDeviceId,
        mobileDeviceName: this.options.mobileDeviceName,
        platform: this.options.platform,
      });
      this.options.secrets.set(SECRET_DEVICE_KEY, deviceKeyB64);
      this.options.saveTarget(target);
      this.target = target;
      this.sessionKey = await importAesGcmKey(deviceKeyB64);
      this.startLoopWithInitialSocket(ws, pairScope);
      return target;
    } catch (error) {
      await ws?.close(1008, "pair_failed").catch(() => {});
      await pairScope.dispose().catch(() => {});
      const err = extractBridgeError(error, "orca_bridge.pair", "ERR_PAIRING_FAILED");
      this.setState("error", { error: err });
      throw new BridgeProtocolError(err);
    }
  }

  async updateTarget(rawHost: string, explicitPort?: number): Promise<PairedMacTarget> {
    if (!this.target || !this.options.secrets?.get(SECRET_DEVICE_KEY)) {
      throw new BridgeProtocolError({
        stage: "orca_bridge.target",
        code: "ERR_NOT_PAIRED",
        reason: "Pair with Mac Orca first",
      });
    }
    const { host, port } = parseTargetAddress(rawHost, explicitPort, this.target.port);
    const nextTarget: PairedMacTarget = { ...this.target, host, port };
    this.options.saveTarget(nextTarget);
    this.target = nextTarget;
    await this.reconnect();
    return nextTarget;
  }

  async reconnect(): Promise<void> {
    if (!this.target || !this.options.secrets?.get(SECRET_DEVICE_KEY)) {
      throw new BridgeProtocolError({
        stage: "orca_bridge.reconnect",
        code: "ERR_NOT_PAIRED",
        reason: "Pair with Mac Orca first",
      });
    }
    this.sessionKey = await importAesGcmKey(this.options.secrets.get(SECRET_DEVICE_KEY)!);
    await this.disconnectInternal("user_disconnect", false);
    this.startLoop();
  }

  async disconnect(): Promise<void> {
    await this.disconnectInternal("user_disconnect", true);
    this.setState(this.isPaired() ? "disconnected" : "unpaired", { disconnectReason: "user_disconnect" });
  }

  async unpair(): Promise<void> {
    await this.disconnectInternal("unpaired", true);
    this.target = undefined;
    this.sessionKey = undefined;
    this.options.secrets?.delete(SECRET_DEVICE_KEY);
    this.options.saveTarget(undefined);
    this.setState("unpaired", { disconnectReason: "unpaired" });
  }

  async onForegroundChange(active: boolean): Promise<void> {
    this.foregroundActive = active;
    if (!active) {
      if (this.ws || !this.stopped) {
        await this.disconnectInternal("offline_backgrounded", true);
        if (!this.foregroundActive && this.isPaired()) {
          this.setState("backgrounded", { disconnectReason: "offline_backgrounded", rttMs: null });
        }
      }
      return;
    }
    if (this.isPaired() && (this.state === "backgrounded" || this.state === "reconnecting")) {
      await this.reconnect();
    }
  }

  async requestMac(method: string, params: Record<string, unknown> = {}, timeoutMs = 25_000): Promise<unknown> {
    if (this.state !== "connected" || !this.ws || !this.sessionKey) {
      throw new BridgeProtocolError({
        stage: `orca_bridge.request(${method})`,
        code: this.state === "backgrounded" ? "ERR_OFFLINE_BACKGROUNDED" : "ERR_MAC_OFFLINE",
        reason:
          this.state === "backgrounded"
            ? "Connection paused while app is backgrounded"
            : "Not connected to Mac Orca plugin",
        retryable: true,
      });
    }
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(
          new BridgeProtocolError({
            stage: `orca_bridge.request(${method})`,
            code: "ERR_MAC_REQUEST_TIMEOUT",
            reason: `Mac Orca did not respond to ${method} within ${timeoutMs}ms`,
            retryable: true,
          }),
        );
      }, timeoutMs);
      this.pendingRpcs.set(id, { resolve, reject, timer });
      void this.sendSessionEnvelope({
        kind: "request",
        id,
        method: method as never,
        params,
        sentAt: Date.now(),
      }).catch((error) => {
        const p = this.pendingRpcs.get(id);
        if (p) {
          clearTimeout(p.timer);
          this.pendingRpcs.delete(id);
          p.reject(new BridgeProtocolError(extractBridgeError(error, `orca_bridge.send(${method})`, "ERR_SEND_FAILED")));
        }
      });
    });
  }

  async pushEvent(event: BridgeEventName, payload: Record<string, unknown>): Promise<void> {
    if (this.state !== "connected" || !this.ws || !this.sessionKey) return;
    await this.sendSessionEnvelope({ kind: "event", event, payload, sentAt: Date.now() }).catch(() => {});
  }

  private startLoop(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const gen = ++this.loopGen;
    this.setState("connecting");
    void this.connectLoop(gen);
  }

  private startLoopWithInitialSocket(ws: PluginWebSocketConnection, scope: EffectScope): void {
    this.stopped = false;
    const gen = ++this.loopGen;
    void this.connectLoop(gen, { ws, scope });
  }

  private sleepReconnect(delayMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      this.reconnectResolve = resolve;
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined;
        this.reconnectResolve = undefined;
        resolve();
      }, delayMs);
    });
  }

  private cancelReconnectSleep(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.reconnectResolve) {
      const resolve = this.reconnectResolve;
      this.reconnectResolve = undefined;
      resolve();
    }
  }

  private isLoopActive(gen: number): boolean {
    return gen === this.loopGen && !this.stopped && this.foregroundActive && this.options.scope.active;
  }

  private async connectLoop(gen: number, initial?: { ws: PluginWebSocketConnection; scope: EffectScope }): Promise<void> {
    let attempt = 0;
    let pendingInitial = initial;
    if (pendingInitial && !this.isLoopActive(gen)) {
      await pendingInitial.ws.close(1000, "loop_inactive").catch(() => {});
      await pendingInitial.scope.dispose().catch(() => {});
      return;
    }
    while (this.isLoopActive(gen)) {
      if (!this.target || !this.sessionKey || !this.options.network) return;
      const activeInitial = pendingInitial;
      pendingInitial = undefined;
      const scope = activeInitial ? activeInitial.scope : this.options.scope.fork("ws");
      this.connScope = scope;
      try {
        const ws = activeInitial
          ? activeInitial.ws
          : await this.options.network.connectWebSocket(`ws://${this.target.host}:${this.target.port}`, undefined, scope);
        if (!this.isLoopActive(gen)) {
          await ws.close(1000, "loop_superseded").catch(() => {});
          await scope.dispose().catch(() => {});
          return;
        }
        if (!activeInitial) {
          await performAuthHandshake({
            ws,
            sessionKey: this.sessionKey,
            mobileDeviceId: this.options.mobileDeviceId,
            mobileDeviceName: this.options.mobileDeviceName,
          });
        }
        if (!this.isLoopActive(gen)) {
          await ws.close(1000, "loop_superseded").catch(() => {});
          await scope.dispose().catch(() => {});
          return;
        }
        attempt = 0;
        await this.runActiveSocket(ws, scope);
        if (!this.isLoopActive(gen)) return;
        const delayMs = RECONNECT_BACKOFF_MS[Math.min(attempt, RECONNECT_BACKOFF_MS.length - 1)]!;
        attempt++;
        this.setState("reconnecting", { rttMs: null });
        await this.sleepReconnect(delayMs);
      } catch (error) {
        if (this.connScope === scope) this.connScope = undefined;
        await scope.dispose().catch(() => {});
        if (!this.isLoopActive(gen)) return;
        const err = extractBridgeError(error, "orca_bridge.connect", "ERR_WS_CONNECT_FAILED");
        if (err.code === "ERR_DEVICE_NOT_PAIRED" || err.code === "ERR_UNKNOWN_DEVICE" || err.code === "ERR_DECRYPT_FAILED") {
          this.setState("error", { error: err, pairedTargetRejected: true, rttMs: null });
          this.stopped = true;
          return;
        }
        const delayMs = RECONNECT_BACKOFF_MS[Math.min(attempt, RECONNECT_BACKOFF_MS.length - 1)]!;
        attempt++;
        this.setState("reconnecting", { error: err, rttMs: null });
        await this.sleepReconnect(delayMs);
      }
    }
  }

  private async runActiveSocket(ws: PluginWebSocketConnection, scope: EffectScope): Promise<void> {
    this.connScope = scope;
    this.ws = ws;
    this.inboundReplay = new ReplayWindow();
    this.outboundSeq = 0;
    this.activeSessionId = `orca_conn_${randomUUID()}`;
    this.lastPongAt = Date.now();
    this.pendingPings.clear();
    this.setState("connected");
    this.startHeartbeat();

    try {
      while (!this.stopped && this.ws === ws) {
        const msg = await ws.read();
        if (msg === null) break;
        const text = typeof msg === "string" ? msg : new TextDecoder().decode(msg);
        const wire = validateWireFrame(JSON.parse(text));
        if (wire.phase !== "session") {
          throw new BridgeProtocolError({
            stage: "orca_bridge.session",
            code: "ERR_UNEXPECTED_PHASE",
            reason: `Expected session frame, got ${wire.phase}`,
          });
        }
        this.inboundReplay.accept(wire.seq);
        const plain = await openFrame(this.sessionKey!, wire, "d2m", "session", this.options.mobileDeviceId);
        await this.handleEnvelope(validateBridgeEnvelope(JSON.parse(plain)));
      }
    } finally {
      this.clearHeartbeat();
      if (this.ws === ws) this.ws = undefined;
      if (this.connScope === scope) this.connScope = undefined;
      this.rejectAllPending("Connection closed");
      await scope.dispose().catch(() => {});
    }
  }

  private async handleEnvelope(env: BridgeEnvelope): Promise<void> {
    if (env.kind === "heartbeat") {
      if (env.role === "ping") {
        await this.sendSessionEnvelope({ kind: "heartbeat", role: "pong", id: env.id, sentAt: Date.now() });
      } else {
        this.lastPongAt = Date.now();
        const started = this.pendingPings.get(env.id);
        this.pendingPings.delete(env.id);
        if (started !== undefined) {
          this.setState("connected", { rttMs: Math.max(0, Date.now() - started) });
        }
      }
      return;
    }
    if (env.kind === "disconnect") {
      this.stopped = true;
      this.setState(env.reason === "unpaired" ? "unpaired" : "disconnected", {
        disconnectReason: env.reason,
        rttMs: null,
      });
      await this.ws?.close(1000, env.reason).catch(() => {});
      return;
    }
    if (env.kind === "response") {
      const pending = this.pendingRpcs.get(env.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingRpcs.delete(env.id);
      if (env.ok) pending.resolve(env.result);
      else pending.reject(new BridgeProtocolError(env.error ?? { stage: "mac.response", code: "ERR_MAC_FAILED", reason: "Mac request failed" }));
      return;
    }
    if (env.kind === "event") {
      this.options.onMacEvent(env.event, env.payload);
      return;
    }
    if (env.kind === "request") {
      const requestSessionId = this.activeSessionId;
      const requestWs = this.ws;
      try {
        const result = await this.options.onInboundRequest(env.method, env.params ?? {}, requestSessionId);
        if (this.activeSessionId !== requestSessionId || this.ws !== requestWs) return;
        await this.sendSessionEnvelope({ kind: "response", id: env.id, ok: true, result, sentAt: Date.now() });
      } catch (error) {
        if (this.activeSessionId !== requestSessionId || this.ws !== requestWs) return;
        await this.sendSessionEnvelope({
          kind: "response",
          id: env.id,
          ok: false,
          error: extractBridgeError(error, `mobile.exec(${env.method})`, "ERR_MOBILE_EXEC_FAILED"),
          sentAt: Date.now(),
        });
      }
    }
  }

  private async sendSessionEnvelope(env: BridgeEnvelope): Promise<void> {
    if (!this.ws || !this.sessionKey) {
      throw new BridgeProtocolError({ stage: "orca_bridge.send", code: "ERR_NOT_CONNECTED", reason: "No active session" });
    }
    const frame = await sealFrame(
      this.sessionKey,
      { phase: "session", dir: "m2d", seq: ++this.outboundSeq, contextId: this.options.mobileDeviceId },
      JSON.stringify(env),
    );
    await this.ws.write(JSON.stringify(frame));
  }

  private startHeartbeat(): void {
    this.clearHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.state !== "connected" || !this.ws) return;
      if (Date.now() - this.lastPongAt > HEARTBEAT_INTERVAL_MS * 2.5) {
        void this.ws.close(1001, "heartbeat_timeout").catch(() => {});
        return;
      }
      const id = randomUUID();
      this.pendingPings.set(id, Date.now());
      void this.sendSessionEnvelope({ kind: "heartbeat", role: "ping", id, sentAt: Date.now() }).catch(() => {});
    }, HEARTBEAT_INTERVAL_MS);
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    this.pendingPings.clear();
  }

  private async disconnectInternal(
    reason: "offline_backgrounded" | "user_disconnect" | "unpaired" | "shutdown",
    sendNotice: boolean,
  ): Promise<void> {
    this.loopGen++;
    this.stopped = true;
    this.clearHeartbeat();
    this.cancelReconnectSleep();
    if (sendNotice && this.ws && this.sessionKey) {
      await this.sendSessionEnvelope({ kind: "disconnect", reason, sentAt: Date.now() }).catch(() => {});
    }
    await this.ws?.close(1000, reason).catch(() => {});
    this.ws = undefined;
    if (this.connScope) {
      await this.connScope.dispose().catch(() => {});
      this.connScope = undefined;
    }
    this.rejectAllPending(reason);
  }

  private rejectAllPending(reason: string): void {
    for (const p of this.pendingRpcs.values()) {
      clearTimeout(p.timer);
      p.reject(
        new BridgeProtocolError({
          stage: "orca_bridge.disconnect",
          code: reason === "offline_backgrounded" ? "ERR_OFFLINE_BACKGROUNDED" : "ERR_DISCONNECTED",
          reason: `Connection ended (${reason})`,
          retryable: true,
        }),
      );
    }
    this.pendingRpcs.clear();
  }

  private setState(
    next: OrcaBridgeConnectionState,
    meta?: {
      readonly pairedTargetRejected?: boolean;
      readonly rttMs?: number | null;
      readonly disconnectReason?: "offline_backgrounded" | "user_disconnect" | "unpaired" | "shutdown" | "protocol_error";
      readonly error?: { readonly stage: string; readonly code: string; readonly reason: string };
    },
  ): void {
    this.state = next;
    this.options.onStateChange(next, meta);
  }
}
