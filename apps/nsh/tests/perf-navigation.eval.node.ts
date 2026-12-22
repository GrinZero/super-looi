import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { connectRuntimeClient } from "../runtime/client/runtime-client.js";
import { createRemoteRuntimeBridge } from "../runtime/client/remote-runtime-adapter.js";
import ts from "typescript";

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface Stats {
  motionPlay: number;
  motionReset: number;
  pillBarMounts: Record<string, number>;
  spaceViewMounts: Record<string, number>;
  viewCreations: number;
  listSelectableCalls: number;
  scheduleRulesScans: number;
  workItemsScans: number;
  refreshCatalogCalls: number;
  workItemsListCalls: number;
  historyPageCalls: number;
  scheduleSnapshotCalls: number;
  permissionStatusCalls: number;
  voiceConnectCalls: number;
  stopStandbyCalls: number;
}

const stats: Stats = {
  motionPlay: 0,
  motionReset: 0,
  pillBarMounts: {},
  spaceViewMounts: {},
  viewCreations: 0,
  listSelectableCalls: 0,
  scheduleRulesScans: 0,
  workItemsScans: 0,
  refreshCatalogCalls: 0,
  workItemsListCalls: 0,
  historyPageCalls: 0,
  scheduleSnapshotCalls: 0,
  permissionStatusCalls: 0,
  voiceConnectCalls: 0,
  stopStandbyCalls: 0,
};

function resetStats() {
  stats.motionPlay = 0;
  stats.motionReset = 0;
  stats.pillBarMounts = {};
  stats.spaceViewMounts = {};
  stats.viewCreations = 0;
  stats.listSelectableCalls = 0;
  stats.scheduleRulesScans = 0;
  stats.workItemsScans = 0;
  stats.refreshCatalogCalls = 0;
  stats.workItemsListCalls = 0;
  stats.historyPageCalls = 0;
  stats.scheduleSnapshotCalls = 0;
  stats.permissionStatusCalls = 0;
  stats.voiceConnectCalls = 0;
  stats.stopStandbyCalls = 0;
}

// --- Minimal faithful NSH reactive kernel (Solid-like) ---
type Owner = { cleanups: Array<() => void>; children: Set<Owner> };
type Observer = { deps: Set<Set<Observer>>; run: () => void; owner: Owner; isMemo?: boolean; disposed?: boolean };

let currentObserver: Observer | null = null;
let currentOwner: Owner | null = null;
let batchDepth = 0;
const pendingEffects = new Set<Observer>();
let rootNodes: Array<{ tag: string; props: Record<string, unknown>; children: unknown[]; style: Record<string, unknown> }> = [];
const activeRoots: Array<() => void> = [];

function createOwner(parent: Owner | null): Owner {
  const owner: Owner = { cleanups: [], children: new Set() };
  if (parent) parent.children.add(owner);
  return owner;
}

function disposeOwner(owner: Owner) {
  for (const child of owner.children) disposeOwner(child);
  owner.children.clear();
  for (let i = owner.cleanups.length - 1; i >= 0; i -= 1) {
    try { owner.cleanups[i]!(); } catch {}
  }
  owner.cleanups.length = 0;
}

function cleanup(fn: () => void) {
  if (currentOwner) currentOwner.cleanups.push(fn);
}

function untracked<T>(fn: () => T): T {
  const prev = currentObserver;
  currentObserver = null;
  try { return fn(); } finally { currentObserver = prev; }
}

let flushing = false;
function flushEffects() {
  if (flushing) return;
  flushing = true;
  try {
    while (pendingEffects.size > 0) {
      const queue = [...pendingEffects];
      pendingEffects.clear();
      for (const obs of queue) {
        if (!obs.disposed) obs.run();
      }
    }
  } finally {
    flushing = false;
  }
}

function batch<T>(fn: () => T): T {
  batchDepth += 1;
  try { return fn(); } finally {
    batchDepth -= 1;
    if (batchDepth === 0) flushEffects();
  }
}

function detachObserver(obs: Observer) {
  for (const set of obs.deps) set.delete(obs);
  obs.deps.clear();
}

function notifySubscribers(subs: Set<Observer>) {
  const snapshot = [...subs];
  for (const obs of snapshot) {
    if (obs.disposed) continue;
    if (obs.isMemo) obs.run();
    else pendingEffects.add(obs);
  }
  if (batchDepth === 0) flushEffects();
}

function signal<T>(initial: T, options?: { equals?: false | ((prev: T, next: T) => boolean) }) {
  let value = initial;
  const subs = new Set<Observer>();
  const eq = options?.equals;
  const read = (): T => {
    if (currentObserver && !currentObserver.disposed) {
      subs.add(currentObserver);
      currentObserver.deps.add(subs);
    }
    return value;
  };
  read.set = (next: T) => {
    if (eq !== false && (eq ? eq(value, next) : Object.is(value, next))) return;
    value = next;
    notifySubscribers(subs);
  };
  read.update = (fn: (prev: T) => T) => read.set(fn(value));
  return read;
}

function computed<T>(fn: (prev: T | undefined) => T, options?: { equals?: false | ((prev: T, next: T) => boolean) }) {
  let value: T | undefined;
  let initialized = false;
  const subs = new Set<Observer>();
  const owner = createOwner(currentOwner);
  const eq = options?.equals;
  const obs: Observer = {
    deps: new Set(),
    owner,
    isMemo: true,
    run: () => {
      detachObserver(obs);
      const prevObs = currentObserver;
      const prevOwner = currentOwner;
      currentObserver = obs;
      currentOwner = owner;
      let next: T;
      try { next = fn(value); } finally {
        currentObserver = prevObs;
        currentOwner = prevOwner;
      }
      if (!initialized) {
        initialized = true;
        value = next;
        return;
      }
      if (eq === false || !(eq ? eq(value as T, next) : Object.is(value as T, next))) {
        value = next;
        notifySubscribers(subs);
      }
    },
  };
  cleanup(() => { obs.disposed = true; detachObserver(obs); });
  obs.run();
  return (): T => {
    if (currentObserver && !currentObserver.disposed) {
      subs.add(currentObserver);
      currentObserver.deps.add(subs);
    }
    return value as T;
  };
}

function effect(fn: () => void | (() => void)) {
  const owner = createOwner(currentOwner);
  let userCleanup: (() => void) | void;
  const obs: Observer = {
    deps: new Set(),
    owner,
    run: () => {
      if (obs.disposed) return;
      if (typeof userCleanup === "function") { try { userCleanup(); } catch {} userCleanup = undefined; }
      disposeOwner(owner);
      detachObserver(obs);
      const prevObs = currentObserver;
      const prevOwner = currentOwner;
      currentObserver = obs;
      currentOwner = owner;
      try { userCleanup = fn(); } finally {
        currentObserver = prevObs;
        currentOwner = prevOwner;
      }
    },
  };
  cleanup(() => {
    obs.disposed = true;
    if (typeof userCleanup === "function") { try { userCleanup(); } catch {} }
    detachObserver(obs);
    disposeOwner(owner);
  });
  obs.run();
}

function mountChild(child: unknown): unknown[] {
  if (child == null || typeof child === "boolean") return [];
  if (Array.isArray(child)) return child.flatMap(mountChild);
  if (typeof child === "function") {
    let resolved: unknown[] = [];
    effect(() => { resolved = mountChild((child as () => unknown)()); });
    return resolved;
  }
  return [child];
}

function nshJsx(tag: unknown, props: Record<string, unknown> = {}) {
  if (typeof tag === "function") return (tag as (p: Record<string, unknown>) => unknown)(props);
  stats.viewCreations += 1;
  const node = { tag: String(tag), props, children: [] as unknown[], style: {} as Record<string, unknown> };
  const desc = Object.getOwnPropertyDescriptor(props, "style");
  if (desc?.get) {
    effect(() => {
      const next = desc.get!.call(props) as Record<string, unknown> | undefined;
      if (next) node.style = { ...next };
    });
  } else if (props.style && typeof props.style === "object") {
    node.style = { ...(props.style as Record<string, unknown>) };
  }
  for (const key of Object.keys(props)) {
    if (key === "children" || key === "style" || key.startsWith("on")) continue;
    const d = Object.getOwnPropertyDescriptor(props, key);
    if (d?.get) effect(() => { d.get!.call(props); });
  }
  node.children = untracked(() => mountChild(props.children));
  return node;
}

