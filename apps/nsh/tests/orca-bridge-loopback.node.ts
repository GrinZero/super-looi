import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { Vault } from "../runtime/vault.js";
import type { PluginWebSocketConnection } from "../runtime/plugins/shared-types.js";
import { PluginHost } from "../runtime/plugins/host.js";
import type { PluginContext } from "../runtime/plugins/contracts.js";
import { createEffectScope } from "../runtime/plugins/effect-scope.js";
import { AgentRuntime } from "../runtime/agent/runtime.js";
import { MobileManagementFacade, createManagementCapability } from "../runtime/management.js";
import { SqliteRuntimeStore } from "@super-looi/runtime/storage";
import { createLangfuseTracer } from "@super-looi/runtime/telemetry";
import { ProactiveAnnouncer, type ProactiveSpeakRequest } from "@super-looi/runtime/proactive";
import { orcaBridgeDefinition } from "../plugins/orca-bridge/runtime/index.js";
import { TaskNotifier } from "../plugins/orca-bridge/runtime/task-notifier.js";
import type { OrcaBridgePluginState } from "../plugins/orca-bridge/contracts.js";
import * as macWorkerMod from "../../../integrations/orca-plugin/src/worker.js";

const macWorkerAny = ((macWorkerMod as any).default && typeof (macWorkerMod as any).default === "object"
  ? (macWorkerMod as any).default
  : macWorkerMod) as typeof macWorkerMod;
const activateMacWorker = macWorkerAny.default;
const deactivateMacWorker = macWorkerAny.deactivate;
const __setWorkerTestHooks = macWorkerAny.__setWorkerTestHooks;

function createMemoryVault(): Vault {
  const map = new Map<string, string>();
  return {
    get: (k) => map.get(k) ?? null,
    set: (k, v) => map.set(k, v),
    remove: (k) => map.delete(k),
  };
}

async function nativeConnectWebSocket(url: string): Promise<PluginWebSocketConnection> {
  const ws = new WebSocket(url);
  const queue: Array<string | Uint8Array | null> = [];
  const waiters: Array<(val: string | Uint8Array | null) => void> = [];
  let closed = false;
  let closeCode: number | null = null;
  let closeReason: string | null = null;

  const push = (val: string | Uint8Array | null) => {
    const w = waiters.shift();
    if (w) w(val);
    else queue.push(val);
  };

  ws.addEventListener("message", async (evt) => {
    if (typeof evt.data === "string") push(evt.data);
    else if (evt.data instanceof Blob) push(new Uint8Array(await evt.data.arrayBuffer()));
    else if (evt.data instanceof ArrayBuffer) push(new Uint8Array(evt.data));
  });
  ws.addEventListener("close", (evt) => {
    closed = true;
    closeCode = evt.code;
    closeReason = evt.reason || null;
    while (waiters.length > 0) waiters.shift()!(null);
  });

  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error(`WebSocket connect failed: ${url}`)), { once: true });
  });

  return {
    write: async (data) => {
      if (closed) throw new Error("Socket closed");
      ws.send(typeof data === "string" ? data : new Uint8Array(data));
    },
    read: () => {
      if (queue.length > 0) return Promise.resolve(queue.shift()!);
      if (closed) return Promise.resolve(null);
      return new Promise((resolve) => waiters.push(resolve));
    },
    close: async (code, reason) => {
      if (closed) return;
      closed = true;
      closeCode = code ?? 1000;
      closeReason = reason ?? null;
      try {
        ws.close(code ?? 1000, reason?.slice(0, 120) ?? undefined);
      } catch {
        // ignore
      }
      while (waiters.length > 0) waiters.shift()!(null);
    },
    get closeCode() {
      return closeCode;
    },
    get closeReason() {
      return closeReason;
    },
  };
}

