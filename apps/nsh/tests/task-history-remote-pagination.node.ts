import assert from "node:assert/strict";
import { test } from "node:test";
import { createRemoteRuntimeBridge } from "../runtime/client/remote-runtime-adapter.js";
import type { RuntimeHydrationPayload } from "../runtime/rpc/protocol.js";
import { en, zh } from "../i18n/catalog.js";
import { bindLocale, t, translateMessage } from "../i18n/index.js";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function minimalHydration(
  initialTaskPage: { items: Array<Record<string, unknown>>; total: number; offset: number; hasMore?: boolean } = {
    items: [{ id: "task_initial", prompt: "initial task", state: "succeeded" }],
    total: 1,
    offset: 0,
    hasMore: false,
  },
): RuntimeHydrationPayload {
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
    taskPage: initialTaskPage,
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
      background: [],
    },
  };
}

test("remote history.fetchPage bypasses cachedTaskPageKey when force=true and caches otherwise", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let version = 1;
  const fakeClient = {
    call: async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      version += 1;
      return {
        items: [{ id: `task_v${version}`, prompt: `v${version}`, state: "succeeded" }],
        total: 1,
        offset: Number(params.offset ?? 0),
        hasMore: false,
      };
    },
  } as any;

  const bridge = createRemoteRuntimeBridge(fakeClient, minimalHydration(), {});

  // Initial key (0, 10, "", "all") is cached from hydration: non-forced fetchPage returns cached page without RPC.
  const cached = await bridge.runtime.agent.history.fetchPage(0, 10, { query: "", status: "all" });
  assert.equal(calls.length, 0);
  assert.equal(cached.items[0]?.id, "task_initial");

  // Forced refresh bypasses cache and triggers agent.historyPage every time.
  const firstForced = await bridge.runtime.agent.history.fetchPage(
    0,
    10,
    { query: "", status: "all" },
    { force: true },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, "agent.historyPage");
  assert.equal(firstForced.items[0]?.id, "task_v2");
  assert.equal(bridge.state.taskPage.items[0]?.id, "task_v2");

  const secondForced = await bridge.runtime.agent.history.fetchPage(
    0,
    10,
    { query: "", status: "all" },
    { force: true },
  );
  assert.equal(calls.length, 2);
  assert.equal(secondForced.items[0]?.id, "task_v3");
  assert.equal(bridge.state.taskPage.items[0]?.id, "task_v3");

  // Subsequent non-forced call with same key hits updated cache.
  const afterForcedCached = await bridge.runtime.agent.history.fetchPage(0, 10, { query: "", status: "all" });
  assert.equal(calls.length, 2);
  assert.equal(afterForcedCached.items[0]?.id, "task_v3");
});

test("remote history.fetchPage propagates errors and allows immediate retry recovery", async () => {
  let attempt = 0;
  const fakeClient = {
    call: async (_method: string, params: Record<string, unknown> = {}) => {
      attempt += 1;
      if (attempt === 1) {
        const err = new Error("RPC agent.historyPage timed out");
        (err as Error & { code?: string }).code = "ETIMEDOUT";
        throw err;
      }
      return {
        items: [{ id: "task_recovered", prompt: "recovered", state: "succeeded" }],
        total: 1,
        offset: Number(params.offset ?? 0),
        hasMore: false,
      };
    },
  } as any;

  const bridge = createRemoteRuntimeBridge(fakeClient, minimalHydration(), {});

  await assert.rejects(
    () => bridge.runtime.agent.history.fetchPage(0, 10, { query: "deploy", status: "all" }),
    /timed out/,
  );
  assert.equal(attempt, 1);

  // inFlightTaskPageKey was cleared on error so retry succeeds immediately.
  const recovered = await bridge.runtime.agent.history.fetchPage(
    0,
    10,
    { query: "deploy", status: "all" },
    { force: true },
  );
  assert.equal(attempt, 2);
  assert.equal(recovered.items[0]?.id, "task_recovered");
  assert.equal(bridge.state.taskPage.items[0]?.id, "task_recovered");
});

