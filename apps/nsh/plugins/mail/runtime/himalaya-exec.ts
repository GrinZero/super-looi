import { spawn } from "node:child_process";
import type { ShellPhaseTimings } from "@super-looi/runtime/telemetry";
import type {
  PluginTelemetryCapability,
  PluginTraceContext,
} from "../../../runtime/plugins/contracts.js";
import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import { recordPluginShellTimings } from "../../../runtime/plugins/telemetry.js";
import { MAIL_PLUGIN_ID } from "../manifest.js";

export async function execHimalayaJson<T>(
  args: readonly string[],
  options?: {
    readonly accountSlug?: string;
    readonly timeoutMs?: number;
    readonly stage?: string;
    readonly telemetry?: PluginTelemetryCapability;
    readonly traceContext?: PluginTraceContext;
  },
): Promise<T> {
  const stage = options?.stage ?? "mail.himalaya.exec";
  if (String(process.platform) !== "nsh") {
    throw new PluginKernelError({
      stage,
      code: "ERR_MAIL_GUEST_REQUIRED",
      pluginId: MAIL_PLUGIN_ID,
      reason: "App Linux guest required to execute himalaya",
    });
  }

  const fullArgs = [
    "--json",
    ...(options?.accountSlug ? ["-a", options.accountSlug] : []),
    ...args,
  ];
  const span = options?.telemetry?.startSpan("plugin.mail.cli", {
    type: "tool",
    parent: options.traceContext,
    metadata: {
      stage,
      ...(options.accountSlug ? { accountSlug: options.accountSlug } : {}),
      command: args[0] ?? "",
    },
  });
  const carrier = options?.telemetry?.injectHeaders({}, span?.context ?? options.traceContext);
  const env = carrier?.traceparent
    ? {
        ...process.env,
        TRACEPARENT: carrier.traceparent,
        ...(carrier.tracestate ? { TRACESTATE: carrier.tracestate } : {}),
      }
    : process.env;

  return await new Promise<T>((resolve, reject) => {
    const child = spawn("/usr/local/bin/himalaya", fullArgs, {
      cwd: "/workspace",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: options?.timeoutMs ?? 60_000,
      env,
    });
    const nativeChild = child as typeof child & { shellTimings?: ShellPhaseTimings };
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    const failSpan = (err: PluginKernelError) => {
      span?.end({ error: err });
      reject(err);
    };
    child.once("error", (error: NodeJS.ErrnoException) => {
      failSpan(
        new PluginKernelError({
          stage,
          code: error.code ?? "ERR_MAIL_CLI_SPAWN",
          pluginId: MAIL_PLUGIN_ID,
          reason: error.message,
        }),
      );
    });
    child.once("close", (code, signal) => {
      const closedAt = Date.now();
      recordPluginShellTimings(options?.telemetry, span?.context, nativeChild.shellTimings, closedAt);
      const trimmedOut = stdout.trim();
      if (trimmedOut) {
        try {
          const parsed = JSON.parse(trimmedOut) as Record<string, unknown>;
          if (code === 0) {
            span?.end({ metadata: { exitCode: 0 }, endTimeMs: closedAt });
            resolve(parsed as T);
            return;
          }
          if (typeof parsed.error === "string" || typeof parsed.code === "string") {
            failSpan(
              new PluginKernelError({
                stage,
                code: typeof parsed.code === "string" ? parsed.code : `EXIT_${code ?? signal}`,
                pluginId: MAIL_PLUGIN_ID,
                reason: typeof parsed.error === "string" ? parsed.error : trimmedOut,
              }),
            );
            return;
          }
          // `account check` exits 3 with a full JSON backend report on stdout
          if (Array.isArray(parsed.backends)) {
            span?.end({ metadata: { exitCode: code ?? 3 }, endTimeMs: closedAt });
            resolve(parsed as T);
            return;
          }
        } catch {
          // Fall through to stderr/exit-code error handling
        }
      }
      failSpan(
        new PluginKernelError({
          stage,
          code: code ?? signal ?? "ERR_MAIL_CLI_EXIT",
          pluginId: MAIL_PLUGIN_ID,
          reason: stderr.trim() || trimmedOut || `himalaya exited with ${signal ?? code}`,
        }),
      );
    });
  });
}