function IfComp(props: { when: unknown; else?: unknown; children?: unknown }) {
  let branchOwner: Owner | null = null;
  let lastShow: boolean | null = null;
  let rendered: unknown = null;
  const container = { tag: "If", props, children: [] as unknown[], style: {} };
  effect(() => {
    const show = Boolean(props.when);
    if (show === lastShow) return;
    lastShow = show;
    if (branchOwner) { disposeOwner(branchOwner); branchOwner = null; }
    branchOwner = createOwner(currentOwner);
    const prevOwner = currentOwner;
    currentOwner = branchOwner;
    try {
      rendered = untracked(() => (show ? mountChild(props.children) : props.else !== undefined ? mountChild(props.else) : []));
      container.children = rendered as unknown[];
    } finally {
      currentOwner = prevOwner;
    }
  });
  return container;
}

function EachComp<T>(props: { of: readonly T[] | null | undefined; children: (item: () => T, index: () => number) => unknown }) {
  const list = props.of ?? [];
  return untracked(() => list.map((item, idx) => props.children(() => item, () => idx)));
}

const localeSig = signal("zh-CN");
const reduceMotionSig = signal(false);
const windowSizeSig = signal({ width: 844, height: 390 });
const backHandlers: Array<() => boolean> = [];

function makeStubComp(name: string, kind: "pill" | "space" | "other" = "other") {
  return (props: Record<string, unknown>) => {
    if (kind === "pill") stats.pillBarMounts[name] = (stats.pillBarMounts[name] ?? 0) + 1;
    if (kind === "space") stats.spaceViewMounts[name] = (stats.spaceViewMounts[name] ?? 0) + 1;
    for (const k of Object.keys(props)) {
      if (k === "children" || k.startsWith("on")) continue;
      const d = Object.getOwnPropertyDescriptor(props, k);
      if (d?.get) effect(() => { d.get!.call(props); });
    }
    return { tag: name, props, children: [], style: {} };
  };
}

let voiceConnectHook: ((url: string, opts: { headers: Record<string, string> }) => Promise<unknown>) | undefined;
let runtimeControl: {
  vault: Map<string, string>;
  rules: Array<Record<string, unknown>>;
  workItems: Array<Record<string, unknown>>;
  nowOffsetMs: number;
  voiceAudioPermission: string;
} = {
  vault: new Map(),
  rules: [],
  workItems: [],
  nowOffsetMs: 0,
  voiceAudioPermission: "granted",
};

const { VoiceRuntime } = await import("../runtime/voice.js");

(globalThis as Record<string, unknown>).__nshJsx = nshJsx;
(globalThis as Record<string, unknown>).__nshFrag = (props: { children?: unknown }) => props.children;
(globalThis as Record<string, unknown>).If = IfComp;
(globalThis as Record<string, unknown>).Each = EachComp;

const nshMock = {
  signal,
  computed,
  effect,
  batch,
  untracked,
  cleanup,
  locale: () => localeSig(),
  colorScheme: () => "light",
  setColorScheme: () => {},
  lifecycle: () => "active",
  reduceMotion: () => reduceMotionSig(),
  windowSize: () => windowSizeSig(),
  safeAreaInsets: () => () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  platform: { os: "ios" },
  appInfo: () => ({ id: "com.superlooi.app", name: "Super LOOI", version: "0.2.3", build: 1, development: false }),
  token: () => "#000000",
  Clipboard: { readText: async () => "", writeText: async () => "written" },
  openUrl: async () => ({ opened: true }),
  Storage: { getItem: async () => null, setItem: async () => {} },
  host: { available: () => false, params: {}, on: () => () => {} },
  createAnimatedValue: (initial = 0) => {
    let val = initial;
    return {
      set: (next: number) => { val = next; },
      timing: async (next: number) => { val = next; },
      spring: async (next: number) => { val = next; },
      valueOf: () => val,
    };
  },
  shadersAvailable: () => false,
  Shader: "Shader",
  LayoutAnimation: {
    configureNext: () => {},
    create: () => ({}),
    Types: { easeInEaseOut: "easeInEaseOut", spring: "spring" },
    Properties: { opacity: "opacity", scaleXY: "scaleXY", scale: "scale" },
  },
  createMotion: () => ({
    opacity: { set: () => {}, timing: async () => {} },
    translateY: { set: () => {}, timing: async () => {} },
    style: {},
    reset: () => { stats.motionReset += 1; },
    stop: () => {},
    play: async () => { stats.motionPlay += 1; },
  }),
  mount: (AppComp: () => unknown) => {
    const owner = createOwner(null);
    const prev = currentOwner;
    currentOwner = owner;
    try {
      const tree = AppComp();
      rootNodes = Array.isArray(tree) ? tree : [tree as typeof rootNodes[number]];
    } finally {
      currentOwner = prev;
    }
    const dispose = () => disposeOwner(owner);
    activeRoots.push(dispose);
    return dispose;
  },
  ErrorBoundary: (props: { children?: unknown }) => props.children,
  View: "View",
  Text: "Text",
  Scroll: "Scroll",
  Canvas: "Canvas",
  Image: "Image",
};

const nshBaseMock = {
  Button: "Button",
  Input: "Input",
  Popover: "Popover",
  Tab: "Tab",
  Tabs: "Tabs",
  Menu: "Menu",
  MenuItem: "MenuItem",
  MenuSeparator: "MenuSeparator",
  AlertDialog: { show: async () => ({ action: "cancel" }) },
};

const nshMobileMock = {
  BackHandler: { on: (_ev: string, fn: () => boolean) => { backHandlers.push(fn); return () => {}; } },
};

