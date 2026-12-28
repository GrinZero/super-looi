import type { FrameTheme, OrcaFrameApi } from "orca/frame";
import type {
  EmbodiedCameraDimension,
  EmbodiedCameraFacing,
  MobileBodyPulseParams,
  PhoneRequest,
  MobileWorkspaceEntry,
} from "../generated/protocol.js";
import type {} from "../panel-contract.js";
import { decodeBase64Bytes, downloadWorkspaceFile } from "./file-transfer.ts";
import { ScheduleSyncActions } from "./sync-schedules.ts";
import {
  SIDEBAR_TAB_STORAGE_KEY,
  TASKS_PAGE_LIMIT,
  createInitialWorkbenchState,
  formatErr,
  parseTabId,
  type BinaryInspectorInfo,
  type DownloadStatusState,
  type EditorTypographyState,
  type SurfaceMode,
  type WorkbenchState,
  type WorkbenchTabId,
} from "./sync-types.ts";
import {
  PREVIEW_BYTES_LIMIT,
  PREVIEW_CHUNK_BYTES,
  SIDEBAR_PREVIEW_BYTES_LIMIT,
  filterTasks,
  shouldDegradeCodeHighlight,
  type AuditFilterId,
  type TaskFilterId,
} from "./view-model.ts";
import { EmbodiedWebRtcClient, type WebRtcReconfigureOptions } from "./webrtc-client.ts";

export type {
  BinaryInspectorInfo,
  DownloadStatusState,
  EditorTypographyState,
  SurfaceMode,
  WorkbenchState,
  WorkbenchTabId,
};

type Disposable = { dispose(): void };

export class WorkbenchController {
  private state: WorkbenchState;
  private readonly listeners = new Set<(state: WorkbenchState) => void>();
  private readonly disposables: Disposable[] = [];
  private downloadAbort: AbortController | null = null;
  private phoneRefresh?: ReturnType<typeof setTimeout>;
  private phoneGeneration = 0;
  private copiedTimer: ReturnType<typeof setTimeout> | undefined;
  private holdDriveTimer: ReturnType<typeof setInterval> | undefined;
  private holdDriveTarget: { readonly speed: number; readonly turn: number } | null = null;
  private holdDriveInFlight = false;
  private workspaceOpenSeq = 0;
  private disposed = false;
  readonly schedules: ScheduleSyncActions;
  private readonly webrtc: EmbodiedWebRtcClient;

  constructor(private readonly api: OrcaFrameApi, options?: { surface?: SurfaceMode; initialTab?: WorkbenchTabId }) {
    this.state = createInitialWorkbenchState(options);
    this.schedules = new ScheduleSyncActions({
      api: this.api,
      getState: () => this.state,
      patch: (p) => this.patch(p),
      runWithLoading: (k, fn) => this.runWithError(k, fn),
    });
    this.webrtc = new EmbodiedWebRtcClient(this.api, {
      callbacks: {
        onConnectionStateChange: (webrtcState, reason) => {
          const stopped = webrtcState === "closed" || webrtcState === "failed" || webrtcState === "idle";
          this.patch({
            embodiedWebRtcState: webrtcState,
            embodiedWebRtcReason: reason ?? null,
            ...(stopped
              ? {
                  embodiedWebRtcStats: null,
                  embodiedWebRtcDataChannelOpen: false,
                  embodiedWebRtcTelemetry: null,
                  embodiedTalkbackMode: "off",
                  embodiedTalkbackActive: false,
                }
              : {}),
          });
        },
        onStats: (stats) => {
          const prev = this.state.embodiedWebRtcStats;
          if (
            prev &&
            prev.fps === stats.fps &&
            prev.width === stats.width &&
            prev.height === stats.height &&
            prev.videoBitrateKbps === stats.videoBitrateKbps &&
            prev.audioBitrateKbps === stats.audioBitrateKbps &&
            prev.rttMs === stats.rttMs &&
            prev.packetsLost === stats.packetsLost &&
            prev.videoCodec === stats.videoCodec &&
            prev.audioCodec === stats.audioCodec &&
            prev.dataChannelOpen === stats.dataChannelOpen &&
            this.state.embodiedWebRtcDataChannelOpen === stats.dataChannelOpen
          ) {
            return;
          }
          this.patch({
            embodiedWebRtcStats: stats,
            embodiedWebRtcDataChannelOpen: stats.dataChannelOpen,
          });
        },
        onDataChannelChange: (open) => {
          if (this.state.embodiedWebRtcDataChannelOpen === open) return;
          this.patch({ embodiedWebRtcDataChannelOpen: open });
        },
        onTelemetry: (telemetry) => {
          const prev = this.state.embodiedWebRtcTelemetry;
          const prevHeading = prev?.headingDeg === null || prev?.headingDeg === undefined ? null : Math.round(prev.headingDeg);
          const nextHeading = telemetry.headingDeg === null ? null : Math.round(telemetry.headingDeg);
          if (
            prev &&
            prevHeading === nextHeading &&
            prev.servoActive === telemetry.servoActive &&
            prev.cliffAny === telemetry.cliffAny
          ) {
            return;
          }
          this.patch({ embodiedWebRtcTelemetry: telemetry });
        },
        onTalkbackChange: (active) => {
          this.patch({
            embodiedTalkbackActive: active,
            ...(!active && this.state.embodiedTalkbackMode !== "off" ? { embodiedTalkbackMode: "off" } : {}),
          });
        },
        onError: (message) => {
          if (message.includes("麦克风") || message.includes("对讲")) {
            this.patch({ embodiedAudioError: message });
          } else {
            this.patch({ error: message });
          }
        },
      },
    });
  }