function createFakeOrcaWorkerHost() {
  const storage = new Map<string, unknown>();
  const secrets = new Map<string, string>();
  const settings: Record<string, unknown> = {
    port: 0,
    bindHost: "127.0.0.1",
    allowRemoteControl: true,
    pairingTtlSeconds: 300,
  };
  const panelHandlers = new Map<string, (input: any, ctx: any) => Promise<any>>();
  const eventHandlers = new Map<string, Array<(payload: any) => any>>();
  const statusUpdates: Array<Record<string, unknown>> = [];
  const hostCalls: Array<{ method: string; params: unknown }> = [];
  let allowRemoteControl = true;
  let taskTitle: string | null = null;

  const api: any = {
    api: { major: 1, minor: 10 },
    commands: { register: () => ({ dispose() {} }) },
    events: {
      on: (evt: string, fn: (payload: any) => any) => {
        const list = eventHandlers.get(evt) ?? [];
        list.push(fn);
        eventHandlers.set(evt, list);
        return { dispose() {} };
      },
    },
    hooks: { on: () => ({ dispose() {} }) },
    host: {
      has: () => true,
      call: async (method: string, params: any) => {
        hostCalls.push({ method, params });
        if (method === "statusBar.update") {
          statusUpdates.push(params);
          return { ok: true };
        }
        if (method === "workspace.list") {
          return {
            workspaces: [{ id: "ws-loop", kind: "worktree", name: "super-looi", path: "/repo", branch: "feat/49", hostId: "local" }],
            truncated: false,
          };
        }
        if (method === "workspace.readContext") {
          return { workspaceId: "ws-loop", branch: "feat/49", displayName: "super-looi", terminals: [{ id: "term-1", title: "zsh" }] };
        }
        if (method === "agents.list") return { agents: [{
          terminalId: "term-1", title: "Claude", agent: "claude", state: taskTitle ? "working" : "done", stateStartedAt: 1,
          task: taskTitle ? { title: taskTitle } : null,
        }] };
        if (method === "workspace.open") return { opened: true };
        if (method === "notifications.show") return { delivered: true };
        return {};
      },
    },
    panels: {
      handle: (name: string, fn: (input: any, ctx: any) => Promise<any>) => {
        panelHandlers.set(name, fn);
        return { dispose() {} };
      },
      post: () => {},
    },
    storage: {
      get: async (k: string) => storage.get(k) ?? null,
      set: async (k: string, v: unknown) => { storage.set(k, v); },
      delete: async (k: string) => { storage.delete(k); },
      keys: async () => [...storage.keys()],
      onDidChange: () => ({ dispose() {} }),
    },
    settings: {
      get: async (k?: string) => (k ? (k === "allowRemoteControl" ? allowRemoteControl : settings[k]) : { ...settings, allowRemoteControl }),
      set: async (k: string, v: unknown) => { settings[k] = v; },
      onDidChange: () => ({ dispose() {} }),
    },
    secrets: {
      get: async (k: string) => secrets.get(k) ?? null,
      set: async (k: string, v: string) => { secrets.set(k, v); },
      delete: async (k: string) => { secrets.delete(k); },
    },
    grantedCapabilities: ["storage:own", "secrets:own", "settings:own", "workspace:read", "workspace:write", "agent:read", "agent:launch", "terminal:read", "notifications:show"],
    log: () => {},
  };

  return {
    api,
    setTaskTitle(title: string | null) { taskTitle = title; },
    emitStatus(payload: Record<string, unknown>) {
      for (const handler of eventHandlers.get("agent.status.changed") ?? []) {
        handler({ workspaceId: "ws-loop", receivedAt: Date.now(), ...payload });
      }
    },
    requestPanel: (name: string, input?: unknown) =>
      panelHandlers.get(name)!(input, { panel: { id: "p1", surface: "panel", contributionId: "control" }, signal: new AbortController().signal }),
    setAllowRemoteControl: (val: boolean) => { allowRemoteControl = val; },
    statusUpdates,
    hostCalls,
  };
}

