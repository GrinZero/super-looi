import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { DualLoopAiBus } from "../runtime/plugins/ai-bus.js";
import type { PluginDefinition, PluginManifest } from "../runtime/plugins/contracts.js";
import { createEffectScope } from "../runtime/plugins/effect-scope.js";
import { PluginKernelError } from "../runtime/plugins/errors.js";
import { PluginHost } from "../runtime/plugins/host.js";
import { compareSemVer, parseSemVer, satisfiesSemVerRange } from "../runtime/plugins/semver.js";

function makeManifest(
  id: string,
  overrides: Partial<PluginManifest> = {},
): PluginManifest {
  return {
    id,
    version: "1.0.0",
    minHostApiVersion: 2,
    category: "utilities",
    icon: "wrench",
    name: { "zh-CN": id, "en-US": id },
    summary: { "zh-CN": `${id} summary`, "en-US": `${id} summary` },
    author: { name: "Test" },
    permissions: [],
    ...overrides,
  };
}

test("SemVer parser and range matcher validate caret, tilde, compound, and prerelease rules", () => {
  assert.deepEqual(parseSemVer("1.2.3"), { major: 1, minor: 2, patch: 3, prerelease: [], raw: "1.2.3" });
  assert.ok(compareSemVer("1.2.0", "1.2.0-alpha.1") > 0);
  assert.equal(satisfiesSemVerRange("1.4.2", "^1.2.0"), true);
  assert.equal(satisfiesSemVerRange("2.0.0", "^1.2.0"), false);
  assert.equal(satisfiesSemVerRange("0.2.5", "^0.2.1"), true);
  assert.equal(satisfiesSemVerRange("0.3.0", "^0.2.1"), false);
  assert.equal(satisfiesSemVerRange("1.2.9", "~1.2.3"), true);
  assert.equal(satisfiesSemVerRange("1.3.0", "~1.2.3"), false);
  assert.equal(satisfiesSemVerRange("2.1.0", "^1.0.0 || >=2.0.0 <3.0.0"), true);

  assert.throws(
    () => parseSemVer("not-a-semver", "bad-plugin"),
    (err: unknown) => err instanceof PluginKernelError && err.code === "ERR_PLUGIN_INVALID_SEMVER",
  );
});

test("EffectScope unwinds child forked scopes and cleanups in strict LIFO order", async () => {
  const order: string[] = [];
  const root = createEffectScope("plugin:werewolf", "werewolf");
  root.onDispose(() => {
    order.push("root-1");
  });
  root.onDispose(() => {
    order.push("root-2");
  });

  const nightScope = root.fork("night-1");
  nightScope.onDispose(() => {
    order.push("night-1-a");
  });
  nightScope.onDispose(() => {
    order.push("night-1-b");
  });

  const witchScope = nightScope.fork("witch");
  witchScope.onDispose(() => {
    order.push("witch-only");
  });

  await witchScope.dispose();
  assert.deepEqual(order, ["witch-only"]);
  assert.equal(witchScope.active, false);
  assert.equal(nightScope.active, true);

  await root.dispose();
  assert.deepEqual(order, ["witch-only", "night-1-b", "night-1-a", "root-2", "root-1"]);
  // Idempotent second dispose
  await root.dispose();
  assert.equal(order.length, 5);
});

test("PluginHost migrates legacy plugin_settings table and invokes version migrate() hook", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE plugin_settings (
      id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL,
      configuration TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  db.prepare(
    "INSERT INTO plugin_settings (id, enabled, configuration, updated_at) VALUES (?, ?, ?, ?)",
  ).run("companion-cat", 1, JSON.stringify({ legacySpeed: "fast", followDistanceCm: 45 }), "2026-01-01T00:00:00Z");

  // First boot at v1.0.0 imports legacy settings
  const defV1: PluginDefinition<{ speedMode: string }, never> = {
    manifest: makeManifest("companion-cat", { version: "1.0.0", category: "vision_motion" }),
    initialState: (storage) => ({
      speedMode: storage.get<string>("legacySpeed") ?? "normal",
    }),
    create: () => ({ async start() {} }),
  };

  const hostV1 = new PluginHost(db, [defV1]);
  assert.equal(hostV1.snapshot("companion-cat").state.speedMode, "fast");
  await hostV1.close();

  // Second boot upgrades to v2.0.0 and runs migrate(fromVersion, toVersion, storage)
  let migratedPair: [string, string] | undefined;
  const defV2: PluginDefinition<{ speedMode: string }, never> = {
    manifest: makeManifest("companion-cat", { version: "2.0.0", category: "vision_motion" }),
    migrate: (fromVer, toVer, storage) => {
      migratedPair = [fromVer, toVer];
      const legacy = storage.get<string>("legacySpeed");
      if (legacy) {
        storage.set("speedMode", legacy === "fast" ? "agile_v2" : "calm_v2");
        storage.delete("legacySpeed");
      }
    },
    initialState: (storage) => ({
      speedMode: storage.get<string>("speedMode") ?? "calm_v2",
    }),
    create: () => ({ async start() {} }),
  };

  const hostV2 = new PluginHost(db, [defV2]);
  await hostV2.startAll();
  assert.deepEqual(migratedPair, ["1.0.0", "2.0.0"]);
  assert.equal(hostV2.snapshot("companion-cat").state.speedMode, "agile_v2");
  assert.equal(hostV2.snapshot("companion-cat").version, "2.0.0");

  await hostV2.close();
  db.close();
});

