import fs from "node:fs";
import type {
  AgentRunOptions,
  AgentScheduleExecutionPolicy,
} from "../executor.js";
import {
  isAllowedReadOnlySkillPath,
  isSafeReadOnlyBashCommand,
} from "./read-only-policy.js";
import { resolveWorkspacePath } from "./workspace-path.js";

export interface ToolApprovalContext {
  callId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  sessionId: string;
  workspaceRoot: string;
  approvalMode: NonNullable<AgentRunOptions["approvalMode"]>;
  scheduleExecutionPolicy?: AgentScheduleExecutionPolicy;
}

/** Return approval details, or undefined to leave only approvalRequiredTools in effect. */
export type ToolApprovalRule = (
  context: ToolApprovalContext,
) => Record<string, unknown> | undefined;

export interface ToolApprovalConfig {
  approvalRequiredTools?: readonly string[];
  requireApprovalForAllWrites?: boolean;
  /** Directories containing installed plugin `SKILL.md` files eligible for read-only access in `ask` mode. */
  readonlySkillRoots?: readonly string[];
  /** Rules for new tools, or replacements for individual built-in rules. Bypassed in yolo mode. */
  toolApprovalRules?: Readonly<Record<string, ToolApprovalRule>>;
}

const HIGH_RISK_COMMAND = [
  /rm\s+-rf/i,
  /git\s+push\s+.*--force/i,
  /\bdd\b/i,
  /\bmkfs\b/i,
  /\bsudo\b/i,
  />\s*\/dev\//i,
];

const SAFE_SYSTEM_PREFIXES = [
  "/bin/",
  "/usr/bin/",
  "/usr/local/bin/",
  "/opt/homebrew/bin/",
  "/dev/null",
];

function commandTouchesOutsideWorkspace(
  command: string,
  workspaceRoot: string,
): boolean {
  if (/(?:^|[\/\\]|[\s"'=><;|&(`])\.\.(?:[\/\\]|$|[\s"'`;&|>)])/.test(command))
    return true;
  if (/(?:^|[\s"'=><;|&(`])~(?:\/|$|\s)/.test(command)) return true;
  if (/\$HOME\b|\$\{HOME\}/.test(command)) return true;
  if (/\bapt(?:-get)?\b[^;|&\n]*\b(?:install|reinstall|remove|purge|autoremove|update|upgrade|full-upgrade|dist-upgrade|clean|autoclean|build-dep|satisfy)\b/i.test(command)) return true;
  if (/\bdpkg\b[^;|&\n]*\s(?:-[iPr]|--(?:install|unpack|configure|remove|purge))(?:\s|$)/.test(command)) return true;
  if (/\b(?:npm|pnpm)\b[^;|&\n]*(?:--global\b|(?:^|\s)-[a-z]*g[a-z]*(?:\s|$))/i.test(command)) return true;
  const matches = command.matchAll(/(?:^|[\s"'=><;|&(`:])(\/[^\s"';|&><)`]+)/g);
  for (const match of matches) {
    const token = match[1];
    if (token === "/dev/null") continue;
    const start = match.index! + match[0].indexOf("/");
    const before = command.slice(0,start).replace(/["']$/, "");
    if (token.startsWith("//") && /(?:^|[\s"'=])https?:$/i.test(before)) continue;
    const executable = /(?:^|[;|&(\n])\s*$/.test(before);
    if (executable && SAFE_SYSTEM_PREFIXES.some(prefix => token.startsWith(prefix))) continue;
    if (!resolveWorkspacePath(workspaceRoot, token).inside) return true;
  }
  return false;
}

function requiresCommandApproval(
  command: string,
  workspaceRoot: string,
): boolean {
  return (
    HIGH_RISK_COMMAND.some((pattern) => pattern.test(command)) ||
    commandTouchesOutsideWorkspace(command, workspaceRoot)
  );
}

/** Build once per executor; rules receive the current task's invocation context. */
export function createToolApprovalPolicy(
  config: ToolApprovalConfig = {},
): ToolApprovalRule {
  const bash: ToolApprovalRule = ({
    arguments: args, approvalMode, workspaceRoot,
  }) => {
    const command = String(args.command ?? "");
    if (requiresCommandApproval(command, workspaceRoot)) {
      return { operation: "bash", command };
    }
    // Strict mode approves every shell invocation except verified pure read-only queries.
    if (
      approvalMode === "ask" &&
      config.requireApprovalForAllWrites &&
      !isSafeReadOnlyBashCommand(command)
    ) {
      return { operation: "bash", command };
    }
    return undefined;
  };
  const write: ToolApprovalRule = ({
    arguments: args, approvalMode, workspaceRoot,
  }) => {
    const targetPath = String(args.path ?? "");
    const { inside, resolved } = resolveWorkspacePath(workspaceRoot, targetPath);
    if (!inside || (approvalMode === "ask" && config.requireApprovalForAllWrites)) {
      return {
        operation: "write",
        path: targetPath,
        content: Array.isArray(args.edits)
          ? args.edits.map((edit: { oldText: string; newText: string }) => `- ${edit.oldText}\n+ ${edit.newText}`).join("\n\n")
          : String(args.content ?? ""),
        willOverwrite: fs.existsSync(resolved),
      };
    }
    return undefined;
  };
  const readFile: ToolApprovalRule = ({
    arguments: args, approvalMode, workspaceRoot,
  }) => {
    if (approvalMode !== "ask") return undefined;
    const targetPath = String(args.path ?? "");
    if (
      !resolveWorkspacePath(workspaceRoot, targetPath).inside &&
      !isAllowedReadOnlySkillPath(targetPath, config.readonlySkillRoots)
    ) {
      return { operation: "read", path: targetPath };
    }
    return undefined;
  };
  const readDir: ToolApprovalRule = ({
    arguments: args, approvalMode, workspaceRoot,
  }) => {
    if (approvalMode !== "ask") return undefined;
    const targetPath = String(args.path ?? "");
    if (!resolveWorkspacePath(workspaceRoot, targetPath).inside) {
      return { operation: "read", path: targetPath };
    }
    return undefined;
  };
  const rules = new Map<string, ToolApprovalRule>(
    Object.entries({
      bash,
      write_file: write,
      write,
      edit: write,
      read_file: readFile,
      read: readFile,
      ls: readDir,
      find: readDir,
      grep: readDir,
      ...config.toolApprovalRules,
    }),
  );
  const requiredTools = new Set(config.approvalRequiredTools);

  return (context) => {
    if (context.scheduleExecutionPolicy === "check_only") return undefined;
    if (context.approvalMode === "yolo") return undefined;
    const required = requiredTools.has(context.toolName);
    const details = rules.get(context.toolName)?.(context);
    if (!required && !details) return undefined;
    return {
      ...(required ? { arguments: context.arguments } : {}),
      ...details,
      callId: context.callId,
      toolName: context.toolName,
      sessionId: context.sessionId,
    };
  };
}