const nativeMock = {
  AppUpdateHost: class { appInfo() { return ""; } canRequestPackageInstalls() { return "unavailable"; } openInstallPermissionSettings() {} async installApk() { return "{}"; } },
  CalendarHost: class { permissionStatus() { stats.permissionStatusCalls += 1; return "granted"; } async requestPermission() {} async openSettings() { return true; } },
  CredentialVault: class {
    get(k: string) { return runtimeControl.vault.get(k) ?? ""; }
    set(k: string, v: string) { runtimeControl.vault.set(k, v); }
    remove(k: string) { runtimeControl.vault.delete(k); }
  },
  DeviceCameraHost: class { permission() { return "granted"; } async requestPermission() { return "granted"; } },
  DeviceMotionHost: class {},
  LanRoomHost: class {},
  NodeCompat: class {},
  ScheduleHost: class {
    permissionStatus() { return "granted"; }
    async requestPermission() { return "granted"; }
    exactAlarmStatus() { return null; }
    async openExactAlarmSettings() { return false; }
    syncUpcomingAlarms() {}
    cancelAlarm() {}
    syncQuietHours() {}
    postNotification() {}
    setAndroidKeepAlive() {}
    beginIosBackgroundGrace() { return 0; }
    endIosBackgroundGrace() {}
    drainEvents() { return []; }
    setForeground() {}
  },
  VoiceAudio: class {
    beginWake() { return 0; }
    async startWake() { return true; }
    requestPermission() { return runtimeControl.voiceAudioPermission; }
    start() {}
    stop() {}
    enqueue() {}
    clearPlayback() {}
    setMuted() {}
    setCaptureMode() {}
    playReadyCue() {}
    drainCapture() { return []; }
    status() { return { state: "running", permission: runtimeControl.voiceAudioPermission, error: "", queuedPlaybackMs: 0, captureMode: "kws", wakeWord: "", kwsReady: true }; }
  },
  MiotLoginBrowser: class { open() {} status() { return "idle"; } takeCallback() { return ""; } cancel() {} },
  XiaomiCameraHost: class {},
  LooiBle: class {},
  LooiRuntimeHost: class {
    private eventListeners = new Set<(batchJson: string) => void>();
    private uiListeners = new Set<(reqJson: string) => void>();
    private voiceState = { phase: "idle", muted: false, wakeEnabled: true, wakeAutoTurnEnabled: true, wakeAckMode: "voice", transcript: "", broadcast: false, error: "" };
    private emit(ev: Record<string, unknown>) {
      const batch = JSON.stringify([ev]);
      for (const cb of this.eventListeners) cb(batch);
    }
    async start() {
      capturedAiBridge = {
        prepareBroadcast: async () => {
          this.voiceState = { ...this.voiceState, phase: "speaking", broadcast: true };
          this.emit({ type: "voice.state", state: this.voiceState });
          return true;
        },
        releaseBroadcast: () => {
          this.voiceState = { ...this.voiceState, phase: "idle", broadcast: false };
          this.emit({ type: "voice.state", state: this.voiceState });
        },
      };
    }
    onEvents(cb: (batchJson: string) => void) {
      this.eventListeners.add(cb);
      return () => { this.eventListeners.delete(cb); };
    }
    onUiRequest(cb: (reqJson: string) => void) {
      this.uiListeners.add(cb);
      return () => { this.uiListeners.delete(cb); };
    }
    replyUiRequest() {}
    health() { return JSON.stringify({ status: "running", alive: true, restarts: 0, subscribers: 1 }); }
    async restart() {}
    shutdown() {}
    async call(method: string, paramsJson: string) {
      const params = JSON.parse(paramsJson || "{}") as Record<string, any>;
      switch (method) {
        case "runtime.hydrate":
          return JSON.stringify({
            uiSessionId: "eval-session",
            watchesDevelopmentPackages: false,
            installedPluginUis: [],
            plugins: [],
            activeStage: null,
            resumableStage: null,
            llmCatalog: mockedLlmSnap,
            decision: { active: "openai", profiles: [{ id: "openai", model: "gpt-4o-mini", hasKey: true }] },
            memoryDream: { enabled: false },
            activeTasks: [],
            taskPage: { total: 0, offset: 0, items: [] },
            workItems: runtimeControl.workItems,
            schedule: { rules: runtimeControl.rules, recentRuns: [], settings: { autoFollowUpEnabled: true, maxActiveInferredRules: 5, quietHoursEnabled: false, quietHours: [] }, isQuietNow: false },
            scheduleExactAlarm: null,
            pendingInteractions: [],
            homeConfiguration: { mode: "disabled", haUrl: "", region: "cn", hasToken: false, hasMiotAccount: false, enabledSources: { direct_miot: false, external_ha: false, simulation: false } },
            homeConnection: undefined,
            homeDashboard: { homeName: "Home", totalAppliances: 0, activeAppliances: 0, rooms: [], allAppliances: [] },
            bodyConfiguration: { mode: "simulation", savedDeviceId: "", savedDeviceName: "Sim", autoConnect: false },
            bodyStatus: { mode: "simulation", simulation: true, permission: "granted", supervisorState: "disconnected", connected: false, isDocked: false, lightOn: false, lightBrightness: 0, powerStatus: null, powerReading: false, motion: { speed: 0, turn: 0 }, headPose: "center", headDegrees: 55, deviceId: null, deviceName: "Sim", autoConnect: false, scanning: false, scanCompleted: false, connecting: false, candidates: [], lastVerifiedAt: null, error: null },
            voiceState: this.voiceState,
            voiceConfig: { providerId: "doubao", hasKey: true, configuredProviders: ["doubao"], voiceId: "default", mode: "realtime" },
            cascadedConfig: {},
            cascadedModels: {},
            appUpdate: { current: { version: "0.2.3", build: 1, hostPluginApiVersion: 8 }, status: "idle" },
            videoLogin: { step: "idle" },
            videoAuth: { authorized: false },
            systemPermissions: { calendar: "granted", notification: "granted", camera: "granted" },
            toolInventory: { voice: [], foreground: [], background: [] },
          });
        case "plugins.refreshCatalog":
          stats.refreshCatalogCalls += 1;
          return JSON.stringify([]);
        case "schedule.snapshot":
          stats.scheduleSnapshotCalls += 1;
          return JSON.stringify({ rules: runtimeControl.rules, recentRuns: [], settings: { autoFollowUpEnabled: true, maxActiveInferredRules: 5, quietHoursEnabled: false, quietHours: [] }, isQuietNow: false, permissionStatus: { notification: "granted" } });
        case "home.dashboard":
          return JSON.stringify({ homeName: "Home", totalAppliances: 0, activeAppliances: 0, rooms: [], allAppliances: [] });
        case "voice.stopStandby":
          stats.stopStandbyCalls += 1;
          return JSON.stringify({ ok: true });
        case "voice.setWakeEnabled":
          this.voiceState = { ...this.voiceState, wakeEnabled: Boolean(params.enabled) };
          this.emit({ type: "voice.state", state: this.voiceState });
          return JSON.stringify(this.voiceState);
        case "permissions.status":
          stats.permissionStatusCalls += 1;
          return JSON.stringify({ calendar: "granted", notification: "granted", camera: "granted" });
        default:
          return JSON.stringify({ ok: true });
      }
    }
  },
};

function makeTrackedRules() {
  return new Proxy(runtimeControl.rules, {
    get(target, prop, receiver) {
      if (prop === "some" || prop === "filter" || prop === "map" || prop === Symbol.iterator) stats.scheduleRulesScans += 1;
      return Reflect.get(target, prop, receiver);
    },
  });
}

function makeTrackedWorkItems() {
  return new Proxy(runtimeControl.workItems, {
    get(target, prop, receiver) {
      if (prop === "some" || prop === "filter" || prop === "map" || prop === Symbol.iterator) stats.workItemsScans += 1;
      return Reflect.get(target, prop, receiver);
    },
  });
}

function createMockRuntimeSnapshot() {
  const brands = Array.from({ length: 6 }, (_, b) => ({
    brandId: b === 0 ? "openai" : `brand_${b}`,
    label: `Brand ${b}`,
    shortLabel: `B${b}`,
    configured: true,
    channels: [
      {
        providerId: b === 0 ? "openai" : `prov_${b}`,
        label: `Channel ${b}`,
        baseUrl: "https://api.example.com/v1",
        protocolLabel: "OpenAI",
        authTypes: ["api_key"],
        defaultModelId: `model_${b}_0`,
        hasApiKey: true,
        hasOAuth: false,
        oauthExpiresAt: null,
        models: Array.from({ length: 10 }, (__, m) => ({ id: `model_${b}_${m}`, name: `Model ${b}.${m}` })),
      },
    ],
  }));
  return {
    brands,
    active: { providerId: "openai", modelId: "model_0_0", authType: "api_key" },
    tiers: { main: { providerId: "openai", modelId: "model_0_0", authType: "api_key" } },
    resolvedTiers: {
      main: { tier: "main", binding: { providerId: "openai", modelId: "model_0_0", authType: "api_key" } },
      subagent: { tier: "subagent" },
      small: { tier: "small" },
    },
    custom: { api: "openai-completions", baseUrl: "https://custom.example/v1", modelId: "custom-1" },
  };
}

let capturedAiBridge: {
  prepareBroadcast?: (pluginId: string) => Promise<boolean>;
  releaseBroadcast?: (pluginId: string) => void;
} | undefined;
let mockedLlmSnap = createMockRuntimeSnapshot();
let activeLooiRuntime: Record<string, unknown> | undefined;