test("DAG topology rejects cycles and incompatible hard SemVer ranges with structured error codes", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const cycleA: PluginDefinition = {
      manifest: makeManifest("alpha-node", {
        provides: [{ id: "alpha.svc", version: "1.0.0" }],
        dependencies: [{ service: "beta.svc", versionRange: "^1.0.0" }],
      }),
      initialState: () => ({}),
      create: () => ({ async start() {} }),
    };
    const cycleB: PluginDefinition = {
      manifest: makeManifest("beta-node", {
        provides: [{ id: "beta.svc", version: "1.0.0" }],
        dependencies: [{ service: "alpha.svc", versionRange: "^1.0.0" }],
      }),
      initialState: () => ({}),
      create: () => ({ async start() {} }),
    };

    assert.throws(
      () => new PluginHost(db, [cycleA, cycleB]),
      (err: unknown) =>
        err instanceof PluginKernelError &&
        err.code === "ERR_PLUGIN_DEPENDENCY_CYCLE" &&
        err.message.includes("->"),
    );

    const providerV1: PluginDefinition = {
      manifest: makeManifest("vision-base", {
        provides: [{ id: "vision.tracker", version: "1.2.0" }],
      }),
      initialState: () => ({}),
      create: () => ({ async start() {} }),
    };
    const consumerNeedsV2: PluginDefinition = {
      manifest: makeManifest("werewolf-judge", {
        dependencies: [{ service: "vision.tracker", versionRange: "^2.0.0", optional: false }],
      }),
      initialState: () => ({}),
      create: () => ({ async start() {} }),
    };

    assert.throws(
      () => new PluginHost(db, [providerV1, consumerNeedsV2]),
      (err: unknown) =>
        err instanceof PluginKernelError && err.code === "ERR_PLUGIN_SERVICE_VERSION_MISMATCH",
    );
  } finally {
    db.close();
  }
});

test("DAG boots providers before consumers, cascades waiting_dependency on disable, and hot-swaps optional watchers", async () => {
  const db = new DatabaseSync(":memory:");
  const events: string[] = [];
  let staleTrackerRef: { identify: () => string } | undefined;

  // Register upper plugins BEFORE foundational provider to prove topological sorting
  const werewolfDef: PluginDefinition<{ trackedUser: string }, never> = {
    manifest: makeManifest("werewolf-judge", {
      category: "games_social",
      permissions: ["stage.ui"],
      dependencies: [{ service: "vision.tracker", versionRange: "^1.1.0", optional: false }],
    }),
    initialState: () => ({ trackedUser: "none" }),
    create: (ctx) => ({
      async start() {
        events.push("start:werewolf");
        const tracker = ctx.services.get<{ identify: () => string }>("vision.tracker");
        staleTrackerRef = tracker;
        ctx.setState({ trackedUser: tracker.identify() });
        ctx.stage?.usePresentation({
          active: true,
          facePosture: { kind: "floating_top", scale: 0.34, chrome: "pill" },
          drawerDetent: "large",
        });
        ctx.scope.onDispose(() => {
          events.push("dispose:werewolf-scope");
        });
      },
    }),
  };

  const softCompanionDef: PluginDefinition<{ enhanced: boolean }, never> = {
    manifest: makeManifest("ambient-greeter", {
      category: "persona_expression",
      dependencies: [{ service: "vision.tracker", versionRange: "^1.0.0", optional: true }],
    }),
    initialState: () => ({ enhanced: false }),
    create: (ctx) => ({
      async start() {
        events.push("start:greeter");
        ctx.services.whenAvailable<{ identify: () => string }>("vision.tracker", (svc, depScope) => {
          events.push(`greeter:bound:${svc.identify()}`);
          ctx.setState({ enhanced: true });
          depScope.onDispose(() => {
            events.push("greeter:unbound");
            ctx.setState({ enhanced: false });
          });
        });
      },
    }),
  };

  const visionProviderDef: PluginDefinition = {
    manifest: makeManifest("vision-identity", {
      category: "vision_motion",
      provides: [{ id: "vision.tracker", version: "1.3.0" }],
    }),
    initialState: () => ({}),
    create: (ctx) => ({
      async start() {
        events.push("start:vision");
        ctx.services.provide("vision.tracker", {
          identify: () => "player-seat-3",
        });
      },
    }),
  };

  const host = new PluginHost(db, [werewolfDef, softCompanionDef, visionProviderDef]);
  try {
    // Before startAll, werewolf has an unsatisfied hard dependency
    assert.equal(host.snapshot("werewolf-judge").lifecycle, "waiting_dependency");

    await host.startAll();
    // Vision must start before werewolf, and werewolf must now be active with stage presentation
    assert.equal(events.indexOf("start:vision") < events.indexOf("start:werewolf"), true);
    assert.equal(host.snapshot("werewolf-judge").lifecycle, "active");
    assert.equal(host.snapshot("werewolf-judge").state.trackedUser, "player-seat-3");
    assert.equal(host.stage.activePluginId(), "werewolf-judge");

    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(host.snapshot("ambient-greeter").state.enhanced, true);

    // Disabling foundational vision-identity suspends werewolf-judge into waiting_dependency
    // and unwinds werewolf's stage presentation + soft watcher's depScope!
    await host.setEnabled("vision-identity", false);
    assert.equal(host.snapshot("vision-identity").lifecycle, "stopped");
    assert.equal(host.snapshot("werewolf-judge").lifecycle, "waiting_dependency");
    assert.equal(host.snapshot("werewolf-judge").enabled, true);
    assert.equal(host.stage.activePluginId(), null);
    assert.equal(host.snapshot("ambient-greeter").lifecycle, "active");
    assert.equal(host.snapshot("ambient-greeter").state.enhanced, false);
    assert.ok(events.includes("dispose:werewolf-scope"));
    assert.ok(events.includes("greeter:unbound"));

    // Calling a retained service reference after provider stopped must throw ERR_PLUGIN_SERVICE_UNAVAILABLE
    assert.throws(
      () => staleTrackerRef!.identify(),
      (err: unknown) =>
        err instanceof PluginKernelError && err.code === "ERR_PLUGIN_SERVICE_UNAVAILABLE",
    );

    // Re-enabling vision-identity automatically wakes werewolf-judge and re-binds soft watcher
    await host.setEnabled("vision-identity", true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(host.snapshot("vision-identity").lifecycle, "active");
    assert.equal(host.snapshot("werewolf-judge").lifecycle, "active");
    assert.equal(host.stage.activePluginId(), "werewolf-judge");
    assert.equal(host.snapshot("ambient-greeter").state.enhanced, true);
  } finally {
    await host.close();
    db.close();
  }
});

test("DualLoopAiBus enforces permissions, Fail-Closed bail guards, and isolated 80ms voice waterfall budget", async () => {
  const scope = createEffectScope("plugin:test", "test-plugin");
  const bus = new DualLoopAiBus(() => "test-plugin");

  const unprivileged = bus.createScopedCapability(
    makeManifest("no-intercept", { permissions: ["ai.context"] }),
    scope,
  )!;
  assert.throws(
    () => unprivileged.interceptToolCall(() => undefined),
    (err: unknown) =>
      err instanceof PluginKernelError && err.code === "ERR_PLUGIN_PERMISSION_DENIED",
  );

  const privileged = bus.createScopedCapability(
    makeManifest("guard-plugin", { permissions: ["ai.context", "ai.intercept"] }),
    scope,
  )!;

  // Throwing inside a tool guard must Fail-Closed (`deny`), never Fail-Open
  const disposeCrashGuard = privileged.interceptToolCall(() => {
    throw Object.assign(new Error("Guard invariant broken"), { code: "ERR_WEREWOLF_SECRET" });
  });
  const denied = await bus.evaluateToolCall({
    channel: "voice",
    toolName: "reveal_roles",
    approvalMode: "yolo",
    arguments: {},
  });
  assert.equal(denied?.decision, "deny");
  if (denied?.decision === "deny") {
    assert.equal(denied.code, "ERR_WEREWOLF_SECRET");
    assert.match(denied.reason, /guard-plugin:ai\.interceptToolCall/);
  }
  disposeCrashGuard();

  // Waterfall timeout isolation: slow assembler (>80ms) is skipped without blocking or double-running fast downstream assembler
  const skipped: Array<{ pluginId: string; stage: string }> = [];
  let downstreamCalls = 0;

  privileged.useTurnAssembler(async (_draft, signal, _next) => {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 250);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    return _next(_draft);
  });

  const fastCap = bus.createScopedCapability(
    makeManifest("fast-plugin", { permissions: ["ai.context"] }),
    scope,
  )!;
  fastCap.useTurnAssembler(async (draft, _signal, next) => {
    downstreamCalls += 1;
    return next({
      ...draft,
      contextBlocks: [
        ...draft.contextBlocks,
        { pluginId: "fast-plugin", priority: 10, text: "Front camera sees Alice smiling." },
      ],
    });
  });

  const startedAt = Date.now();
  const assembled = await bus.assembleTurn({
    channel: "voice",
    userText: "Who is in front of you?",
    budgetMs: 50,
    onAssemblerSkipped: (info) => skipped.push({ pluginId: info.pluginId, stage: info.stage }),
  });
  const elapsed = Date.now() - startedAt;

  assert.ok(elapsed < 200, `Expected voice waterfall to finish within budget, took ${elapsed}ms`);
  assert.equal(downstreamCalls, 1);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].pluginId, "guard-plugin");
  assert.equal(
    assembled.contextBlocks.some((b) => b.text.includes("Alice smiling")),
    true,
  );

  await scope.dispose();
});

