import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginRequestInput, PluginRequestOutput, PluginRequests } from "orca/host";
import type { OrcaWorkerApi } from "orca/worker";
import { BridgeSessionManager } from "./bridge-session.js";
import {
  BridgeProtocolError,
  extractBridgeError,
  type MacHostSnapshot,
  type MobileCancelTaskResult,
  type MobileMemoryListResult,
  type MobileMemoryReadResult,
  type MobileMemorySearchResult,
  type MobileOverviewSnapshot,
  type MobileTaskDetail,
  type MobileTasksPage,
  type MobileTaskTraceExport,
  type MobileWorkspaceChunkResult,
  type MobileWorkspaceListResult,
  type MobileWorkspaceReadResult,
} from "./generated/protocol.js";
import { MacControlExecutor, defaultCliRunner, type OrcaCliRunner } from "./mac-executor.js";
import type { WorkbenchOpenResult, WorkbenchPanelTab } from "./panel-contract.js";
import { startWorkbenchWebServer, type WorkbenchWebServer } from "./workbench-server.js";

const MAX_RENDER_TEXT_CHARS = 1_048_576;
const MAX_EDITOR_TEXT_CHARS = 4_194_304;

export function resolveReadTextLimit(surface?: string): number {
  return surface === "editor" ? MAX_EDITOR_TEXT_CHARS : MAX_RENDER_TEXT_CHARS;
}

export interface WorkerTestHooks {
  readonly cliRunner?: OrcaCliRunner;
}

let activeManager: BridgeSessionManager | undefined;
let activeWorkbenchServer: WorkbenchWebServer | undefined;
let testHooks: WorkerTestHooks = {};

export function __setWorkerTestHooks(hooks: WorkerTestHooks): void {
  testHooks = hooks;
}

function clampString(raw: string, maxChars = MAX_RENDER_TEXT_CHARS): { text: string; truncated: boolean } {
  if (raw.length <= maxChars) return { text: raw, truncated: false };
  return { text: raw.slice(0, maxChars), truncated: true };
}

function toPanelError(error: unknown, fallbackStage: string): Error {
  const err = extractBridgeError(error, fallbackStage, "action_failed");
  const out = new Error(`[stage=${err.stage} code=${err.code}] ${err.reason}`);
  (out as unknown as { code: string }).code =
    err.code === "ERR_INVALID_PARAMS" ? "invalid_params" : "action_failed";
  return out;
}

