import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginRequestInput, PluginRequestOutput, PluginRequests } from "orca/host";
import type { OrcaWorkerApi } from "orca/worker";
import { removeBridgeDiscoveryFile, writeBridgeDiscoveryFile } from "./bridge-discovery.js";
import { BridgeSessionManager } from "./bridge-session.js";
import {
  BridgeProtocolError,
  extractBridgeError,
  type EmbodiedWebRtcConnectionState,
  type MacHostSnapshot,
  type MobileEmbodiedChangedEvent,
  type MobileWebRtcIceEvent,
  type MobileWebRtcStateEvent,
} from "./generated/protocol.js";
import { MacControlExecutor, defaultCliRunner, type OrcaCliRunner } from "./mac-executor.js";
import type { WorkbenchOpenResult, WorkbenchPanelTab } from "./panel-contract.js";
import { startWorkbenchWebServer, type WorkbenchWebServer } from "./workbench-server.js";
import { registerMobileManagementRpcs, resolveReadTextLimit } from "./worker-mobile-rpc.js";

export { resolveReadTextLimit };

export interface WorkerTestHooks {
  readonly cliRunner?: OrcaCliRunner;
}

let activeManager: BridgeSessionManager | undefined;
let activeWorkbenchServer: WorkbenchWebServer | undefined;
let testHooks: WorkerTestHooks = {};

export function __setWorkerTestHooks(hooks: WorkerTestHooks): void {
  testHooks = hooks;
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

interface ActiveWorktreeTarget {
  readonly worktreeSelector: string;
  readonly environment?: string;
}

function extractEnvironmentFromHostId(hostId: string | null | undefined): string | undefined {
  if (typeof hostId !== "string" || !hostId.startsWith("runtime:")) {
    return undefined;
  }
  const envId = hostId.slice("runtime:".length).trim();
  return envId ? envId : undefined;
}

function formatWorktreeSelectorFromId(worktreeId: string): string {
  return worktreeId.startsWith("folder:") ? worktreeId : `id:${worktreeId}`;
}

async function resolveActiveWorktreeSelector(
  orca: OrcaWorkerApi,
  runner: OrcaCliRunner,
): Promise<ActiveWorktreeTarget> {
  const [ctx, wsList] = await Promise.all([
    orca.host.call("workspace.readContext").catch(() => null),
    orca.host.call("workspace.list").catch(() => null),
  ]);
  const workspaces = wsList?.workspaces ?? [];
  if (ctx) {
    const byId = ctx.workspaceId
      ? workspaces.find(
          (ws) =>
            ws.id === ctx.workspaceId ||
            ws.path === ctx.workspaceId ||
            ws.id.endsWith(`::${ctx.workspaceId}`),
        )
      : undefined;
    const byNameMatches =
      !byId && ctx.displayName
        ? workspaces.filter((ws) => ws.name === ctx.displayName && (ws.branch ?? "") === ctx.branch)
        : [];
    const matched =
      byId ??
      byNameMatches.find((ws) => !ws.hostId || ws.hostId === "local") ??
      byNameMatches[0];
    if (matched) {
      const environment = extractEnvironmentFromHostId(matched.hostId);
      const withEnv = (worktreeSelector: string): ActiveWorktreeTarget =>
        environment ? { worktreeSelector, environment } : { worktreeSelector };
      if (matched.kind === "folder") {
        return withEnv(matched.id.startsWith("folder:") ? matched.id : `folder:${matched.id}`);
      }
      if (matched.id.includes("::")) return withEnv(`id:${matched.id}`);
      if (matched.path) return withEnv(`path:${matched.path}`);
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
        if (typeof target.worktreeId === "string" && target.worktreeId) {
          return { worktreeSelector: formatWorktreeSelectorFromId(target.worktreeId) };
        }
        if (typeof target.identity?.key === "string" && target.identity.key) {
          return { worktreeSelector: `identity:${target.identity.key}` };
        }
        if (typeof target.path === "string" && target.path) {
          return { worktreeSelector: `path:${target.path}` };
        }
      }
    }
  } catch {
    // Fallback to active selector if worktree ps is unavailable.
  }

  return { worktreeSelector: "active" };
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
  const target = await resolveActiveWorktreeSelector(orca, runner);
  const envArgs = target.environment ? (["--environment", target.environment] as const) : ([] as const);

  const listArgs = ["tab", "list", ...envArgs, "--worktree", target.worktreeSelector, "--json"] as const;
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
    const switchArgs = [
      "tab",
      "switch",
      ...envArgs,
      "--page",
      existing.browserPageId,
      "--worktree",
      target.worktreeSelector,
      "--focus",
      "--json",
    ] as const;
    const switchOut = await runner(switchArgs, { timeoutMs: 10_000 });
    parseCliJson(switchArgs, switchOut.stdout);
    if (tab) server.broadcast("workbench.navigate", { tab });
    return { opened: true, reused: true, url: origin, authUrl };
  }

  const createArgs = [
    "tab",
    "create",
    ...envArgs,
    "--url",
    authUrl,
    "--worktree",
    target.worktreeSelector,
    "--focus",
    "--json",
  ] as const;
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

