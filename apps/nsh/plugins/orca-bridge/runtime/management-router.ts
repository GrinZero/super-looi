import {
  BridgeProtocolError,
  validateMobileManagementCall,
  type MobileScheduleCreateInput,
  type MobileScheduleUpdatePatch,
} from "@super-looi/orca-bridge-protocol";
import type { PluginManagementCapability, RemoteManagementOrigin } from "../../../runtime/plugins/contracts.js";
import { ORCA_BRIDGE_PLUGIN_ID } from "../manifest.js";

function buildRemoteOrigin(actorId: string, sessionId: string, reason: string): RemoteManagementOrigin {
  return {
    kind: "remote_management",
    pluginId: ORCA_BRIDGE_PLUGIN_ID,
    actorId: actorId || "paired_mac",
    sessionId,
    requestedAt: Date.now(),
    reason,
  };
}

export async function routeManagementRequest(options: {
  readonly management?: PluginManagementCapability;
  readonly method: string;
  readonly rawParams: Record<string, unknown>;
  readonly actorId: string;
  readonly mobileDeviceId?: string;
  readonly sessionId: string;
}): Promise<unknown> {
  const { management, method, rawParams, actorId, sessionId } = options;
  if (!management) {
    throw new BridgeProtocolError({
      stage: `mobile.route(${method})`,
      code: "ERR_MANAGEMENT_UNAVAILABLE",
      reason: "Host management capability is not granted to orca-bridge",
    });
  }
  const validated = validateMobileManagementCall(method, rawParams);
  const params = validated.params;
  switch (validated.method) {
    case "mobile.phone.run":
    case "mobile.phone.schedule":
    case "mobile.phone.status":
    case "mobile.phone.cancel":
      if (!management.phone || !actorId || actorId === "paired_mac" || params.mobileDeviceId !== options.mobileDeviceId) {
        throw new BridgeProtocolError({ stage: method, code: "ERR_PHONE_UNAVAILABLE", reason: "Check the paired phone and host version" });
      }
      return management.phone(method, params, buildRemoteOrigin(actorId, sessionId, method));
    case "mobile.overview.get":
      return management.getOverview();
    case "mobile.tasks.list":
      return management.listTasks({
        offset: Number(params.offset ?? 0),
        limit: Number(params.limit ?? 10),
        ...(typeof params.query === "string" ? { query: params.query } : {}),
        ...(typeof params.status === "string" ? { status: params.status } : {}),
      });
    case "mobile.tasks.get":
      return management.getTask(String(params.taskId));
    case "mobile.tasks.exportTrace":
      return management.exportTaskTrace(String(params.taskId));
    case "mobile.tasks.cancel":
      return management.cancelTask(
        String(params.taskId),
        buildRemoteOrigin(actorId, sessionId, "Cancelled from Orca Workbench"),
      );
    case "mobile.memory.list":
      return management.listMemory(String(params.dir ?? "."));
    case "mobile.memory.read":
      return management.readMemory(String(params.path));
    case "mobile.memory.search":
      return management.searchMemory(String(params.query), Number(params.limit ?? 20));
    case "mobile.workspace.list":
      return management.listWorkspace(String(params.dir ?? "."), Number(params.maxEntries ?? 500));
    case "mobile.workspace.read":
      return management.readWorkspaceFile(
        String(params.path),
        typeof params.maxBytes === "number" ? params.maxBytes : undefined,
      );
    case "mobile.workspace.readChunk":
      return management.readWorkspaceChunk(
        String(params.path),
        Number(params.offset ?? 0),
        Number(params.length ?? 1_048_576),
        params.mode === "preview" ? "preview" : "raw",
      );
    case "mobile.schedules.snapshot":
      return management.getSchedulesSnapshot();
    case "mobile.schedules.runs.list":
      return management.listScheduleRuns({
        ...(typeof params.ruleId === "string" ? { ruleId: params.ruleId } : {}),
        limit: Number(params.limit ?? 40),
      });
    case "mobile.schedules.create":
      return management.createScheduleRule(
        params as unknown as MobileScheduleCreateInput,
        buildRemoteOrigin(actorId, sessionId, "Created schedule rule from Orca"),
      );
    case "mobile.schedules.update":
      return management.updateScheduleRule(
        String(params.ruleId),
        params.patch as MobileScheduleUpdatePatch,
        buildRemoteOrigin(actorId, sessionId, "Updated schedule rule from Orca"),
      );
    case "mobile.schedules.setEnabled":
      return management.setScheduleRuleEnabled(
        String(params.ruleId),
        Boolean(params.enabled),
        buildRemoteOrigin(actorId, sessionId, "Toggled schedule rule from Orca"),
      );
    case "mobile.schedules.runNow":
      return management.runScheduleRuleNow(
        String(params.ruleId),
        buildRemoteOrigin(actorId, sessionId, "Triggered schedule rule from Orca"),
      );
    case "mobile.schedules.delete":
      return management.deleteScheduleRule(
        String(params.ruleId),
        buildRemoteOrigin(actorId, sessionId, "Deleted schedule rule from Orca"),
      );
    case "mobile.schedules.sync":
      return management.syncSchedules(
        buildRemoteOrigin(actorId, sessionId, "Synced workspace schedules from Orca"),
      );
  }
}
