import { randomUUID } from "node:crypto";
import {
  extractBridgeError,
  isMobileEmbodiedMethod,
  type MacControlMethod,
  type MacHostSnapshot,
} from "@super-looi/orca-bridge-protocol";
import type {
  PluginContext,
  PluginDefinition,
  PluginRuntime,
  PluginStorage,
} from "../../../runtime/plugins/contracts.js";
import type {
  OrcaBridgeAuditEntry,
  OrcaBridgePluginCommand,
  OrcaBridgePluginState,
} from "../contracts.js";
import { orcaBridgeManifest } from "../manifest.js";
import { OrcaBridgeConnection, type PairedMacTarget } from "./connection.js";
import { EmbodiedBridgeController } from "./embodied-controller.js";
import { routeManagementRequest } from "./management-router.js";
import { createOrcaTaskTools, createOrcaToolCallGuard } from "./tools.js";

const STORAGE_TARGET = "paired_mac_target";
const STORAGE_DEVICE_ID = "mobile_device_id";
const STORAGE_TRUST_L2 = "trust_paired_mac_l2";
const STORAGE_AUDIT = "recent_audit_logs";
const MAX_AUDIT = 30;

function readInitialState(storage: PluginStorage): OrcaBridgePluginState {
  let mobileDeviceId = storage.get<string>(STORAGE_DEVICE_ID);
  if (!mobileDeviceId) {
    mobileDeviceId = `mob_${randomUUID()}`;
    storage.set(STORAGE_DEVICE_ID, mobileDeviceId);
  }
  const target = storage.get<PairedMacTarget>(STORAGE_TARGET);
  const trustPairedMacL2 = storage.get<boolean>(STORAGE_TRUST_L2) === true;
  const auditLogs = storage.get<OrcaBridgeAuditEntry[]>(STORAGE_AUDIT);
  return {
    connectionState: target ? "disconnected" : "unpaired",
    paired: Boolean(target),
    ...(target
      ? {
          macHost: target.host,
          macPort: target.port,
          macId: target.macId,
          macName: target.macName,
        }
      : {}),
    mobileDeviceId,
    rttMs: null,
    trustPairedMacL2,
    embodiedModeActive: false,
    embodiedStreaming: false,
    embodiedWebRtcState: "idle",
    embodiedFacing: "front",
    embodiedAudioReceive: true,
    embodiedAudioSend: true,
    embodiedDataChannelOpen: false,
    embodiedServoActive: false,
    auditLogs: Array.isArray(auditLogs) ? auditLogs.slice(0, MAX_AUDIT) : [],
  };
}

function buildContextSummary(state: OrcaBridgePluginState): string {
  if (state.connectionState !== "connected") {
    return state.connectionState === "backgrounded"
      ? "[Orca Desktop] 状态：后台休眠 (offline_backgrounded)"
      : state.paired
        ? `[Orca Desktop] 未连接（已配对主机：${state.macName ?? state.macHost}）`
        : "[Orca Desktop] 未配对 Mac Orca";
  }
  const snap = state.lastHostSnapshot;
  const wsName = snap?.focusedWorkspace?.displayName ?? "无聚焦工作区";
  const branch = snap?.focusedWorkspace?.branch ? ` (${snap.focusedWorkspace.branch})` : "";
  const agents = snap?.agents ?? [];
  const working = agents.filter((a) => a.state === "working").length;
  const waiting = agents.filter((a) => a.state === "blocked" || a.state === "waiting").length;
  return [
    `[Orca Desktop] 已连接 Mac: ${state.macName ?? state.macHost}${state.rttMs !== null ? ` (RTT ${state.rttMs}ms)` : ""}`,
    `聚焦工作区: ${wsName}${branch} | Agent 运行中: ${working} / 等待输入: ${waiting}`,
  ].join("\n");
}

export function orcaBridgeDefinition(): PluginDefinition<OrcaBridgePluginState, OrcaBridgePluginCommand> {
  return {
    manifest: orcaBridgeManifest,
    initialState: (storage) => readInitialState(storage),
    create: (context) => new OrcaBridgePlugin(context),
  };
}

export default orcaBridgeDefinition;

export class OrcaBridgePlugin implements PluginRuntime<OrcaBridgePluginCommand, OrcaBridgePluginState> {
  private readonly conn: OrcaBridgeConnection;
  private readonly embodied: EmbodiedBridgeController;
  private contextSlice?: ReturnType<NonNullable<PluginContext["ai"]>["useContextSlice"]>;

