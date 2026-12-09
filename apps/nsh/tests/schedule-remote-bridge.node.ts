import assert from "node:assert/strict";
import { test } from "node:test";
import { createRemoteRuntimeBridge } from "../runtime/client/remote-runtime-adapter.js";
import type { RuntimeHydrationPayload } from "../runtime/rpc/protocol.js";

function minimalHydration(): RuntimeHydrationPayload {
  return {
    uiSessionId: "ui_test",
    watchesDevelopmentPackages: false,
    installedPluginUis: [],
    plugins: [],
    activeStage: null,
    resumableStage: null,
    llmCatalog: {},
    decision: { mode: "auto" },
    memoryDream: {},
    activeTasks: [],
    taskPage: { items: [], total: 0, offset: 0, limit: 20 },
    workItems: [],
    schedule: {
      rules: [],
      runs: [],
      settings: { quietHours: [] },
      permissionStatus: { notification: "granted", exactAlarmAllowed: true, exactAlarmDegraded: false },
    },
    scheduleExactAlarm: null,
    pendingInteractions: [],
    homeConfiguration: {},
    homeConnection: null,
    homeDashboard: null,
    bodyConfiguration: {},
    bodyStatus: { connected: false },
    voiceState: { phase: "idle" },
    voiceConfig: {},
    cascadedConfig: {},
    cascadedModels: {},
    appUpdate: { status: "idle" },
    videoLogin: {},
    videoAuth: { authorized: false },
    systemPermissions: {
      calendar: "undetermined",
      notification: "granted",
      camera: "undetermined",
    },
    toolInventory: {
      voice: [],
      foreground: [],
      scheduled: [],
    },
  };
}

test("remote runtime schedule.handleNativeEvents returns object and forwards RPC payload", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let nextResult: unknown = { tappedRule: { id: "rule_42", title: "晨间播报" } };
  const fakeClient = {
    call: async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      return nextResult;
    },
  } as any;

  const bridge = createRemoteRuntimeBridge(fakeClient, minimalHydration(), {});
  const first = await (bridge.runtime.schedule as any).handleNativeEvents();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, "schedule.handleNativeEvents");
  assert.equal(first.tappedRule?.id, "rule_42");

  // Even if RPC returns undefined/null, bridge must return an object (never undefined) so `handled.tappedRule` never throws.
  nextResult = undefined;
  const second = await (bridge.runtime.schedule as any).handleNativeEvents();
  assert.deepEqual(second, {});
});