const looiRuntimeMock = {
  developmentHost: false,
  HOST_PLUGIN_API_VERSION: 10,
  utf8Tail: (s: string) => s,
  allowedWorkItemStates: () => ["todo", "in_progress", "waiting_cloud", "needs_user", "done", "cancelled"],
  isWithinQuietHours: () => false,
  verifyOpenAiApiKey: async () => ({ ok: true }),
  connectRuntimeClient,
  createRemoteRuntimeBridge: (...args: Parameters<typeof createRemoteRuntimeBridge>) => {
    const bridge = createRemoteRuntimeBridge(...args);
    const origWorkItemsList = bridge.runtime.workItems.list;
    bridge.runtime.workItems.list = () => {
      stats.workItemsListCalls += 1;
      origWorkItemsList();
      return makeTrackedWorkItems();
    };
    const origHistoryPage = bridge.runtime.agent.history.page;
    bridge.runtime.agent.history.page = (...pageArgs: unknown[]) => {
      stats.historyPageCalls += 1;
      return origHistoryPage(...pageArgs);
    };
    const origScheduleSnapSync = bridge.runtime.schedule.snapshotSync;
    bridge.runtime.schedule.snapshotSync = () => ({
      ...origScheduleSnapSync(),
      rules: makeTrackedRules(),
    });
    const origPermStatus = bridge.permissions.status;
    bridge.permissions.status = () => {
      stats.permissionStatusCalls += 1;
      return origPermStatus();
    };
    return bridge;
  },
  VoiceRuntime,
  VoiceTaskCoordinator: class { hasActiveTask = false; recentTasks() { return []; } markExternallyCancelled() {} },
  VoiceMemoryObserver: class { observe() {} async flush() {} close() {} },
  MiotLoginFlow: class { cancel() {} },
  RobotFaceController: class {
    attachRecipeSyncBridge() {}
    getState() { return { expression: "neutral", audioLevel: 0 }; }
    setHostPresence() {}
    triggerBlink() {}
    updateAudioLevel() {}
    dispose() {}
  },
  openRuntime: async () => {
    const rt = {
      uiSessionId: "eval-session",
      memoryStateDirectory: "/tmp/eval-mem",
      redactSecrets: (s: string) => s,
      tracer: { start: () => ({ end: () => {} }), registerSecret: () => {} },
      completeSidecarSmallLlm: async () => "",
      decideVoiceExpressionWithJev: async () => null,
      voiceAmbientContext: () => "",
      checkAllUpdates: async () => ({ app: { current: { version: "0.2.3", build: 1, hostPluginApiVersion: 7 }, status: "idle" } }),
      close: async () => {},
      updates: {
        attachNativeInstaller() {},
        snapshot: () => ({ current: { version: "0.2.3", build: 1, hostPluginApiVersion: 7 }, status: "idle" }),
        subscribe: () => () => {},
        onForegroundResumed: async () => {},
      },
      plugins: {
        watchesDevelopmentPackages: false,
        attachFaceController() {},
        setDeviceCameraForegroundActive() {},
        attachNativeDeviceCamera() {},
        setDeviceMotionForegroundActive() {},
        attachNativeDeviceMotion() {},
        setLanRoomForegroundActive() {},
        attachNativeLanRoom() {},
        attachNativeSystemCalendarHost() {},
        setForegroundActive() {},
        setAiBridge(bridge: typeof capturedAiBridge) { capturedAiBridge = bridge; },
        async startStartupPlugins() {},
        async refreshCatalog() { stats.refreshCatalogCalls += 1; },
        snapshots: () => [],
        activeStagePresentation: () => null,
        resumableStage: () => null,
        subscribe: () => () => {},
        ambientVoiceContext: () => "",
        voiceTools: () => [],
        evaluateVoiceToolCall: async () => ({ allow: true }),
        evaluateVoiceUserTurn: async () => ({}),
        assembleVoiceTurn: async () => ({}),
      },
      workItems: {
        list: () => { stats.workItemsListCalls += 1; return makeTrackedWorkItems(); },
        get: (id: string) => runtimeControl.workItems.find((w) => w.id === id),
        subscribe: () => () => {},
      },
      agent: {
        setDefaultApprovalMode() {},
        voiceConversationId: () => "conv-eval",
        touchVoiceConversation() {},
        memoryDreamSettings: () => ({ enabled: false }),
        history: {
          page: () => { stats.historyPageCalls += 1; return { total: 0, offset: 0, items: [] }; },
          details: () => undefined,
          subscribe: () => () => {},
        },
        models: {
          snapshot: () => mockedLlmSnap,
          subscribeCatalog: () => () => {},
          cancelOAuth() {},
        },
      },
      schedule: {
        pendingInteractions: () => [],
        subscribeInteractions: () => () => {},
        subscribeActivity: () => () => {},
        isQuietHoursNow: () => false,
        attachNative: async () => {},
        snapshot: async () => {
          stats.scheduleSnapshotCalls += 1;
          return {
            rules: makeTrackedRules(),
            recentRuns: [],
            settings: { autoFollowUpEnabled: true, maxActiveInferredRules: 5, quietHoursEnabled: false, quietHours: [] },
            isQuietNow: false,
            permissionStatus: { notification: "granted" },
          };
        },
        snapshotSync: () => ({
          rules: makeTrackedRules(),
          recentRuns: [],
          settings: { autoFollowUpEnabled: true, maxActiveInferredRules: 5, quietHoursEnabled: false, quietHours: [] },
          isQuietNow: false,
        }),
        listRuns: () => [],
        exactAlarmStatus: () => null,
        setForegroundActive: async () => {},
        handleNativeEvents: async () => ({}),
        voiceSchedule: () => undefined,
      },
      home: {
        attachCamera() {},
        configuration: () => ({ mode: "disabled", haUrl: "", region: "cn", hasToken: false, hasMiotAccount: false, enabledSources: { direct_miot: false, external_ha: false, simulation: false } }),
        connection: () => undefined,
        cachedDashboard: () => undefined,
        dashboard: async () => ({ homeName: "Home", totalAppliances: 0, activeAppliances: 0, rooms: [], allAppliances: [] }),
        list: async () => ({}),
        stopCamera: async () => {},
        voiceHome: () => undefined,
      },
      body: {
        setForegroundActive() {},
        attachNativeBle() {},
        configuration: () => ({ mode: "simulation", savedDeviceId: "", savedDeviceName: "Sim", autoConnect: false }),
        status: () => ({ mode: "simulation", simulation: true, permission: "granted", supervisorState: "disconnected", connected: false, isDocked: false, lightOn: false, lightBrightness: 0, powerStatus: null, powerReading: false, motion: { speed: 0, turn: 0 }, headPose: "center", headDegrees: 55, deviceId: null, deviceName: "Sim", autoConnect: false, scanning: false, scanCompleted: false, connecting: false, candidates: [], lastVerifiedAt: null, error: null }),
        stopNonPluginMotion: async () => rt.body.status(),
      },
      decision: {
        snapshot: () => ({ active: "openai", profiles: [{ id: "openai", model: "gpt-4o-mini", hasKey: true }] }),
      },
    };
    activeLooiRuntime = rt;
    return rt;
  },
};

const pluginRegistryMock = {
  preparePluginUi: () => () => {},
  getPluginUiModule: () => undefined,
  pluginUiRevision: () => 0,
  loadPluginUiModule: async () => {},
  syncInstalledPluginUis: async () => {},
  unregisterPluginUiModule: () => {},
};

