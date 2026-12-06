import {
  BridgeProtocolError,
  validateMobileManagementCall,
} from "@super-looi/orca-bridge-protocol";
import type { PluginManagementCapability, RemoteManagementOrigin } from "../../../runtime/plugins/contracts.js";
import { ORCA_BRIDGE_PLUGIN_ID } from "../manifest.js";

export async function routeManagementRequest(options: {
  readonly management?: PluginManagementCapability;
  readonly method: string;
  readonly rawParams: Record<string, unknown>;
  readonly actorId: string;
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
    case "mobile.overview.get":
      return management.getOverview();
    case "mobile.tasks.list":
      return management.listTasks({
        offset: Number(params.offset ?? 0),
        limit: Number(params.limit ?? 10),
      });
    case "mobile.tasks.get":
      return management.getTask(String(params.taskId));
    case "mobile.tasks.exportTrace":
      return management.exportTaskTrace(String(params.taskId));
    case "mobile.tasks.cancel": {
      const origin: RemoteManagementOrigin = {
        kind: "remote_management",
        pluginId: ORCA_BRIDGE_PLUGIN_ID,
        actorId: actorId || "paired_mac",
        sessionId,
        requestedAt: Date.now(),
        reason: "Cancelled from Orca Sidebar Panel",
      };
      return management.cancelTask(String(params.taskId), origin);
    }
    case "mobile.memory.list":
      return management.listMemory(String(params.dir ?? "."));
    case "mobile.memory.read":
      return management.readMemory(String(params.path));
    case "mobile.memory.search":
      return management.searchMemory(String(params.query), Number(params.limit ?? 20));
    case "mobile.workspace.list":
      return management.listWorkspace(String(params.dir ?? "."), Number(params.maxEntries ?? 500));
    case "mobile.workspace.read":
      return management.readWorkspaceFile(String(params.path));
    case "mobile.workspace.readChunk":
      return management.readWorkspaceChunk(
        String(params.path),
        Number(params.offset ?? 0),
        Number(params.length ?? 1_048_576),
      );
  }
}
