import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { constants } from "node:os";
import { createBashTool as createPiBashTool } from "@earendil-works/pi-coding-agent";
import { utf8Tail } from "../shell-output.js";
import {
  injectShellTraceEnv,
  recordShellTimings,
  type ShellPhaseTimings,
} from "../../telemetry/shell-trace.js";
import type { WorkspaceToolsHost } from "./types.js";

const STREAM_TAIL_BYTES = 4096;
/** Default per-command timeout when the caller omits `timeout`; explicit `timeout` may still reach `host.commandTimeoutMs`. */
const DEFAULT_BASH_TIMEOUT_MS = 120_000;

export function workspaceBashDefinition(workspaceRoot: string): ReturnType<typeof createPiBashTool> & { defaultActive: false } {
  const standard = createPiBashTool(workspaceRoot);
  return {
    ...standard,
    defaultActive: false as const,
    description:
      "Execute a foreground shell command in /workspace. Supports standard shell/GNU core utilities (jq, curl, python3, pip, venv) plus any plugin-mounted CLIs installed under /usr/local/bin/ (such as gh, glab, himalaya, lark-cli; check the injected runtime capabilities summary and <available_skills> for which CLIs are currently ready). Safe read-only queries run directly; writes, mutations, and system package changes follow approval rules. Use dedicated tools for device capabilities.",
  };
}

/**
 * Creates `bash` for sequential shell execution with process-group termination,
 * bounded 4 KiB UTF-8 stdout/stderr tail capture, and artifact scanning.
 */