test("PluginHost handles 3-tier A->B->C wake-up, #private service proxies, ensureStarted races, and offline configure", async () => {
  const db = new DatabaseSync(":memory:");

  class PrivateCounterService {
    #secretCount = 41;
    increment(): number {
      this.#secretCount += 1;
      return this.#secretCount;
    }
  }

  let finishSlowStart!: () => void;
  const pluginA: PluginDefinition<{ note: string }, never> = {
    manifest: makeManifest("tier-a", {
      provides: [{ id: "svc.a", version: "1.0.0" }],
    }),
    initialState: (storage) => ({ note: storage.get<string>("note") ?? "init" }),
    create: (ctx) => ({
      async configure(values) {
        if (values.note !== undefined) {
          ctx.setState({ note: values.note });
        }
      },
      async start() {
        await new Promise<void>((resolve) => {
          finishSlowStart = resolve;
        });
        if (!ctx.enabled()) return;
        ctx.services.provide("svc.a", new PrivateCounterService());
      },
    }),
  };

  const pluginB: PluginDefinition = {
    manifest: makeManifest("tier-b", {
      provides: [{ id: "svc.b", version: "1.0.0" }],
      dependencies: [{ service: "svc.a", versionRange: "^1.0.0" }],
    }),
    initialState: () => ({}),
    create: (ctx) => ({
      async start() {
        const a = ctx.services.get<PrivateCounterService>("svc.a");
        const val = a.increment();
        ctx.services.provide("svc.b", { doubled: () => val * 2 });
      },
    }),
  };

  const pluginC: PluginDefinition<{ result: number }, never> = {
    manifest: makeManifest("tier-c", {
      dependencies: [{ service: "svc.b", versionRange: "^1.0.0" }],
    }),
    initialState: () => ({ result: 0 }),
    create: (ctx) => ({
      async start() {
        const b = ctx.services.get<{ doubled: () => number }>("svc.b");
        ctx.setState({ result: b.doubled() });
      },
    }),
  };

  const host = new PluginHost(db, [pluginC, pluginB, pluginA]);
  try {
    // Offline configure when disabled must persist and update state without throwing ERR_PLUGIN_DISABLED
    await host.setEnabled("tier-a", false);
    const savedDisabled = await host.configure("tier-a", false, { note: "saved-while-disabled" });
    assert.equal(savedDisabled.enabled, false);
    assert.equal(savedDisabled.state.note, "saved-while-disabled");

    // Re-enabling tier-a while slow start runs, then racing setEnabled(false) must serialize cleanly
    const enablePromise = host.setEnabled("tier-a", true);
    await new Promise((resolve) => setImmediate(resolve));
    const disablePromise = host.setEnabled("tier-a", false);
    finishSlowStart();
    await enablePromise;
    await disablePromise;
    assert.equal(host.snapshot("tier-a").lifecycle, "stopped");
    assert.equal(host.snapshot("tier-b").lifecycle, "waiting_dependency");
    assert.equal(host.snapshot("tier-c").lifecycle, "waiting_dependency");

    // Enabling tier-a to completion wakes the entire 3-tier chain A -> B -> C before setEnabled resolves
    const enableAgain = host.setEnabled("tier-a", true);
    await new Promise((resolve) => setImmediate(resolve));
    finishSlowStart();
    await enableAgain;

    assert.equal(host.snapshot("tier-a").lifecycle, "active");
    assert.equal(host.snapshot("tier-b").lifecycle, "active");
    assert.equal(host.snapshot("tier-c").lifecycle, "active");
    assert.equal(host.snapshot("tier-c").state.result, 84);
  } finally {
    await host.close();
    db.close();
  }
});

