/**
 * Typed domain RPC dispatcher running inside Runtime VM #2.
 * Translates incoming UI VM #1 command envelopes into direct `WorkerRuntimeServer` calls
 * while transparently preserving structured `{ stage, code, reason }` errors.
 */

import {
  validateIuiActionParams,
  validateIuiAttachParams,
  validateIuiCancelParams,
  validateIuiCurrentParams,
  validateIuiReadParams,
  validateIuiReportParams,
} from "../intelligent-ui/protocol.js";
import { verifyOpenAiApiKey } from "../openai-setup.js";
import { emitEvent, type WorkerRuntimeServer } from "./server.js";

const activeConnectionProbes = new Map<string, AbortController>();

function beginConnectionProbe(probeId: unknown): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const id = typeof probeId === "string" && probeId.trim() ? probeId.trim() : "";
  const controller = new AbortController();
  if (id) {
    activeConnectionProbes.get(id)?.abort();
    activeConnectionProbes.set(id, controller);
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      if (id && activeConnectionProbes.get(id) === controller) {
        activeConnectionProbes.delete(id);
      }
    },
  };
}

function cancelConnectionProbe(probeId: unknown): { ok: true } {
  const id = typeof probeId === "string" && probeId.trim() ? probeId.trim() : "";
  if (id) {
    const controller = activeConnectionProbes.get(id);
    if (controller) {
      activeConnectionProbes.delete(id);
      controller.abort();
    }
  }
  return { ok: true };
}

/** Shared emitter for `tasks.step` and `tasks.interaction` used by `agent.run` and Intelligent UI submit continuations. */
export function emitAgentTaskStepEvent(
  event: { taskId?: string; interaction?: unknown },
  runId?: string,
): void {
  const tid = event.taskId ?? "";
  const streamKey = typeof runId === "string" && runId ? runId : tid;
  emitEvent(
    { type: "tasks.step", taskId: streamKey, event },
    { urgent: Boolean(event.interaction) },
  );
  if (event.interaction) {
    emitEvent(
      {
        type: "tasks.interaction",
        source: "foreground",
        taskId: tid,
        interaction: event.interaction,
      },
      { urgent: true },
    );
  }
}