let capturedMorphableStageProps: Record<string, unknown> | undefined;
const mockModules: Record<string, unknown> = {
  nsh: nshMock,
  "nsh/base": nshBaseMock,
  "nsh/mobile": nshMobileMock,
  "super-looi/native": nativeMock,
  websocket: {
    connect: async (url: string, options: { headers: Record<string, string> }) => {
      stats.voiceConnectCalls += 1;
      if (voiceConnectHook) return voiceConnectHook(url, options);
      return { read: async () => null, write: async () => {}, close: async () => {} };
    },
  },
  pcmUrl: { default: "data:audio/pcm;base64," },
  looiRuntime: looiRuntimeMock,
  pluginRegistry: pluginRegistryMock,
  Controls: {
    ActionButton: makeStubComp("ActionButton"),
    AmbientAura: makeStubComp("AmbientAura"),
    DeckDisclosure: makeStubComp("DeckDisclosure"),
    DeckEmptyState: makeStubComp("DeckEmptyState"),
    DeckSection: makeStubComp("DeckSection"),
    DeckStatTile: makeStubComp("DeckStatTile"),
    IconButton: makeStubComp("IconButton"),
    LightToast: makeStubComp("LightToast"),
    Panel: makeStubComp("Panel"),
    ResponsePanel: makeStubComp("ResponsePanel"),
    setDisplayCutoutInsets: () => {},
    TextField: makeStubComp("TextField"),
    ToastDiagnosticDialog: makeStubComp("ToastDiagnosticDialog"),
    UiIcon: makeStubComp("UiIcon"),
  },
  ModelPrimitives: {
    ModelSegmentedTabs: makeStubComp("ModelSegmentedTabs", "pill"),
    ModelStatusBadge: makeStubComp("ModelStatusBadge"),
  },
  ModelsSpaceView: { ModelsSpaceView: makeStubComp("ModelsSpaceView", "space") },
  VoiceSpaceView: { VoiceSpaceView: makeStubComp("VoiceSpaceView", "space") },
  HomeSpaceView: { HomeSpaceView: makeStubComp("HomeSpaceView", "space") },
  BodySpaceView: { BodySpaceView: makeStubComp("BodySpaceView", "space") },
  TasksSpaceView: { TasksSpaceView: makeStubComp("TasksSpaceView", "space") },
  WorkItemsSpaceView: {
    TasksContextBar: makeStubComp("TasksContextBar", "pill"),
    WorkItemsSpaceView: makeStubComp("WorkItemsSpaceView", "space"),
  },
  SchedulesSpaceView: {
    SchedulesContextBar: makeStubComp("SchedulesContextBar", "pill"),
    SchedulesSpaceView: makeStubComp("SchedulesSpaceView", "space"),
  },
  PluginsSpaceView: {
    PluginsContextBar: makeStubComp("PluginsContextBar", "pill"),
    PluginsSpaceView: makeStubComp("PluginsSpaceView", "space"),
  },
  SettingsSpaceView: { SettingsSpaceView: makeStubComp("SettingsSpaceView", "space") },
  DecisionModelSettings: { DecisionModelSettings: makeStubComp("DecisionModelSettings", "space") },
  OpenAiSetupGuide: { OpenAiSetupGuide: makeStubComp("OpenAiSetupGuide") },
  DeveloperToolsView: { DeveloperToolsView: makeStubComp("DeveloperToolsView") },
  PluginPermissionPanel: { PluginPermissionPanel: makeStubComp("PluginPermissionPanel") },
  MorphableStage: {
    MorphableStage: (props: Record<string, unknown>) => {
      capturedMorphableStageProps = props;
      stats.spaceViewMounts.MorphableStage = (stats.spaceViewMounts.MorphableStage ?? 0) + 1;
      for (const k of Object.keys(props)) {
        if (k.startsWith("on") || k === "getPluginViewContext") continue;
        const d = Object.getOwnPropertyDescriptor(props, k);
        if (d?.get) effect(() => { d.get!.call(props); });
      }
      return { tag: "MorphableStage", props, children: [], style: {} };
    },
  },
};

(globalThis as Record<string, unknown>).__PERF_MOCKS__ = mockModules;

function compileNshTsx(source: string, filePath: string): string {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const f = ts.factory;

  const jsxId = () => f.createPropertyAccessExpression(f.createIdentifier("globalThis"), "__nshJsx");
  const fragId = () => f.createPropertyAccessExpression(f.createIdentifier("globalThis"), "__nshFrag");

  function tagExpr(name: ts.JsxTagNameExpression): ts.Expression {
    if (ts.isIdentifier(name)) return f.createIdentifier(name.text);
    if (ts.isPropertyAccessExpression(name)) {
      return f.createPropertyAccessExpression(tagExpr(name.expression as ts.JsxTagNameExpression), name.name);
    }
    return f.createIdentifier(name.getText(sf));
  }

  function transformChildren(children: readonly ts.JsxChild[]): ts.Expression | undefined {
    const out: ts.Expression[] = [];
    for (const ch of children) {
      if (ts.isJsxText(ch)) {
        const text = ch.text;
        if (!text.trim() && text.includes("\n")) continue;
        const collapsed = text.replace(/\s+/g, " ");
        if (collapsed) out.push(f.createStringLiteral(collapsed));
      } else if (ts.isJsxExpression(ch)) {
        if (!ch.expression) continue;
        const inner = visitNode(ch.expression) as ts.Expression;
        if (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner)) {
          out.push(inner);
        } else {
          out.push(f.createArrowFunction(undefined, undefined, [], undefined, f.createToken(ts.SyntaxKind.EqualsGreaterThanToken), inner));
        }
      } else {
        out.push(visitNode(ch) as ts.Expression);
      }
    }
    if (out.length === 0) return undefined;
    return out.length === 1 ? out[0]! : f.createArrayLiteralExpression(out);
  }

  function transformAttrs(attrs: ts.JsxAttributes, childExpr?: ts.Expression): ts.ObjectLiteralExpression {
    const props: ts.ObjectLiteralElementLike[] = [];
    for (const attr of attrs.properties) {
      if (ts.isJsxSpreadAttribute(attr)) {
        props.push(f.createSpreadAssignment(visitNode(attr.expression) as ts.Expression));
        continue;
      }
      const key = ts.isIdentifier(attr.name) ? attr.name.text : attr.name.getText(sf);
      if (!attr.initializer) {
        props.push(f.createPropertyAssignment(f.createStringLiteral(key), f.createTrue()));
      } else if (ts.isStringLiteral(attr.initializer)) {
        props.push(f.createPropertyAssignment(f.createStringLiteral(key), f.createStringLiteral(attr.initializer.text)));
      } else {
        const expr = visitNode(attr.initializer.expression!) as ts.Expression;
        props.push(f.createGetAccessorDeclaration(undefined, f.createStringLiteral(key), [], undefined, f.createBlock([f.createReturnStatement(expr)])));
      }
    }
    if (childExpr) {
      props.push(f.createGetAccessorDeclaration(undefined, "children", [], undefined, f.createBlock([f.createReturnStatement(childExpr)])));
    }
    return f.createObjectLiteralExpression(props);
  }

  function visitNode(node: ts.Node): ts.Node {
    if (ts.isJsxElement(node)) {
      const childExpr = transformChildren(node.children);
      return f.createCallExpression(jsxId(), undefined, [
        tagExpr(node.openingElement.tagName),
        transformAttrs(node.openingElement.attributes, childExpr),
      ]);
    }
    if (ts.isJsxSelfClosingElement(node)) {
      return f.createCallExpression(jsxId(), undefined, [
        tagExpr(node.tagName),
        transformAttrs(node.attributes),
      ]);
    }
    if (ts.isJsxFragment(node)) {
      const childExpr = transformChildren(node.children);
      const props = childExpr
        ? f.createObjectLiteralExpression([f.createGetAccessorDeclaration(undefined, "children", [], undefined, f.createBlock([f.createReturnStatement(childExpr)]))])
        : f.createObjectLiteralExpression([]);
      return f.createCallExpression(jsxId(), undefined, [fragId(), props]);
    }
    return ts.visitEachChild(node, visitNode, undefined);
  }

  const transformed = visitNode(sf) as ts.SourceFile;
  const printed = ts.createPrinter().printFile(transformed);
  return ts.transpileModule(printed, {
    fileName: filePath,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, verbatimModuleSyntax: false },
  }).outputText;
}

