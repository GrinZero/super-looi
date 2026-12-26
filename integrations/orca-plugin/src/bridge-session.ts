import { randomUUID } from "node:crypto";
import type { PluginEvents } from "orca/host";
import type { OrcaWorkerApi } from "orca/worker";
import {
  SECRET_DEVICE_KEY,
  STORAGE_ADVERTISED_HOST,
  STORAGE_MAC_ID,
  STORAGE_PAIRED_META,
  buildStatusBarPayload,
  createPairingSession,
  normalizeAdvertisedHostOverride,
  processHandshakeFrame,
  resolveAdvertisedHostState,
  safeNormalizeAdvertisedHost,
  type PendingPairingState,
} from "./bridge-auth.js";
import { BridgeHeartbeatController } from "./bridge-heartbeat.js";
import {
  BridgeProtocolError,
  ReplayWindow,
  extractBridgeError,
  importAesGcmKey,
  openFrame,
  sealFrame,
  validateBridgeEnvelope,
  validateWireFrame,
  type AuthErrorFrame,
  type BridgeEnvelope,
  type BridgeError,
  type BridgeEventName,
  type EncryptedWireFrame,
} from "./generated/protocol.js";
import type { MacControlExecutor } from "./mac-executor.js";
import { TaskNotifications } from "./task-notifications.js";
import type { BridgeConnectionStatus, BridgePanelSnapshot, PairedDeviceMeta } from "./panel-contract.js";
import {
  startLocalWebSocketServer,
  type LocalWebSocketServer,
  type WebSocketClientHandle,
} from "./ws-server.js";

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class BridgeSessionManager {
  private server?: LocalWebSocketServer;
  private activeClient?: WebSocketClientHandle;
  private sessionKey?: CryptoKey;
  private macId = "";
  private bindHost = "0.0.0.0";
  private advertisedHost = "127.0.0.1";
  private settingsAdvertisedHost: string | null = null;
  private storedAdvertisedHost: string | null = null;
  private listeningPort = 0;
  private allowRemoteControl = true;
  private status: BridgeConnectionStatus = "unpaired";
  private rttMs: number | null = null;
  private disconnectReason?: BridgePanelSnapshot["disconnectReason"];
  private lastError?: BridgeError;
  private pairedDevice?: PairedDeviceMeta;
  private pendingPairing?: PendingPairingState;
  private inboundReplay = new ReplayWindow();
  private outboundSeq = 0;
  private readonly heartbeat = new BridgeHeartbeatController();
  private readonly taskNotifications = new TaskNotifications();
  private readonly pendingRequests = new Map<string, PendingRequest>();

  constructor(
    private readonly orca: OrcaWorkerApi,
    private readonly macExecutor: MacControlExecutor,
    private readonly onSnapshotChanged: (snapshot: BridgePanelSnapshot) => void,
    private readonly onMobileEvent: (event: BridgeEventName, payload: Record<string, unknown>) => void,
  ) {}

  async start(): Promise<void> {
    let savedMacId = await this.orca.storage.get(STORAGE_MAC_ID);
    if (typeof savedMacId !== "string" || !savedMacId.trim()) {
      savedMacId = `mac_${randomUUID()}`;
      await this.orca.storage.set(STORAGE_MAC_ID, savedMacId);
    }
    this.macId = savedMacId;

    this.storedAdvertisedHost = safeNormalizeAdvertisedHost(await this.orca.storage.get(STORAGE_ADVERTISED_HOST));
    const savedDevice = await this.orca.storage.get(STORAGE_PAIRED_META);
    if (savedDevice && typeof savedDevice === "object" && !Array.isArray(savedDevice)) {
      this.pairedDevice = savedDevice as unknown as PairedDeviceMeta;
    }
    const storedKey = await this.orca.secrets.get(SECRET_DEVICE_KEY);
    if (typeof storedKey === "string" && storedKey.trim()) {
      this.sessionKey = await importAesGcmKey(storedKey.trim());
      this.status = "waiting";
    } else {
      this.status = "unpaired";
    }
    await this.restartServer();
    await this.syncStatusBar();
  }

  async restartServer(): Promise<void> {
    if (this.server) {
      await this.server.close();
      this.server = undefined;
    }
    const settings = await this.orca.settings.get();
    const port = typeof settings.port === "number" && Number.isInteger(settings.port) ? settings.port : 39417;
    const bindHost = typeof settings.bindHost === "string" && settings.bindHost.trim() ? settings.bindHost.trim() : "0.0.0.0";
    this.allowRemoteControl = settings.allowRemoteControl !== false;
    this.bindHost = bindHost;
    this.settingsAdvertisedHost = safeNormalizeAdvertisedHost(settings.advertisedHost);
    this.advertisedHost = resolveAdvertisedHostState({
      bindHost: this.bindHost,
      storedOverride: this.storedAdvertisedHost,
      settingsOverride: this.settingsAdvertisedHost,
    }).advertisedHost;

    try {
      this.server = await startLocalWebSocketServer({
        bindHost,
        port,
        onClient: (client, reg) => this.handleIncomingClient(client, reg),
      });
      this.listeningPort = this.server.port;
      this.lastError = undefined;
    } catch (error) {
      this.listeningPort = 0;
      this.status = "error";
      this.lastError = extractBridgeError(error, "bridge.ws.listen", "ERR_WS_LISTEN_FAILED");
    }
    await this.syncStatusBar();
    this.emitSnapshot();
  }

  async reloadSettings(): Promise<void> {
    const settings = await this.orca.settings.get();
    const nextPort = typeof settings.port === "number" ? settings.port : 39417;
    const nextHost = typeof settings.bindHost === "string" && settings.bindHost.trim() ? settings.bindHost.trim() : "0.0.0.0";
    this.allowRemoteControl = settings.allowRemoteControl !== false;
    const prevAdvertised = this.advertisedHost;
    this.settingsAdvertisedHost = safeNormalizeAdvertisedHost(settings.advertisedHost);
    if (nextHost !== this.bindHost || (nextPort !== 0 && nextPort !== this.listeningPort)) {
      await this.restartServer();
    } else {
      const { advertisedHost } = resolveAdvertisedHostState({
        bindHost: this.bindHost,
        storedOverride: this.storedAdvertisedHost,
        settingsOverride: this.settingsAdvertisedHost,
      });
      this.advertisedHost = advertisedHost;
      if (advertisedHost !== prevAdvertised) {
        await this.refreshActivePairingHost(advertisedHost);
      }
      await this.syncStatusBar();
      this.emitSnapshot();
    }
  }

  snapshot(): BridgePanelSnapshot {
    if (this.pendingPairing && this.pendingPairing.info.expiresAt <= Date.now()) {
      this.pendingPairing = undefined;
    }
    const hostState = resolveAdvertisedHostState({
      bindHost: this.bindHost,
      storedOverride: this.storedAdvertisedHost,
      settingsOverride: this.settingsAdvertisedHost,
    });
    this.advertisedHost = hostState.advertisedHost;
    return {
      status: this.status,
      listeningPort: this.listeningPort,
      bindHost: this.bindHost,
      ...hostState,
      allowRemoteControl: this.allowRemoteControl,
      rttMs: this.rttMs,
      ...(this.disconnectReason ? { disconnectReason: this.disconnectReason } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(this.pairedDevice ? { pairedDevice: this.pairedDevice } : {}),
      ...(this.pendingPairing ? { pairing: this.pendingPairing.info } : {}),
      auditLogs: this.macExecutor.getAuditLogs(),
    };
  }

  private async applyHostOverride(host: string | null): Promise<string> {
    const normalized = normalizeAdvertisedHostOverride(host);
    this.storedAdvertisedHost = normalized;
    if (normalized) await this.orca.storage.set(STORAGE_ADVERTISED_HOST, normalized);
    else await this.orca.storage.delete(STORAGE_ADVERTISED_HOST);
    const { advertisedHost } = resolveAdvertisedHostState({
      bindHost: this.bindHost,
      storedOverride: this.storedAdvertisedHost,
      settingsOverride: this.settingsAdvertisedHost,
    });
    this.advertisedHost = advertisedHost;
    return advertisedHost;
  }

  private async refreshActivePairingHost(advertisedHost: string): Promise<void> {
    const prevPairing = this.pendingPairing;
    if (!prevPairing || prevPairing.info.expiresAt <= Date.now() || this.listeningPort <= 0) return;
    const remainingSec = Math.max(30, Math.ceil((prevPairing.info.expiresAt - Date.now()) / 1000));
    const refreshed = await createPairingSession({
      advertisedHost,
      listeningPort: this.listeningPort,
      macId: this.macId,
      ttlSeconds: remainingSec,
    });
    if (this.pendingPairing === prevPairing) {
      this.pendingPairing = refreshed;
    }
  }

  async setAdvertisedHost(host: string | null): Promise<BridgePanelSnapshot> {
    const advertisedHost = await this.applyHostOverride(host);
    await this.refreshActivePairingHost(advertisedHost);
    await this.syncStatusBar();
    const snap = this.snapshot();
    this.emitSnapshot();
    return snap;
  }

  async startPairing(ttlOverride?: number, hostOverride?: string): Promise<BridgePanelSnapshot> {
    if (hostOverride !== undefined) await this.applyHostOverride(hostOverride);
    if (!this.server || this.listeningPort <= 0) await this.restartServer();
    if (this.listeningPort <= 0) {
      throw new BridgeProtocolError(
        this.lastError ?? { stage: "bridge.pairing", code: "ERR_WS_NOT_LISTENING", reason: "Bridge WebSocket server is not listening" },
      );
    }
    const { advertisedHost } = resolveAdvertisedHostState({
      bindHost: this.bindHost,
      storedOverride: this.storedAdvertisedHost,
      settingsOverride: this.settingsAdvertisedHost,
    });
    this.advertisedHost = advertisedHost;
    const rawTtl = ttlOverride ?? Number(await this.orca.settings.get("pairingTtlSeconds"));
    this.pendingPairing = await createPairingSession({
      advertisedHost,
      listeningPort: this.listeningPort,
      macId: this.macId,
      ttlSeconds: Number.isFinite(rawTtl) ? rawTtl : 300,
    });
    if (this.status !== "connected") {
      this.status = "waiting";
      this.disconnectReason = undefined;
      this.lastError = undefined;
    }
    await this.syncStatusBar();
    const snap = this.snapshot();
    this.emitSnapshot();
    return snap;
  }

  async disconnect(): Promise<BridgePanelSnapshot> {
    if (this.activeClient) {
      await this.sendSessionEnvelope({ kind: "disconnect", reason: "user_disconnect", sentAt: Date.now() }).catch(() => {});
      this.activeClient.close(1000, "user_disconnect");
    }
    this.clearClientState(this.pairedDevice ? "waiting" : "unpaired", "user_disconnect");
    await this.syncStatusBar();
    const snap = this.snapshot();
    this.emitSnapshot();
    return snap;
  }

  async unpair(): Promise<BridgePanelSnapshot> {
    if (this.activeClient) {
      await this.sendSessionEnvelope({ kind: "disconnect", reason: "unpaired", sentAt: Date.now() }).catch(() => {});
      this.activeClient.close(1000, "unpaired");
    }
    this.pendingPairing = undefined;
    this.pairedDevice = undefined;
    this.sessionKey = undefined;
    await this.orca.secrets.delete(SECRET_DEVICE_KEY);
    await this.orca.storage.delete(STORAGE_PAIRED_META);
    this.clearClientState("unpaired", "unpaired");
    await this.syncStatusBar();
    const snap = this.snapshot();
    this.emitSnapshot();
    return snap;
  }

  async requestMobile(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<unknown> {
    if (this.status !== "connected" || !this.activeClient || !this.sessionKey) {
      throw new BridgeProtocolError({
        stage: `bridge.request(${method})`,
        code: "ERR_MOBILE_OFFLINE",
        reason: this.disconnectReason === "offline_backgrounded"
          ? "Mobile app is currently backgrounded (offline_backgrounded)"
          : "No paired mobile device is currently connected",
        retryable: true,
      });
    }
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new BridgeProtocolError({
          stage: `bridge.request(${method})`,
          code: "ERR_MOBILE_REQUEST_TIMEOUT",
          reason: `Mobile did not respond to ${method} within ${timeoutMs}ms`,
          retryable: true,
        }));
      }, timeoutMs);
      this.pendingRequests.set(id, { resolve, reject, timer });
      void this.sendSessionEnvelope({
        kind: "request",
        id,
        method: method as never,
        params,
        sentAt: Date.now(),
      }).catch((error) => {
        const pending = this.pendingRequests.get(id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingRequests.delete(id);
          pending.reject(new BridgeProtocolError(extractBridgeError(error, `bridge.send(${method})`, "ERR_SEND_FAILED")));
        }
      });
    });
  }

  async pushAgentStatus(event: PluginEvents["agent.status.changed"]): Promise<void> {
    const client = this.activeClient;
    if (!client || this.status !== "connected") return;
    const notification = this.taskNotifications.fromAgent(this.orca, event);
    await this.pushEvent("mac.agent.status.changed", event);
    const task = await notification;
    if (task && client === this.activeClient) await this.pushEvent("mac.task.notification", task);
  }

  async pushEvent(event: BridgeEventName, payload: Record<string, unknown>): Promise<void> {
    if (this.status !== "connected" || !this.activeClient || !this.sessionKey) return;
    await this.sendSessionEnvelope({ kind: "event", event, payload, sentAt: Date.now() }).catch(() => {});
  }

  async stop(): Promise<void> {
    this.heartbeat.stop();
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(new BridgeProtocolError({ stage: "bridge.shutdown", code: "ERR_WORKER_STOPPED", reason: "Orca plugin worker is shutting down" }));
    }
    this.pendingRequests.clear();
    if (this.activeClient) {
      this.activeClient.close(1001, "shutdown");
      this.activeClient = undefined;
    }
    if (this.server) {
      await this.server.close();
      this.server = undefined;
    }
  }

  private handleIncomingClient(
    client: WebSocketClientHandle,
    reg: { setHandlers(h: { onMessage: (text: string) => void; onClose: (code: number | null, reason: string) => void; onError: (error: Error) => void }): void },
  ): void {
    let authenticated = false;
    let queue = Promise.resolve();

    const failAndClose = (error: BridgeError, wsCode = 1008) => {
      this.lastError = error;
      const errFrame: AuthErrorFrame = { v: 1, phase: "auth_error", error };
      try {
        client.sendText(JSON.stringify(errFrame));
      } catch {
        // socket closing
      }
      client.close(wsCode, error.code);
      if (this.activeClient?.id === client.id) {
        this.clearClientState("error", "protocol_error", error);
        void this.syncStatusBar();
        this.emitSnapshot();
      }
    };

    const processMessage = async (rawText: string) => {
      let wire: EncryptedWireFrame;
      try {
        wire = validateWireFrame(JSON.parse(rawText));
      } catch (error) {
        failAndClose(extractBridgeError(error, "bridge.wire.parse", "ERR_INVALID_WIRE_FRAME"));
        return;
      }
      if (!authenticated) {
        const res = await processHandshakeFrame({
          orca: this.orca,
          wire,
          macId: this.macId,
          pendingPairing: this.pendingPairing,
          sessionKey: this.sessionKey,
          pairedDevice: this.pairedDevice,
        });
        if (!res.ok) {
          if (res.clearExpiredPairing) {
            this.pendingPairing = undefined;
            this.emitSnapshot();
          }
          failAndClose(res.error);
          return;
        }
        if (res.mode === "pair" && this.activeClient && this.pairedDevice?.mobileDeviceId !== res.pairedDevice.mobileDeviceId) {
          // Notify the previous phone while its session is still active so it can revoke local plans.
          const previous = this.activeClient;
          await this.sendSessionEnvelope({ kind: "disconnect", reason: "unpaired", sentAt: Date.now() }).catch(() => {});
          if (this.activeClient === previous) {
            this.clearClientState("unpaired", "unpaired");
            previous.close(1000, "unpaired");
          }
        }
        client.sendText(res.ackFrameJson);
        this.sessionKey = res.sessionKey;
        this.pairedDevice = res.pairedDevice;
        if (res.mode === "pair") {
          this.pendingPairing = undefined;
          void this.orca.host.call("notifications.show", { title: "Super LOOI 已配对", body: `已连接设备：${res.pairedDevice.mobileDeviceName}` }).catch(() => {});
        }
        this.activateSession(client, () => { authenticated = true; });
        return;
      }
      if (this.activeClient?.id !== client.id || !this.sessionKey || !this.pairedDevice) {
        failAndClose({ stage: "bridge.session", code: "ERR_SESSION_INACTIVE", reason: "Session replaced" });
        return;
      }
      try {
        if (wire.phase !== "session") {
          throw new BridgeProtocolError({ stage: "bridge.session", code: "ERR_UNEXPECTED_PHASE", reason: `Expected session frame, got ${wire.phase}` });
        }
        this.inboundReplay.accept(wire.seq);
        const plain = await openFrame(this.sessionKey, wire, "m2d", "session", this.pairedDevice.mobileDeviceId);
        await this.handleSessionEnvelope(client, validateBridgeEnvelope(JSON.parse(plain)));
      } catch (error) {
        const err = extractBridgeError(error, "bridge.session.frame", "ERR_FRAME_REJECTED");
        this.orca.log(`session frame rejected: [${err.stage} ${err.code}] ${err.reason}`);
        failAndClose(err);
      }
    };

    reg.setHandlers({
      onMessage: (text) => { queue = queue.then(() => processMessage(text)).catch(() => {}); },
      onClose: (_code, reason) => {
        if (this.activeClient?.id !== client.id) return;
        const wasBg = this.disconnectReason === "offline_backgrounded" || reason === "offline_backgrounded";
        const nextStatus: BridgeConnectionStatus = wasBg ? "backgrounded" : this.pairedDevice ? "reconnecting" : "unpaired";
        this.clearClientState(nextStatus, wasBg ? "offline_backgrounded" : this.disconnectReason, this.lastError);
        void this.syncStatusBar();
        this.emitSnapshot();
      },
      onError: (error) => {
        if (this.activeClient?.id === client.id) {
          this.lastError = extractBridgeError(error, "bridge.ws.socket", "ERR_WS_SOCKET");
        }
      },
    });
  }

  private activateSession(client: WebSocketClientHandle, markAuthed: () => void): void {
    if (this.activeClient && this.activeClient.id !== client.id) {
      this.activeClient.close(1000, "superseded_connection");
    }
    this.activeClient = client;
    this.inboundReplay = new ReplayWindow();
    this.outboundSeq = 0;
    this.status = "connected";
    this.disconnectReason = undefined;
    this.lastError = undefined;
    markAuthed();
    this.heartbeat.start({
      sendPing: (id) => this.sendSessionEnvelope({ kind: "heartbeat", role: "ping", id, sentAt: Date.now() }),
      onTimeout: () => {
        if (this.status !== "connected" || !this.activeClient) return;
        const err: BridgeError = { stage: "bridge.heartbeat", code: "ERR_HEARTBEAT_TIMEOUT", reason: "Mobile heartbeat timed out", retryable: true };
        this.activeClient.close(1001, "heartbeat_timeout");
        this.clearClientState("reconnecting", undefined, err);
        void this.syncStatusBar();
        this.emitSnapshot();
      },
    });
    void this.syncStatusBar();
    this.emitSnapshot();
  }

  private async handleSessionEnvelope(client: WebSocketClientHandle, env: BridgeEnvelope): Promise<void> {
    if (this.pairedDevice) this.pairedDevice = { ...this.pairedDevice, lastSeenAt: Date.now() };
    if (env.kind === "heartbeat") {
      if (env.role === "ping") {
        await this.sendSessionEnvelope({ kind: "heartbeat", role: "pong", id: env.id, sentAt: Date.now() });
      } else {
        const rtt = this.heartbeat.recordPong(env.id);
        if (rtt !== null) {
          this.rttMs = rtt;
          void this.syncStatusBar();
          this.emitSnapshot();
        }
      }
      return;
    }
    if (env.kind === "disconnect") {
      this.disconnectReason = env.reason;
      const nextStatus: BridgeConnectionStatus = env.reason === "offline_backgrounded" ? "backgrounded" : env.reason === "unpaired" ? "unpaired" : "waiting";
      client.close(1000, env.reason);
      this.clearClientState(nextStatus, env.reason);
      await this.syncStatusBar();
      this.emitSnapshot();
      return;
    }
    if (env.kind === "response") {
      const pending = this.pendingRequests.get(env.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingRequests.delete(env.id);
      if (env.ok) pending.resolve(env.result);
      else pending.reject(new BridgeProtocolError(env.error ?? { stage: "mobile.response", code: "ERR_MOBILE_FAILED", reason: "Mobile request failed" }));
      return;
    }
    if (env.kind === "event") {
      this.onMobileEvent(env.event, env.payload);
      return;
    }
    if (env.kind === "request") {
      try {
        const result = await this.macExecutor.execute(env.method, env.params ?? {});
        await this.sendSessionEnvelope({ kind: "response", id: env.id, ok: true, result, sentAt: Date.now() });
      } catch (error) {
        await this.sendSessionEnvelope({ kind: "response", id: env.id, ok: false, error: extractBridgeError(error, `mac.exec(${env.method})`, "ERR_MAC_EXEC_FAILED"), sentAt: Date.now() });
      }
    }
  }

  private async sendSessionEnvelope(env: BridgeEnvelope): Promise<void> {
    if (!this.activeClient || !this.sessionKey || !this.pairedDevice) {
      throw new BridgeProtocolError({ stage: "bridge.session.send", code: "ERR_MOBILE_OFFLINE", reason: "No active encrypted session" });
    }
    const frame = await sealFrame(this.sessionKey, { phase: "session", dir: "d2m", seq: ++this.outboundSeq, contextId: this.pairedDevice.mobileDeviceId }, JSON.stringify(env));
    this.activeClient.sendText(JSON.stringify(frame));
  }

  private clearClientState(nextStatus: BridgeConnectionStatus, reason?: BridgePanelSnapshot["disconnectReason"], err?: BridgeError): void {
    this.taskNotifications.clear();
    this.heartbeat.stop();
    this.activeClient = undefined;
    this.rttMs = null;
    this.status = nextStatus;
    this.disconnectReason = reason;
    if (err) this.lastError = err;
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(new BridgeProtocolError(err ?? {
        stage: "bridge.disconnect",
        code: reason === "offline_backgrounded" ? "ERR_MOBILE_BACKGROUNDED" : "ERR_MOBILE_DISCONNECTED",
        reason: reason === "offline_backgrounded" ? "Mobile app entered background (offline_backgrounded)" : "Mobile connection closed",
        retryable: true,
      }));
    }
    this.pendingRequests.clear();
  }

  private async syncStatusBar(): Promise<void> {
    await this.orca.host.call("statusBar.update", buildStatusBarPayload({
      status: this.status,
      hasPendingPairing: Boolean(this.pendingPairing),
      advertisedHost: this.advertisedHost,
      listeningPort: this.listeningPort,
      rttMs: this.rttMs,
      pairedDeviceName: this.pairedDevice?.mobileDeviceName,
      lastErrorReason: this.lastError?.reason,
    })).catch(() => {});
  }

  emitSnapshot(): void {
    this.onSnapshotChanged(this.snapshot());
  }
}
