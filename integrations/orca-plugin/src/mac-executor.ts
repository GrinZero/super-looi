import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { OrcaWorkerApi } from "orca/worker";
import {
  BridgeProtocolError,
  MAC_METHOD_RISK,
  extractBridgeError,
  validateMacMethodCall,
  type MacAuditEntry,
  type MacControlMethod,
} from "./generated/protocol.js";

export type OrcaCliRunner = (
  args: readonly string[],
  options: { timeoutMs: number },
) => Promise<{ stdout: string; stderr: string }>;

const MAX_AUDIT_LOGS = 30;
const AUDIT_STORAGE_KEY = "audit_logs";

export function defaultCliRunner(
  args: readonly string[],
  options: { timeoutMs: number },
): Promise<{ stdout: string; stderr: string }> {
  const bin = process.env.ORCA_CLI_COMMAND?.trim() || "orca";
  return new Promise((resolve, reject) => {
    execFile(bin, [...args], { timeout: options.timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const trimmedStdout = stdout.trim();
        if (trimmedStdout.startsWith("{")) {
          try {
            const parsed = JSON.parse(trimmedStdout) as { ok?: unknown };
            if (parsed && typeof parsed === "object" && parsed.ok === false) {
              resolve({ stdout, stderr });
              return;
            }
          } catch {
            // Not valid JSON; fall through to structured CLI error.
          }
        }
        const code = typeof (err as NodeJS.ErrnoException).code === "string"
          ? (err as NodeJS.ErrnoException).code
          : "ERR_ORCA_CLI_FAILED";
        reject(
          new BridgeProtocolError({
            stage: `mac.cli.${args[0] ?? "exec"}`,
            code: String(code),
            reason: stderr.trim() || trimmedStdout || err.message,
          }),
        );
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function summarizeResult(method: MacControlMethod, result: unknown): string {
  if (!result || typeof result !== "object") return `${method} ok`;
  const rec = result as Record<string, unknown>;
  if (Array.isArray(rec.projects)) return `projects=${rec.projects.length}`;
  if (Array.isArray(rec.workspaces)) return `workspaces=${rec.workspaces.length}`;
  if (Array.isArray(rec.terminals)) return `terminals=${rec.terminals.length}`;
  if (Array.isArray(rec.agents)) return `agents=${rec.agents.length}`;
  if (Array.isArray(rec.lines)) return `lines=${rec.lines.length}`;
  if (typeof rec.terminalId === "string") return `terminalId=${rec.terminalId}`;
  if (rec.opened === true) return "opened=true";
  return `${method} ok`;
}

export class MacControlExecutor {
  private logs: MacAuditEntry[] = [];

  constructor(
    private readonly orca: OrcaWorkerApi,
    private readonly cliRunner: OrcaCliRunner = defaultCliRunner,
    private readonly onAuditChanged?: () => void,
  ) {}

  async init(): Promise<void> {
    const saved = await this.orca.storage.get(AUDIT_STORAGE_KEY);
    if (Array.isArray(saved)) {
      this.logs = saved
        .filter((item) => Boolean(item && typeof item === "object" && !Array.isArray(item)))
        .slice(0, MAX_AUDIT_LOGS) as unknown as MacAuditEntry[];
    }
  }

  getAuditLogs(): readonly MacAuditEntry[] {
    return this.logs;
  }

  private async recordAudit(entry: MacAuditEntry): Promise<void> {
    this.logs = [entry, ...this.logs].slice(0, MAX_AUDIT_LOGS);
    await this.orca.storage.set(AUDIT_STORAGE_KEY, this.logs as unknown as []);
    this.onAuditChanged?.();
  }

  private async runCliJson(args: readonly string[]): Promise<unknown> {
    const { stdout } = await this.cliRunner(args, { timeoutMs: 20_000 });
    const trimmed = stdout.trim();
    if (!trimmed) {
      throw new BridgeProtocolError({
        stage: `mac.cli.${args[0] ?? "exec"}`,
        code: "ERR_EMPTY_CLI_OUTPUT",
        reason: `orca ${args.join(" ")} produced empty stdout`,
      });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new BridgeProtocolError({
        stage: `mac.cli.${args[0] ?? "exec"}`,
        code: "ERR_INVALID_CLI_JSON",
        reason: error instanceof Error ? error.message : String(error),
      });
    }
    if (parsed && typeof parsed === "object" && (parsed as Record<string, unknown>).ok === false) {
      const errObj = (parsed as { error?: Record<string, unknown> }).error;
      throw new BridgeProtocolError({
        stage: `mac.cli.${args[0] ?? "exec"}`,
        code: typeof errObj?.code === "string" ? errObj.code : "ERR_CLI_REJECTED",
        reason: typeof errObj?.message === "string" ? errObj.message : "Orca CLI returned ok=false",
      });
    }
    return parsed;
  }

  async execute(rawMethod: string, rawParams: Record<string, unknown> = {}): Promise<unknown> {
    const id = randomUUID();
    const timestamp = Date.now();
    let method: MacControlMethod;
    let params: Record<string, unknown>;
    try {
      const validated = validateMacMethodCall(rawMethod, rawParams);
      method = validated.method;
      params = validated.params;
    } catch (error) {
      const err = extractBridgeError(error, `mac.validate(${rawMethod})`, "ERR_RISK_TIER_DENIED");
      await this.recordAudit({
        id,
        method: rawMethod,
        risk: "DENIED",
        ok: false,
        summary: err.reason.slice(0, 140),
        timestamp,
        errorCode: err.code,
      });
      throw new BridgeProtocolError(err);
    }

    const risk = MAC_METHOD_RISK[method];
    if (risk === "L2") {
      const allow = await this.orca.settings.get("allowRemoteControl");
      if (allow === false) {
        const err = new BridgeProtocolError({
          stage: "mac.policy.l2",
          code: "ERR_REMOTE_CONTROL_DISABLED",
          reason: "Mac Orca plugin setting allowRemoteControl is disabled",
        });
        await this.recordAudit({
          id,
          method,
          risk: "L2",
          ok: false,
          summary: err.reason,
          timestamp,
          errorCode: err.code,
        });
        throw err;
      }
    }

    try {
      const result = await this.dispatch(method, params);
      await this.recordAudit({
        id,
        method,
        risk,
        ok: true,
        summary: summarizeResult(method, result),
        timestamp,
      });
      return result;
    } catch (error) {
      const err = extractBridgeError(error, `mac.exec(${method})`, "ERR_MAC_EXEC_FAILED");
      await this.recordAudit({
        id,
        method,
        risk,
        ok: false,
        summary: err.reason.slice(0, 140),
        timestamp,
        errorCode: err.code,
      });
      throw new BridgeProtocolError(err);
    }
  }

  private async dispatch(method: MacControlMethod, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "mac.project.list":
        return this.orca.host.call("project.list");
      case "mac.workspace.list":
        return this.orca.host.call("workspace.list", {
          includeStatus: params.includeStatus !== false,
        });
      case "mac.workspace.readContext":
        return this.orca.host.call("workspace.readContext");
      case "mac.terminal.list":
        return this.orca.host.call("terminal.list", {
          workspaceId: String(params.workspaceId),
        });
      case "mac.terminal.read":
        return this.orca.host.call("terminal.read", {
          terminalId: String(params.terminalId),
          maxLines: Number(params.maxLines),
        });
      case "mac.agents.list":
        return this.orca.host.call(
          "agents.list",
          params.workspaceId ? { workspaceId: String(params.workspaceId) } : undefined,
        );
      case "mac.workspace.open":
        return this.orca.host.call("workspace.open", {
          workspaceId: String(params.workspaceId),
        });
      case "mac.agent.launch":
        return this.orca.host.call("agent.launch", {
          workspaceId: String(params.workspaceId),
          agent: String(params.agent),
          ...(typeof params.prompt === "string" ? { prompt: params.prompt } : {}),
        });
      case "mac.agent.resume":
        return this.orca.host.call("agent.resume", {
          workspaceId: String(params.workspaceId),
          agent: String(params.agent) as Parameters<OrcaWorkerApi["host"]["call"]>[1] extends infer _ ? never : never,
          sessionId: String(params.sessionId),
        } as never);
      case "mac.cli.status":
        return this.runCliJson(["status", "--json"]);
      case "mac.cli.worktree.show":
        return this.runCliJson(["worktree", "show", "--worktree", String(params.worktree), "--json"]);
      case "mac.cli.worktree.ps": {
        const args = ["worktree", "ps", "--json"];
        if (typeof params.since === "string") args.push("--since", params.since);
        if (typeof params.limit === "number") args.push("--limit", String(params.limit));
        return this.runCliJson(args);
      }
      case "mac.cli.ports": {
        const args = ["ports", "--json"];
        if (typeof params.worktree === "string") args.push("--worktree", params.worktree);
        if (params.all === true) args.push("--all");
        return this.runCliJson(args);
      }
      case "mac.cli.agent.installed":
        return this.runCliJson(["agent", "installed", "--json"]);
      case "mac.cli.agent.list": {
        const args = ["agent", "list", "--json"];
        if (typeof params.worktree === "string") args.push("--worktree", params.worktree);
        if (typeof params.state === "string") args.push("--state", params.state);
        return this.runCliJson(args);
      }
      case "mac.cli.agent.send": {
        const args = [
          "agent",
          "send",
          String(params.sessionId),
          String(params.text),
          "--json",
        ];
        if (params.now === true) args.push("--now");
        return this.runCliJson(args);
      }
    }
  }
}