const STUB_MAP: Record<string, string> = {
  nsh: "nsh",
  "nsh/base": "nsh/base",
  "nsh/mobile": "nsh/mobile",
  "super-looi/native": "super-looi/native",
  websocket: "websocket",
};
const BASENAME_STUBS: Record<string, string> = {
  "./generated/looi-runtime.js": "looiRuntime",
  "../generated/looi-runtime.js": "looiRuntime",
  "../generated/looi-runtime": "looiRuntime",
  "./generated/looi-runtime": "looiRuntime",
  "./generated/looi-ui-shared.js": "looiRuntime",
  "../generated/looi-ui-shared.js": "looiRuntime",
  "../generated/looi-ui-shared": "looiRuntime",
  "./generated/looi-ui-shared": "looiRuntime",
  "./ui/plugins/registry": "pluginRegistry",
  "./Controls": "Controls",
  "./ui/Controls": "Controls",
  "./ModelPrimitives": "ModelPrimitives",
  "./ModelsSpaceView": "ModelsSpaceView",
  "./VoiceSpaceView": "VoiceSpaceView",
  "./HomeSpaceView": "HomeSpaceView",
  "./BodySpaceView": "BodySpaceView",
  "./TasksSpaceView": "TasksSpaceView",
  "./WorkItemsSpaceView": "WorkItemsSpaceView",
  "./SchedulesSpaceView": "SchedulesSpaceView",
  "./PluginsSpaceView": "PluginsSpaceView",
  "./SettingsSpaceView": "SettingsSpaceView",
  "./DecisionModelSettings": "DecisionModelSettings",
  "./OpenAiSetupGuide": "OpenAiSetupGuide",
  "./ui/DeveloperToolsView": "DeveloperToolsView",
  "./ui/PluginPermissionPanel": "PluginPermissionPanel",
  "./ui/stage/MorphableStage": "MorphableStage",
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier in STUB_MAP) {
      return { shortCircuit: true, url: `nsh-mock://${encodeURIComponent(STUB_MAP[specifier]!)}` };
    }
    if (specifier in BASENAME_STUBS) {
      return { shortCircuit: true, url: `nsh-mock://${encodeURIComponent(BASENAME_STUBS[specifier]!)}` };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("nsh-mock://")) {
      const key = decodeURIComponent(url.slice("nsh-mock://".length));
      const exportsObj = mockModules[key] as Record<string, unknown>;
      const names = Object.keys(exportsObj);
      const lines = [
        `const mod = globalThis.__PERF_MOCKS__[${JSON.stringify(key)}];`,
        ...names.map((n) => n === "default" ? `export default mod.default;` : `export const ${n} = mod[${JSON.stringify(n)}];`),
      ];
      if (!names.includes("default") && key === "pcmUrl") {
        lines.push(`export default mod;`);
      }
      return { shortCircuit: true, format: "module", source: lines.join("\n") };
    }
    if (url.startsWith("file://") && url.endsWith(".tsx")) {
      const filePath = fileURLToPath(url);
      const js = compileNshTsx(readFileSync(filePath, "utf8"), filePath);
      return { shortCircuit: true, format: "module", source: js };
    }
    if (url.startsWith("file://") && url.endsWith("/store-models.ts")) {
      const filePath = fileURLToPath(url);
      const src = readFileSync(filePath, "utf8");
      const wrapped = `${src}\nconst __origList = listSelectableTierModels;\nexport const __instrumentedList = (...args) => { globalThis.__PERF_STATS__.listSelectableCalls += 1; return __origList(...args); };\n`;
      // Keep direct export wrapped via replacement
      const patched = src.replace("export function listSelectableTierModels(", "function __origListSelectableTierModels(") +
        "\nexport function listSelectableTierModels(snapshot: LlmCatalogSnapshot) { (globalThis as any).__PERF_STATS__.listSelectableCalls += 1; return __origListSelectableTierModels(snapshot); }\n";
      const js = ts.transpileModule(patched, {
        fileName: filePath,
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      }).outputText;
      return { shortCircuit: true, format: "module", source: js };
    }
    return nextLoad(url, context);
  },
});

(globalThis as Record<string, unknown>).__PERF_STATS__ = stats;

// Spy on VoiceRuntime.prototype.stopStandby to count redundant standby teardowns.
const origStopStandby = VoiceRuntime.prototype.stopStandby;
VoiceRuntime.prototype.stopStandby = function (this: InstanceType<typeof VoiceRuntime>) {
  stats.stopStandbyCalls += 1;
  return origStopStandby.call(this);
};

const i18n = await import("../i18n/index.js");
const storeModels = await import("../store-models.js");
const storeMod = await import("../store.js");
const RetainedPageMod = await import(pathToFileURL(resolve(APP_ROOT, "ui/RetainedPage.tsx")).href);
const ManagementShellMod = await import(pathToFileURL(resolve(APP_ROOT, "ui/ManagementShell.tsx")).href);

after(() => {
  while (activeRoots.length > 0) activeRoots.pop()!();
});

test("(a) i18n throughput benchmark & functional correctness", () => {
  let loc: "zh-CN" | "en-US" = "zh-CN";
  i18n.bindLocale(() => loc);

  // Warmup
  for (let i = 0; i < 100; i += 1) {
    i18n.t("back");
    i18n.t("traceVoiceTurn", { n: i });
  }

  // 10,000 static t(key) lookups
  const tStaticStart = performance.now();
  let sink = 0;
  for (let i = 0; i < 10000; i += 1) {
    loc = i % 2 === 0 ? "zh-CN" : "en-US";
    sink += i18n.t("back").length;
  }
  const tStatic10kMs = performance.now() - tStaticStart;

  // 10,000 t(key) lookups (50% static, 50% simple {{var}} params across zh-CN / en-US)
  const tStart = performance.now();
  for (let i = 0; i < 5000; i += 1) {
    loc = i % 2 === 0 ? "zh-CN" : "en-US";
    sink += i18n.t("back").length;
    sink += i18n.t("traceVoiceTurn", { n: i }).length;
  }
  const tMs = performance.now() - tStart;

  // 10,000 translateMessage calls
  const tmStart = performance.now();
  for (let i = 0; i < 2500; i += 1) {
    sink += i18n.translateMessage("@looi:runtimeStandingBy").length;
    sink += i18n.translateMessage('@looi:switchedModel|{"model":"gpt-5.4"}').length;
    sink += i18n.translateMessage("Plain runtime message").length;
    sink += i18n.translateMessage("").length;
  }
  const tmMs = performance.now() - tmStart;

  // 2,000 formatDate + 5,000 formatNumber calls
  const nowDate = new Date("2026-12-06T12:34:56Z");
  const fmtStart = performance.now();
  for (let i = 0; i < 1000; i += 1) {
    loc = i % 2 === 0 ? "zh-CN" : "en-US";
    sink += i18n.formatDate(nowDate).length;
    sink += i18n.formatDate(nowDate, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).length;
  }
  for (let i = 0; i < 5000; i += 1) {
    loc = i % 2 === 0 ? "zh-CN" : "en-US";
    sink += i18n.formatNumber(12345.67 + i).length;
  }
  const fmtMs = performance.now() - fmtStart;

  // 10,000 pluginTranslator calls
  let pt = i18n.pluginTranslator("eval-plugin", {
    "zh-CN": { hello: "你好", greet: "欢迎 {{name}}" },
    "en-US": { hello: "Hello", greet: "Welcome {{name}}" },
  });
  const ptStart = performance.now();
  for (let i = 0; i < 5000; i += 1) {
    loc = i % 2 === 0 ? "zh-CN" : "en-US";
    sink += pt("hello").length;
    sink += pt("greet", { name: "LOOI" }).length;
  }
  const ptMs = performance.now() - ptStart;

  // Correctness assertions: plurals, pluginTranslator live update & fallback, missing params
  loc = "en-US";
  assert.equal(i18n.t("taskCount", { count: 1 }), "1 past action and Agent record");
  assert.equal(i18n.t("taskCount", { count: 3 }), "3 past actions and Agent records");
  loc = "zh-CN";
  assert.equal(i18n.t("taskCount", { count: 3 }), "共 3 条历史操作与 Agent 审计记录");
  assert.equal(i18n.t("traceVoiceTurn", { n: undefined }), "第  轮 · 用户语音");
  assert.equal(i18n.t("traceVoiceTurn", {}), "第 {{n}} 轮 · 用户语音");
  assert.equal(i18n.t("traceVoiceTurn", { n: 0 }), "第 0 轮 · 用户语音");

  // Plugin translator fallback, override, $t() nesting, formatter & live update
  loc = "en-US";
  assert.equal(pt("back"), "Back");
  const ptOverride = i18n.pluginTranslator("eval-plugin-override", {
    "zh-CN": { back: "插件返回", nested: "去：$t(back)", fmt: "数值 {{n, number}}" },
    "en-US": { back: "Plugin Back", nested: "Go: $t(back)", fmt: "Num {{n, number}}" },
  });
  assert.equal(ptOverride("back"), "Plugin Back");
  assert.equal(ptOverride("models"), "Models");
  assert.equal(ptOverride("nested"), "Go: Plugin Back");
  assert.equal(ptOverride("fmt", { n: 1234 }), "Num 1,234");
  assert.equal(i18n.t("missingKeyEval" as never, { defaultValue: "Custom Default" }), "Custom Default");
  const ptZhOnly = i18n.pluginTranslator("eval-plugin-zh", {
    "zh-CN": { sharedOnly: "仅中文" },
    "en-US": {},
  });
  assert.equal(ptZhOnly("sharedOnly"), "仅中文");
  i18n.pluginTranslator("eval-plugin", {
    "zh-CN": { hello: "你好v2", greet: "欢迎 {{name}} v2" },
    "en-US": { hello: "Hello v2", greet: "Welcome {{name}} v2" },
  });
  assert.equal(pt("hello"), "Hello v2");
  assert.equal(pt("greet", { name: "LOOI" }), "Welcome LOOI v2");

  console.log(JSON.stringify({
    eval: "i18n",
    t_static_10k_ms: Number(tStatic10kMs.toFixed(2)),
    t_10k_ms: Number(tMs.toFixed(2)),
    translateMessage_10k_ms: Number(tmMs.toFixed(2)),
    formatDate_2k_formatNumber_5k_ms: Number(fmtMs.toFixed(2)),
    pluginTranslator_10k_ms: Number(ptMs.toFixed(2)),
    sink,
  }));
});