  constructor(private readonly ctx: PluginContext<OrcaBridgePluginState>) {
    const initial = ctx.getState();
    this.embodied = new EmbodiedBridgeController({
      scope: ctx.scope,
      vision: ctx.vision,
      webrtc: ctx.webrtc,
      body: ctx.body,
      motion: ctx.motion,
      onWebRtcIceEvent: async (event) => {
        await this.conn.pushEvent(
          "mobile.webrtc.ice",
          event as unknown as Record<string, unknown>,
        );
      },
      onWebRtcStateEvent: async (event) => {
        await this.conn.pushEvent(
          "mobile.webrtc.state",
          event as unknown as Record<string, unknown>,
        );
      },
      onStateChanged: (ui, event) => {
        ctx.setState((prev) => ({
          ...prev,
          embodiedModeActive: ui.modeActive,
          embodiedStreaming: ui.streaming,
          embodiedWebRtcState: ui.webrtcState,
          embodiedFacing: ui.facing,
          embodiedAudioReceive: ui.audioReceive,
          embodiedAudioSend: ui.audioSend,
          embodiedDataChannelOpen: ui.dataChannelOpen,
          embodiedServoActive: ui.servoActive,
          embodiedLastAction: ui.lastAction,
        }));
        void this.conn.pushEvent(
          "mobile.embodied.changed",
          event as unknown as Record<string, unknown>,
        );
      },
    });
    this.conn = new OrcaBridgeConnection({
      scope: ctx.scope,
      mobileDeviceId: initial.mobileDeviceId,
      mobileDeviceName:
        (typeof process !== "undefined" && process.env?.LOOI_DEVICE_NAME?.trim()) || "Super LOOI",
      platform:
        typeof process !== "undefined" && typeof process.platform === "string"
          ? process.platform
          : "mobile",
      network: ctx.network,
      secrets: ctx.secrets,
      loadTarget: () => ctx.storage.get<PairedMacTarget>(STORAGE_TARGET),
      saveTarget: (target) => {
        if (target) ctx.storage.set(STORAGE_TARGET, target);
        else ctx.storage.delete(STORAGE_TARGET);
      },
      onStateChange: (nextState, meta) => {
        const prev = ctx.getState();
        const target = ctx.storage.get<PairedMacTarget>(STORAGE_TARGET);
        const updated: OrcaBridgePluginState = {
          ...prev,
          connectionState: nextState,
          paired: Boolean(target) && this.conn.isPaired(),
          macHost: target?.host,
          macPort: target?.port,
          macId: target?.macId,
          macName: target?.macName,
          rttMs: meta?.rttMs !== undefined ? meta.rttMs : nextState === "connected" ? prev.rttMs : null,
          disconnectReason: meta?.disconnectReason,
        };
        ctx.setState(updated);
        if (meta?.error) {
          ctx.setLastError(meta.error);
        } else if (nextState === "connected") {
          ctx.setLastError(undefined);
        }
        this.contextSlice?.updateSummary(buildContextSummary(updated));
        if (nextState !== "connected") {
          void this.embodied.onConnectionLost(meta?.disconnectReason ?? nextState);
        }
      },
      onMacEvent: (event, payload) => {
        if (event === "mac.host.snapshot") {
          ctx.setState((prev) => {
            const next = { ...prev, lastHostSnapshot: payload as unknown as MacHostSnapshot };
            this.contextSlice?.updateSummary(buildContextSummary(next));
            return next;
          });
        } else if (event === "mac.workspace.changed") {
          const contextPayload = (payload as { context?: MacHostSnapshot["focusedWorkspace"] }).context ?? null;
          ctx.setState((prev) => {
            const next: OrcaBridgePluginState = {
              ...prev,
              lastHostSnapshot: {
                focusedWorkspace: contextPayload,
                agents: prev.lastHostSnapshot?.agents ?? [],
                updatedAt: Date.now(),
              },
            };
            this.contextSlice?.updateSummary(buildContextSummary(next));
            return next;
          });
        }
      },
      onInboundRequest: async (method, params, sessionId) => {
        const actorId = ctx.getState().macId ?? "paired_mac";
        try {
          const result = isMobileEmbodiedMethod(method)
            ? await this.embodied.handleRequest(method, params)
            : await routeManagementRequest({
                management: ctx.management,
                method,
                rawParams: params,
                actorId,
                sessionId,
              });
          this.appendAudit({
            id: randomUUID(),
            direction: "mac_to_mobile",
            method,
            ok: true,
            summary: `${method} ok`,
            timestamp: Date.now(),
          });
          return result;
        } catch (error) {
          const err = extractBridgeError(error, `mobile.route(${method})`, "ERR_MOBILE_ROUTE_FAILED");
          this.appendAudit({
            id: randomUUID(),
            direction: "mac_to_mobile",
            method,
            ok: false,
            summary: err.reason.slice(0, 120),
            timestamp: Date.now(),
            stage: err.stage,
            code: err.code,
          });
          throw error;
        }
      },
    });
  }

