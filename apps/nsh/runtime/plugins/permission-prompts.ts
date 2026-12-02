import type { PluginEvent, PluginPermissionRequest } from "./shared-types.js";

export interface PendingPluginPermission extends PluginPermissionRequest {
  pluginId: string;
  dismissed: boolean;
  operations: string[];
}

type Update = Extract<PluginEvent, { type: "permission_changed" }>;

export function updatePermissionPrompts(current: readonly PendingPluginPermission[], event: Update): PendingPluginPermission[] {
  const next: PendingPluginPermission[] = [];
  let matched = false;
  for (const item of current) {
    if (item.pluginId !== event.pluginId) {
      next.push(item);
      continue;
    }
    if (event.request && item.key === event.request.key) {
      next.push({ ...item, ...event.request, operations: [...new Set([...item.operations, event.operation])] });
      matched = true;
    } else {
      const operations = item.operations.filter(op => op !== event.operation);
      if (operations.length) next.push({ ...item, operations });
    }
  }
  if (event.request && !matched) next.push({ ...event.request, pluginId: event.pluginId, dismissed: false, operations: [event.operation] });
  return next;
}