test("(b)(c)(d) 100-cycle rapid space switching, UI retention, memoization, refresh deferral & voice prewarm", async (t) => {
  runtimeControl.vault = new Map([
    ["voice", JSON.stringify({ providerId: "openai", wakeEnabled: true, apiKeys: { openai: "sk-test-eval" } })],
  ]);
  runtimeControl.rules = Array.from({ length: 40 }, (_, i) => ({
    id: `r-${i}`,
    state: i === 39 ? "active" : "paused",
    enabled: i === 39,
  }));
  runtimeControl.workItems = Array.from({ length: 60 }, (_, i) => ({
    id: `w-${i}`,
    state: i === 59 ? "in_progress" : "done",
  }));

  const createdSockets: Array<{ closed: boolean }> = [];
  voiceConnectHook = async () => {
    const queue: string[] = [];
    let resolveRead: ((v: string | null) => void) | undefined;
    let sentReady = false;
    const pushMsg = (msg: string) => {
      if (resolveRead) { const r = resolveRead; resolveRead = undefined; r(msg); }
      else queue.push(msg);
    };
    const sock = {
      closed: false,
      read: () => queue.length > 0 ? Promise.resolve(queue.shift()!) : new Promise<string | null>((r) => { resolveRead = r; }),
      write: async () => {
        if (!sentReady) {
          sentReady = true;
          queueMicrotask(() => {
            pushMsg(JSON.stringify({ type: "session.created", session: { id: "s_eval" } }));
            pushMsg(JSON.stringify({ type: "session.updated", session: { id: "s_eval" } }));
          });
        }
      },
      close: async () => {
        sock.closed = true;
        if (resolveRead) { const r = resolveRead; resolveRead = undefined; r(null); }
      },
    };
    createdSockets.push(sock);
    return sock;
  };

  // Mount real App.tsx (which internally creates store, ManagementShell, RetainedPages, MorphableStage)
  // AND test a standalone store instance for isolated refresh/voice invariants.
  await import(pathToFileURL(resolve(APP_ROOT, "App.tsx")).href);
  await new Promise((r) => setTimeout(r, 40));

  // Verify MorphableStage received selectable tier models
  assert.ok(capturedMorphableStageProps);
  const initialModels = capturedMorphableStageProps.modelOverrideOptions as Array<{ valueKey: string }>;
  assert.equal(initialModels.length, 60);

  // Create dedicated store + mounted ManagementShell for controlled 100-cycle benchmark
  const storeOwner = createOwner(null);
  t.after(() => disposeOwner(storeOwner));
  const prevStoreOwner = currentOwner;
  currentOwner = storeOwner;
  let store!: ReturnType<typeof storeMod.createAppStore>;
  try {
    store = storeMod.createAppStore();
  } finally {
    currentOwner = prevStoreOwner;
  }
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(store.ready(), true);
  assert.equal(store.activeSpace(), "face");

  // Also check RetainedPage lazy mount & draft/state retention
  const pageActive = signal(false);
  let childInitCount = 0;
  const childDraft = signal("initial-draft");
  const owner = createOwner(null);
  const prevOwner = currentOwner;
  currentOwner = owner;
  let pageTree: { children: Array<{ style: Record<string, unknown> }> };
  try {
    pageTree = RetainedPageMod.RetainedPage({
      get active() { return pageActive(); },
      get children() {
        childInitCount += 1;
        return { tag: "ChildDraft", props: { draft: childDraft }, children: [], style: {} };
      },
    });
  } finally {
    currentOwner = prevOwner;
  }
  assert.equal(childInitCount, 0, "RetainedPage must lazy-mount children on first visit");
  pageActive.set(true);
  assert.equal(childInitCount, 1);
  childDraft.set("edited-draft");
  pageActive.set(false);
  assert.equal(childInitCount, 1);
  assert.equal(pageTree.children[0]!.style.display, "none");
  pageActive.set(true);
  assert.equal(childInitCount, 1, "RetainedPage must retain children across switches");
  assert.equal(childDraft(), "edited-draft");
  assert.equal(pageTree.children[0]!.style.display, "flex");
  disposeOwner(owner);

  // Mount real ManagementShell bound to `store`
  const shellOwner = createOwner(null);
  t.after(() => disposeOwner(shellOwner));
  const prevShellOwner = currentOwner;
  currentOwner = shellOwner;
  let shellTree: unknown;
  try {
    shellTree = ManagementShellMod.ManagementShell({ store });
  } finally {
    currentOwner = prevShellOwner;
  }

  resetStats();
  const spaces = ["models", "voice", "decisions", "home", "body", "tasks", "schedules", "plugins", "settings", "face"] as const;

  const switchStart = performance.now();
  for (let c = 0; c < 100; c += 1) {
    for (const sp of spaces) {
      store.openSpace(sp);
      assert.equal(store.activeSpace(), sp);
    }
  }
  const syncSwitchMs = performance.now() - switchStart;
  await new Promise((r) => setTimeout(r, 20));

  const rapidReport = {
    eval: "nav_100_cycles",
    totalTransitions: 100 * spaces.length,
    syncSwitchMs: Number(syncSwitchMs.toFixed(2)),
    motionPlayCalls: stats.motionPlay,
    motionResetCalls: stats.motionReset,
    pillBarMounts: { ...stats.pillBarMounts },
    spaceViewMounts: { ...stats.spaceViewMounts },
    viewCreations: stats.viewCreations,
    scheduleRulesScans: stats.scheduleRulesScans,
    workItemsScans: stats.workItemsScans,
    refreshCatalogCalls: stats.refreshCatalogCalls,
    workItemsListCalls: stats.workItemsListCalls,
    historyPageCalls: stats.historyPageCalls,
    scheduleSnapshotCalls: stats.scheduleSnapshotCalls,
    permissionStatusCalls: stats.permissionStatusCalls,
    stopStandbyCalls: stats.stopStandbyCalls,
    voiceConnectCalls: stats.voiceConnectCalls,
  };

  // Verify burst coalescing (ending on "tasks") + SWR behavior metrics
  let fakeNow = 10_000_000;
  t.mock.method(Date, "now", () => fakeNow);
  resetStats();
  store.openSpace("plugins");
  store.openSpace("schedules");
  store.openSpace("settings");
  store.openSpace("tasks");
  assert.equal(stats.refreshCatalogCalls + stats.workItemsListCalls + stats.historyPageCalls + stats.scheduleSnapshotCalls + stats.permissionStatusCalls, 0, "openSpace must defer refreshes out of synchronous switch");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(stats.refreshCatalogCalls, 0);
  assert.equal(stats.scheduleSnapshotCalls, 0);
  assert.equal(stats.permissionStatusCalls, 0);
  assert.equal(stats.workItemsListCalls, 1);
  assert.equal(stats.historyPageCalls, 1);
  const burstRefreshesTotal =
    stats.refreshCatalogCalls +
    stats.workItemsListCalls +
    stats.historyPageCalls +
    stats.scheduleSnapshotCalls +
    stats.permissionStatusCalls;

  // SWR check: visit tasks at t0 (above), revisit at t0 + 1s (within 3s), revisit at t0 + 4.5s (past 3s)
  const tasksFirstVisitCalls = stats.workItemsListCalls;
  fakeNow += 1_000;
  store.openSpace("home");
  store.openSpace("tasks");
  await new Promise((r) => setTimeout(r, 15));
  const tasksWithin3sCalls = stats.workItemsListCalls - tasksFirstVisitCalls;
  assert.equal(tasksWithin3sCalls, 0, "auto refresh within 3s cooldown should be skipped");
  fakeNow += 3_500;
  store.openSpace("home");
  store.openSpace("tasks");
  await new Promise((r) => setTimeout(r, 15));
  const tasksAfter3sCalls = stats.workItemsListCalls - tasksFirstVisitCalls - tasksWithin3sCalls;
  assert.equal(tasksAfter3sCalls, 1, "auto refresh after 3s cooldown should revalidate");

  // Verify retained pill-bar visibility & nav badge presence in ManagementShell tree
  function findNodes(node: unknown, pred: (n: { tag: string; props: Record<string, unknown>; style: Record<string, unknown> }) => boolean): Array<{ tag: string; props: Record<string, unknown>; style: Record<string, unknown> }> {
    const out: Array<{ tag: string; props: Record<string, unknown>; style: Record<string, unknown> }> = [];
    if (!node || typeof node !== "object") return out;
    if (Array.isArray(node)) { for (const item of node) out.push(...findNodes(item, pred)); return out; }
    const n = node as { tag?: string; props?: Record<string, unknown>; children?: unknown; style?: Record<string, unknown> };
    if (n.tag && pred(n as never)) out.push(n as never);
    if (n.children) out.push(...findNodes(n.children, pred));
    return out;
  }
  store.openSpace("settings");
  const pillSlots = findNodes(shellTree, (n) => n.tag === "View" && typeof n.style?.display === "string" && n.props?.class === "flex-1 min-w-0 h-11 flex-row items-center");
  assert.equal(pillSlots.length, 7, "all 7 visited context pill slots must stay retained");
  assert.equal(pillSlots.filter((s) => s.style.display === "flex").length, 1);
  assert.equal(pillSlots.filter((s) => s.style.display === "none").length, 6);
  assert.equal(findNodes(shellTree, (n) => n.props?.testID === "nav-schedules-active-dot").length, 1);
  assert.equal(findNodes(shellTree, (n) => n.props?.testID === "nav-tasks-active-dot").length, 1);

  // Measure nav badge scans across 20 workItem refreshes
  resetStats();
  for (let i = 0; i < 20; i += 1) {
    store.refreshWorkItems();
  }
  const badgeScansAcross20WorkItemUpdates = stats.workItemsScans;

  // Measure listSelectableTierModels overhead when unrelated store signals or reads occur
  resetStats();
  const tierStart = performance.now();
  for (let i = 0; i < 1000; i += 1) {
    void capturedMorphableStageProps.modelOverrideOptions;
  }
  const tierRead1kMs = performance.now() - tierStart;
  const tierCallsFor1kReads = stats.listSelectableCalls;

  // Functional correctness: openSpace, goBack, backToFace, manual refresh immediacy
  store.openSpace("plugins");
  store.setInspectedPluginId("vision-person-tracker");
  assert.equal(store.goBack(), true);
  assert.equal(store.inspectedPluginId(), null);
  assert.equal(store.goBack(), true);
  assert.equal(store.activeSpace(), "face");
  assert.equal(store.goBack(), false);

  store.openSpace("home");
  store.setHomeSubView("services");
  assert.equal(store.goBack(), true);
  assert.equal(store.homeSubView(), "devices");
  assert.equal(store.goBack(), true);
  assert.equal(store.activeSpace(), "face");

  // Manual refreshes must always execute immediately regardless of cooldown
  resetStats();
  await store.checkPluginUpdates();
  store.refreshWorkItems();
  store.refreshTasks(0);
  await store.refreshSchedules();
  store.refreshSystemPermissions();
  assert.equal(stats.refreshCatalogCalls, 1);
  assert.equal(stats.workItemsListCalls, 1);
  assert.equal(stats.historyPageCalls, 1);
  assert.equal(stats.scheduleSnapshotCalls, 1);
  assert.equal(stats.permissionStatusCalls, 1);

  // Verify non-voice management tab switches make 0 stopStandby calls when already stopped
  store.openSpace("models");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(store.voiceState().phase, "idle");
  resetStats();
  for (const mgmt of ["home", "body", "tasks", "schedules", "plugins", "settings"] as const) {
    store.openSpace(mgmt);
  }
  assert.equal(stats.stopStandbyCalls, 0, "management tab switches must not call stopStandby when already idle");

  // Measure quick face -> models -> home -> face prewarm socket preservation (wakeEnabled=false manual mode)
  store.setWakeEnabled(false);
  store.backToFace();
  await new Promise((r) => setTimeout(r, 20));
  resetStats();
  store.openSpace("models");
  store.openSpace("home");
  store.openSpace("face");
  await new Promise((r) => setTimeout(r, 20));
  const extraConnectsAfterHop = stats.voiceConnectCalls;
  assert.equal(stats.stopStandbyCalls, 0);
  assert.equal(extraConnectsAfterHop, 0, "prewarmed socket must survive quick non-voice navigation");

  // Verify Werewolf broadcast protection across space changes
  assert.ok(capturedAiBridge?.prepareBroadcast);
  const bcReady = await capturedAiBridge.prepareBroadcast("werewolf-judge");
  assert.equal(bcReady, true);
  assert.equal(store.voiceState().broadcast, true);
  store.openSpace("plugins");
  store.openSpace("models");
  assert.equal(store.voiceState().broadcast, true, "active broadcast must survive non-voice tab navigation");
  assert.notEqual(store.voiceState().phase, "idle");
  capturedAiBridge.releaseBroadcast?.("werewolf-judge");

  // Clean up store cleanly
  disposeOwner(shellOwner);
  disposeOwner(storeOwner);
  // Dispose store via App cleanup by exiting; App's cleanup runs in after()
  console.log(JSON.stringify({
    ...rapidReport,
    burstRefreshesTotal,
    tasksFirstVisitCalls,
    tasksWithin3sCalls,
    tasksAfter3sCalls,
    badgeScansAcross20WorkItemUpdates,
    tierRead1kMs: Number(tierRead1kMs.toFixed(2)),
    tierCallsFor1kReads,
    extraConnectsAfterHop,
    directListSelectable100: (() => {
      resetStats();
      for (let i = 0; i < 100; i += 1) storeModels.listSelectableTierModels(mockedLlmSnap as never);
      return stats.listSelectableCalls;
    })(),
  }));
});