function normalizeWebRtcState(raw: unknown): EmbodiedWebRtcConnectionState {
  if (raw === "connecting" || raw === "connected" || raw === "failed" || raw === "closed") {
    return raw;
  }
  return "idle";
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
      if (event === "mobile.webrtc.ice") {
        if (typeof payload.sessionId !== "string" || typeof payload.candidate !== "string") return;
        const eventPayload: MobileWebRtcIceEvent = {
          sessionId: payload.sessionId,
          candidate: payload.candidate,
          ...(typeof payload.sdpMid === "string" || payload.sdpMid === null ? { sdpMid: payload.sdpMid } : {}),
          ...(typeof payload.sdpMLineIndex === "number" || payload.sdpMLineIndex === null
            ? { sdpMLineIndex: payload.sdpMLineIndex }
            : {}),
        };
        try {
          orca.panels.post("mobile.webrtc.ice", eventPayload);
        } catch {
          // Ignore if no panel is open.
        }
        activeWorkbenchServer?.broadcast("mobile.webrtc.ice", eventPayload);
      } else if (event === "mobile.webrtc.state") {
        const eventPayload: MobileWebRtcStateEvent = {
          sessionId: typeof payload.sessionId === "string" ? payload.sessionId : null,
          state: normalizeWebRtcState(payload.state),
          dataChannelOpen: Boolean(payload.dataChannelOpen),
          ...(typeof payload.reason === "string" ? { reason: payload.reason } : {}),
          updatedAtMs: typeof payload.updatedAtMs === "number" ? payload.updatedAtMs : Date.now(),
        };
        try {
          orca.panels.post("mobile.webrtc.state", eventPayload);
        } catch {
          // Ignore if no panel is open.
        }
        activeWorkbenchServer?.broadcast("mobile.webrtc.state", eventPayload);
      } else if (event === "mobile.embodied.changed") {
        const eventPayload: MobileEmbodiedChangedEvent = {
          modeActive: Boolean(payload.modeActive),
          streaming: Boolean(payload.streaming),
          webrtcState: normalizeWebRtcState(payload.webrtcState),
          facing: payload.facing === "back" ? "back" : "front",
          audioReceive: Boolean(payload.audioReceive),
          audioSend: Boolean(payload.audioSend),
          servoActive: Boolean(payload.servoActive),
          ...(typeof payload.reason === "string" ? { reason: payload.reason } : {}),
          updatedAtMs: typeof payload.updatedAtMs === "number" ? payload.updatedAtMs : Date.now(),
        };
        try {
          orca.panels.post("mobile.embodied.changed", eventPayload);
        } catch {
          // Ignore if no panel is open.
        }
        activeWorkbenchServer?.broadcast("mobile.embodied.changed", eventPayload);
      } else if (event === "mobile.tasks.changed" || event === "mobile.overview.changed") {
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
      } else if (event === "mobile.phone.changed") {
        const eventPayload = { updatedAt: typeof payload.updatedAt === "number" ? payload.updatedAt : Date.now() };
        try {
          orca.panels.post("mobile.phone.changed", eventPayload);
        } catch {
          // No panel is open.
        }
        activeWorkbenchServer?.broadcast("mobile.phone.changed", eventPayload);
      } else if (event === "mobile.schedules.changed") {
        const eventPayload = {
          ...(typeof payload.kind === "string" ? { kind: payload.kind } : {}),
          ...(typeof payload.ruleId === "string" ? { ruleId: payload.ruleId } : {}),
          ...(typeof payload.runId === "string" ? { runId: payload.runId } : {}),
          updatedAt: typeof payload.updatedAt === "number" ? payload.updatedAt : Date.now(),
        };
        try {
          orca.panels.post("mobile.schedules.changed", eventPayload);
        } catch {
          // Ignore if no panel is open.
        }
        activeWorkbenchServer?.broadcast("mobile.schedules.changed", eventPayload);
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
  const cliEntryPath = path.resolve(currentDir, "../bin/super-looi-bridge.mjs");
  let workbenchServer!: WorkbenchWebServer;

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
    cliEntryPath,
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

  registerMobileManagementRpcs(registerRpc, callMobile);

  workbenchServer = await startWorkbenchWebServer({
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
  await writeBridgeDiscoveryFile({
    version: 1,
    pid: process.pid,
    baseUrl: workbenchServer.baseUrl,
    rpcUrl: `${workbenchServer.baseUrl}/api/rpc`,
    token: workbenchServer.authToken,
    startedAt: Date.now(),
  }).catch(() => {});

  orca.settings.onDidChange(() => {
    void manager.reloadSettings();
  });

  orca.commands.register("super-looi.openWorkbench", async () => {
    const res = await openWorkbenchInOrca(orca);
    return res.reused ? "已切换到 Super LOOI 工作台" : "已在中间栏打开 Super LOOI 工作台";
  });

  orca.commands.register("super-looi.openSchedules", async () => {
    const res = await openWorkbenchInOrca(orca, "schedules");
    return res.reused ? "已切换到 Super LOOI 自动化视图" : "已在中间栏打开 Super LOOI 自动化视图";
  });

  orca.commands.register("super-looi.openEmbodied", async () => {
    const res = await openWorkbenchInOrca(orca, "embodied");
    return res.reused ? "已切换到 Super LOOI 具身遥控视图" : "已在中间栏打开 Super LOOI 具身遥控视图";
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
    void manager.pushAgentStatus(payload);
  });
}

export async function deactivate(): Promise<void> {
  if (activeWorkbenchServer) {
    const server = activeWorkbenchServer;
    activeWorkbenchServer = undefined;
    await removeBridgeDiscoveryFile(process.pid, server.authToken).catch(() => {});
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
