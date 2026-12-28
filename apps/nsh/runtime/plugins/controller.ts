import type { DatabaseSync } from "node:sqlite";
import type { UserActionRef } from "@super-looi/contracts";
import type { ModelProviderCatalogRegistry } from "@super-looi/runtime/agent/llm-providers";
import type { LangfuseTracer, TraceContext } from "@super-looi/runtime/telemetry";
import type { RobotFaceController } from "@super-looi/runtime/face";
import { visionPersonTrackerDefinition } from "../../plugins/vision-person-tracker/runtime/index.js";
import { PluginKernelError, extractPluginFailure } from "./errors.js";
import { compareSemVer } from "./semver.js";
import {
  PluginDistribution,
  type DevelopmentPackages,
  type PluginUiLifecycleEvent,
  type PluginUiLoader,
} from "./distribution.js";
import type { BodyRuntime } from "../body.js";
import {
  VisionBroker,
  type NativeDeviceCameraPort,
  type VisionBrokerAttachOptions,
} from "../device-camera.js";
import {
  EmbodiedWebRtcBroker,
  type NativeEmbodiedWebRtcPort,
} from "../embodied-webrtc.js";
import {
  MotionBroker,
  type MotionBrokerAttachOptions,
  type NativeDeviceMotionPort,
} from "../device-motion.js";
import {
  LanRoomBroker,
  createLanRoomCapability,
  type NativeLanRoomPort,
} from "../lan-room.js";
import {
  SystemCalendarBroker,
  createNativeSystemCalendarPort,
  createSystemCalendarCapability,
  type NativeSystemCalendarHost,
} from "../system-calendar.js";
import {
  MediaWebPlayerBroker,
  createMediaWebPlayerCapability,
  createNativeMediaWebPlayerPort,
  type NativeMediaWebPlayerHost,
} from "../media-web-player.js";
import type {
  PluginBatchUpdateFailure,
  PluginBatchUpdateResult,
  NativeSystemCalendarPort,
} from "./shared-types.js";
import type { DualLoopAiBusBridge, RegisteredFastPathDomainPack } from "./ai-bus.js";
import type {
  MediaAudioFocus,
  MediaPlaybackPresence,
  MediaPlayerControlAction,
  EffectScope,
  PluginBackgroundTaskOptions,
  PluginBackgroundTaskResult,
  PluginDefinition,
  PluginEvent,
  PluginLlmCompleteRequest,
  PluginManagementCapability,
  PluginManifest,
  PluginTaskContext,
} from "./contracts.js";
import {
  FaceDriverHub,
  createBodyAttentionCapability,
  createBodyCapability,
  createEmbodiedWebRtcCapability,
  createMotionCapability,
  createVisionCapability,
} from "./embodied-drivers.js";
import { PluginHost, type PluginWebSocketConnector } from "./host.js";
import type {
  NshPackageEnvelope,
  VerifiedNshPackage,
  VerifyNshPackageOptions,
} from "./package-loader.js";
import type { UiActionGuard, Vault } from "../vault.js";

/**
 * Coordinates the plugin microkernel (`PluginHost`) and the embodied hardware brokers
 * (`FaceDriverHub`, `VisionBroker`, `MotionBroker`, `LanRoomBroker`) that serve plugin capabilities.
 */
export class PluginController {
  readonly host: PluginHost;
  private readonly distribution: PluginDistribution;
  private packageQueue: Promise<unknown> = Promise.resolve();
  private readonly faceHub = new FaceDriverHub();
  private readonly visionBroker = new VisionBroker();
  private readonly embodiedWebRtcBroker = new EmbodiedWebRtcBroker();
  private readonly motionBroker = new MotionBroker();
  private readonly mediaWebPlayerBroker = new MediaWebPlayerBroker();
  private readonly calendarBroker = new SystemCalendarBroker();
  private readonly lanRoomBroker = new LanRoomBroker();