function parseCliJson(args: readonly string[], stdout: string): Record<string, unknown> {
  const stage = `workbench.cli.${args.slice(0, 2).join(".")}`;
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new BridgeProtocolError({
      stage,
      code: "ERR_EMPTY_CLI_OUTPUT",
      reason: `orca ${args.join(" ")} produced empty stdout`,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new BridgeProtocolError({
      stage,
      code: "ERR_INVALID_CLI_JSON",
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BridgeProtocolError({
      stage,
      code: "ERR_INVALID_CLI_JSON",
      reason: `orca ${args.join(" ")} returned non-object JSON`,
    });
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.ok === false) {
    const errObj = rec.error as Record<string, unknown> | undefined;
    throw new BridgeProtocolError({
      stage,
      code: typeof errObj?.code === "string" ? errObj.code : "ERR_CLI_REJECTED",
      reason: typeof errObj?.message === "string" ? errObj.message : "Orca CLI returned ok=false",
    });
  }
  return rec;
}

function isSameOriginUrl(rawUrl: unknown, expectedOrigin: string): boolean {
  if (typeof rawUrl !== "string") return false;
  try {
    return new URL(rawUrl).origin === expectedOrigin;
  } catch {
    return false;
  }
}

async function resolveActiveWorktreeSelector(
  orca: OrcaWorkerApi,
  runner: OrcaCliRunner,
): Promise<string> {
  const [ctx, wsList] = await Promise.all([
    orca.host.call("workspace.readContext").catch(() => null),
    orca.host.call("workspace.list").catch(() => null),
  ]);
  const workspaces = wsList?.workspaces ?? [];
  if (ctx) {
    const matched = workspaces.find((ws) => {
      if (ctx.workspaceId) {
        if (ws.id === ctx.workspaceId || ws.path === ctx.workspaceId) return true;
        if (ws.id.endsWith(`::${ctx.workspaceId}`)) return true;
      }
      return Boolean(ctx.displayName && ws.name === ctx.displayName && (ws.branch ?? "") === ctx.branch);
    });
    if (matched) {
      if (matched.kind === "folder") {
        return matched.id.startsWith("folder:") ? matched.id : `folder:${matched.id}`;
      }
      if (matched.id.includes("::")) return `id:${matched.id}`;
      if (matched.path) return `path:${matched.path}`;
    }
  }

  try {
    const psArgs = ["worktree", "ps", "--json"] as const;
    const psOut = await runner(psArgs, { timeoutMs: 10_000 });
    const psJson = parseCliJson(psArgs, psOut.stdout);
    const worktrees = (psJson.result as { worktrees?: unknown } | undefined)?.worktrees;
    if (Array.isArray(worktrees)) {
      const target = (
        worktrees.find((item) => item && typeof item === "object" && (item as { isActive?: unknown }).isActive === true) ??
        worktrees[0]
      ) as { worktreeId?: unknown; path?: unknown; identity?: { key?: unknown } } | undefined;
      if (target) {
        if (typeof target.worktreeId === "string" && target.worktreeId) return `id:${target.worktreeId}`;
        if (typeof target.identity?.key === "string" && target.identity.key) return `identity:${target.identity.key}`;
        if (typeof target.path === "string" && target.path) return `path:${target.path}`;
      }
    }
  } catch {
    // Fallback to active selector if worktree ps is unavailable.
  }

  return "active";
}

async function openWorkbenchInOrca(orca: OrcaWorkerApi, tab?: WorkbenchPanelTab): Promise<WorkbenchOpenResult> {
  const server = activeWorkbenchServer;
  if (!server) {
    throw new BridgeProtocolError({
      stage: "workbench.open",
      code: "ERR_WORKBENCH_UNAVAILABLE",
      reason: "Workbench web server is not running",
    });
  }
  const runner = testHooks.cliRunner ?? defaultCliRunner;
  const authUrl = server.buildAuthUrl(tab);
  const origin = server.baseUrl;
  const worktreeSelector = await resolveActiveWorktreeSelector(orca, runner);

  const listArgs = ["tab", "list", "--worktree", worktreeSelector, "--json"] as const;
  const listOut = await runner(listArgs, { timeoutMs: 10_000 });
  const listJson = parseCliJson(listArgs, listOut.stdout);
  const rawTabs = (listJson.result as { tabs?: unknown } | undefined)?.tabs;
  const tabs = Array.isArray(rawTabs) ? rawTabs : [];

  const existing = tabs.find((item) => {
    if (!item || typeof item !== "object") return false;
    const rec = item as { url?: unknown; browserPageId?: unknown };
    return typeof rec.browserPageId === "string" && isSameOriginUrl(rec.url, origin);
  }) as { browserPageId: string } | undefined;

  if (existing) {
    const switchArgs = ["tab", "switch", "--page", existing.browserPageId, "--worktree", worktreeSelector, "--focus", "--json"] as const;
    const switchOut = await runner(switchArgs, { timeoutMs: 10_000 });
    parseCliJson(switchArgs, switchOut.stdout);
    if (tab) server.broadcast("workbench.navigate", { tab });
    return { opened: true, reused: true, url: origin, authUrl };
  }

  const createArgs = ["tab", "create", "--url", authUrl, "--worktree", worktreeSelector, "--focus", "--json"] as const;
  const createOut = await runner(createArgs, { timeoutMs: 15_000 });
  parseCliJson(createArgs, createOut.stdout);
  return { opened: true, reused: false, url: origin, authUrl };
}

async function buildMacHostSnapshot(orca: OrcaWorkerApi): Promise<MacHostSnapshot> {
  const [ctx, agentRes] = await Promise.all([
    orca.host.call("workspace.readContext").catch(() => null),
    orca.host.call("agents.list").catch(() => ({ agents: [] })),
  ]);
  return {
    focusedWorkspace: ctx,
    agents: (agentRes.agents ?? []).map((a) => ({
      terminalId: a.terminalId,
      title: a.title,
      agent: a.agent,
      state: a.state,
      sessionId: a.sessionId ?? null,
    })),
    updatedAt: Date.now(),
  };
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  let manager!: BridgeSessionManager;

  const macExecutor = new MacControlExecutor(orca, testHooks.cliRunner, () => {
    manager?.emitSnapshot();
  });
  await macExecutor.init();

  manager = new BridgeSessionManager(
    orca,
    macExecutor,
    (snapshot) => {
      try {
        orca.panels.post("bridge.state.changed", snapshot);
      } catch {
        // Ignore if no panel is open.
      }
      activeWorkbenchServer?.broadcast("bridge.state.changed", snapshot);
    },
    (event, payload) => {
      if (event === "mobile.tasks.changed" || event === "mobile.overview.changed") {
        const eventPayload = {
          updatedAt: typeof payload.updatedAt === "number" ? payload.updatedAt : Date.now(),
          historyChanged: Boolean(payload.historyChanged),
        };
        try {
          orca.panels.post("mobile.tasks.changed", eventPayload);
        } catch {
          // Ignore if no panel is open.
        }
        activeWorkbenchServer?.broadcast("mobile.tasks.changed", eventPayload);
      }
    },
  );
  activeManager = manager;
  await manager.start();

  const rpcHandlers = new Map<string, (input: unknown, surface?: string) => Promise<unknown>>();
  const registerRpc = <K extends keyof PluginRequests>(
    name: K,
    handler: (
      input: PluginRequestInput<K>,
      surface?: string,
    ) => PluginRequestOutput<K> | Promise<PluginRequestOutput<K>>,
  ): void => {
    rpcHandlers.set(name, async (rawInput, surface) =>
      handler(rawInput as PluginRequestInput<K>, surface),
    );
    orca.panels.handle(name, (input, ctx) => handler(input, ctx?.panel?.surface));
  };

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const workbenchServer = await startWorkbenchWebServer({
    workbenchDir: path.resolve(currentDir, "workbench"),
    iconPath: path.resolve(currentDir, "../assets/icon.png"),
    handleRpc: async (name, input, context) => {
      const fn = rpcHandlers.get(name);
      if (!fn) {
        const err = new Error(
          `[stage=workbench.rpc.dispatch code=ERR_UNKNOWN_METHOD] Unknown RPC method: ${name}`,
        );
        (err as unknown as { code: string }).code = "unknown_method";
        throw err;
      }
      return fn(input, context.surface);
    },
  });
  activeWorkbenchServer = workbenchServer;

  orca.settings.onDidChange(() => {
    void manager.reloadSettings();
  });

  orca.commands.register("super-looi.openWorkbench", async () => {
    const res = await openWorkbenchInOrca(orca);
    return res.reused ? "已切换到 Super LOOI 工作台" : "已在中间栏打开 Super LOOI 工作台";
  });

  orca.commands.register("super-looi.showPairing", async () => {
    const snap = await manager.startPairing();
    return snap.pairing?.code ?? "Unable to generate pairing code";
  });

  orca.commands.register("super-looi.disconnect", async () => {
    await manager.disconnect();
    return "Disconnected";
  });

  orca.events.on("workspace.created", (payload) => {
    void manager.pushEvent("mac.workspace.created", payload as unknown as Record<string, unknown>);
  });
  orca.events.on("workspace.removed", (payload) => {
    void manager.pushEvent("mac.workspace.removed", payload as unknown as Record<string, unknown>);
  });
  orca.events.on("workspace.changed", (payload) => {
    void manager.pushEvent("mac.workspace.changed", payload as unknown as Record<string, unknown>);
    void buildMacHostSnapshot(orca).then((snap) =>
      manager.pushEvent("mac.host.snapshot", snap as unknown as Record<string, unknown>),
    );
  });
  orca.events.on("agent.status.changed", (payload) => {
    void manager.pushEvent("mac.agent.status.changed", payload as unknown as Record<string, unknown>);
  });

  registerRpc("workbench.open", async (input) => {
    try {
      return await openWorkbenchInOrca(orca, input?.tab);
    } catch (error) {
      throw toPanelError(error, "workbench.open");
    }
  });
  registerRpc("workbench.info", () => ({
    url: workbenchServer.baseUrl,
    authUrl: workbenchServer.authUrl,
  }));
  registerRpc("bridge.state", async () => manager.snapshot());
  registerRpc("bridge.startPairing", async (input) => {
    try {
      return await manager.startPairing(input?.ttlSeconds, input?.host);
    } catch (error) {
      throw toPanelError(error, "bridge.startPairing");
    }
  });
  registerRpc("bridge.setAdvertisedHost", async (input) => {
    try {
      return await manager.setAdvertisedHost(input?.host ?? null);
    } catch (error) {
      throw toPanelError(error, "bridge.setAdvertisedHost");
    }
  });
  registerRpc("bridge.disconnect", async () => manager.disconnect());
  registerRpc("bridge.unpair", async () => manager.unpair());

  const callMobile = async <T>(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> => {
    try {
      return (await manager.requestMobile(method, params, timeoutMs)) as T;
    } catch (error) {
      throw toPanelError(error, method);
    }
  };

  registerRpc("mobile.overview.get", () =>
    callMobile<MobileOverviewSnapshot>("mobile.overview.get"),
  );
  registerRpc("mobile.tasks.list", (input) =>
    callMobile<MobileTasksPage>("mobile.tasks.list", {
      offset: input?.offset ?? 0,
      limit: input?.limit ?? 20,
    }),
  );
  registerRpc("mobile.tasks.get", (input) =>
    callMobile<MobileTaskDetail>("mobile.tasks.get", { taskId: input.taskId }),
  );
  registerRpc("mobile.tasks.exportTrace", (input) =>
    callMobile<MobileTaskTraceExport>("mobile.tasks.exportTrace", { taskId: input.taskId }),
  );
  registerRpc("mobile.tasks.cancel", (input) =>
    callMobile<MobileCancelTaskResult>("mobile.tasks.cancel", { taskId: input.taskId }),
  );
  registerRpc("mobile.memory.list", (input) =>
    callMobile<MobileMemoryListResult>("mobile.memory.list", { dir: input?.dir ?? "." }),
  );
  registerRpc("mobile.memory.read", async (input, surface) => {
    const res = await callMobile<MobileMemoryReadResult>("mobile.memory.read", { path: input.path });
    const clamped = clampString(res.content, resolveReadTextLimit(surface));
    return {
      ...res,
      content: clamped.text,
      truncated: res.truncated || clamped.truncated,
    };
  });
  registerRpc("mobile.memory.search", (input) =>
    callMobile<MobileMemorySearchResult>("mobile.memory.search", {
      query: input.query,
      limit: input.limit ?? 20,
    }),
  );
  registerRpc("mobile.workspace.list", (input) =>
    callMobile<MobileWorkspaceListResult>("mobile.workspace.list", {
      dir: input?.dir ?? ".",
      maxEntries: input?.maxEntries ?? 500,
    }),
  );
  registerRpc("mobile.workspace.read", async (input, surface) => {
    const res = await callMobile<MobileWorkspaceReadResult>("mobile.workspace.read", {
      path: input.path,
    });
    const clamped = clampString(res.content, resolveReadTextLimit(surface));
    return {
      ...res,
      content: clamped.text,
      truncated: res.truncated || clamped.truncated,
    };
  });
  registerRpc("mobile.workspace.readChunk", (input) =>
    callMobile<MobileWorkspaceChunkResult>(
      "mobile.workspace.readChunk",
      {
        path: input.path,
        offset: input.offset ?? 0,
        length: input.length ?? 1_048_576,
      },
      60_000,
    ),
  );
}

export async function deactivate(): Promise<void> {
  if (activeWorkbenchServer) {
    const server = activeWorkbenchServer;
    activeWorkbenchServer = undefined;
    await server.close();
  }
  if (activeManager) {
    const manager = activeManager;
    activeManager = undefined;
    await manager.stop();
  }
}

export function __getActiveBridgeSnapshot() {
  return activeManager?.snapshot();
}
export function __getActiveWorkbenchServerInfo() {
  return activeWorkbenchServer
    ? { url: activeWorkbenchServer.baseUrl, authUrl: activeWorkbenchServer.authUrl }
    : undefined;
}
export function __getBridgeErrorTypeCheck() {
  return BridgeProtocolError;
}