test("DualLoopAiBus enforces monotonic tool guard severity and stage_persona idle isolation", async () => {
  let activeStagePlugin: string | null = null;
  const scope = createEffectScope("plugin:bus", "bus");
  const bus = new DualLoopAiBus(() => activeStagePlugin);

  const p1 = bus.createScopedCapability(
    makeManifest("allow-plugin", { permissions: ["ai.context", "ai.intercept"] }),
    scope,
  )!;
  const p2 = bus.createScopedCapability(
    makeManifest("ask-plugin", { permissions: ["ai.context", "ai.intercept"] }),
    scope,
  )!;

  // Upstream "allow" must NOT skip downstream "ask"
  p1.interceptToolCall(() => ({ decision: "allow" }));
  p2.interceptToolCall(() => ({ decision: "ask", promptPayload: { operation: "codex_exec" } }));

  const decision = await bus.evaluateToolCall({
    channel: "task",
    toolName: "codex_exec",
    approvalMode: "ask",
    arguments: {},
  });
  assert.equal(decision?.decision, "ask");

  // stage_persona must NOT leak when no stage plugin is in the foreground (`activeStagePlugin === null`)
  p1.usePersonaOverlay({ mode: "stage_persona", instructions: "You are the Werewolf Judge." });
  p2.usePersonaOverlay({ mode: "append_rules", instructions: "Always speak politely." });

  assert.equal(bus.renderAmbientInstructions().includes("Werewolf Judge"), false);
  assert.equal(bus.renderAmbientInstructions().includes("Always speak politely."), true);

  // Entering foreground stage activates stage_persona and places it ahead of background overlays
  activeStagePlugin = "allow-plugin";
  const draft = await bus.assembleTurn({ channel: "task", userText: "Start game" });
  assert.equal(draft.contextBlocks[0]?.pluginId, "allow-plugin");
  assert.equal(draft.contextBlocks[0]?.text, "You are the Werewolf Judge.");
  assert.equal(draft.contextBlocks[1]?.pluginId, "ask-plugin");

  await scope.dispose();
});

test("PluginHost enforces builtinCore always-enabled boot recovery and rejects disabling via setEnabled or configure", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE IF NOT EXISTS plugin_installations (
      id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL,
      installed_version TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'builtin',
      updated_at INTEGER NOT NULL
    )
  `);
  db.prepare(
    `INSERT INTO plugin_installations (id, enabled, installed_version, source, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run("core-vision", 0, "1.0.0", "builtin", new Date().toISOString());

  const coreDef: PluginDefinition = {
    manifest: makeManifest("core-vision", {
      version: "1.1.0",
      builtinCore: true,
      activation: "startup",
    }),
    initialState: () => ({ note: "" }),
    create: (ctx) => ({
      async start() {},
      async configure(values) {
        ctx.setState({ note: values.note ?? "" });
      },
    }),
  };

  const host = new PluginHost(db, [coreDef]);
  try {
    await host.startStartupPlugins();
    const booted = host.snapshot("core-vision");
    assert.equal(booted.enabled, true);
    assert.equal(booted.lifecycle, "active");

    await assert.rejects(
      () => host.setEnabled("core-vision", false),
      (err: unknown) =>
        err instanceof PluginKernelError &&
        err.code === "ERR_PLUGIN_CORE_CANNOT_DISABLE" &&
        err.stage === "plugin_host.set_enabled",
    );
    await assert.rejects(
      () => host.configure("core-vision", false, { note: "bad" }),
      (err: unknown) =>
        err instanceof PluginKernelError &&
        err.code === "ERR_PLUGIN_CORE_CANNOT_DISABLE" &&
        err.stage === "plugin_host.configure",
    );

    const configured = await host.configure("core-vision", true, { note: "kept-enabled" });
    assert.equal(configured.enabled, true);
    assert.equal(configured.lifecycle, "active");
    assert.equal(configured.state.note, "kept-enabled");
  } finally {
    await host.close();
    db.close();
  }
});