export function createBashTool(
  host: Pick<
    WorkspaceToolsHost,
    | "taskId"
    | "workspaceRoot"
    | "commandTimeoutMs"
    | "artifacts"
    | "executions"
    | "pendingShell"
    | "killShells"
    | "isStopped"
    | "onShellExit"
    | "onShellOutput"
    | "tracer"
    | "getToolTraceContext"
  >,
): ReturnType<typeof createPiBashTool> & { defaultActive: false } {
  return {
    ...workspaceBashDefinition(host.workspaceRoot),
    executionMode: "sequential" as const,
    execute: async (...args: Parameters<ReturnType<typeof createPiBashTool>["execute"]>) => {
      const [toolCallId] = args;
      const tool = createPiBashTool(host.workspaceRoot, {
        operations: {
          exec: (command, cwd, options) => {
            const signal = options.signal;
            const timeoutMs =
              options.timeout === undefined
                ? Math.min(host.commandTimeoutMs, DEFAULT_BASH_TIMEOUT_MS)
                : Math.min(host.commandTimeoutMs, options.timeout * 1000);
            const parentTrace = host.getToolTraceContext?.(toolCallId);
            const childEnv = injectShellTraceEnv(options.env, host.tracer, parentTrace);
            host.pendingShell.add(toolCallId);
            return new Promise((resolve, reject) => {
              const child = spawn("/bin/sh", ["-c", command], {
                cwd,
                env: childEnv,
                detached: process.platform !== "win32",
                stdio: ["ignore", "pipe", "pipe"],
                timeout: timeoutMs,
              });
              let stdout = "";
              let stderr = "";
              let aborted = false;
              let timedOut = false;
              const decoders = {
                stdout: new StringDecoder("utf8"),
                stderr: new StringDecoder("utf8"),
              };
              const output = (
                stream: "stdout" | "stderr" | "status",
                chunk: string,
              ) => {
                if (!chunk) return;
                if (stream === "stdout") {
                  stdout = utf8Tail(stdout + chunk, STREAM_TAIL_BYTES);
                }
                if (stream === "stderr") {
                  stderr = utf8Tail(stderr + chunk, STREAM_TAIL_BYTES);
                }
                if (stream !== "status") options.onData(Buffer.from(chunk));
                host.onShellOutput?.({
                  taskId: host.taskId,
                  callId: toolCallId,
                  command,
                  stream,
                  chunk,
                });
              };
              output("status", "@looi:shellCommandRunning");
              let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
              const sendSignal = (sig: NodeJS.Signals) => {
                if (child.pid && process.platform !== "win32") {
                  try {
                    process.kill(-child.pid, sig);
                  } catch { }
                }
                try {
                  child.kill(sig);
                } catch { }
              };
              const terminateChild = () => {
                sendSignal("SIGTERM");
                if (forceKillTimer === undefined) {
                  forceKillTimer = setTimeout(() => {
                    forceKillTimer = undefined;
                    sendSignal("SIGKILL");
                  }, 250);
                  (forceKillTimer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
                }
              };
              const killChild = () => {
                aborted = true;
                terminateChild();
              };
              // The NSH host owns its timeout and cleanup. Node does not expose a
              // timeout flag, so retain the corresponding deadline on desktop.
              const timeout =
                String(process.platform) === "nsh"
                  ? undefined
                  : setTimeout(() => {
                    timedOut = true;
                    terminateChild();
                  }, timeoutMs);
              host.killShells.add(killChild);
              if (signal?.aborted || host.isStopped()) killChild();
              signal?.addEventListener("abort", killChild, { once: true });
              child.stdout?.on("data", (chunk: Buffer) =>
                output("stdout", decoders.stdout.write(chunk)),
              );
              child.stderr?.on("data", (chunk: Buffer) =>
                output("stderr", decoders.stderr.write(chunk)),
              );
              child.on("status", (chunk: string) => output("status", chunk));

              let spawnError: Error | undefined;
              child.once("error", (err) => {
                spawnError = err;
              });

              child.once("close", (code, sig) => {
                if (timeout) clearTimeout(timeout);
                if (forceKillTimer !== undefined) {
                  clearTimeout(forceKillTimer);
                  forceKillTimer = undefined;
                }
                output("stdout", decoders.stdout.end());
                output("stderr", decoders.stderr.end());
                timedOut =
                  (child as typeof child & { timedOut?: boolean }).timedOut ??
                  timedOut;
                const cleanupUnconfirmed = (
                  child as typeof child & { cleanupUnconfirmed?: boolean }
                ).cleanupUnconfirmed;
                const shellTimings = (
                  child as typeof child & { shellTimings?: ShellPhaseTimings }
                ).shellTimings;
                recordShellTimings(host.tracer, parentTrace, shellTimings, Date.now());
                output(
                  "status",
                  cleanupUnconfirmed
                    ? "@looi:shellCleanupUnconfirmed"
                    : timedOut
                      ? "@looi:shellCommandTimedOut"
                      : aborted
                        ? "@looi:shellCommandCancelled"
                        : "@looi:shellCommandFinished",
                );
                signal?.removeEventListener("abort", killChild);
                host.killShells.delete(killChild);
                if (!cleanupUnconfirmed) {
                  host.pendingShell.delete(toolCallId);
                }

                host.executions.push({
                  callId: toolCallId,
                  command,
                  exitCode: code,
                  signal: sig,
                  timedOut,
                  aborted,
                  stdout,
                  stderr,
                });

                try {
                  host.onShellExit?.(command, code, stderr);
                } catch (error) {
                  console.error("Shell result notification failed", error);
                }
                host.artifacts.scanRecentTopLevel();

                child.stdout?.removeAllListeners();
                child.stderr?.removeAllListeners();
                child.stdout?.destroy();
                child.stderr?.destroy();
                if (spawnError) {
                  reject(spawnError);
                  return;
                }
                if (aborted) {
                  reject(new Error("Command aborted"));
                  return;
                }

                if (timedOut) {
                  reject(new Error(`Command timed out after ${timeoutMs} ms (exit code: ${code}, signal: ${sig})`));
                  return;
                }
                const signalNumber = sig ? constants.signals[sig] : undefined;
                if (sig && signalNumber === undefined) {
                  reject(new Error(`Command terminated by ${sig} (exit code: ${code})`));
                  return;
                }
                resolve({ exitCode: signalNumber === undefined ? code : 128 + signalNumber });
              });
            });
          },
        }
      });
      return tool.execute(...args);
    },
  };
}