export async function dispatchWorkerRpc(
  server: WorkerRuntimeServer,
  method: string,
  params: Record<string, any>,
): Promise<unknown> {
  const { runtime, voice } = server;
  const action = () => (params.action ?? server.makeAction()) as any;

  function publishVoiceConfig() {
    const config = voice.configuration();
    emitEvent({ type: "voice.state", state: voice.snapshot(), config }, { urgent: true, coalesceKey: "voice.state" });
    return config;
  }

  switch (method) {
    // ── Runtime / Lifecycle / Hydration ─────────────────────────────────
    case "runtime.hydrate":
      return server.buildHydration();
    case "runtime.syncUiContext":
      server.syncUiContext(params);
      return { ok: true };
    case "runtime.checkAllUpdates":
      return await runtime.checkAllUpdates(action());
    case "runtime.close":
      await server.close();
      return { ok: true };

    // ── Permissions ─────────────────────────────────────────────────────
    case "permissions.status":
      return {
        calendar: server.calendarHost.permissionStatus(),
        notification: server.scheduleHost.permissionStatus(),
        camera: server.deviceCameraHost.permission(),
      };
    case "permissions.request": {
      const kind = String(params.kind ?? "");
      if (kind === "calendar") return { state: await server.calendarHost.requestPermission() };
      if (kind === "notification") return { state: await server.scheduleHost.requestPermission() };
      if (kind === "camera") return { state: await server.deviceCameraHost.requestPermission() };
      throw new Error(`Unknown permission kind: ${kind}`);
    }
    case "permissions.openSettings": {
      const kind = String(params.kind ?? "");
      if (kind === "phone") {
        runtime.phone?.driver({ op: "settings" });
        return { opened: Boolean(runtime.phone) };
      }
      if (kind === "exact_alarm") return { opened: server.scheduleHost.openExactAlarmSettings() };
      if (
        kind === "app" ||
        kind === "calendar" ||
        kind === "notification" ||
        kind === "camera" ||
        kind === "bluetooth" ||
        kind === "microphone"
      ) {
        return { opened: await server.calendarHost.openSettings() };
      }
      return { opened: false };
    }

    // ── Agent / Tasks ───────────────────────────────────────────────────
    case "agent.run": {
      const result = await runtime.agent.run(
        String(params.prompt ?? ""),
        action(),
        (event) => {
          emitAgentTaskStepEvent(
            event,
            typeof params.runId === "string" ? params.runId : undefined,
          );
        },
        params.options ?? {},
      );
      server.pushTasksActivity(true);
      return result;
    }

    // ── Intelligent UI (Watermark + Offset-Pull RPC) ────────────────────
    case "iui.attach": {
      const checked = validateIuiAttachParams(params);
      if (!checked.ok) throw checked.error;
      return server.intelligentUi.attachSurface(checked.value);
    }
    case "iui.current": {
      const checked = validateIuiCurrentParams(params);
      if (!checked.ok) throw checked.error;
      return server.intelligentUi.current(checked.value);
    }
    case "iui.read": {
      const checked = validateIuiReadParams(params);
      if (!checked.ok) throw checked.error;
      return server.intelligentUi.read(checked.value);
    }
    case "iui.report": {
      const checked = validateIuiReportParams(params);
      if (!checked.ok) throw checked.error;
      return server.intelligentUi.report(checked.value);
    }
    case "iui.action": {
      const checked = validateIuiActionParams(params);
      if (!checked.ok) throw checked.error;
      return await server.intelligentUi.action(checked.value);
    }
    case "iui.cancel": {
      const checked = validateIuiCancelParams(params);
      if (!checked.ok) throw checked.error;
      return server.intelligentUi.cancel(checked.value);
    }
    case "agent.sendMessage":
      return await runtime.agent.sendMessage(
        String(params.taskId),
        String(params.message),
        params.behavior ?? "followUp",
        action(),
      );
    case "agent.cancelForeground":
      return await runtime.cancelForeground(params.taskId, params.reason);
    case "agent.cancelTask":
      return await runtime.agent.cancelTask(String(params.taskId), params.reason);
    case "agent.respond": {
      runtime.agent.respond(String(params.taskId), String(params.requestId), params.answer);
      emitEvent(
        {
          type: "tasks.interaction_resolved",
          taskId: String(params.taskId),
          requestId: String(params.requestId),
        },
        { urgent: true },
      );
      return { ok: true };
    }
    case "agent.setDefaultApprovalMode":
      runtime.agent.setDefaultApprovalMode(params.mode);
      return { ok: true };
    case "agent.setMemoryDreamEnabled":
      runtime.agent.setMemoryDreamEnabled(Boolean(params.enabled), action());
      return runtime.agent.memoryDreamSettings();
    case "agent.adoptConversationSession":
      runtime.agent.adoptConversationSession(String(params.sessionId), action());
      return { ok: true };
    case "agent.historyPage": {
      const offset = Number(params.offset ?? 0);
      const limit = params.limit !== undefined ? Number(params.limit) : 10;
      const query = typeof params.query === "string" ? params.query : "";
      const status = typeof params.status === "string" ? params.status : "all";
      server.uiContext.taskPageOffset = offset;
      server.uiContext.taskSearchQuery = query;
      server.uiContext.taskStatusFilter = status;
      return runtime.agent.history.page(offset, limit, { query, status });
    }
    case "agent.historyDetails": {
      const taskId = String(params.taskId ?? "");
      server.uiContext.selectedTaskId = taskId || undefined;
      return taskId ? runtime.agent.history.details(taskId) : null;
    }
    case "agent.toolInventory":
      return {
        voice: voice.toolInventory().tools,
        foreground: runtime.agent.taskToolInventory(true).tools,
        background: runtime.agent.taskToolInventory(false).tools,
      };
    case "agent.traceExportClipboard":
      return await runtime.traceExport.prepareClipboardExport(String(params.taskId));
    case "agent.traceExportWorkspace":
      return await runtime.traceExport.writeWorkspaceExport(String(params.taskId));

    // ── Models / Decision / OAuth ───────────────────────────────────────
    case "models.snapshot":
      return runtime.agent.models.snapshot();
    case "models.refreshModels":
      return await runtime.agent.models.refreshModels(String(params.providerId));
    case "models.testConnection": {
      const probe = beginConnectionProbe(params.probeId);
      try {
        return await runtime.agent.models.testConnection(params.input, { signal: probe.signal });
      } finally {
        probe.cleanup();
      }
    }
    case "models.cancelTestConnection":
      return cancelConnectionProbe(params.probeId);
    case "models.saveApiKey":
      return await runtime.agent.models.saveApiKey(params.input, action());
    case "models.selectActive":
      return await runtime.agent.models.selectActive(params.input, action());
    case "models.setTierModel":
      return await runtime.agent.models.setTierModel(params.input, action());
    case "models.clearTierModel":
      return await runtime.agent.models.clearTierModel(params.tier, action());
    case "models.setTierFallbackPolicy":
      return await runtime.agent.models.setTierFallbackPolicy(params.input, action());
    case "models.removeCredential":
      return await runtime.agent.models.removeCredential(String(params.providerId), action());
    case "models.startOAuth":
      return await runtime.agent.models.startOAuth(params.input, action(), (event) => {
        emitEvent({ type: "llm.oauth_event", event }, { urgent: true });
      });
    case "models.submitOAuthCallback":
      return await runtime.agent.models.submitOAuthCallback(String(params.callbackUrl));
    case "models.cancelOAuth":
      runtime.agent.models.cancelOAuth();
      return { ok: true };
    case "models.affectedTiersForPlugin":
      return runtime.agent.models.getAffectedTiersForPlugin(String(params.pluginId));
    case "models.verifyOpenAiKey":
      return await verifyOpenAiApiKey(String(params.apiKey ?? ""), params.baseUrl);
    case "decision.save": {
      const snap = runtime.decision.save(params.input);
      emitEvent({ type: "decision.changed", snapshot: snap }, { urgent: true });
      return snap;
    }

    // ── Voice ───────────────────────────────────────────────────────────
    case "voice.start":
      await voice.start();
      return voice.snapshot();
    case "voice.preview":
      await voice.preview(params.voiceId);
      return voice.snapshot();
    case "voice.enterStandby":
      await voice.enterStandby();
      return voice.snapshot();
    case "voice.prewarm":
      voice.prewarm();
      return { ok: true };
    case "voice.restartSession":
      await voice.restartSession();
      return voice.snapshot();
    case "voice.endSession":
      await voice.endSession();
      return voice.snapshot();
    case "voice.stop":
      await voice.stop();
      return voice.snapshot();
    case "voice.stopStandby":
      await voice.stopStandby();
      return voice.snapshot();
    case "voice.stopIdleCue":
      voice.stopIdleCue();
      return { ok: true };
    case "voice.mute":
      voice.mute(Boolean(params.muted));
      return voice.snapshot();
    case "voice.interrupt":
      await voice.interrupt();
      return voice.snapshot();
    case "voice.selectProvider": {
      await voice.selectProvider(params.providerId);
      return publishVoiceConfig();
    }
    case "voice.configure": {
      await voice.configure(params.input);
      return publishVoiceConfig();
    }
    case "voice.testConnection": {
      const probe = beginConnectionProbe(params.probeId);
      try {
        return await voice.testConnection(params.input, { signal: probe.signal });
      } finally {
        probe.cleanup();
      }
    }
    case "voice.cancelTestConnection":
      return cancelConnectionProbe(params.probeId);
    case "voice.clearCredentials": {
      await voice.clearCredentials();
      return publishVoiceConfig();
    }
    case "voice.configureVoiceId": {
      await voice.configureVoiceId(params.voiceId);
      return publishVoiceConfig();
    }
    case "voice.setWakeEnabled":
      await voice.setWakeEnabled(Boolean(params.enabled));
      return publishVoiceConfig();
    case "voice.setWakeAutoTurnEnabled":
      await voice.setWakeAutoTurnEnabled(Boolean(params.enabled));
      return publishVoiceConfig();
    case "voice.setWakeAckMode":
      await voice.setWakeAckMode(params.mode);
      return publishVoiceConfig();
    case "voice.refreshWakeAck":
      await voice.refreshWakeAck();
      return publishVoiceConfig();
    case "voice.setCascadedConfig":
      return voice.setCascadedConfig(params.patch);
    case "voice.downloadCascadedModel":
      await voice.downloadCascadedModel(params.modelId);
      return voice.cascadedModelsStatus();
    case "voice.cancelCascadedModelDownload":
      await voice.cancelCascadedModelDownload(params.modelId);
      return voice.cascadedModelsStatus();
    case "voice.deleteCascadedModel":
      await voice.deleteCascadedModel(params.modelId);
      return voice.cascadedModelsStatus();
    case "voice.releaseCascadedModelMemory":
      await voice.releaseCascadedModelMemory();
      return voice.cascadedModelsStatus();
    case "voice.setWakeOrientationEnabled":
      runtime.wakeOrientation.setEnabled(Boolean(params.enabled));
      return { ok: true };

    // ── Home & Camera ───────────────────────────────────────────────────
    case "home.dashboard": {
      const dashboard = await runtime.home.dashboard(params.locale ?? server.uiContext.locale);
      emitEvent(
        {
          type: "home.changed",
          configuration: runtime.home.configuration(),
          connection: runtime.home.connection(),
          dashboard,
        },
        { urgent: false, coalesceKey: "home.changed" },
      );
      return dashboard;
    }
    case "home.list":
      return await runtime.home.list();
    case "home.beginMiotLogin":
      return await runtime.home.beginMiotLogin(params.region ?? "cn", action());
    case "home.finishMiotLogin": {
      const res = await runtime.home.finishMiotLogin(
        Number(params.attempt ?? 0),
        String(params.callbackUrl ?? ""),
        () => true,
      );
      await server.pushHomeSnapshot(true);
      return res;
    }
    case "home.cancelMiotLogin":
      runtime.home.cancelMiotLogin();
      return { ok: true };
    case "home.configure":
      await runtime.home.configure(params.input, action());
      await server.pushHomeSnapshot(true);
      return runtime.home.configuration();
    case "home.connect":
      await runtime.home.connect();
      await server.pushHomeSnapshot(true);
      return runtime.home.connection();
    case "home.setSourceEnabled":
      await runtime.home.setSourceEnabled(params.sourceId, Boolean(params.enabled), action());
      await server.pushHomeSnapshot(true);
      return runtime.home.connection();
    case "home.setApplianceLayout":
      runtime.home.setApplianceLayout(params.deviceId, params.layout);
      await server.pushHomeSnapshot(false);
      return { ok: true };
    case "home.controlAppliance":
      return await runtime.home.controlAppliance(params.input, action());
    case "home.startCamera":
      return await runtime.home.startCamera(String(params.deviceId));
    case "home.stopCamera":
      runtime.home.stopCamera();
      return { ok: true };
    case "home.panTiltCamera":
      await runtime.home.panTiltCamera(String(params.deviceId), params.direction, action());
      return { ok: true };
    case "home.setCameraPreviewAudio":
      server.xiaomiCameraHost.setPreviewAudio(String(params.sessionId), Boolean(params.enabled));
      return { state: server.xiaomiCameraHost.previewAudioState(String(params.sessionId)) };
    case "home.cameraPreviewAudioState":
      return { state: server.xiaomiCameraHost.previewAudioState(String(params.sessionId)) };
    case "home.logoutMiot":
      await runtime.home.logoutMiot(action());
      await server.pushHomeSnapshot(true);
      return { ok: true };

    // ── Video Account ───────────────────────────────────────────────────
    case "video.initialize":
      await server.videoAccount.initialize();
      return { login: server.videoLogin, auth: server.videoAuth };
    case "video.login":
      await server.videoAccount.credentials({
        account: String(params.username ?? params.account ?? ""),
        password: String(params.password ?? ""),
        region: params.region ? String(params.region) : undefined,
      });
      return { login: server.videoLogin, auth: server.videoAuth };
    case "video.submit":
      await server.videoAccount.answer(String(params.answer ?? ""));
      return { login: server.videoLogin, auth: server.videoAuth };
    case "video.resume":
      await server.videoAccount.resume();
      return { login: server.videoLogin, auth: server.videoAuth };
    case "video.refreshCaptcha":
      await server.videoAccount.refreshCaptcha();
      return { login: server.videoLogin, auth: server.videoAuth };
    case "video.resendTicket":
      await server.videoAccount.resend();
      return { login: server.videoLogin, auth: server.videoAuth };
    case "video.cancelLogin":
      server.videoAccount.cancel();
      return { login: server.videoLogin, auth: server.videoAuth };
    case "video.logout":
      await server.videoAccount.disconnect();
      return { login: server.videoLogin, auth: server.videoAuth };

    // ── Body ────────────────────────────────────────────────────────────
    case "body.configure": {
      const status = await runtime.body.configure(params.input, action());
      server.pushBodySnapshot();
      return { configuration: runtime.body.configuration(), status };
    }
    case "body.scan":
      return await runtime.body.scan(action());
    case "body.connect": {
      const status = await runtime.body.connect(params.deviceId);
      server.pushBodySnapshot();
      return status;
    }
    case "body.disconnect": {
      const status = await runtime.body.disconnect();
      server.pushBodySnapshot();
      return status;
    }
    case "body.forgetSavedDock": {
      const status = await runtime.body.forgetSavedDock();
      server.pushBodySnapshot();
      return { configuration: runtime.body.configuration(), status };
    }
    case "body.setSimulatedDock": {
      const status = runtime.body.setSimulatedDock(Boolean(params.docked));
      server.pushBodySnapshot();
      return status;
    }
    case "body.readPowerStatus": {
      const status = await runtime.body.readPowerStatus();
      server.pushBodySnapshot();
      return status;
    }
    case "body.control": {
      const receipt = await runtime.body.control(params.command, params.source ?? "ui");
      const status = runtime.body.status();
      server.pushBodySnapshot();
      return { receipt, status };
    }
    case "body.stop":
      await runtime.body.stop();
      server.pushBodySnapshot();
      return runtime.body.status();
    case "body.stopNonPluginMotion":
      return await runtime.body.stopNonPluginMotion();
    case "body.startDrive": {
      const status = await runtime.body.startDrive(params.action);
      server.pushBodySnapshot();
      return status;
    }
    case "body.renewDrive":
      return { ok: runtime.body.renewDrive() };
    case "body.setDriveVector": {
      const status = await runtime.body.setDriveVector(
        Number(params.speed ?? 0),
        Number(params.turn ?? 0),
      );
      server.pushBodySnapshot();
      return status;
    }

    // ── Plugins ─────────────────────────────────────────────────────────
    case "plugins.dispatchMediaControl":
      runtime.plugins.dispatchMediaControl(params.control);
      return;
    case "plugins.refreshCatalog":
      await runtime.plugins.refreshCatalog({ manual: Boolean(params.force) });
      server.pushPluginsSnapshot();
      return runtime.plugins.snapshots();
    case "plugins.setEnabled":
      await runtime.plugins.setEnabled(String(params.pluginId), Boolean(params.enabled), action());
      server.pushPluginsSnapshot();
      return runtime.plugins.snapshots();
    case "plugins.configure":
      await runtime.plugins.configure(
        String(params.pluginId),
        Boolean(params.enabled ?? true),
        params.values ?? {},
        action(),
      );
      server.pushPluginsSnapshot();
      return runtime.plugins.snapshots();
    case "plugins.refresh":
      await runtime.plugins.refresh(String(params.pluginId));
      server.pushPluginsSnapshot();
      return runtime.plugins.snapshots();
    case "plugins.sendCommand":
      return await runtime.plugins.sendCommand(String(params.pluginId), params.command, action());
    case "plugins.beginLogin":
      return await runtime.plugins.beginLogin(String(params.pluginId), action());
    case "plugins.cancelLogin":
      await runtime.plugins.cancelLogin(String(params.pluginId));
      server.pushPluginsSnapshot();
      return { ok: true };
    case "plugins.logout":
      await runtime.plugins.logout(String(params.pluginId), action());
      server.pushPluginsSnapshot();
      return { ok: true };
    case "plugins.changePackage":
      await runtime.plugins.changePackage(String(params.pluginId), params.operation, action());
      server.pushPluginsSnapshot();
      return runtime.plugins.snapshots();
    case "plugins.updateAllPackages": {
      const result = await runtime.plugins.updateAllPackages(action());
      server.pushPluginsSnapshot();
      return result;
    }
    case "plugins.resumeStage":
      await runtime.plugins.resumeStage(params.pluginId ? String(params.pluginId) : undefined);
      server.pushPluginsSnapshot();
      return { ok: true };
    case "plugins.exitStage":
      if (params.pluginId) runtime.plugins.exitStage(String(params.pluginId));
      server.pushPluginsSnapshot();
      return { ok: true };
    case "plugins.reportStageCrash": {
      const slot = (params.slot ?? "StageCanvas") as
        | "StageCanvas"
        | "StageCompanion"
        | "StageCapsule"
        | "StageDrawer"
        | "FloatingBanner";
      const failure = runtime.plugins.reportStageCrash(
        String(params.pluginId),
        slot,
        params.error,
      );
      server.pushPluginsSnapshot();
      return failure;
    }

    // ── Schedules ───────────────────────────────────────────────────────
    case "schedule.snapshot":
      return await runtime.schedule.snapshot();
    case "schedule.listRuns":
      return runtime.schedule.listRuns(params.ruleId, params.limit ?? 30);
    case "schedule.createRule":
      return runtime.schedule.createRule(params.input, action());
    case "schedule.updateRule":
      return runtime.schedule.updateRule(String(params.ruleId), params.patch, action());
    case "schedule.setRuleEnabled":
      return runtime.schedule.setRuleEnabled(String(params.ruleId), Boolean(params.enabled), action());
    case "schedule.cancelRule":
      return await runtime.schedule.cancelRule(String(params.ruleId), action());
    case "schedule.deleteRule":
      return await runtime.schedule.deleteRule(String(params.ruleId), action());
    case "schedule.runRuleNow":
      return await runtime.schedule.runRuleNow(String(params.ruleId), action());
    case "schedule.updateSettings":
      return runtime.schedule.updateSettings(params.patch, action());
    case "schedule.setQuietHoursEnabled":
      return runtime.schedule.setQuietHoursEnabled(Boolean(params.enabled), action());
    case "schedule.addQuietHoursWindow":
      return runtime.schedule.addQuietHoursWindow(params.window, action());
    case "schedule.updateQuietHoursWindow":
      return runtime.schedule.updateQuietHoursWindow(String(params.id), params.patch, action());
    case "schedule.removeQuietHoursWindow":
      return runtime.schedule.removeQuietHoursWindow(String(params.id), action());
    case "schedule.handleNativeEvents":
      return await runtime.schedule.handleNativeEvents(params.events as any);

    // ── WorkItems ───────────────────────────────────────────────────────
    case "workItems.list":
      return runtime.workItems.list(params.filter);
    case "workItems.get": {
      const id = String(params.id ?? "");
      server.uiContext.selectedWorkItemId = id || undefined;
      return id ? runtime.workItems.get(id) : null;
    }
    case "workItems.create":
      return runtime.workItems.create(params.input, action());
    case "workItems.update":
      return runtime.workItems.update(String(params.id), params.patch, action());
    case "workItems.toggleCriterion":
      return runtime.workItems.toggleCriterion(
        String(params.id),
        String(params.criterionId),
        Boolean(params.done),
        action(),
        params.evidence ? String(params.evidence) : undefined,
      );
    case "workItems.addCriterion":
      return runtime.workItems.addCriterion(String(params.id), String(params.text), action());
    case "workItems.addNote":
      return runtime.workItems.addNote(String(params.id), String(params.text), action());
    case "workItems.delete":
      return runtime.workItems.delete(String(params.id), action());
    case "workItems.refreshCloudStatus":
      return await runtime.workItems.refreshCloudStatus(String(params.id), action());

    // ── App Updates ─────────────────────────────────────────────────────
    case "updates.check":
      return await runtime.updates.checkForUpdate({ manual: Boolean(params.manual) });
    case "updates.skipVersion":
      return runtime.updates.skipVersion(String(params.version));
    case "updates.unskipVersion":
      return runtime.updates.unskipVersion();
    case "updates.downloadApk":
      return await runtime.updates.downloadApk();
    case "updates.cancelDownload":
      runtime.updates.cancelDownload();
      return runtime.updates.snapshot();
    case "updates.installApk":
      return await runtime.updates.installDownloadedApk();
    case "updates.onForegroundResumed":
      await runtime.updates.onForegroundResumed();
      return { ok: true };
    case "proactive.submit":
      return await runtime.proactive.submit(params.event);
    case "updates.openInstallPermissionSettings":
      return await runtime.updates.openInstallPermissionSettings();

    case "localTts.refresh":
      return server.localTts.refresh();
    case "localTts.installPack":
      return await server.localTts.installPack(params.packId, params.options);
    case "localTts.cancelDownload":
      server.localTts.cancelDownload();
      return server.localTts.snapshot();
    case "localTts.removePack":
      return await server.localTts.removePack(params.packId);
    case "localTts.unloadModel":
      return await server.localTts.unloadModel();
    case "localTts.configure":
      return server.localTts.configure(params.patch ?? {});
    case "localTts.preview":
      return await server.localTts.preview(params.options);
    case "localTts.speak":
      return await server.localTts.speak(String(params.text ?? ""), params.options);
    case "localTts.stop":
      server.localTts.stop();
      return { ok: true };
    default:
      throw Object.assign(new Error(`Unknown RPC method: ${method}`), {
        stage: "runtime.rpc",
        code: "ERR_UNKNOWN_RPC_METHOD",
      });
  }
}