test("PluginHost v2.1 provides isolated secrets, scoped WebSockets, paths, quiet-hours, and ai.complete/runBackgroundTask forwarding", async () => {
  const db = new DatabaseSync(":memory:");
  const vaultData = new Map<string, string>([
    ["model", JSON.stringify({ apiKey: "host-model-key" })],
    ["plugin.alpha", JSON.stringify({ app_secret: "alpha-secret-9999" })],
  ]);
  const vault = {
    get: (key: string) => vaultData.get(key) ?? "",
    set: (key: string, value: string) => {
      vaultData.set(key, value);
    },
    remove: (key: string) => {
      vaultData.delete(key);
    },
  };

  const registeredSecrets: string[] = [];
  const sockets: Array<{ url: string; closed: boolean; closeReason: string | null }> = [];
  let pendingSocketResolve: ((conn: any) => void) | undefined;
  let quietNow = true;
  const speakCalls: Array<Record<string, unknown>> = [];
  const completeCalls: Array<Record<string, unknown>> = [];
  const bgCalls: Array<Record<string, unknown>> = [];

  let alphaCtx: any;
  let betaCtx: any;
  let plainCtx: any;

  const alphaDef: PluginDefinition = {
    manifest: makeManifest("alpha", {
      category: "connectors",
      permissions: ["storage.secrets", "network.websocket", "ai.llm", "ai.proactive"],
      activation: "startup",
    }),
    initialState: () => ({}),
    create: (ctx) => {
      alphaCtx = ctx;
      return { async start() {} };
    },
  };
  const betaDef: PluginDefinition = {
    manifest: makeManifest("beta", {
      permissions: ["storage.secrets"],
      activation: "startup",
    }),
    initialState: () => ({}),
    create: (ctx) => {
      betaCtx = ctx;
      return { async start() {} };
    },
  };
  const plainDef: PluginDefinition = {
    manifest: makeManifest("plain", {
      permissions: [],
      activation: "startup",
    }),
    initialState: () => ({}),
    create: (ctx) => {
      plainCtx = ctx;
      return { async start() {} };
    },
  };

  const host = new PluginHost(db, [alphaDef, betaDef, plainDef], {
    vault,
    resolvePluginPaths: (pluginId) => ({
      dataDir: `/tmp/plugins/${pluginId}`,
      cacheDir: `/tmp/plugins/${pluginId}/cache`,
    }),
    onSecretValuesChanged: (_pluginId, values) => {
      registeredSecrets.push(...values);
    },
    connectWebSocket: async (url, options) => {
      if (url.includes("slow-connect")) {
        return await new Promise((resolve) => {
          pendingSocketResolve = resolve;
        });
      }
      const sock = {
        url,
        closed: false,
        tlsPeerSha256: options?.tlsPinnedSha256,
        droppedDataFrames: 0,
        closeCode: null as number | null,
        closeReason: null as string | null,
        async write() {},
        async read() {
          sock.droppedDataFrames = 3;
          return null;
        },
        async close(code?: number | null, reason?: string | null) {
          sock.closed = true;
          sock.closeCode = code ?? 1000;
          sock.closeReason = reason ?? null;
        },
      };
      sockets.push(sock);
      return sock;
    },
    aiBridge: {
      isQuietHoursNow: () => quietNow,
      speak: async (opts) => {
        speakCalls.push(opts as unknown as Record<string, unknown>);
        return { completed: true };
      },
      complete: async (opts) => {
        completeCalls.push(opts as unknown as Record<string, unknown>);
        return { text: '{"shouldNotify":true}' };
      },
      runBackgroundTask: async (opts) => {
        bgCalls.push(opts as unknown as Record<string, unknown>);
        return {
          taskId: "task_bg_1",
          sessionId: opts.options?.sessionId ?? "default",
          answer: "ok",
          blockedApprovals: [{ toolName: "bash", operation: "bash" }],
        };
      },
    },
  });

  try {
    await host.startStartupPlugins();

    // Paths & permission boundaries
    assert.deepEqual(alphaCtx.paths, {
      dataDir: "/tmp/plugins/alpha",
      cacheDir: "/tmp/plugins/alpha/cache",
    });
    assert.equal(plainCtx.secrets, undefined);
    assert.equal(plainCtx.network, undefined);
    assert.equal(plainCtx.ai, undefined);
    assert.equal(betaCtx.network, undefined);

    // Secrets isolation & secretValues hydration
    assert.equal(alphaCtx.secrets.get("app_secret"), "alpha-secret-9999");
    assert.equal(alphaCtx.secrets.get("apiKey"), undefined);
    assert.equal(betaCtx.secrets.get("app_secret"), undefined);
    assert.equal(registeredSecrets.includes("alpha-secret-9999"), true);
    assert.deepEqual(host.secretValues(), ["alpha-secret-9999"]);

    alphaCtx.secrets.set("app_secret", "rotated-secret-1234");
    betaCtx.secrets.set("beta_key", "beta-secret-5678");
    assert.equal(alphaCtx.secrets.get("app_secret"), "rotated-secret-1234");
    assert.equal(betaCtx.secrets.get("beta_key"), "beta-secret-5678");
    assert.deepEqual(host.secretValues().sort(), ["beta-secret-5678", "rotated-secret-1234"]);
    assert.equal(JSON.parse(vaultData.get("model")!).apiKey, "host-model-key");
    alphaCtx.secrets.delete("app_secret");
    assert.equal(vaultData.has("plugin.alpha"), false);

    // AI complete, quiet-hours, speak, and runBackgroundTask forwarding
    assert.equal(alphaCtx.ai.isQuietHoursNow(), true);
    quietNow = false;
    assert.equal(alphaCtx.ai.isQuietHoursNow(), false);

    await alphaCtx.ai.speak({ spokenText: "测试播报", respectQuietHours: true });
    assert.equal(speakCalls[0]?.respectQuietHours, true);

    const completion = await alphaCtx.ai.complete({
      systemPrompt: "sys",
      prompt: "judge",
      images: [{ data: "QUJD", mimeType: "image/png" }],
      maxTokens: 128,
    });
    assert.equal(completion.text, '{"shouldNotify":true}');
    assert.equal(completeCalls[0]?.pluginId, "alpha");

    const bg = await alphaCtx.ai.runBackgroundTask("do work", {
      sessionId: "feishu_chat_1",
      approvalMode: "ask",
      images: [{ type: "image", data: "QUJD", mimeType: "image/png" }],
    });
    assert.equal(bg.sessionId, "feishu_chat_1");
    assert.equal(bg.blockedApprovals?.[0]?.toolName, "bash");
    assert.equal((bgCalls[0] as any)?.options?.sessionId, "feishu_chat_1");

    // WebSocket URL validation and EffectScope auto-cleanup
    await assert.rejects(
      () => alphaCtx.network.connectWebSocket("https://open.feishu.cn/ws"),
      (err: unknown) => err instanceof PluginKernelError && err.code === "ERR_PLUGIN_INVALID_URL",
    );

    const childScope = alphaCtx.forkScope("conn");
    const pin = "ab".repeat(32);
    const ws1 = await alphaCtx.network.connectWebSocket("wss://msg.feishu.cn/ws", { tlsPinnedSha256: pin }, childScope);
    assert.equal(ws1.tlsPeerSha256, pin);
    assert.equal(ws1.droppedDataFrames, 0);
    await ws1.read();
    assert.equal(ws1.droppedDataFrames, 3);
    assert.equal(sockets.length, 1);
    assert.equal(sockets[0]!.closed, false);
    await childScope.dispose();
    assert.equal(sockets[0]!.closed, true);
    assert.equal(sockets[0]!.closeReason, "plugin_scope_disposed");

    // Disposing scope while connect is in flight closes socket immediately
    const midScope = alphaCtx.forkScope("mid-connect");
    const inflightConnect = alphaCtx.network.connectWebSocket("wss://slow-connect.feishu.cn/ws", undefined, midScope);
    await midScope.dispose();
    const lateSocket = {
      url: "wss://slow-connect.feishu.cn/ws",
      closed: false,
      async write() {},
      async read() { return null; },
      async close() { lateSocket.closed = true; },
    };
    pendingSocketResolve!(lateSocket);
    await assert.rejects(
      () => inflightConnect,
      (err: unknown) => err instanceof PluginKernelError && err.code === "ERR_PLUGIN_SCOPE_DISPOSED",
    );
    assert.equal(lateSocket.closed, true);

    // Disable alpha closes any root-scoped sockets automatically
    await alphaCtx.network.connectWebSocket("wss://root.feishu.cn/ws");
    assert.equal(sockets.length, 2);
    assert.equal(sockets[1]!.closed, false);
    await host.setEnabled("alpha", false);
    assert.equal(sockets[1]!.closed, true);
  } finally {
    await host.close();
    db.close();
  }
});