  getState(): WorkbenchState {
    return this.state;
  }

  subscribe(listener: (state: WorkbenchState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private patch(partial: Partial<WorkbenchState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...partial };
    for (const listener of this.listeners) listener(this.state);
  }

  private async runWithError<T>(
    loadingKey: "busy" | "embodiedLoading" | "tasksLoading" | "schedulesLoading" | "memoryLoading" | "workspaceLoading",
    fn: () => Promise<T>,
  ): Promise<T | undefined> {
    this.patch({ [loadingKey]: true } as Partial<WorkbenchState>);
    try {
      return await fn();
    } catch (error) {
      this.patch({ error: formatErr(error) });
      return undefined;
    } finally {
      this.patch({ [loadingKey]: false } as Partial<WorkbenchState>);
    }
  }

  async init(options?: { initialColorScheme?: "light" | "dark"; initialTab?: WorkbenchTabId }): Promise<void> {
    if (options?.initialColorScheme) this.patch({ colorScheme: options.initialColorScheme });
    if (options?.initialTab) {
      this.patch({ activeTab: options.initialTab });
    } else if (this.state.surface === "sidebar" && this.api.storage) {
      const savedTab = parseTabId(await this.api.storage.get(SIDEBAR_TAB_STORAGE_KEY).catch(() => null));
      if (savedTab) this.patch({ activeTab: savedTab });
    }

    this.disposables.push(this.api.on("theme", (payload: FrameTheme) => this.patch({ colorScheme: payload.colorScheme })));

    if (this.api.host?.has?.("editor.readTypography")) {
      void this.api.host.call("editor.readTypography").then((t) => {
        this.patch({ editorTypography: { cssFontFamily: t.cssFontFamily, fontSize: t.fontSize, lineHeight: t.lineHeight } });
      }).catch(() => {});
      this.disposables.push(
        this.api.on("editor.typography.changed", (t) => {
          this.patch({ editorTypography: { cssFontFamily: t.cssFontFamily, fontSize: t.fontSize, lineHeight: t.lineHeight } });
        }),
      );
    }

    this.disposables.push(
      this.api.plugin.on("bridge.state.changed", (snapshot) => {
        const prev = this.state.snapshot?.status;
        const changedDevice = snapshot.pairedDevice?.mobileDeviceId !== this.state.snapshot?.pairedDevice?.mobileDeviceId;
        const justConnected = snapshot.status === "connected" && (prev !== "connected" || changedDevice);
        if (snapshot.status !== "connected") {
          this.clearHoldDriveLoop();
          void this.webrtc.close("bridge_disconnected", false);
        }
        if (changedDevice) {
          this.workspaceOpenSeq += 1;
        }
        this.patch({
          snapshot,
          ...(changedDevice ? { phone: undefined } : {}),
          ...(justConnected ? { pairingModalOpen: false, unpairConfirming: false, error: null } : {}),
        });
        if (justConnected) void this.loadActiveTabData();
        if (justConnected && this.state.activeTab !== "phone") void this.phone(undefined, true);
      }),
    );

    this.disposables.push(
      this.api.plugin.on("mobile.phone.changed", () => {
        if (!this.state.busy) void this.phone(undefined, true);
      }),
      this.api.plugin.on("mobile.tasks.changed", () => {
        if (this.state.snapshot?.status !== "connected") return;
        if (this.state.activeTab === "tasks" || this.state.tasksPage) void this.loadTasksPage(this.state.tasksOffset);
        if (this.state.activeTab === "overview") void this.loadOverview();
      }),
    );

    this.disposables.push(
      this.api.plugin.on("mobile.schedules.changed", () => {
        if (this.state.snapshot?.status !== "connected") return;
        if (this.state.activeTab === "schedules" || this.state.schedulesSnapshot) {
          void this.schedules.loadSnapshot();
        }
        if (this.state.activeTab === "overview") void this.loadOverview();
      }),
    );

    this.disposables.push(
      this.api.plugin.on("mobile.embodied.changed", (ev) => {
        if (ev && ev.modeActive === false) {
          this.clearHoldDriveLoop();
          void this.webrtc.close("mode_inactive", false);
        }
        if (this.state.snapshot?.status !== "connected") return;
        if (this.state.activeTab === "embodied" || this.state.embodiedStatus) {
          void this.loadEmbodiedStatus();
        }
      }),
    );

    this.disposables.push(
      this.api.plugin.on("workbench.navigate", (payload) => {
        if (this.state.surface === "workbench" && payload?.tab) {
          this.setTab(payload.tab);
        }
      }),
    );

    await this.refreshBridgeState();
    let preloadTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.loadActiveTabData(),
      new Promise<void>((resolve) => {
        preloadTimer = setTimeout(resolve, 1500);
      }),
    ]).finally(() => {
      if (preloadTimer !== undefined) clearTimeout(preloadTimer);
    });
  }

  setTab(tab: WorkbenchTabId): void {
    if (this.state.activeTab === tab) return;
    if (this.state.activeTab === "embodied") {
      if (this.holdDriveTarget) {
        void this.stopHoldDrive();
      }
      if (this.state.embodiedTalkbackMode === "ptt") {
        void this.stopPushToTalk();
      }
    }
    this.patch({ activeTab: tab, sidebarDetailOpen: false });
    if (this.state.surface === "sidebar" && this.api.storage) {
      void this.api.storage.set(SIDEBAR_TAB_STORAGE_KEY, tab).catch(() => {});
    }
    void this.loadActiveTabData();
  }

  openPairingModal(): void { this.patch({ pairingModalOpen: true, unpairConfirming: false }); }
  closePairingModal(): void { this.patch({ pairingModalOpen: false, unpairConfirming: false, customHostEditing: false }); }
  setUnpairConfirming(unpairConfirming: boolean): void { this.patch({ unpairConfirming }); }
  setCustomHostEditing(customHostEditing: boolean, draft?: string): void {
    this.patch({
      customHostEditing,
      ...(draft !== undefined ? { customHostDraft: draft } : {}),
    });
  }
  setCustomHostDraft(customHostDraft: string): void { this.patch({ customHostDraft }); }
  setTaskFilter(taskFilter: TaskFilterId): void { this.patch({ taskFilter }); }
  setTaskSearchQuery(taskSearchQuery: string): void { this.patch({ taskSearchQuery }); }
  setAuditFilter(auditFilter: AuditFilterId): void { this.patch({ auditFilter }); }
  setWorkspaceFilter(workspaceFilter: string): void { this.patch({ workspaceFilter }); }
  toggleWorkspaceWordWrap(): void { this.patch({ workspaceWordWrap: !this.state.workspaceWordWrap }); }
  setWorkspaceMarkdownMode(workspaceMarkdownMode: "preview" | "source"): void { this.patch({ workspaceMarkdownMode }); }
  setWorkspaceJsonMode(workspaceJsonMode: "source" | "summary"): void { this.patch({ workspaceJsonMode }); }
  closeSidebarDetail(): void { this.patch({ sidebarDetailOpen: false }); }
  dismissError(): void { this.patch({ error: null }); }
  markCopied(): void { this.markCopiedKey("pair-code"); }

  markCopiedKey(key: string): void {
    if (this.copiedTimer !== undefined) clearTimeout(this.copiedTimer);
    this.patch({ copiedAt: Date.now(), copiedKey: key });
    this.copiedTimer = setTimeout(() => {
      if (!this.disposed && this.state.copiedKey === key) this.patch({ copiedKey: null });
    }, 2200);
  }

  async phone(request?: PhoneRequest | Pick<PhoneRequest, "taskId" | "runId">, background = false): Promise<void> {
    const mobileDeviceId = this.state.snapshot?.pairedDevice?.mobileDeviceId;
    if (!mobileDeviceId || this.state.snapshot?.status !== "connected") return;
    clearTimeout(this.phoneRefresh);
    const generation = ++this.phoneGeneration;
    if (request) this.patch({ busy: true, error: null });
    try {
      const phone = !request
        ? await this.api.plugin.request("mobile.phone.status", { mobileDeviceId })
        : "goal" in request
          ? await this.api.plugin.request(request.schedule ? "mobile.phone.schedule" : "mobile.phone.run", request)
          : await this.api.plugin.request("mobile.phone.cancel", { ...request, mobileDeviceId });
      if (generation !== this.phoneGeneration || mobileDeviceId !== this.state.snapshot?.pairedDevice?.mobileDeviceId) return;
      if (JSON.stringify(phone) !== JSON.stringify(this.state.phone)) this.patch({ phone });
      const active = phone.records.some(r => ["authorizing", "running", "waiting"].includes(r.state));
      if (!this.disposed && this.state.activeTab === "phone" && (active || phone.records.some(r => r.nextAt))) {
        this.phoneRefresh = setTimeout(() => {
          if (!this.disposed && this.state.activeTab === "phone") void this.phone();
        }, active ? 1200 : 15000);
      }
    } catch (error) {
      if (!background && generation === this.phoneGeneration) this.patch({ error: formatErr(error) });
    } finally {
      if (request) this.patch({ busy: false });
    }
  }

  async loadActiveTabData(): Promise<void> {
    if (this.state.snapshot?.status !== "connected") return;
    if (this.state.activeTab === "phone") return this.phone();
    if (this.state.activeTab === "overview") {
      await Promise.all([
        !this.state.overview ? this.loadOverview() : Promise.resolve(),
        !this.state.tasksPage ? this.loadTasksPage(0) : Promise.resolve(),
      ]);
    } else if (this.state.activeTab === "embodied") {
      await this.loadEmbodiedStatus();
    } else if (this.state.activeTab === "tasks" && !this.state.tasksPage) await this.loadTasksPage(this.state.tasksOffset);
    else if (this.state.activeTab === "schedules" && !this.state.schedulesSnapshot) await this.schedules.loadSnapshot();
    else if (this.state.activeTab === "memory" && !this.state.memoryEntries["."]) await this.loadMemoryDir(".");
    else if (this.state.activeTab === "workspace" && !this.state.workspaceEntries["."]) await this.loadWorkspaceDir(".");
  }

  async refreshBridgeState(): Promise<void> {
    try {
      const snapshot = await this.api.plugin.request("bridge.state");
      this.patch({ snapshot, error: null });
    } catch (error) {
      this.patch({ error: formatErr(error) });
    }
  }

  async refreshCurrent(): Promise<void> {
    await this.refreshBridgeState();
    if (this.state.activeTab === "phone") return this.phone();
    if (this.state.snapshot?.status !== "connected") return;
    if (this.state.activeTab === "overview") {
      await Promise.all([this.loadOverview(), this.loadTasksPage(0)]);
    } else if (this.state.activeTab === "embodied") {
      await this.loadEmbodiedStatus();
    } else if (this.state.activeTab === "tasks") {
      await this.loadTasksPage(this.state.tasksOffset);
      if (this.state.selectedTaskId) await this.selectTask(this.state.selectedTaskId, false);
    } else if (this.state.activeTab === "schedules") {
      await this.schedules.loadSnapshot();
    } else if (this.state.activeTab === "memory") {
      await this.loadMemoryDir(".");
      if (this.state.selectedMemoryPath) await this.openMemoryFile(this.state.selectedMemoryPath, false);
    } else if (this.state.activeTab === "workspace") {
      await this.loadWorkspaceDir(".");
      if (this.state.selectedWorkspacePath) await this.openWorkspaceFile(this.state.selectedWorkspacePath, false);
    }
  }

  async startPairing(): Promise<void> {
    this.patch({ error: null });
    await this.runWithError("busy", async () => {
      const snapshot = await this.api.plugin.request("bridge.startPairing", {});
      this.patch({ snapshot });
    });
  }

  async setAdvertisedHost(host: string | null): Promise<void> {
    this.patch({ error: null });
    await this.runWithError("busy", async () => {
      const snapshot = await this.api.plugin.request("bridge.setAdvertisedHost", { host });
      this.patch({ snapshot, customHostEditing: false, customHostDraft: "" });
    });
  }

  async disconnect(): Promise<void> {
    await this.runWithError("busy", async () => {
      const snapshot = await this.api.plugin.request("bridge.disconnect");
      this.patch({ snapshot, error: null });
    });
  }

  async unpair(): Promise<void> {
    this.workspaceOpenSeq += 1;
    await this.runWithError("busy", async () => {
      const snapshot = await this.api.plugin.request("bridge.unpair");
      this.workspaceOpenSeq += 1;
      this.patch({
        ...createInitialWorkbenchState({ surface: this.state.surface, initialTab: this.state.activeTab }),
        colorScheme: this.state.colorScheme,
        editorTypography: this.state.editorTypography,
        snapshot,
      });
    });
  }

  async loadOverview(): Promise<void> {
    try {
      const overview = await this.api.plugin.request("mobile.overview.get");
      this.patch({ overview, error: null });
    } catch (error) {
      this.patch({ error: formatErr(error) });
    }
  }

  attachEmbodiedVideoElement(video: HTMLVideoElement | null): void {
    this.webrtc.attachVideoElement(video);
  }

  getEmbodiedRemoteStream(): MediaStream | null {
    return this.webrtc.getRemoteStream();
  }

  private async reconfigureActiveWebRtc(patch: WebRtcReconfigureOptions): Promise<void> {
    if (this.state.embodiedWebRtcState !== "connected" && this.state.embodiedWebRtcState !== "connecting") {
      return;
    }
    try {
      await this.webrtc.reconfigure(patch);
    } catch (error) {
      this.patch({ error: formatErr(error) });
    }
  }

  setEmbodiedFacing(embodiedFacing: EmbodiedCameraFacing): void {
    this.patch({ embodiedFacing });
    void this.reconfigureActiveWebRtc({ facing: embodiedFacing });
  }

  setEmbodiedDimension(embodiedDimension: EmbodiedCameraDimension): void {
    this.patch({ embodiedDimension });
    void this.reconfigureActiveWebRtc({ maxDimension: embodiedDimension });
  }

  setEmbodiedFps(embodiedFps: number): void {
    this.patch({ embodiedFps });
    void this.reconfigureActiveWebRtc({ maxFps: embodiedFps });
  }

  setSpeakerMuted(muted: boolean): void {
    this.webrtc.setSpeakerMuted(muted);
    this.patch({ embodiedSpeakerMuted: muted });
  }

  toggleSpeakerMuted(): void {
    this.setSpeakerMuted(!this.state.embodiedSpeakerMuted);
  }

  async startPushToTalk(): Promise<void> {
    if (this.state.embodiedWebRtcState !== "connected") return;
    if (this.state.embodiedTalkbackMode === "toggle" && this.state.embodiedTalkbackActive) return;
    this.patch({ embodiedTalkbackMode: "ptt", embodiedAudioError: null });
    const ok = await this.webrtc.setTalkbackActive(true);
    if (!ok) {
      this.patch({ embodiedTalkbackMode: "off", embodiedTalkbackActive: false });
    }
  }

  async stopPushToTalk(): Promise<void> {
    if (this.state.embodiedTalkbackMode !== "ptt") return;
    this.patch({ embodiedTalkbackMode: "off" });
    await this.webrtc.setTalkbackActive(false);
  }

  async toggleContinuousTalkback(): Promise<void> {
    if (this.state.embodiedTalkbackMode === "toggle") {
      this.patch({ embodiedTalkbackMode: "off", embodiedAudioError: null });
      await this.webrtc.setTalkbackActive(false);
      return;
    }
    if (this.state.embodiedWebRtcState !== "connected") {
      this.patch({ embodiedAudioError: "请先建立 WebRTC 实时连接后再开启对讲。" });
      return;
    }
    this.patch({ embodiedTalkbackMode: "toggle", embodiedAudioError: null });
    const ok = await this.webrtc.setTalkbackActive(true);
    if (!ok) {
      this.patch({ embodiedTalkbackMode: "off", embodiedTalkbackActive: false });
    }
  }

  setEmbodiedControlMode(embodiedControlMode: "hold" | "step"): void {
    if (embodiedControlMode !== "hold" && this.holdDriveTarget) {
      void this.stopHoldDrive();
    }
    this.patch({ embodiedControlMode });
  }

  setEmbodiedDriveSpeed(speed: number): void {
    const clamped = Math.max(15, Math.min(127, Math.round(speed)));
    this.patch({ embodiedDriveSpeed: clamped });
  }

  setEmbodiedTurnSpeed(turn: number): void {
    const clamped = Math.max(15, Math.min(127, Math.round(turn)));
    this.patch({ embodiedTurnSpeed: clamped });
  }

  setEmbodiedStepMs(ms: number): void {
    const clamped = Math.max(100, Math.min(2000, Math.round(ms)));
    this.patch({ embodiedStepMs: clamped });
  }

  setEmbodiedKeyboardEnabled(embodiedKeyboardEnabled: boolean): void {
    if (!embodiedKeyboardEnabled && this.holdDriveTarget) {
      void this.stopHoldDrive();
    }
    this.patch({ embodiedKeyboardEnabled });
  }

  async loadEmbodiedStatus(): Promise<void> {
    await this.runWithError("embodiedLoading", async () => {
      const [status, info] = await Promise.all([
        this.api.plugin.request("mobile.embodied.status"),
        this.api.plugin.request("workbench.info").catch(() => this.state.embodiedServerInfo),
      ]);
      this.patch({
        embodiedStatus: status,
        embodiedServerInfo: info ?? this.state.embodiedServerInfo,
        ...(status.webrtc.active
          ? {
              embodiedFacing: status.webrtc.facing,
              embodiedDimension: status.webrtc.maxDimension,
              embodiedFps: status.webrtc.maxFps,
            }
          : {}),
        error: null,
      });
    });
  }

  async startWebRtcStream(): Promise<void> {
    this.patch({ embodiedAudioError: null, error: null });
    await this.runWithError("embodiedLoading", async () => {
      this.webrtc.setSpeakerMuted(this.state.embodiedSpeakerMuted);
      await this.webrtc.connect({
        facing: this.state.embodiedFacing,
        maxDimension: this.state.embodiedDimension,
        maxFps: this.state.embodiedFps,
        audioReceive: true,
        audioSend: true,
      });
      const [status, info] = await Promise.all([
        this.api.plugin.request("mobile.embodied.status").catch(() => this.state.embodiedStatus),
        this.api.plugin.request("workbench.info").catch(() => this.state.embodiedServerInfo),
      ]);
      this.patch({
        embodiedStatus: status,
        embodiedServerInfo: info ?? this.state.embodiedServerInfo,
        error: null,
      });
    });
  }

  async stopWebRtcStream(): Promise<void> {
    this.patch({ embodiedTalkbackMode: "off", embodiedAudioError: null });
    await this.runWithError("embodiedLoading", async () => {
      await this.webrtc.close("user_stop", true);
      const status = await this.api.plugin.request("mobile.embodied.status").catch(() => this.state.embodiedStatus);
      this.patch({ embodiedStatus: status, error: null });
    });
  }

  async captureCameraSnapshot(): Promise<void> {
    await this.runWithError("embodiedLoading", async () => {
      const frame = await this.api.plugin.request("mobile.camera.capture", {
        facing: this.state.embodiedFacing,
        maxDimension: this.state.embodiedDimension,
      });
      const status = await this.api.plugin.request("mobile.embodied.status").catch(() => this.state.embodiedStatus);
      this.patch({
        embodiedSnapshotDataUrl: `data:image/jpeg;base64,${frame.jpegBase64}`,
        embodiedSnapshotMeta: {
          width: frame.width,
          height: frame.height,
          seq: frame.seq,
          ...(frame.hfovDeg !== undefined ? { hfovDeg: frame.hfovDeg } : {}),
        },
        embodiedStatus: status,
        error: null,
      });
    });
  }

  async sendBodyPulse(params: MobileBodyPulseParams): Promise<void> {
    if (this.holdDriveTarget) {
      this.clearHoldDriveLoop();
    }
    await this.runWithError("embodiedLoading", async () => {
      await this.api.plugin.request("mobile.body.pulse", params);
      const status = await this.api.plugin.request("mobile.embodied.status").catch(() => this.state.embodiedStatus);
      this.patch({ embodiedStatus: status, error: null });
    });
  }

  private clearHoldDriveLoop(): void {
    if (this.holdDriveTimer !== undefined) {
      clearInterval(this.holdDriveTimer);
      this.holdDriveTimer = undefined;
    }
    this.holdDriveTarget = null;
    if (this.state.embodiedActiveDrive !== null) {
      this.patch({ embodiedActiveDrive: null });
    }
  }

  private sendHoldDriveTick(): void {
    const target = this.holdDriveTarget;
    if (!target || this.disposed) return;
    if (this.state.snapshot?.status !== "connected" || !this.state.embodiedStatus?.modeActive) {
      this.clearHoldDriveLoop();
      return;
    }
    // Prefer unordered WebRTC DataChannel "teleop" for zero-HOL-blocking control.
    if (this.webrtc.sendServoDrive(target.speed, target.turn, 550)) {
      return;
    }
    if (this.holdDriveInFlight) return;
    this.holdDriveInFlight = true;
    void this.api.plugin
      .request("mobile.body.servo.drive", {
        speed: target.speed,
        turn: target.turn,
        ttlMs: 550,
      })
      .catch((error) => {
        this.clearHoldDriveLoop();
        this.patch({ error: formatErr(error) });
      })
      .finally(() => {
        this.holdDriveInFlight = false;
      });
  }

  startHoldDrive(speed: number, turn: number): void {
    if (this.state.snapshot?.status !== "connected" || !this.state.embodiedStatus?.modeActive) return;
    const clampedSpeed = Math.max(-127, Math.min(127, Math.round(speed)));
    const clampedTurn = Math.max(-127, Math.min(127, Math.round(turn)));
    if (
      this.holdDriveTarget &&
      this.holdDriveTarget.speed === clampedSpeed &&
      this.holdDriveTarget.turn === clampedTurn
    ) {
      return;
    }
    this.holdDriveTarget = { speed: clampedSpeed, turn: clampedTurn };
    this.patch({ embodiedActiveDrive: this.holdDriveTarget, error: null });
    this.sendHoldDriveTick();
    if (this.holdDriveTimer === undefined) {
      this.holdDriveTimer = setInterval(() => this.sendHoldDriveTick(), 120);
    }
  }

  async stopHoldDrive(): Promise<void> {
    const wasActive = Boolean(this.holdDriveTarget || this.state.embodiedActiveDrive);
    this.clearHoldDriveLoop();
    if (!wasActive) return;
    // Fast-path over DataChannel + guaranteed hard stop confirmation via WS RPC.
    this.webrtc.sendBodyStop();
    try {
      await this.api.plugin.request("mobile.body.stop");
    } catch (error) {
      this.patch({ error: formatErr(error) });
    }
  }

  async stopBody(): Promise<void> {
    this.clearHoldDriveLoop();
    this.webrtc.sendBodyStop();
    await this.runWithError("embodiedLoading", async () => {
      await this.api.plugin.request("mobile.body.stop");
      const status = await this.api.plugin.request("mobile.embodied.status").catch(() => this.state.embodiedStatus);
      this.patch({ embodiedStatus: status, error: null });
    });
  }

  async readBodyPower(): Promise<void> {
    await this.sendBodyPulse({ action: "read_power" });
  }

  async resetMotionHeading(deg = 0): Promise<void> {
    await this.runWithError("embodiedLoading", async () => {
      await this.api.plugin.request("mobile.motion.heading", { resetHeadingDeg: deg });
      const status = await this.api.plugin.request("mobile.embodied.status").catch(() => this.state.embodiedStatus);
      this.patch({ embodiedStatus: status, error: null });
    });
  }

  async loadTasksPage(offset = this.state.tasksOffset): Promise<void> {
    await this.runWithError("tasksLoading", async () => {
      const page = await this.api.plugin.request("mobile.tasks.list", { offset, limit: TASKS_PAGE_LIMIT });
      this.patch({ tasksPage: page, tasksOffset: page.offset, error: null });
      if (this.state.surface === "workbench" && !this.state.selectedTaskId && page.items[0]) {
        await this.selectTask(page.items[0].id, false);
      }
    });
  }

  openTaskFromOverview(taskId: string): void {
    this.patch({ activeTab: "tasks", sidebarDetailOpen: this.state.surface === "sidebar" });
    if (this.state.surface === "sidebar" && this.api.storage) {
      void this.api.storage.set(SIDEBAR_TAB_STORAGE_KEY, "tasks").catch(() => {});
    }
    void this.selectTask(taskId, true);
  }

  async selectTask(taskId: string, openSidebarDetail = true): Promise<void> {
    this.patch({
      selectedTaskId: taskId,
      ...(this.state.surface === "sidebar" && openSidebarDetail ? { sidebarDetailOpen: true } : {}),
    });
    await this.runWithError("tasksLoading", async () => {
      const detail = await this.api.plugin.request("mobile.tasks.get", { taskId });
      this.patch({ selectedTaskDetail: detail, error: null });
    });
  }

  selectAdjacentTask(delta: -1 | 1): void {
    const items = filterTasks(this.state.tasksPage?.items ?? [], this.state.taskFilter, this.state.taskSearchQuery);
    if (items.length === 0) return;
    const idx = items.findIndex((t) => t.id === this.state.selectedTaskId);
    const nextIdx = idx < 0 ? 0 : Math.max(0, Math.min(items.length - 1, idx + delta));
    const target = items[nextIdx];
    if (target && target.id !== this.state.selectedTaskId) void this.selectTask(target.id);
  }

  async cancelTask(taskId: string): Promise<void> {
    await this.runWithError("tasksLoading", async () => {
      await this.api.plugin.request("mobile.tasks.cancel", { taskId });
      await Promise.all([this.loadTasksPage(this.state.tasksOffset), this.selectTask(taskId, false)]);
    });
  }

  setMemorySearchQuery(memorySearchQuery: string): void {
    this.patch({ memorySearchQuery, ...(memorySearchQuery.trim() ? {} : { memorySearchHits: null }) });
  }

  async searchMemory(query = this.state.memorySearchQuery): Promise<void> {
    const trimmed = query.trim();
    this.patch({ memorySearchQuery: query });
    if (!trimmed) {
      this.patch({ memorySearchHits: null });
      return;
    }
    await this.runWithError("memoryLoading", async () => {
      const res = await this.api.plugin.request("mobile.memory.search", { query: trimmed, limit: 30 });
      this.patch({ memorySearchHits: res.hits, error: null });
    });
  }

  async loadMemoryDir(dir = "."): Promise<void> {
    await this.runWithError("memoryLoading", async () => {
      const res = await this.api.plugin.request("mobile.memory.list", { dir });
      this.patch({ memoryEntries: { ...this.state.memoryEntries, [res.dir]: res.entries }, error: null });
      if (this.state.surface === "workbench" && dir === "." && !this.state.selectedMemoryPath) {
        const indexFile = res.entries.find((e) => e.path === "memory.md");
        if (indexFile) await this.openMemoryFile(indexFile.path, false);
      }
    });
  }

  async toggleMemoryDir(dirPath: string): Promise<void> {
    const isOpen = this.state.memoryExpanded.includes(dirPath);
    if (isOpen) {
      this.patch({ memoryExpanded: this.state.memoryExpanded.filter((p) => p !== dirPath) });
      return;
    }
    this.patch({ memoryExpanded: [...this.state.memoryExpanded, dirPath] });
    if (!this.state.memoryEntries[dirPath]) await this.loadMemoryDir(dirPath);
  }

  async openMemoryFile(filePath: string, openSidebarDetail = true): Promise<void> {
    this.patch({
      selectedMemoryPath: filePath,
      ...(this.state.surface === "sidebar" && openSidebarDetail ? { sidebarDetailOpen: true } : {}),
    });
    await this.runWithError("memoryLoading", async () => {
      const doc = await this.api.plugin.request("mobile.memory.read", { path: filePath });
      this.patch({ selectedMemoryDoc: doc, error: null });
    });
  }

  async loadWorkspaceDir(dir = "."): Promise<void> {
    await this.runWithError("workspaceLoading", async () => {
      const res = await this.api.plugin.request("mobile.workspace.list", { dir, maxEntries: 500 });
      this.patch({ workspaceEntries: { ...this.state.workspaceEntries, [res.dir]: res.entries }, error: null });
    });
  }

  async toggleWorkspaceDir(dirPath: string): Promise<void> {
    const isOpen = this.state.workspaceExpanded.includes(dirPath);
    if (isOpen) {
      this.patch({ workspaceExpanded: this.state.workspaceExpanded.filter((p) => p !== dirPath) });
      return;
    }
    this.patch({ workspaceExpanded: [...this.state.workspaceExpanded, dirPath] });
    if (!this.state.workspaceEntries[dirPath]) await this.loadWorkspaceDir(dirPath);
  }

  private findWorkspaceMeta(filePath: string): MobileWorkspaceEntry | null {
    const parent = filePath.includes("/") ? filePath.slice(0, filePath.lastIndexOf("/")) : ".";
    return (this.state.workspaceEntries[parent] ?? []).find((e) => e.path === filePath) ?? null;
  }

  async openWorkspaceFile(filePath: string, openSidebarDetail = true): Promise<void> {
    const seq = ++this.workspaceOpenSeq;
    const meta = this.findWorkspaceMeta(filePath);
    const sameFile = this.state.selectedWorkspacePath === filePath;
    const maxBytes = this.state.surface === "sidebar" ? SIDEBAR_PREVIEW_BYTES_LIMIT : PREVIEW_BYTES_LIMIT;
    this.patch({
      selectedWorkspacePath: filePath,
      selectedWorkspaceMeta: meta,
      workspaceBinaryInfo: null,
      workspacePreviewLoadingMore: false,
      workspaceFileLoading: true,
      ...(sameFile ? {} : { selectedWorkspaceDoc: null, workspacePreviewOffset: 0, workspacePreviewCanLoadMore: false }),
      ...(this.state.surface === "sidebar" && openSidebarDetail ? { sidebarDetailOpen: true } : {}),
    });
    try {
      const doc = await this.api.plugin.request("mobile.workspace.read", { path: filePath, maxBytes });
      if (seq !== this.workspaceOpenSeq || this.disposed) return;
      const hasExactOffset =
        typeof doc.previewBytes === "number" && Number.isFinite(doc.previewBytes) && doc.previewBytes >= 0;
      const previewOffset = hasExactOffset
        ? Math.min(doc.sizeBytes, doc.previewBytes!)
        : Math.min(doc.sizeBytes, new TextEncoder().encode(doc.content).byteLength);
      const canLoadMore = Boolean(doc.truncated && hasExactOffset && previewOffset < doc.sizeBytes);
      const isLargePreview = doc.truncated || shouldDegradeCodeHighlight(doc.content);
      // Merge doc, preview metadata, default wrap policy, and fileLoading=false into a single patch
      // to avoid tearing down and rebuilding the preview DOM twice on open.
      this.patch({
        selectedWorkspaceDoc: doc,
        workspacePreviewOffset: previewOffset,
        workspacePreviewCanLoadMore: canLoadMore,
        workspacePreviewLoadingMore: false,
        workspaceDocVersion: this.state.workspaceDocVersion + 1,
        workspaceBinaryInfo: null,
        workspaceWordWrap: !isLargePreview,
        workspaceJsonMode: "source",
        workspaceFileLoading: false,
        error: null,
      });
    } catch (error) {
      if (seq !== this.workspaceOpenSeq || this.disposed) return;
      const msg = formatErr(error);
      if (msg.includes("ERR_WORKSPACE_BINARY_FILE") || msg.includes("ERR_WORKSPACE_FILE_TOO_LARGE")) {
        const codeMatch = /code=([A-Z0-9_]+)/.exec(msg);
        this.patch({
          selectedWorkspaceDoc: null,
          workspacePreviewOffset: 0,
          workspacePreviewCanLoadMore: false,
          workspacePreviewLoadingMore: false,
          workspaceDocVersion: this.state.workspaceDocVersion + 1,
          workspaceBinaryInfo: { path: filePath, sizeBytes: meta?.sizeBytes, code: codeMatch?.[1] ?? "ERR_WORKSPACE_BINARY_FILE", reason: msg },
          workspaceFileLoading: false,
          error: null,
        });
      } else {
        this.patch({ workspaceFileLoading: false, error: msg });
      }
    }
  }

  async loadMoreWorkspacePreview(chunkBytes = PREVIEW_CHUNK_BYTES): Promise<void> {
    const doc = this.state.selectedWorkspaceDoc;
    if (!doc || !doc.truncated || !this.state.workspacePreviewCanLoadMore || this.state.workspacePreviewLoadingMore) return;
    const targetPath = doc.path;
    const seq = this.workspaceOpenSeq;
    const offset = Math.max(0, this.state.workspacePreviewOffset);
    this.patch({ workspacePreviewLoadingMore: true, error: null });
    try {
      const res = await this.api.plugin.request("mobile.workspace.readChunk", {
        path: targetPath,
        offset,
        length: chunkBytes,
        mode: "preview",
      });
      if (seq !== this.workspaceOpenSeq || this.disposed || this.state.selectedWorkspaceDoc?.path !== targetPath) {
        return;
      }
      // Never splice unredacted raw download chunks into an inline preview if connected to an older mobile build.
      if (res.redacted !== true) {
        this.patch({
          workspacePreviewLoadingMore: false,
          workspacePreviewCanLoadMore: false,
          error: "[stage=mobile.workspace.readChunk code=ERR_MOBILE_UPGRADE_REQUIRED] 当前手机端版本不支持脱敏分片续载，请下载原文件或升级手机端后重试",
        });
        return;
      }
      const rawBytes = decodeBase64Bytes(res.base64);
      const chunkText = rawBytes.byteLength > 0 ? new TextDecoder().decode(rawBytes) : "";
      // Advance offset strictly by raw file bytes consumed (`res.length`), independent of redaction text length changes.
      const consumedBytes = Math.max(0, Math.floor(res.length));
      const nextOffset = Math.min(res.totalBytes, offset + consumedBytes);
      const reachedEof = res.eof || consumedBytes === 0 || nextOffset >= res.totalBytes;
      const nextDoc = {
        ...doc,
        content: doc.content + chunkText,
        sizeBytes: res.totalBytes,
        previewBytes: nextOffset,
        truncated: !reachedEof,
      };
      this.patch({
        selectedWorkspaceDoc: nextDoc,
        workspacePreviewOffset: nextOffset,
        workspacePreviewCanLoadMore: !reachedEof,
        workspacePreviewLoadingMore: false,
        workspaceDocVersion: this.state.workspaceDocVersion + 1,
        error: null,
      });
    } catch (error) {
      if (seq !== this.workspaceOpenSeq || this.disposed) return;
      this.patch({ workspacePreviewLoadingMore: false, error: formatErr(error) });
    }
  }

  async downloadSelectedWorkspaceFile(): Promise<void> {
    const targetPath = this.state.selectedWorkspacePath;
    if (!targetPath) return;
    const sizeBytes = this.state.selectedWorkspaceDoc?.sizeBytes ?? this.state.selectedWorkspaceMeta?.sizeBytes ?? 0;
    this.downloadAbort?.abort();
    const ac = new AbortController();
    this.downloadAbort = ac;
    this.patch({ downloadState: { path: targetPath, loadedBytes: 0, totalBytes: sizeBytes, status: "downloading" } });
    try {
      const res = await downloadWorkspaceFile(this.api, {
        path: targetPath,
        sizeBytes,
        cachedText: this.state.selectedWorkspaceDoc?.content,
        cachedComplete: Boolean(
          this.state.selectedWorkspaceDoc &&
          !this.state.selectedWorkspaceDoc.truncated &&
          sizeBytes <= PREVIEW_BYTES_LIMIT,
        ),
        signal: ac.signal,
        onProgress: (p) => this.patch({ downloadState: { path: targetPath, loadedBytes: p.loadedBytes, totalBytes: p.totalBytes, status: "downloading" } }),
      });
      this.patch({ downloadState: { path: targetPath, loadedBytes: sizeBytes, totalBytes: sizeBytes, status: res.status === "saved" ? "saved" : "cancelled" } });
    } catch (error) {
      this.patch({ downloadState: { path: targetPath, loadedBytes: 0, totalBytes: sizeBytes, status: "error", error: formatErr(error) } });
    } finally {
      if (this.downloadAbort === ac) this.downloadAbort = null;
    }
  }

  async downloadSelectedMemoryFile(): Promise<void> {
    const doc = this.state.selectedMemoryDoc;
    if (!doc || !this.api.files?.saveAs) return;
    await this.api.files.saveAs({ suggestedName: doc.path.split("/").pop() || "memory.md", mimeType: "text/markdown", data: doc.content });
  }

  cancelDownload(): void {
    this.downloadAbort?.abort();
    this.downloadAbort = null;
  }

  async openCenterWorkbench(): Promise<void> {
    this.patch({ error: null });
    try {
      await this.api.plugin.request("workbench.open", { tab: this.state.activeTab });
    } catch (error) {
      this.patch({ error: formatErr(error) });
    }
  }

  dispose(): void {
    clearTimeout(this.phoneRefresh);
    if (this.disposed) return;
    this.disposed = true;
    this.clearHoldDriveLoop();
    this.webrtc.dispose();
    if (this.copiedTimer !== undefined) clearTimeout(this.copiedTimer);
    this.downloadAbort?.abort();
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
    this.listeners.clear();
  }
}

export function createWorkbenchController(
  api: OrcaFrameApi,
  options?: { surface?: SurfaceMode; initialTab?: WorkbenchTabId },
): WorkbenchController {
  return new WorkbenchController(api, options);
}