test("Orca notices use Decision API, never alter face expression, support manual speech/dismiss, and handle fallback errors transparently", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const scope = createEffectScope("orca-notices");
  t.after(() => scope.dispose());
  let state = {
    notifications: { mode: "smart" as const },
    connectionState: "connected",
  } as OrcaBridgePluginState;
  const spoken: Array<{ rawSummary: string; contract: string; followUpExpected?: boolean }> = [];
  const decisionCalls: Array<Record<string, unknown>> = [];
  const faceExpressions: Array<string | null> = [];
  const lastErrors: Array<unknown> = [];
  let quiet = false;
  let cancelled = false;
  let finishSpeech!: () => void;
  let nextDecision: () => Promise<any> = async () => ({
    model: "jev-fast-1",
    answers: {
      delivery: {
        type: "choice",
        choice: "speak_now",
        confidence: 0.92,
        probabilities: { speak_now: 0.92, visual_only: 0.06, silent_log: 0.02 },
      },
      followUp: { type: "noul", noul: 0.84 },
    },
  });

  const notifier = new TaskNotifier({
    scope,
    getState: () => state,
    setState: (update) => { state = typeof update === "function" ? update(state) : update; },
    setLastError: (err) => { lastErrors.push(err); },
    face: {
      registerExpression: () => { throw new Error("Must not register expression"); },
      acquireLease: () => ({
        setExpression: (value) => faceExpressions.push(value),
        setGaze() {},
        triggerBlink() {},
        release() {},
      }),
    },
    ai: {
      isQuietHoursNow: () => quiet,
      decide: async (request) => {
        decisionCalls.push(request.state as Record<string, unknown>);
        return nextDecision();
      },
      proposeAnnouncement: ({ rawSummary, contract, followUpExpected, signal }) => new Promise((resolve) => {
        spoken.push({ rawSummary, contract, followUpExpected });
        finishSpeech = () => resolve({
          spoken: true,
          action: "speak_now",
          reason: "delivered",
          channel: "active_session",
          followUpExpected: Boolean(followUpExpected),
        });
        signal?.addEventListener("abort", () => {
          cancelled = true;
          resolve({ spoken: false, action: "silent_record", reason: "cancelled", channel: "none", followUpExpected: false });
        });
      }),
    },
  } as PluginContext<OrcaBridgePluginState>);

  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };
  // 1. Smart mode with Decision API choosing speak_now + followUp
  const task = { taskId: "1", status: "needs_input", title: "发布前确认", summary: "Claude", timestamp: Date.now() } as const;
  notifier.receive(task);
  t.mock.timers.tick(1200);
  await flushMicrotasks();
  assert.equal(decisionCalls.length, 1);
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0]?.contract, "user_delegated");
  assert.equal(spoken[0]?.followUpExpected, true);
  assert.equal(state.taskBanner?.speechPhase, "speaking");
  assert.equal(state.taskBanner?.decision?.source, "decision_api");
  assert.equal(state.taskBanner?.decision?.model, "jev-fast-1");
  assert.equal(state.taskBanner?.decision?.confidence, 0.92);
  assert.equal(faceExpressions.length, 0);

  finishSpeech();
  await Promise.resolve();
  assert.equal(state.taskBanner?.speechPhase, "spoken");

  // 2. Dismiss clears banner immediately
  notifier.dismiss();
  assert.equal(state.taskBanner, undefined);

  // 3. Decision API choosing visual_only shows banner without auto-speaking, manual speak works & stop aborts
  nextDecision = async () => ({
    model: "jev-fast-1",
    answers: {
      delivery: {
        type: "choice",
        choice: "visual_only",
        confidence: 0.88,
        probabilities: { speak_now: 0.08, visual_only: 0.88, silent_log: 0.04 },
      },
      followUp: { type: "noul", noul: 0.12 },
    },
  });
  notifier.receive({ taskId: "2", status: "completed", title: "格式化代码", summary: "Codex", timestamp: Date.now() });
  t.mock.timers.tick(4500);
  await flushMicrotasks();
  assert.equal(state.taskBanner?.tasks[0]?.title, "格式化代码");
  assert.equal(state.taskBanner?.speechPhase, "skipped");
  assert.equal(state.taskBanner?.decision?.action, "visual_only");
  assert.equal(spoken.length, 1);

  notifier.speakCurrent();
  assert.equal(state.taskBanner?.speechPhase, "speaking");
  assert.equal(spoken.length, 2);
  assert.equal(spoken[1]?.contract, "user_explicit");
  notifier.stopSpeech();
  assert.equal(cancelled, true);
  assert.equal(state.taskBanner?.speechPhase, "idle");

  // 4. Decision API choosing high-confidence silent_log suppresses routine completion banner
  notifier.dismiss();
  nextDecision = async () => ({
    model: "jev-fast-1",
    answers: {
      delivery: {
        type: "choice",
        choice: "silent_log",
        confidence: 0.91,
        probabilities: { speak_now: 0.02, visual_only: 0.07, silent_log: 0.91 },
      },
      followUp: { type: "noul", noul: 0.05 },
    },
  });
  notifier.receive({ taskId: "3", status: "completed", title: "后台心跳同步", summary: "", timestamp: Date.now() });
  t.mock.timers.tick(4500);
  await flushMicrotasks();
  assert.equal(state.taskBanner, undefined);

  // 5. Decision API failure preserves real error stage/code and falls back to ProactiveAnnouncer (external_push)
  nextDecision = async () => {
    throw Object.assign(new Error("Upstream decision 503"), { stage: "decision.response", code: 503 });
  };
  notifier.receive({ taskId: "4", status: "failed", title: "iOS 打包", summary: "codesign failed", timestamp: Date.now() });
  t.mock.timers.tick(4500);
  await flushMicrotasks();
  assert.equal(state.taskBanner?.decision?.source, "proactive_fallback");
  assert.equal(state.taskBanner?.decision?.error?.stage, "decision.response");
  assert.equal(String(state.taskBanner?.decision?.error?.code), "503");
  assert.equal(spoken.length, 3);
  assert.equal(spoken[2]?.contract, "external_push");
  assert.ok(lastErrors.length >= 1);

  // 6. Quiet hours keeps visual strip quiet without calling Decision API or speech
  notifier.dismiss();
  quiet = true;
  notifier.receive({ taskId: "5", status: "completed", title: "夜间构建", summary: "", timestamp: Date.now() });
  t.mock.timers.tick(4500);
  await Promise.resolve();
  assert.equal(state.taskBanner?.decision?.source, "quiet_hours");
  assert.equal(state.taskBanner?.speechPhase, "skipped");
  assert.equal(spoken.length, 3);

  // 7. Silent mode during in-flight Decision API evaluation preserves normal completion as visual strip without double speech
  quiet = false;
  state = { ...state, notifications: { mode: "smart" } };
  notifier.settingsChanged();
  notifier.dismiss();
  let resolveSlowDecision!: (val: any) => void;
  nextDecision = () => new Promise((resolve) => { resolveSlowDecision = resolve; });
  notifier.receive({ taskId: "6", status: "completed", title: "文档同步", summary: "", timestamp: Date.now() });
  t.mock.timers.tick(4500);
  await Promise.resolve();
  assert.equal(state.taskBanner, undefined);
  state = { ...state, notifications: { mode: "silent" } };
  notifier.settingsChanged();
  assert.equal(state.taskBanner?.tasks[0]?.title, "文档同步");
  assert.equal(state.taskBanner?.decision?.source, "user_silent");
  assert.equal(state.taskBanner?.speechPhase, "idle");
  resolveSlowDecision({
    model: "jev-fast-1",
    answers: {
      delivery: { type: "choice", choice: "speak_now", confidence: 0.99, probabilities: { speak_now: 0.99, visual_only: 0.01, silent_log: 0 } },
      followUp: { type: "noul", noul: 0.1 },
    },
  });
  await flushMicrotasks();
  assert.equal(spoken.length, 3);

  // 8. Manual speak during urgent Decision API evaluation cancels stale evaluation and prevents duplicate speech
  notifier.dismiss();
  state = { ...state, notifications: { mode: "smart" } };
  notifier.settingsChanged();
  let resolveUrgentDecision!: (val: any) => void;
  nextDecision = () => new Promise((resolve) => { resolveUrgentDecision = resolve; });
  notifier.receive({ taskId: "7", status: "needs_input", title: "线上迁移审批", summary: "Claude", timestamp: Date.now() });
  t.mock.timers.tick(4500);
  await Promise.resolve();
  assert.equal(state.taskBanner?.speechPhase, "evaluating");
  notifier.speakCurrent();
  assert.equal(state.taskBanner?.speechPhase, "speaking");
  assert.equal(spoken.length, 4);
  resolveUrgentDecision({
    model: "jev-fast-1",
    answers: {
      delivery: { type: "choice", choice: "speak_now", confidence: 0.95, probabilities: { speak_now: 0.95, visual_only: 0.05, silent_log: 0 } },
      followUp: { type: "noul", noul: 0.9 },
    },
  });
  await flushMicrotasks();
  assert.equal(spoken.length, 4);

  notifier.setForeground(false);
  assert.equal(state.taskBanner, undefined);
  assert.equal(faceExpressions.length, 0);
});