test("plugin decisions follow the saved host selection across restarts and preserve service errors", async (t) => {
  const { DecisionModels } = await import("../runtime/decision.js");
  const slots = new Map<string, string>();
  const vault = { get: (k: string) => slots.get(k) ?? "", set: (k: string, v: string) => { slots.set(k, v); }, remove: (k: string) => { slots.delete(k); } };
  const settings = new DecisionModels(vault);
  const bus = new DualLoopAiBus(undefined, { decide: (_, request) => new DecisionModels(vault).decide(request) });
  const scope = createEffectScope("decision", "consumer");
  const capability = (permissions: PluginManifest["permissions"]) => bus.createScopedCapability(makeManifest("consumer", { permissions }), scope)!;
  const plugin = capability(["ai.decision"]);
  const request = {
    state: "Yes",
    questions: {
      ready: { type: "noul" as const, instructions: "Is the user ready?" },
      action: { type: "choice" as const, instructions: "Next step?", criteria: { start: "Ready", wait: "Not ready" } },
      urgency: { type: "score" as const, instructions: "How urgent?", criteria: ["Later", "Now"] },
    },
  };
  await assert.rejects(plugin.decide(request), { code: "ERR_DECISION_UNCONFIGURED" });
  await assert.rejects(capability(["ai.llm"]).decide(request), { code: "ERR_PLUGIN_PERMISSION_DENIED" });
  const endpoint = settings.snapshot().profiles.find(profile => profile.id === "jev")!.endpoint;
  settings.save({ endpoint, model: "jev-latest", apiKey: "private-key" });
  settings.save({ endpoint, model: "another-model", apiKey: "" });
  assert.throws(() => settings.save({ endpoint: "https://other.example/decide", model: "third", apiKey: "" }));
  const answer = {
    model: "another-model",
    answers: {
      ready: { type: "noul", noul: 0.92 },
      action: { type: "choice", choice: "start", confidence: 0.9, probabilities: { start: 0.9, wait: 0.1 } },
      urgency: { type: "score", score: 0.7, confidence: 0.8, probabilities: { 0: 0.3, 1: 0.7 }, legend: { 0: "Later", 1: "Now" } },
    },
  };
  const network = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, endpoint);
    assert.deepEqual(JSON.parse(init.body), { model: "another-model", ...request });
    assert.equal(init.headers.Authorization, "Bearer private-key");
    return Response.json(answer);
  });
  assert.deepEqual(await plugin.decide(request), answer);
  network.mock.mockImplementation(async () => new Response("invalid private-key", { status: 401 }));
  await assert.rejects(plugin.decide(request), { stage: "decision.response", code: 401, message: "invalid [redacted]" });
  await scope.dispose();
  await assert.rejects(plugin.decide(request), { code: "ERR_PLUGIN_INACTIVE" });
});

test("a restored startup plugin can decide while its context is created", async () => {
  const db = new DatabaseSync(":memory:");
  const answers: Array<Promise<unknown>> = [];
  const definition: PluginDefinition = {
    manifest: makeManifest("decision-consumer", { permissions: ["ai.decision"], activation: "startup", minHostApiVersion: 3 }),
    initialState: () => ({}),
    create(context) {
      answers.push(context.ai!.decide({ state: "start", questions: { ready: { type: "noul", instructions: "Ready?" } } }));
      return { async start() {} };
    },
  };
  const result = { model: "test", answers: { ready: { type: "noul" as const, noul: 1 } } };
  const drivers = { aiBridge: { decide: async () => result } };
  let host = new PluginHost(db, [definition], drivers);
  try {
    await host.setEnabled("decision-consumer", true);
    await host.close();
    host = new PluginHost(db, [definition], drivers);
    assert.deepEqual(await Promise.all(answers), [result, result]);
  } finally {
    await host.close();
    db.close();
  }
});

