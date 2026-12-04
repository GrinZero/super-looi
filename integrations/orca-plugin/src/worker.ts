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
  type MobileWorkspaceListResult,
  type MobileWorkspaceReadResult,
} from "./generated/protocol.js";
import { MacControlExecutor, type OrcaCliRunner } from "./mac-executor.js";
import "./panel-contract.js";

const MAX_RENDER_TEXT_CHARS = 14_000;
const MAX_EDITOR_TEXT_CHARS = 240_000;

export function resolveReadTextLimit(surface?: string): number {
  return surface === "editor" ? MAX_EDITOR_TEXT_CHARS : MAX_RENDER_TEXT_CHARS;
}

export interface WorkerTestHooks {
  readonly cliRunner?: OrcaCliRunner;
}

let activeManager: BridgeSessionManager | undefined;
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
    },
    (event, payload) => {
      if (event === "mobile.tasks.changed" || event === "mobile.overview.changed") {
        try {
          orca.panels.post("mobile.tasks.changed", {
            updatedAt: typeof payload.updatedAt === "number" ? payload.updatedAt : Date.now(),
            historyChanged: Boolean(payload.historyChanged),
          });
        } catch {
          // Ignore if no panel is open.
        }
      }
    },
  );
  activeManager = manager;
  await manager.start();

  orca.settings.onDidChange(() => {
    void manager.reloadSettings();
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

  orca.panels.handle("bridge.state", async () => manager.snapshot());
  orca.panels.handle("bridge.startPairing", async (input) => {
    try {
      return await manager.startPairing(input?.ttlSeconds);
    } catch (error) {
      throw toPanelError(error, "bridge.startPairing");
    }
  });
  orca.panels.handle("bridge.disconnect", async () => manager.disconnect());
  orca.panels.handle("bridge.unpair", async () => manager.unpair());

  const callMobile = async <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
    try {
      return (await manager.requestMobile(method, params)) as T;
    } catch (error) {
      throw toPanelError(error, method);
    }
  };

  orca.panels.handle("mobile.overview.get", () =>
    callMobile<MobileOverviewSnapshot>("mobile.overview.get"),
  );
  orca.panels.handle("mobile.tasks.list", (input) =>
    callMobile<MobileTasksPage>("mobile.tasks.list", {
      offset: input?.offset ?? 0,
      limit: input?.limit ?? 10,
    }),
  );
  orca.panels.handle("mobile.tasks.get", (input) =>
    callMobile<MobileTaskDetail>("mobile.tasks.get", { taskId: input.taskId }),
  );
  orca.panels.handle("mobile.tasks.cancel", (input) =>
    callMobile<MobileCancelTaskResult>("mobile.tasks.cancel", { taskId: input.taskId }),
  );
  orca.panels.handle("mobile.memory.list", (input) =>
    callMobile<MobileMemoryListResult>("mobile.memory.list", { dir: input?.dir ?? "." }),
  );
  orca.panels.handle("mobile.memory.read", async (input, ctx) => {
    const res = await callMobile<MobileMemoryReadResult>("mobile.memory.read", { path: input.path });
    const clamped = clampString(res.content, resolveReadTextLimit(ctx?.panel?.surface));
    return {
      ...res,
      content: clamped.text,
      truncated: res.truncated || clamped.truncated,
    };
  });
  orca.panels.handle("mobile.memory.search", (input) =>
    callMobile<MobileMemorySearchResult>("mobile.memory.search", {
      query: input.query,
      limit: input.limit ?? 20,
    }),
  );
  orca.panels.handle("mobile.workspace.list", (input) =>
    callMobile<MobileWorkspaceListResult>("mobile.workspace.list", {
      dir: input?.dir ?? ".",
      maxEntries: input?.maxEntries ?? 120,
    }),
  );
  orca.panels.handle("mobile.workspace.read", async (input, ctx) => {
    const res = await callMobile<MobileWorkspaceReadResult>("mobile.workspace.read", {
      path: input.path,
    });
    const clamped = clampString(res.content, resolveReadTextLimit(ctx?.panel?.surface));
    return {
      ...res,
      content: clamped.text,
      truncated: res.truncated || clamped.truncated,
    };
  });
}

export async function deactivate(): Promise<void> {
  if (activeManager) {
    const manager = activeManager;
    activeManager = undefined;
    await manager.stop();
  }
}

export function __getActiveBridgeSnapshot() {
  return activeManager?.snapshot();
}
export function __getBridgeErrorTypeCheck() {
  return BridgeProtocolError;
}