  constructor(
    private readonly options: {
      database: DatabaseSync;
      packagesDirectory?: string;
      preparePluginUi?: PluginUiLoader;
      onPluginUiLifecycle?: (event: PluginUiLifecycleEvent) => void;
      developmentPackages?: DevelopmentPackages;
      vault?: Vault;
      body: BodyRuntime;
      tracer: LangfuseTracer;
      traceContext: () => TraceContext | undefined;
      connectWebSocket?: PluginWebSocketConnector;
      createManagementCapability?: (manifest: PluginManifest, scope: EffectScope) => PluginManagementCapability | undefined;
      isQuietHoursNow?: () => boolean;
      getDefaultApprovalMode?: () => "ask" | "local_auto" | "yolo";
      decide?: DualLoopAiBusBridge["decide"];
      proposeAnnouncement?: DualLoopAiBusBridge["proposeAnnouncement"];
      completePluginLlm?: (options: {
        pluginId: string;
        request: PluginLlmCompleteRequest;
      }) => Promise<{ readonly text: string }>;
      runBackgroundTask: (options: {
        pluginId: string;
        prompt: string;
        options?: PluginBackgroundTaskOptions;
      }) => Promise<PluginBackgroundTaskResult>;
      assertUiAction: UiActionGuard;
      isClosed: () => boolean;
      modelProviderCatalog?: ModelProviderCatalogRegistry;
    },
  ) {
    this.distribution = new PluginDistribution(
      options.database,
      { tracer: options.tracer, traceContext: options.traceContext },
      options.preparePluginUi,
      options.packagesDirectory,
      options.developmentPackages,
      options.onPluginUiLifecycle,
    );
    this.host = new PluginHost(
      options.database,
      [visionPersonTrackerDefinition()],
      {
        createFaceCapability: (manifest, scope) =>
          this.faceHub.createCapability(manifest, scope),
        createBodyCapability: (manifest, scope) =>
          createBodyCapability(manifest, scope, options.body),
        createBodyAttentionCapability: (manifest, scope) =>
          createBodyAttentionCapability(manifest, scope, options.body, {
            isQuietHoursNow: options.isQuietHoursNow,
            hasExclusiveStage: () => Boolean(this.host.stage.activePluginId()),
          }),
        createVisionCapability: (manifest, scope) =>
          createVisionCapability(manifest, scope, this.visionBroker),
        createWebRtcCapability: (manifest, scope) =>
          createEmbodiedWebRtcCapability(manifest, scope, this.embodiedWebRtcBroker),
        createMotionCapability: (manifest, scope) =>
          createMotionCapability(manifest, scope, this.motionBroker),
        createSystemCalendarCapability: (manifest, scope) =>
          createSystemCalendarCapability(manifest, scope, this.calendarBroker),
        createMediaWebPlayerCapability: (manifest, scope) =>
          createMediaWebPlayerCapability(manifest, scope, this.mediaWebPlayerBroker),
        createLanCapability: (manifest, scope) =>
          createLanRoomCapability(manifest, scope, this.lanRoomBroker),
        vault: options.vault,
        connectWebSocket: options.connectWebSocket,
        createManagementCapability: options.createManagementCapability,
        onSecretValuesChanged: (_pluginId, values) => {
          for (const secret of values) {
            options.tracer.registerSecret(secret);
          }
        },
        aiBridge: {
          decide: options.decide,
          ...(options.proposeAnnouncement
            ? { proposeAnnouncement: options.proposeAnnouncement }
            : {}),
          runBackgroundTask: options.runBackgroundTask,
          ...(options.completePluginLlm ? { complete: options.completePluginLlm } : {}),
          ...(options.isQuietHoursNow ? { isQuietHoursNow: options.isQuietHoursNow } : {}),
        },
        tracer: options.tracer,
        activeTraceContext: options.traceContext,
        modelProviderCatalog: options.modelProviderCatalog,
      },
    );
  }

  get modelProviderCatalog() {
    return this.host.modelProviderCatalog;
  }

  secretValues(): string[] {
    return this.host.secretValues();
  }

  get ai() {
    return this.host.ai;
  }

  contribution(context: PluginTaskContext) {
    return this.host.contribution(context);
  }

  snapshots() {
    return this.distribution.catalog(this.host.snapshots());
  }

  startStartupPlugins() {
    return this.host.startStartupPlugins();
  }

  activeStagePresentation() {
    return this.host.stage.activePresentation();
  }

  resumableStage() {
    return this.host.resumableStage();
  }

  resumeStage(id?: string) {
    return this.host.resumePluginStage(id);
  }

  setForegroundActive(active: boolean) {
    this.host.setForegroundActive(active);
  }

  exitStage(id: string) {
    this.host.stage.exitPluginStage(id);
  }