test("End-to-end encrypted WebSocket loopback between mobile orca-bridge and desktop Orca worker", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "looi-loopback-"));
  const workspaceRoot = path.join(tmp, "workspace");
  const stateDir = path.join(tmp, "agent");
  fs.mkdirSync(path.join(workspaceRoot, "schedules/daily"), { recursive: true });
  fs.mkdirSync(path.join(stateDir, "memory"), { recursive: true });
  fs.writeFileSync(path.join(stateDir, "memory/memory.md"), "# Index\n- 横屏调试规范\n");
  fs.writeFileSync(path.join(workspaceRoot, "schedules/daily/rule.json"), JSON.stringify({ id: "daily" }));

  const macHost = createFakeOrcaWorkerHost();
  __setWorkerTestHooks({
    cliRunner: async (args) => ({ stdout: JSON.stringify({ ok: true, result: { args } }), stderr: "" }),
  });
  await activateMacWorker(macHost.api);

  const db = new DatabaseSync(path.join(tmp, "looi.sqlite"));
  const store = new SqliteRuntimeStore(db);
  db.exec(
    "CREATE TABLE IF NOT EXISTS home_action_evidence (request_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, evidence TEXT NOT NULL)",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS body_action_evidence (request_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, evidence TEXT NOT NULL)",
  );
  const tracer = createLangfuseTracer({});
  const vault = createMemoryVault();
  let runtimeClosed = false;
  let cancelledId: string | undefined;

  let facade!: MobileManagementFacade;
  const speech: ProactiveSpeakRequest[] = [];
  const expressions: Array<string | null> = [];
  let extraVisuals = 0;
  const announcer = new ProactiveAnnouncer({
    getHostState: () => ({
      foregroundActive: true, isQuietHoursNow: false, exclusiveStagePluginId: null,
      voicePhase: "listening", language: "zh-CN",
    }),
    delivery: {
      recordContext() {},
      showVisual() { extraVisuals++; },
      speak: async (request) => {
        speech.push(request);
        return { completed: true, channel: "active_session" };
      },
    },
  });
  t.after(() => announcer.close());
  const host = new PluginHost(db, [orcaBridgeDefinition()], {
    vault,
    aiBridge: {
      decide: async (_pluginId, req) => {
        const st = req.state as { primaryStatus?: string };
        return {
          model: "jev-loopback-1",
          answers: {
            delivery: {
              type: "choice",
              choice: st.primaryStatus === "completed" ? "visual_only" : "speak_now",
              confidence: 0.94,
              probabilities: { speak_now: 0.94, visual_only: 0.05, silent_log: 0.01 },
            },
            followUp: { type: "noul", noul: 0.8 },
          },
        };
      },
      proposeAnnouncement: ({ proposal, pluginId }) => announcer.submit({ ...proposal, source: `plugin:${pluginId}` }),
    },
    createFaceCapability: () => ({
      registerExpression: () => { throw new Error("Unexpected custom expression"); },
      acquireLease: () => ({
        setExpression: (value) => expressions.push(value),
        setGaze() {}, triggerBlink() {}, release() {},
      }),
    }),
    connectWebSocket: nativeConnectWebSocket,
    createManagementCapability: (manifest, scope) => createManagementCapability(manifest, scope, () => facade),
  });

  const agent = new AgentRuntime({
    vault,
    database: db,
    storage: store,
    tracer,
    workspaceRoot,
    stateDirectory: stateDir,
    uiSessionId: "ui_loopback",
    assertUiAction: () => {},
    redactSecrets: (s) => s,
    isClosed: () => runtimeClosed,
    beforeToolCall: (call) =>
      host.ai.evaluateToolCall({
        channel: "task",
        sessionId: call.sessionId,
        toolName: call.toolName,
        approvalMode: call.approvalMode,
        arguments: call.arguments,
        scheduleExecutionPolicy: call.scheduleExecutionPolicy,
      }),
    resolveTaskTools: (ctx) => host.contribution(ctx),
  });
  // Seed one task & wrap cancelTask
  store.tasks.save({
    id: "task_cancel_1",
    prompt: "Long job",
    state: "running",
    createdAt: 1000,
    updatedAt: 1000,
    steps: [],
    lane: "foreground",
  } as any);
  const agentAdapter = Object.assign(Object.create(agent), {
    defaultApprovalMode: () => agent.defaultApprovalMode(),
    activeConversationId: () => agent.activeConversationId(),
    isForegroundBusy: () => agent.isForegroundBusy(),
    activeForegroundTaskId: () => agent.activeForegroundTaskId(),
    activePluginTaskCount: () => agent.activePluginTaskCount(),
    history: agent.history,
    cancelTask: async (id: string) => {
      cancelledId = id;
      return { state: "cancelled", confirmed: true, runtimeExited: true } as const;
    },
  });
  facade = new MobileManagementFacade({
    agent: agentAdapter,
    schedule: { snapshotSync: () => ({ rules: [] }) },
    workspaceRoot,
    stateDirectory: stateDir,
    isClosed: () => runtimeClosed,
    redactSecrets: (s) => s,
  });

  t.after(async () => {
    runtimeClosed = true;
    await host.close();
    await agent.close();
    store.close();
    await deactivateMacWorker();
    __setWorkerTestHooks({});
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  await host.startStartupPlugins();

  // 1. Pair using Mac-generated code
  const pairSnap = await macHost.requestPanel("bridge.startPairing", {});
  assert.ok(pairSnap.pairing?.code);
  const mobileState = await host.sendCommand<any, any>("orca-bridge", {
    type: "pair_with_code",
    code: pairSnap.pairing.code,
  });
  assert.equal(mobileState.connectionState, "connected");
  assert.equal(mobileState.paired, true);

  const banner = () => (host.snapshot("orca-bridge").state as OrcaBridgePluginState).taskBanner;
  assert.equal(mobileState.notifications.mode, "smart");
  // Legacy "both" normalizes cleanly to "smart"
  const afterLegacy = await host.sendCommand<any, any>("orca-bridge", { type: "set_notifications", patch: { mode: "both" } });
  assert.equal(afterLegacy.notifications.mode, "smart");
  const done = { paneKey: "a", terminalId: "term-1", state: "done", mainAgent: { state: "done", outcome: "success", stateStartedAt: 10 } };
  macHost.api.api.minor = 9;
  macHost.setTaskTitle("运行测试");
  macHost.emitStatus({ paneKey: "a", terminalId: "term-1", workspaceListId: "ws-loop", state: "working" });
  assert.deepEqual(macHost.hostCalls.at(-1), { method: "agents.list", params: undefined });
  macHost.setTaskTitle(null);
  macHost.emitStatus(done);
  macHost.emitStatus(done);
  macHost.api.api.minor = 10;
  macHost.emitStatus({ paneKey: "b", terminalId: "term-2", title: "发布", state: "done", mainAgent: { state: "done", outcome: "failure", stateStartedAt: 11 } });
  macHost.emitStatus({ paneKey: "b", terminalId: "term-2", workspaceListId: "ws-loop", state: "working" });
  assert.deepEqual(macHost.hostCalls.at(-1), { method: "agents.list", params: { workspaceId: "ws-loop" } });
  macHost.emitStatus({ paneKey: "c", title: "合并", state: "blocked" });
  macHost.emitStatus({ paneKey: "d", state: "done", mainAgent: { state: "done", outcome: "cancellation", stateStartedAt: 12 } });
  macHost.emitStatus({ paneKey: "e", state: "done" });
  macHost.emitStatus({ paneKey: "f", state: "done", mainAgent: { state: "done", stateStartedAt: 13 } });
  for (let i = 0; i < 100 && (!banner() || banner()?.speechPhase === "evaluating" || banner()?.speechPhase === "speaking"); i++) {
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  const tasks = banner()?.tasks ?? [];
  assert.deepEqual(tasks.map((task) => task.status).sort(), ["completed", "failed", "needs_input"]);
  const completed = tasks.find((task) => task.taskId === "term-1");
  assert.equal(completed?.title, "运行测试");
  assert.equal(completed?.summary, "Claude");
  assert.equal(expressions.length, 0);
  assert.equal(banner()?.decision?.source, "decision_api");
  assert.equal(banner()?.decision?.model, "jev-loopback-1");
  assert.equal(banner()?.speechPhase, "spoken");
  assert.equal(speech.length, 1);
  assert.equal(extraVisuals, 0);
  assert.equal(speech[0].voiceOnly, true);
  assert.equal(speech[0].followUpExpected, true);
  assert.equal(speech[0].delivery, "when_idle");
  assert.equal(speech[0].respectQuietHours, true);
  assert.match(speech[0].spokenText, /1 项等你确认，1 项失败，1 项已完成/);
  await host.sendCommand("orca-bridge", { type: "set_notifications", patch: { mode: "off" } });
  assert.equal(banner(), undefined);
  assert.equal(expressions.length, 0);

  // 2. Verify L1 tool call over encrypted WebSocket
  const tools = host.contribution({
    taskId: "t1",
    workspaceRoot,
    approvalMode: "ask",
    commandTimeoutMs: 10_000,
  }).tools;
  const wsListTool = tools.find((x) => x.name === "orca_workspace_list")!;
  const cliStatusTool = tools.find((x) => x.name === "orca_cli_status")!;
  const openWsTool = tools.find((x) => x.name === "orca_workspace_open")!;
  assert.equal(tools.some((x) => x.name === "orca_exec"), false);

  const wsRes = await wsListTool.execute("c1", { includeStatus: true }, new AbortController().signal);
  assert.equal((wsRes.details as any).workspaces[0].id, "ws-loop");
  const cliRes = await cliStatusTool.execute("c2", {}, new AbortController().signal);
  assert.deepEqual((cliRes.details as any).result.args, ["status", "--json"]);

  // 3. Verify L2 interception: ask & local_auto prompt by default; local_auto allows when trusted
  assert.equal(
    (await host.ai.evaluateToolCall({ channel: "task", toolName: "orca_workspace_open", approvalMode: "ask", arguments: { workspaceId: "ws-loop" } }))?.decision,
    "ask",
  );
  assert.equal(
    (await host.ai.evaluateToolCall({ channel: "task", toolName: "orca_workspace_open", approvalMode: "local_auto", arguments: { workspaceId: "ws-loop" } }))?.decision,
    "ask",
  );
  await host.sendCommand("orca-bridge", { type: "set_trust_l2", trust: true });
  assert.equal(
    (await host.ai.evaluateToolCall({ channel: "task", toolName: "orca_workspace_open", approvalMode: "local_auto", arguments: { workspaceId: "ws-loop" } }))?.decision,
    "allow",
  );
  const openRes = await openWsTool.execute("c3", { workspaceId: "ws-loop" }, new AbortController().signal);
  assert.equal((openRes.details as any).opened, true);

  // Unknown / L4 tool denied
  const denyRes = await host.ai.evaluateToolCall({ channel: "task", toolName: "orca_exec", approvalMode: "yolo", arguments: {} });
  assert.equal(denyRes?.decision, "deny");
  assert.equal((denyRes as any).code, "ERR_RISK_TIER_DENIED");

  // Mac-side allowRemoteControl=false rejects L2
  macHost.setAllowRemoteControl(false);
  const blockedByMac = await openWsTool.execute("c4", { workspaceId: "ws-loop" }, new AbortController().signal);
  assert.equal(blockedByMac.isError, true);
  assert.equal((blockedByMac.details as any).error.code, "ERR_REMOTE_CONTROL_DISABLED");

  // 4. Mac Panel requests Mobile management APIs across encrypted tunnel
  const overview = await macHost.requestPanel("mobile.overview.get");
  assert.equal(overview.tasksTotal, 1);

  const tasksPage = await macHost.requestPanel("mobile.tasks.list", { offset: 0, limit: 10 });
  assert.equal(tasksPage.items[0].id, "task_cancel_1");

  const exportedTrace = await macHost.requestPanel("mobile.tasks.exportTrace", { taskId: "task_cancel_1" });
  assert.equal(exportedTrace.schemaVersion, 1);
  assert.equal(exportedTrace.meta.taskId, "task_cancel_1");
  assert.equal(exportedTrace.sessionTranscript.status, "missing");
  assert.equal(exportedTrace.sessionTranscript.code, "ERR_SESSION_ID_MISSING");

  const cancelResult = await macHost.requestPanel("mobile.tasks.cancel", { taskId: "task_cancel_1" });
  assert.equal(cancelResult.state, "cancelled");
  assert.equal(cancelledId, "task_cancel_1");

  const memSearch = await macHost.requestPanel("mobile.memory.search", { query: "横屏" });
  assert.equal(memSearch.hits.length, 1);

  const wsDir = await macHost.requestPanel("mobile.workspace.list", { dir: "." });
  const schedItem = wsDir.entries.find((e: any) => e.path === "schedules");
  assert.equal(schedItem.protectedSystemDir, true);

  const schedRead = await macHost.requestPanel("mobile.workspace.read", { path: "schedules/daily/rule.json" });
  assert.equal(schedRead.protectedSystemDir, true);

  // 5. Background plugin lane automatically rejects L2 approval requests and records blockedApprovals
  await host.sendCommand("orca-bridge", { type: "set_trust_l2", trust: false });
  await agent.models.saveApiKey(
    {
      providerId: "custom",
      apiKey: "sk-loopback-test-1234",
      modelId: "mock-gpt",
      custom: {
        api: "openai-completions",
        baseUrl: "https://mock-orca-loopback.local/v1",
        modelId: "mock-gpt",
      },
      setActive: true,
    },
    {
      event_id: "evt_loopback",
      ui_session_id: "ui_loopback",
      kind: "tap",
      captured_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    },
  );
  let llmCall = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    llmCall++;
    const events = llmCall === 1
      ? [
          {
            id: "chat_0",
            object: "chat.completion.chunk",
            choices: [{
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [{
                  index: 0,
                  id: "tc_search_1",
                  type: "function",
                  function: { name: "tool_search", arguments: JSON.stringify({ query: "orca_workspace_open" }) },
                }],
              },
              finish_reason: null,
            }],
          },
          { id: "chat_0", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
          "[DONE]",
        ]
      : llmCall === 2
      ? [
          {
            id: "chat_1",
            object: "chat.completion.chunk",
            choices: [{
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [{
                  index: 0,
                  id: "tc_open_1",
                  type: "function",
                  function: { name: "orca_workspace_open", arguments: JSON.stringify({ workspaceId: "ws-loop" }) },
                }],
              },
              finish_reason: null,
            }],
          },
          { id: "chat_1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
          "[DONE]",
        ]
      : [
          { id: "chat_2", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "blocked_ok" }, finish_reason: null }] },
          { id: "chat_2", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
          "[DONE]",
        ];
    return new Response(
      events.map((e) => (e === "[DONE]" ? "data: [DONE]\n\n" : `data: ${JSON.stringify(e)}\n\n`)).join(""),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  }) as typeof fetch;
  try {
    const bgRes = await agent.runPluginBackgroundTask("feishu", "Open workspace in background", { approvalMode: "local_auto" });
    assert.ok(bgRes.blockedApprovals && bgRes.blockedApprovals.length === 1);
    assert.equal(bgRes.blockedApprovals[0]?.toolName, "orca_workspace_open");
    assert.equal(macHost.hostCalls.some((c) => c.method === "workspace.open"), true); // only from step 3, not step 5
  } finally {
    globalThis.fetch = origFetch;
  }

  // 6. Background transition sends offline_backgrounded, foreground reconnects with persisted key
  host.setForegroundActive(false);
  for (let i = 0; i < 50; i++) {
    if (
      host.snapshot("orca-bridge").state.connectionState === "backgrounded" &&
      (await macHost.requestPanel("bridge.state")).status === "backgrounded"
    ) {
      break;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(host.snapshot("orca-bridge").state.connectionState, "backgrounded");
  assert.equal((await macHost.requestPanel("bridge.state")).status, "backgrounded");

  host.setForegroundActive(true);
  for (let i = 0; i < 50; i++) {
    if (
      host.snapshot("orca-bridge").state.connectionState === "connected" &&
      (await macHost.requestPanel("bridge.state")).status === "connected"
    ) {
      break;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(host.snapshot("orca-bridge").state.connectionState, "connected");
  assert.equal((await macHost.requestPanel("bridge.state")).status, "connected");
});