test("a selected package retains disabled state across update and restart, then unregisters on uninstall", async () => {
  const db = new DatabaseSync(":memory:");
  let starts = 0;
  let removals = 0;
  const definition = (version: string): PluginDefinition => ({
    manifest: makeManifest("optional-game", { version }),
    initialState: () => ({}),
    create: () => ({ async start() { starts++; } }),
    uninstall() { removals++; },
  });
  db.exec("CREATE TABLE saved_package (version TEXT)");
  const persist = (version: string) => {
    db.exec("DELETE FROM saved_package");
    db.prepare("INSERT INTO saved_package VALUES (?)").run(version);
  };
  let host = new PluginHost(db, []);
  try {
    assert.equal(host.snapshots().length, 0);
    await host.installDefinition(definition("1.0.0"), { mounted: () => persist("1.0.0") });
    await host.setEnabled("optional-game", false);
    await host.installDefinition(definition("1.1.0"), { mounted: () => persist("1.1.0") });
    await host.close();

    host = new PluginHost(db, []);
    const { version } = db.prepare("SELECT version FROM saved_package").get()!;
    const restored = await host.installDefinition(definition(String(version)), { restoring: true });
    assert.equal(restored.version, "1.1.0");
    assert.equal(restored.enabled, false);
    assert.equal(starts, 1);

    await host.uninstall("optional-game", () => db.exec("DELETE FROM saved_package"));
    assert.equal(removals, 1);
    assert.equal(host.snapshots().length, 0);
    assert.equal(db.prepare("SELECT * FROM saved_package").get(), undefined);
    assert.equal(db.prepare("SELECT * FROM plugin_installations WHERE id = 'optional-game'").get(), undefined);
  } finally {
    await host.close();
    db.close();
  }
});

test("decision providers keep legacy Jev settings and translate native Decisions requests", async (t) => {
  const { DecisionModels } = await import("../runtime/decision.js");
  let stored = JSON.stringify({ model: "jev-local", endpoint: "https://jev.example/decide", apiKey: "legacy" });
  const models = new DecisionModels({ get: () => stored, set: (_, value) => { stored = value; }, remove: () => {} });
  const [jev, openai, google] = models.snapshot().profiles;
  assert.equal(jev.model, "jev-local");
  assert.equal(jev.hasKey, true);
  const request = { state: { approved: true }, questions: {
    ready: { type: "noul" as const, instructions: "Ready?", criteria: { true: "Approved" } },
    next: { type: "choice" as const, instructions: "Next?", criteria: { go: null, wait: "Wait" } },
    priority: { type: "score" as const, instructions: "Priority?", criteria: ["Low", "High"] },
  } };
  const answers = {
    ready: { type: "noul", noul: 0.8 },
    next: { type: "choice", choice: "go", confidence: 0.7, probabilities: { go: 0.9, wait: 0.1 } },
    priority: { type: "score", score: 0.9, confidence: 0.7, probabilities: { 0: 0.1, 1: 0.9 }, legend: { 0: "Low", 1: "High" } },
  };
  models.save({ ...openai, provider: "openai", apiKey: "openai-key" });
  const network = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, openai.endpoint);
    assert.equal(init.headers.Authorization, "Bearer openai-key");
    assert.deepEqual(JSON.parse(init.body), {
      model: openai.model, input: JSON.stringify(request.state), questions: [
        { type: "predicate", name: "ready", instructions: "Ready?\nTrue: Approved" },
        { type: "choice", name: "next", instructions: "Next?", choices: [{ value: "go" }, { value: "wait", description: "Wait" }] },
        { type: "score", name: "priority", instructions: "Priority?", levels: [{ label: "Low" }, { label: "High" }] },
      ],
    });
    return Response.json({ model: openai.model, answers: [
      { type: "predicate", name: "ready", probability: 0.8 },
      { ...answers.next, name: "next", probabilities: [{ value: "go", probability: 0.9 }, { value: "wait", probability: 0.1 }] },
      { ...answers.priority, name: "priority", probabilities: [{ value: 0, label: "Low", probability: 0.1 }, { value: 1, label: "High", probability: 0.9 }] },
    ] });
  });
  assert.deepEqual(await models.decide(request), { model: openai.model, answers });
  network.mock.mockImplementation(async () => Response.json({ model: openai.model, answers: [{ name: "ready", type: "refusal" }] }));
  await assert.rejects(models.decide(request), { code: "refusal" });

  models.save({ ...google, provider: "google", apiKey: "google-key" });
  network.mock.mockImplementation(async (url, init) => {
    assert.equal(url, google.endpoint);
    assert.deepEqual(init.headers, { "x-goog-api-key": "google-key", "Content-Type": "application/json" });
    assert.deepEqual(JSON.parse(init.body), {
      model: google.model, input: JSON.stringify(request.state), questions: {
        ready: { type: "noul", instructions: "Ready?", criteria: { true_description: "Approved" } },
        next: { type: "choice", instructions: "Next?", criteria: { go: "go", wait: "Wait" } },
        priority: request.questions.priority,
      },
    });
    return Response.json({ answers });
  });
  assert.deepEqual(await models.decide(request), { model: google.model, answers });
  const sparseScore = { type: "score", score: 1.8, confidence: 0.9,
    legend: { 0: "Low", 2: "High" }, probabilities: { 0: 0.1, 2: 0.9 } };
  network.mock.mockImplementation(async () => Response.json({ answers: { priority: sparseScore } }));
  assert.deepEqual((await models.decide({ state: "Urgent", questions: {
    priority: { ...request.questions.priority, criteria: ["Low", "", "High"] },
  } })).answers.priority, sparseScore);
  models.save({ ...jev, provider: "jev", apiKey: "" });
  assert.equal(models.snapshot().active, "jev");
  assert.deepEqual(models.snapshot().profiles.filter(profile => profile.hasKey).map(profile => profile.id), ["jev", "openai", "google"]);
});