  reportStageCrash(
    id: string,
    slot: "StageCanvas" | "StageCompanion" | "StageCapsule" | "StageDrawer" | "FloatingBanner",
    error: unknown,
  ) {
    return this.host.reportStageCrash(id, slot, error);
  }

  get watchesDevelopmentPackages() { return Boolean(this.options.developmentPackages); }

  lastCatalogCheckedAt(): string | undefined {
    return this.distribution.lastCheckedAt();
  }

  isCatalogFresh(throttleMs?: number): boolean {
    return this.distribution.isCatalogFresh(throttleMs);
  }

  private refreshing?: Promise<void>;
  refreshCatalog(options?: {
    readonly manual?: boolean;
  }) {
    if (!this.watchesDevelopmentPackages) {
      return this.distribution.refresh(this.options.isClosed, options);
    }
    this.refreshing ??= this.distribution.refresh(this.options.isClosed, options).then(() => {
      const update = async () => {
        if (this.options.isClosed()) return;
        const failures = [...this.distribution.developmentBuildErrors];
        for (const { manifest } of this.distribution.developmentUpdates()) {
          if (this.options.isClosed()) return;
          try {
            await this.loadPackage(manifest.id);
          } catch (error) {
            const failure = extractPluginFailure(error, "plugin.dev.reload");
            failures.push(`${manifest.id} [${failure.stage} ${failure.code ?? ""}] ${failure.reason}`);
          } finally {
            if (!this.options.isClosed()) this.distribution.prune();
          }
        }
        if (failures.length) throw new PluginKernelError({
          stage: "plugin.dev.reload", code: "ERR_PLUGIN_RELOAD", reason: failures.join("\n"),
        });
      };
      const result = this.packageQueue.then(update);
      this.packageQueue = result.catch(() => {});
      return result;
    }).finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  installedUiPackages(): ReadonlyArray<{ readonly id: string; readonly digest: string }> {
    return this.distribution.installed();
  }

  async restorePackages() {
    for (const { id, digest } of this.distribution.installed()) {
      try {
        const prepared = await this.distribution.prepare(id, digest);
        await this.host.installDefinition(prepared.definition, { restoring: true, mounted: () => {
          this.distribution.save(prepared.definition.manifest, digest);
          prepared.applyUi?.();
        } });
      } catch (error) {
        this.distribution.failed(id, error);
      }
    }
    // Restore the original definitions first. The host can then roll back a
    // failed activation and calls mounted only after a successful replacement.
    // A changed digest alone cannot order a bundled build and a hot reload.
    for (const { manifest } of this.distribution.developmentUpdates()) {
      try {
        const current = this.host.snapshots().find((plugin) => plugin.id === manifest.id);
        if (!current || compareSemVer(manifest.version, current.version) <= 0) continue;
        await this.loadPackage(manifest.id, true);
      } catch (error) {
        this.distribution.failed(manifest.id, error);
      }
    }
    this.distribution.prune();
  }

  private async loadPackage(id: string, restoring = false) {
    const { digest, version } = await this.distribution.download(id);
    const prepared = await this.distribution.prepare(id, digest);
    if (prepared.definition.manifest.version !== version) throw new Error(`Package version differs from release ${version}`);
    if (this.options.isClosed()) throw new Error("@looi:runtimeLocalRuntimeIsNotReady");
    await this.host.installDefinition(prepared.definition, { restoring, mounted: () => {
      this.distribution.save(prepared.definition.manifest, digest);
      prepared.applyUi?.();
    } });
  }

  changePackage(id: string, operation: "install" | "update" | "uninstall", action: UserActionRef) {
    this.options.assertUiAction(action);
    const run = async () => {
      if (this.options.isClosed()) throw new Error("@looi:runtimeLocalRuntimeIsNotReady");
      try {
        if (operation === "uninstall") {
          if (this.host.snapshots().some(plugin => plugin.id === id)) {
            await this.host.uninstall(id, () => this.distribution.remove(id));
          } else {
            this.options.database.prepare("DELETE FROM plugin_installations WHERE id = ? AND source = 'marketplace'").run(id);
            this.distribution.remove(id);
          }
          return;
        }
        await this.loadPackage(id);
      } finally {
        if (!this.options.isClosed()) this.distribution.prune();
      }
    };
    const result = this.packageQueue.then(run, run);
    this.packageQueue = result.catch(() => {});
    return result;
  }

  async updateAllPackages(action: UserActionRef): Promise<PluginBatchUpdateResult> {
    this.options.assertUiAction(action);
    const candidates = this.snapshots()
      .filter((plugin) => plugin.installed !== false && !plugin.manifest?.builtinCore && plugin.update?.status === "update_available")
      .map((plugin) => plugin.id);
    const updated: string[] = [];
    const failed: PluginBatchUpdateFailure[] = [];

    const run = async () => {
      for (const id of candidates) {
        if (this.options.isClosed()) {
          failed.push({
            pluginId: id,
            failure: {
              stage: "plugin.update",
              code: "ERR_RUNTIME_CLOSED",
              reason: "Runtime closed during batch plugin update",
            },
          });
          continue;
        }
        try {
          await this.loadPackage(id);
          updated.push(id);
        } catch (error) {
          failed.push({
            pluginId: id,
            failure: extractPluginFailure(error, "plugin.update", "ERR_PLUGIN_UPDATE"),
          });
        } finally {
          if (!this.options.isClosed()) this.distribution.prune();
        }
      }
      return { updated, failed };
    };

    const result = this.packageQueue.then(run, run);
    this.packageQueue = result.catch(() => {});
    return result;
  }

  installMarketplacePackage(
    rawArchive: string | Uint8Array | NshPackageEnvelope,
    verifyOptions: VerifyNshPackageOptions,
    createDefinition: (verified: VerifiedNshPackage) => PluginDefinition<any, any>,
    action: UserActionRef,
  ) {
    if (this.options.isClosed()) {
      throw new Error("@looi:runtimeLocalRuntimeIsNotReady");
    }
    this.options.assertUiAction(action);
    return this.host.installMarketplacePackage(
      rawArchive,
      verifyOptions,
      createDefinition,
    );
  }

  attachFaceController(controller: RobotFaceController | undefined) {
    this.faceHub.attachController(controller);
  }

  attachNativeDeviceCamera(
    port: NativeDeviceCameraPort | null,
    options?: VisionBrokerAttachOptions,
  ) {
    const effectiveOptions =
      options ??
      (process.env.LOOI_IOS_SIMULATOR === "1"
        ? { useSampleStream: true }
        : undefined);
    this.visionBroker.attachNativePort(port, effectiveOptions);
  }

  setDeviceCameraForegroundActive(active: boolean) {
    this.visionBroker.setForegroundActive(active);
    this.embodiedWebRtcBroker.setForegroundActive(active);
  }

  attachNativeEmbodiedWebRtc(port: NativeEmbodiedWebRtcPort | null) {
    this.embodiedWebRtcBroker.attachNativePort(port);
  }

  setEmbodiedWebRtcForegroundActive(active: boolean) {
    this.embodiedWebRtcBroker.setForegroundActive(active);
  }

  attachNativeDeviceMotion(
    port: NativeDeviceMotionPort | null,
    options?: MotionBrokerAttachOptions,
  ) {
    const effectiveOptions =
      options ??
      (process.env.LOOI_IOS_SIMULATOR === "1"
        ? { useSampleStream: true }
        : undefined);
    this.motionBroker.attachNativePort(port, effectiveOptions);
  }

  setDeviceMotionForegroundActive(active: boolean) {
    this.motionBroker.setForegroundActive(active);
  }

  getMotionBroker(): MotionBroker {
    return this.motionBroker;
  }

  attachNativeLanRoom(port: NativeLanRoomPort | null) {
    this.lanRoomBroker.attachNativePort(port);
  }

  attachNativeMediaWebPlayerHost(host: NativeMediaWebPlayerHost | null) {
    this.mediaWebPlayerBroker.attachNativePort(host ? createNativeMediaWebPlayerPort(host) : null);
  }

  setMediaAudioFocus(focus: MediaAudioFocus) {
    this.mediaWebPlayerBroker.setAudioFocus(focus);
  }

  setMediaVoiceStandbyHandler(handler?: () => void) {
    this.mediaWebPlayerBroker.setVoiceStandbyHandler(handler);
  }

  mediaPlaybackPresence(): MediaPlaybackPresence | null {
    return this.mediaWebPlayerBroker.playbackPresence();
  }

  onMediaPlaybackPresenceChange(listener: (presence: MediaPlaybackPresence | null) => void) {
    return this.mediaWebPlayerBroker.onPlaybackPresenceChange(listener);
  }

  dispatchMediaControl(action: MediaPlayerControlAction) {
    this.mediaWebPlayerBroker.dispatchControlAction(action);
  }

  attachNativeSystemCalendar(port: NativeSystemCalendarPort | null) {
    this.calendarBroker.attachNativePort(port);
  }

  attachNativeSystemCalendarHost(host: NativeSystemCalendarHost | null) {
    this.calendarBroker.attachNativePort(host ? createNativeSystemCalendarPort(host) : null);
  }

  notifySystemCalendarChanged() {
    this.calendarBroker.notifyChanged();
  }

  hasSystemCalendarChangeListeners(): boolean {
    return this.calendarBroker.hasChangeListeners();
  }

  setLanRoomForegroundActive(active: boolean) {
    this.lanRoomBroker.setForegroundActive(active);
  }

  setAiBridge(bridge: DualLoopAiBusBridge) {
    this.host.ai.setBridge(bridge);
  }

  ambientVoiceContext() {
    return this.host.ai.renderAmbientInstructions();
  }

  voiceTools() {
    return this.host.ai.voiceTools();
  }

  fastPathDomainPacks(): readonly RegisteredFastPathDomainPack[] {
    return this.host.fastPathDomainPacks();
  }

  evaluateVoiceToolCall(call: {
    toolName: string;
    arguments: Record<string, unknown>;
  }) {
    return this.host.ai.evaluateToolCall({
      channel: "voice",
      toolName: call.toolName,
      approvalMode: this.options.getDefaultApprovalMode?.() ?? "ask",
      arguments: call.arguments,
    });
  }

  evaluateVoiceUserTurn(text: string) {
    return this.host.ai.evaluateUserTurn({ channel: "voice", text });
  }

  assembleVoiceTurn(text: string) {
    return this.host.ai.assembleTurn({ channel: "voice", userText: text });
  }

  permissionEvents() {
    return this.host.permissionEvents();
  }

  reportGuestCommand(command: string, exitCode: number | null, stderr: string) {
    this.host.reportGuestCommand(command, exitCode, stderr);
  }

  subscribe(listener: (event: PluginEvent) => void) {
    return this.host.subscribe(listener);
  }

  async refresh(id: string) {
    await this.host.get(id).auth?.refresh();
    return this.distribution.catalog(this.host.snapshots());
  }

  async setEnabled(id: string, enabled: boolean, action: UserActionRef) {
    this.options.assertUiAction(action);
    return this.host.setEnabled(id, enabled);
  }

  async configure(
    id: string,
    enabled: boolean,
    values: Record<string, string>,
    action: UserActionRef,
  ) {
    this.options.assertUiAction(action);
    return this.host.configure(id, enabled, values);
  }

  async sendCommand<TCommand = unknown, TResult = unknown>(
    id: string,
    command: TCommand,
    action: UserActionRef,
  ): Promise<TResult> {
    this.options.assertUiAction(action);
    return this.host.sendCommand<TCommand, TResult>(id, command);
  }

  async beginLogin(id: string, action: UserActionRef) {
    this.options.assertUiAction(action);
    const auth = this.host.get(id).auth;
    if (!auth) throw new Error(`Plugin has no login: ${id}`);
    return auth.begin();
  }

  async cancelLogin(id: string) {
    await this.host.get(id).auth?.cancel();
  }

  async logout(id: string, action: UserActionRef) {
    this.options.assertUiAction(action);
    await this.host.get(id).auth?.logout();
  }

  deactivateBrokers(): void {
    this.faceHub.attachController(undefined);
    this.visionBroker.setForegroundActive(false);
    this.embodiedWebRtcBroker.setForegroundActive(false);
    this.motionBroker.setForegroundActive(false);
    this.lanRoomBroker.setForegroundActive(false);
  }

  async close(): Promise<void> {
    try {
      await this.packageQueue;
      await this.host.close();
    } finally {
      this.lanRoomBroker.close();
      this.mediaWebPlayerBroker.close();
      this.calendarBroker.close();
      this.visionBroker.close();
      this.embodiedWebRtcBroker.dispose();
      this.motionBroker.close();
    }
  }
}
