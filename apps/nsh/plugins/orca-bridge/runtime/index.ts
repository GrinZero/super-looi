import { randomUUID } from "node:crypto";
import {
  extractBridgeError,
  isMacTaskNotification,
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
import {
  normalizeNotificationMode,
  normalizeNotificationSettings,
  type NotificationSettings,
  type OrcaBridgeAuditEntry,
  type OrcaBridgePluginCommand,
  type OrcaBridgePluginState,
} from "../contracts.js";
import { orcaBridgeManifest } from "../manifest.js";
import { OrcaBridgeConnection, type PairedMacTarget } from "./connection.js";
import { EmbodiedBridgeController } from "./embodied-controller.js";
import { routeManagementRequest } from "./management-router.js";
import { TaskNotifier } from "./task-notifier.js";
import { createOrcaTaskTools, createOrcaToolCallGuard } from "./tools.js";

const STORAGE_TARGET = "paired_mac_target";
const STORAGE_DEVICE_ID = "mobile_device_id";
const STORAGE_TRUST_L2 = "trust_paired_mac_l2";
const STORAGE_EMBODIED_GRANT = "embodied_mode_grant";
const STORAGE_AUDIT = "recent_audit_logs";
const STORAGE_NOTIFICATIONS = "task_notifications";
const MAX_AUDIT = 30;

interface PersistedEmbodiedGrant {
  readonly macId: string;
  readonly enabled: boolean;
}

function readPersistedEmbodiedGrant(storage: PluginStorage, currentMacId: string | undefined): boolean {
  if (!currentMacId) return false;
  const raw = storage.get<unknown>(STORAGE_EMBODIED_GRANT);
  if (!raw || typeof raw !== "object") return false;
  const record = raw as Partial<PersistedEmbodiedGrant>;
  return record.enabled === true && record.macId === currentMacId;
}

function savePersistedEmbodiedGrant(storage: PluginStorage, macId: string): void {
  storage.set(STORAGE_EMBODIED_GRANT, { macId, enabled: true } satisfies PersistedEmbodiedGrant);
}

function clearPersistedEmbodiedGrant(storage: PluginStorage): void {
  storage.delete(STORAGE_EMBODIED_GRANT);
}

function readInitialState(storage: PluginStorage): OrcaBridgePluginState {
  let mobileDeviceId = storage.get<string>(STORAGE_DEVICE_ID);
  if (!mobileDeviceId) {
    mobileDeviceId = `mob_${randomUUID()}`;
    storage.set(STORAGE_DEVICE_ID, mobileDeviceId);
  }
  const target = storage.get<PairedMacTarget>(STORAGE_TARGET);
  const trustPairedMacL2 = storage.get<boolean>(STORAGE_TRUST_L2) === true;
  const embodiedModeActive = readPersistedEmbodiedGrant(storage, target?.macId);
  const auditLogs = storage.get<OrcaBridgeAuditEntry[]>(STORAGE_AUDIT);
  return {
    notifications: normalizeNotificationSettings(storage.get<unknown>(STORAGE_NOTIFICATIONS)),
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
    embodiedModeActive,
    embodiedCameraPermission: "undetermined",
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
  private readonly notifier: TaskNotifier;
  private contextSlice?: ReturnType<NonNullable<PluginContext["ai"]>["useContextSlice"]>;
  private grantGen = 0;

  constructor(private readonly ctx: PluginContext<OrcaBridgePluginState>) {
    const initial = ctx.getState();
    this.notifier = new TaskNotifier(ctx);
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
          embodiedCameraPermission: ui.cameraPermission,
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
    const persistedEmbodied = readPersistedEmbodiedGrant(ctx.storage, initial.macId);
    if (persistedEmbodied) {
      this.embodied.restorePersistedMode(true);
    }
    const restoredUi = this.embodied.getUiSnapshot();
    if (
      restoredUi.modeActive !== initial.embodiedModeActive ||
      restoredUi.cameraPermission !== initial.embodiedCameraPermission
    ) {
      ctx.setState((prev) => ({
        ...prev,
        embodiedModeActive: restoredUi.modeActive,
        embodiedCameraPermission: restoredUi.cameraPermission,
        ...(restoredUi.lastAction ? { embodiedLastAction: restoredUi.lastAction } : {}),
      }));
    }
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
        const prevTarget = ctx.storage.get<PairedMacTarget>(STORAGE_TARGET);
        if (prevTarget && prevTarget.macId !== target?.macId) ctx.management?.revokePhone?.(prevTarget.macId);
        if (target) {
          ctx.storage.set(STORAGE_TARGET, target);
          if (!prevTarget || prevTarget.macId !== target.macId) {
            this.grantGen += 1;
            clearPersistedEmbodiedGrant(ctx.storage);
            void this.embodied.setModeActive(false);
          }
        } else {
          ctx.storage.delete(STORAGE_TARGET);
          this.grantGen += 1;
          clearPersistedEmbodiedGrant(ctx.storage);
          void this.embodied.setModeActive(false);
        }
      },
      onStateChange: (nextState, meta) => {
        if (nextState !== "connected") this.notifier.clear();
        const prev = ctx.getState();
        const wasConnected = prev.connectionState === "connected";
        const target = ctx.storage.get<PairedMacTarget>(STORAGE_TARGET);
        let embodiedUi = this.embodied.getUiSnapshot();
        const isUnpaired =
          (nextState === "unpaired" && meta?.disconnectReason === "unpaired") ||
          (meta?.pairedTargetRejected && meta.error?.code === "ERR_DEVICE_NOT_PAIRED");
        if ((isUnpaired || meta?.pairedTargetRejected) && prev.macId) ctx.management?.revokePhone?.(prev.macId);
        if (isUnpaired) {
          this.grantGen += 1;
          clearPersistedEmbodiedGrant(ctx.storage);
          void this.embodied.setModeActive(false);
          embodiedUi = this.embodied.getUiSnapshot();
        } else if (nextState === "connected" && !wasConnected) {
          embodiedUi = this.embodied.refreshCameraPermission();
        }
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
          embodiedModeActive: embodiedUi.modeActive,
          embodiedCameraPermission: embodiedUi.cameraPermission,
        };
        ctx.setState(updated);
        if (meta?.error) {
          ctx.setLastError(meta.error);
        } else if (nextState === "connected") {
          ctx.setLastError(undefined);
        }
        this.contextSlice?.updateSummary(buildContextSummary(updated));
        if (nextState === "connected" && !wasConnected) {
          this.embodied.notifyCurrentState("bridge_connected");
        } else if (nextState !== "connected") {
          void this.embodied.onConnectionLost(meta?.disconnectReason ?? nextState);
        }
      },
      onMacEvent: (event, payload) => {
        if (event === "mac.task.notification" && isMacTaskNotification(payload)) {
          this.notifier.receive(payload);
        } else if (event === "mac.host.snapshot") {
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
                mobileDeviceId: this.conn.isPaired() ? initial.mobileDeviceId : undefined,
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

    this.ctx.management?.subscribePhone?.((actorId, updatedAt) => {
      if (this.ctx.getState().macId === actorId && this.conn.isPaired()) {
        void this.conn.pushEvent("mobile.phone.changed", { updatedAt });
      }
    });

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
      this.notifier.setForeground(active);
      void this.embodied.onForegroundChange(active);
      void this.conn.onForegroundChange(active);
    }, this.ctx.scope);

    await this.conn.restoreIfPaired();
  }

  async stop(): Promise<void> {
    this.notifier.setForeground(false);
    await this.embodied.onConnectionLost("plugin_stopped");
    await this.conn.disconnect();
  }

  async handleCommand(command: OrcaBridgePluginCommand): Promise<OrcaBridgePluginState> {
    switch (command.type) {
      case "set_notifications": {
        const current = this.ctx.getState().notifications;
        const notifications: NotificationSettings = {
          mode:
            command.patch.mode !== undefined
              ? normalizeNotificationMode(command.patch.mode)
              : current.mode,
        };
        this.ctx.storage.set(STORAGE_NOTIFICATIONS, notifications);
        this.ctx.setState((prev) => ({ ...prev, notifications }));
        this.notifier.settingsChanged();
        return this.ctx.getState();
      }
      case "dismiss_task_banner":
        this.notifier.dismiss();
        return this.ctx.getState();
      case "speak_task_banner":
        this.notifier.speakCurrent();
        return this.ctx.getState();
      case "stop_task_speech":
        this.notifier.stopSpeech();
        return this.ctx.getState();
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
        this.grantGen += 1;
        clearPersistedEmbodiedGrant(this.ctx.storage);
        await this.embodied.setModeActive(false);
        await this.conn.unpair();
        return this.ctx.getState();
      case "set_trust_l2":
        this.ctx.storage.set(STORAGE_TRUST_L2, command.trust);
        this.ctx.setState((prev) => ({ ...prev, trustPairedMacL2: command.trust }));
        return this.ctx.getState();
      case "set_embodied_mode":
        if (command.active) {
          const targetBefore = this.ctx.storage.get<PairedMacTarget>(STORAGE_TARGET);
          const enableGen = ++this.grantGen;
          const ui = await this.embodied.setModeActive(true);
          const targetAfter = this.ctx.storage.get<PairedMacTarget>(STORAGE_TARGET);
          if (
            enableGen === this.grantGen &&
            ui.modeActive &&
            targetBefore?.macId &&
            targetAfter?.macId === targetBefore.macId
          ) {
            savePersistedEmbodiedGrant(this.ctx.storage, targetAfter.macId);
          }
          return this.ctx.getState();
        }
        this.grantGen += 1;
        clearPersistedEmbodiedGrant(this.ctx.storage);
        await this.embodied.setModeActive(false);
        return this.ctx.getState();
      case "embodied_emergency_stop":
        this.grantGen += 1;
        clearPersistedEmbodiedGrant(this.ctx.storage);
        await this.embodied.emergencyStop("user_emergency_stop");
        return this.ctx.getState();
    }
  }
}