test("gateway presets and a manual endpoint select independent credentials and wire protocols", async t => {
  const { DecisionModels } = await import("../runtime/decision.js");
  let record = "";
  const vault = { get: () => record, set: (_: string, value: string) => { record = value; }, remove: () => {} };
  const settings = new DecisionModels(vault);
  const profiles = settings.snapshot().profiles;
  const request = { state: "ready", questions: { check: { type: "noul" as const, instructions: "Ready?" } } };
  let expectedUrl = "", expectedKey = "", expectedModel = "";
  let protocol: "jev" | "openai" | "google" = "jev";
  const network = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, expectedUrl);
    const body = JSON.parse(init.body);
    assert.equal(body.model, expectedModel);
    assert.equal(protocol === "google" ? init.headers["x-goog-api-key"] : init.headers.Authorization,
      protocol === "google" ? expectedKey : "Bearer " + expectedKey);
    const answers = { check: { type: "noul", noul: 0.9 } };
    if (protocol === "openai") {
      assert.deepEqual(body.questions, [{ name: "check", type: "predicate", instructions: "Ready?" }]);
      return Response.json({ model: body.model, answers: [{ name: "check", type: "predicate", probability: 0.9 }] });
    }
    assert.deepEqual(body.questions, request.questions);
    assert.equal(body[protocol === "jev" ? "state" : "input"], "ready");
    return Response.json({ model: body.model, answers });
  });
  for (const id of ["openrouter", "vercel", "custom", "openrouter"] as const) {
    const profile = profiles.find(item => item.id === id)!;
    protocol = id === "custom" ? "google" : profile.protocol;
    expectedUrl = profile.endpoint || "https://custom.example/decide";
    expectedModel = profile.model || "custom-model";
    expectedKey = id + "-key";
    const configured = settings.snapshot().profiles.find(item => item.id === id)!.hasKey;
    settings.save({ provider: id, protocol, endpoint: expectedUrl, model: expectedModel, apiKey: configured ? "" : expectedKey });
    const restored = new DecisionModels(vault);
    assert.equal(restored.snapshot().active, id);
    assert.equal((await restored.decide(request)).answers.check.type, "noul");
  }
  network.mock.mockImplementation(async () => Response.json({ model: expectedModel, answers: { check: { type: "refusal" } } }));
  await assert.rejects(settings.decide(request), { stage: "decision.response", code: "refusal" });
  network.mock.mockImplementation(async () => Response.json({ model: expectedModel, answers: { check: { type: "choice", choice: "go" } } }));
  await assert.rejects(settings.decide({ state: "ready", questions: {
    check: { type: "choice", instructions: "Next?", criteria: { go: "Ready", wait: "Pending" } },
  } }), { stage: "decision.response", code: "ERR_DECISION_INCOMPLETE_ANSWER" });
});

test("Host API v7 enforces calendar.system, host.management, and ai.model_provider permission gating", async () => {
  const { HOST_PLUGIN_API_VERSION } = await import("../runtime/plugins/shared-types.js");
  const { SystemCalendarBroker, createNativeSystemCalendarPort, createSystemCalendarCapability } = await import("../runtime/system-calendar.js");
  const { createManagementCapability } = await import("../runtime/management.js");
  assert.equal(HOST_PLUGIN_API_VERSION, 11);

  const mgmtScope = createEffectScope("plugin:mgmt-test", "mgmt-test");
  const fakeFacade = { getOverview: async () => ({} as any) } as any;
  assert.equal(
    createManagementCapability(makeManifest("other-plugin", { permissions: ["host.management"] }), mgmtScope, () => fakeFacade),
    undefined,
  );
  assert.equal(
    createManagementCapability(makeManifest("orca-bridge", { permissions: [] }), mgmtScope, () => fakeFacade),
    undefined,
  );
  assert.equal(
    createManagementCapability(
      { ...makeManifest("orca-bridge", { permissions: ["host.management"] }), author: { name: "ThirdParty", verified: false } },
      mgmtScope,
      () => fakeFacade,
    ),
    undefined,
  );
  assert.ok(
    createManagementCapability(
      { ...makeManifest("orca-bridge", { permissions: ["host.management"] }), author: { name: "Super LOOI", verified: true } },
      mgmtScope,
      () => fakeFacade,
    ),
  );
  await mgmtScope.dispose();

  const broker = new SystemCalendarBroker();
  const scope = createEffectScope("plugin:cal-test", "cal-test");
  const withoutPerm = createSystemCalendarCapability(makeManifest("no-cal"), scope, broker);
  assert.equal(withoutPerm, undefined);

  const withPerm = createSystemCalendarCapability(
    makeManifest("with-cal", { permissions: ["calendar.system"] }),
    scope,
    broker,
  );
  assert.ok(withPerm);
  assert.equal(withPerm.permissionStatus(), "unavailable");
  await assert.rejects(
    withPerm.listCalendars(),
    (err: unknown) => err instanceof PluginKernelError && err.code === "ERR_SYSTEM_CALENDAR_UNAVAILABLE",
  );

  broker.attachNativePort(
    createNativeSystemCalendarPort({
      permissionStatus: () => "granted",
      requestPermission: async () => "granted",
      listCalendars: async () => JSON.stringify([{ id: "sys-1", title: "Work", readOnly: false }]),
      listEvents: async () => "[]",
      createEvent: async () => {
        throw new Error("[stage=calendar.native.createEvent code=ERR_SYSTEM_CALENDAR_PERMISSION_DENIED] Calendar write denied");
      },
      updateEvent: async () => "{}",
      deleteEvent: async () => {},
    }),
  );

  assert.equal(withPerm.permissionStatus(), "granted");
  const cals = await withPerm.listCalendars();
  assert.equal(cals.length, 1);
  assert.equal(cals[0]?.title, "Work");

  await assert.rejects(
    withPerm.createEvent({ title: "Meet", startMs: 1000, endMs: 2000 }),
    (err: unknown) =>
      err instanceof PluginKernelError &&
      err.stage === "calendar.native.createEvent" &&
      err.code === "ERR_SYSTEM_CALENDAR_PERMISSION_DENIED",
  );

  await scope.dispose();
  assert.equal(withPerm.permissionStatus(), "unavailable");
  await assert.rejects(
    withPerm.listCalendars(),
    (err: unknown) => err instanceof PluginKernelError && err.code === "ERR_PLUGIN_SCOPE_DISPOSED",
  );
  broker.close();
});