test("remote history.fetchPage discards stale out-of-order responses from updating cache state", async () => {
  const firstReq = createDeferred<any>();
  const secondReq = createDeferred<any>();
  let callIndex = 0;
  const fakeClient = {
    call: async () => {
      callIndex += 1;
      return callIndex === 1 ? firstReq.promise : secondReq.promise;
    },
  } as any;

  const bridge = createRemoteRuntimeBridge(fakeClient, minimalHydration(), {});

  const p1 = bridge.runtime.agent.history.fetchPage(0, 10, { query: "old", status: "all" });
  const p2 = bridge.runtime.agent.history.fetchPage(0, 10, { query: "new", status: "all" });

  // Newer request resolves first.
  secondReq.resolve({
    items: [{ id: "task_new", prompt: "new", state: "succeeded" }],
    total: 1,
    offset: 0,
    hasMore: false,
  });
  await p2;
  assert.equal(bridge.state.taskPage.items[0]?.id, "task_new");

  // Older request resolves later and must NOT overwrite bridge.state.taskPage.
  firstReq.resolve({
    items: [{ id: "task_old", prompt: "old", state: "succeeded" }],
    total: 1,
    offset: 0,
    hasMore: false,
  });
  await p1;
  assert.equal(bridge.state.taskPage.items[0]?.id, "task_new");
});

test("remote history.page remains backwards compatible and notifies history listeners", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const fakeClient = {
    call: async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      return {
        items: [{ id: "task_page_2", prompt: "page 2", state: "succeeded" }],
        total: 11,
        offset: Number(params.offset ?? 0),
        hasMore: false,
      };
    },
  } as any;

  const bridge = createRemoteRuntimeBridge(fakeClient, minimalHydration(), {});
  let notified = 0;
  const unsub = bridge.runtime.agent.history.subscribe((changed: boolean) => {
    if (changed) notified += 1;
  });

  const syncResult = bridge.runtime.agent.history.page(10, 10, { query: "", status: "all" });
  assert.equal(syncResult.items[0]?.id, "task_initial");

  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls.length, 1);
  assert.equal(notified, 1);
  assert.equal(bridge.state.taskPage.items[0]?.id, "task_page_2");
  unsub();
});

test("i18n catalog provides zh-CN and en-US entries for task history loading, error, and retry", () => {
  const keys = [
    "taskHistoryLoading",
    "taskHistoryLoadFailed",
    "taskHistoryLoadTimeout",
    "taskHistoryRetry",
  ] as const;

  for (const key of keys) {
    assert.ok(zh[key] && zh[key].length > 0, `Missing zh key ${key}`);
    assert.ok(en[key] && en[key].length > 0, `Missing en key ${key}`);
    assert.ok(!zh[key].includes("agent.historyPage"), `zh ${key} must not expose RPC name`);
    assert.ok(!en[key].includes("agent.historyPage"), `en ${key} must not expose RPC name`);
  }

  let currentLocale: "zh-CN" | "en-US" = "zh-CN";
  bindLocale(() => currentLocale);
  assert.equal(translateMessage("@looi:taskHistoryLoadFailed"), zh.taskHistoryLoadFailed);
  assert.equal(translateMessage("@looi:taskHistoryLoadTimeout"), zh.taskHistoryLoadTimeout);
  assert.equal(t("taskHistoryRetry"), zh.taskHistoryRetry);

  currentLocale = "en-US";
  assert.equal(translateMessage("@looi:taskHistoryLoadFailed"), en.taskHistoryLoadFailed);
  assert.equal(translateMessage("@looi:taskHistoryLoadTimeout"), en.taskHistoryLoadTimeout);
  assert.equal(t("taskHistoryRetry"), en.taskHistoryRetry);
});