  private appendAudit(entry: OrcaBridgeAuditEntry): void {
    const next = [entry, ...this.ctx.getState().auditLogs].slice(0, MAX_AUDIT);
    this.ctx.storage.set(STORAGE_AUDIT, next);
    this.ctx.setState((prev) => ({ ...prev, auditLogs: next }));
  }

  private async callMac(method: MacControlMethod, params: Record<string, unknown>): Promise<unknown> {
    try {
      const result = await this.conn.requestMac(method, params);
      this.appendAudit({
        id: randomUUID(),
        direction: "mobile_to_mac",
        method,
        ok: true,
        summary: `${method} ok`,
        timestamp: Date.now(),
      });
      return result;
    } catch (error) {
      const err = extractBridgeError(error, `orca_bridge.call(${method})`, "ERR_MAC_CALL_FAILED");
      this.appendAudit({
        id: randomUUID(),
        direction: "mobile_to_mac",
        method,
        ok: false,
        summary: err.reason.slice(0, 120),
        timestamp: Date.now(),
        stage: err.stage,
        code: err.code,
      });
      throw error;
    }
  }

  async start(): Promise<void> {
    if (this.ctx.ai) {
      this.contextSlice = this.ctx.ai.useContextSlice(
        { summary: buildContextSummary(this.ctx.getState()), priority: 500 },
        this.ctx.scope,
      );
      this.ctx.ai.useContribution(
        { taskTools: () => createOrcaTaskTools((m, p) => this.callMac(m, p)) },
        this.ctx.scope,
      );
      this.ctx.ai.interceptToolCall(
        createOrcaToolCallGuard(() => this.ctx.getState().trustPairedMacL2),
        this.ctx.scope,
      );
    }

    this.ctx.management?.subscribeTasks(
      (evt) => {
        void this.conn.pushEvent("mobile.tasks.changed", evt);
      },
      this.ctx.scope,
    );

    this.ctx.management?.subscribeSchedules?.(
      (evt) => {
        void this.conn.pushEvent("mobile.schedules.changed", evt);
      },
      this.ctx.scope,
    );

    this.ctx.onAppForegroundChange((active) => {
      void this.embodied.onForegroundChange(active);
      void this.conn.onForegroundChange(active);
    }, this.ctx.scope);

    await this.conn.restoreIfPaired();
  }

  async stop(): Promise<void> {
    await this.embodied.onConnectionLost("plugin_stopped");
    await this.conn.disconnect();
  }

  async handleCommand(command: OrcaBridgePluginCommand): Promise<OrcaBridgePluginState> {
    switch (command.type) {
      case "pair_with_code":
        await this.conn.pairWithCode(command.code);
        return this.ctx.getState();
      case "update_target":
        await this.conn.updateTarget(command.host, command.port);
        return this.ctx.getState();
      case "reconnect":
        await this.conn.reconnect();
        return this.ctx.getState();
      case "disconnect":
        await this.embodied.onConnectionLost("user_disconnect");
        await this.conn.disconnect();
        return this.ctx.getState();
      case "unpair":
        await this.embodied.setModeActive(false);
        await this.conn.unpair();
        return this.ctx.getState();
      case "set_trust_l2":
        this.ctx.storage.set(STORAGE_TRUST_L2, command.trust);
        this.ctx.setState((prev) => ({ ...prev, trustPairedMacL2: command.trust }));
        return this.ctx.getState();
      case "set_embodied_mode":
        await this.embodied.setModeActive(command.active);
        return this.ctx.getState();
      case "embodied_emergency_stop":
        await this.embodied.emergencyStop("user_emergency_stop");
        return this.ctx.getState();
    }
  }
}
