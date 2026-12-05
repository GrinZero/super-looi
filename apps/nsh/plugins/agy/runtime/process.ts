import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type {
  CliReceipt,
  PluginTelemetryCapability,
  PluginTraceContext,
} from "../../../runtime/plugins/contracts.js";
import { recordPluginShellTimings } from "../../../runtime/plugins/telemetry.js";
import {
  coerceTraceContext,
  injectShellTraceEnv,
  recordShellTimings,
  type LangfuseTracer,
  type ShellPhaseTimings,
  type TraceContext,
} from "@super-looi/runtime/telemetry";
import { installCliScript, installedBin, probeCliScript } from "./cli-update.js";

export type AgyRunnerOperation = "probe_cli" | "install_cli" | "remove_cli" | "logout_cleanup";

export interface AgyCliRequest {
  stage: string;
  args: string[];
  operation?: AgyRunnerOperation;
  cwd?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  env?: Record<string, string | undefined>;
  interactiveStdin?: boolean;
  redactSecrets?: readonly string[];
  traceContext?: PluginTraceContext;
  onOutput?: (stream: "stdout" | "stderr", text: string) => void;
}

export interface AgyCliHandle {
  id: string;
  promise: Promise<CliReceipt>;
  cancel(): void;
  writeStdin?: (input: string) => boolean;
}

export interface AgyCliRunner {
  run(request: AgyCliRequest): AgyCliHandle;
  stop(): Promise<void>;
}

export function buildAgyProcessEnv(
  extra?: Record<string, string | undefined>,
  traceHeaders?: { readonly traceparent?: string; readonly tracestate?: string },
): Record<string, string | undefined> {
  const baseEnv: Record<string, string | undefined> = {
    HOME: "/root",
    PATH: `${installedBin}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
    SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
    ...(process.env.LOOI_AGY_PROXY
      ? {
          HTTP_PROXY: process.env.LOOI_AGY_PROXY,
          HTTPS_PROXY: process.env.LOOI_AGY_PROXY,
          NO_PROXY: "localhost,127.0.0.1,::1",
        }
      : {}),
    ...(traceHeaders?.traceparent ? { TRACEPARENT: traceHeaders.traceparent } : {}),
    ...(traceHeaders?.tracestate ? { TRACESTATE: traceHeaders.tracestate } : {}),
  };
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined) {
        baseEnv[key] = value;
      }
    }
  }
  return baseEnv;
}

export function redactSecretValues(text: string, secrets?: readonly string[]): string {
  if (!text || !secrets?.length) return text;
  let masked = text;
  for (const secret of secrets) {
    if (secret) {
      masked = masked.split(secret).join("[REDACTED]");
    }
  }
  return masked;
}

function recordShellPhaseSubSpans(
  telemetry: PluginTelemetryCapability | undefined,
  tracer: LangfuseTracer | undefined,
  parent: PluginTraceContext | TraceContext | undefined,
  timings: ShellPhaseTimings | undefined,
  finishedAtMs: number,
): void {
  if (!timings || !parent) return;
  if (telemetry) {
    recordPluginShellTimings(telemetry, parent as PluginTraceContext, timings, finishedAtMs);
    return;
  }
  recordShellTimings(tracer, coerceTraceContext(parent), timings, finishedAtMs);
}

const logoutCleanupScript = String.raw`
set -eu
rm -f /root/.gemini/oauth_creds.json \
      /root/.gemini/antigravity-cli/auth* \
      /root/.gemini/antigravity-cli/*oauth* \
      /root/.gemini/antigravity-cli/*token*
`;

const removeCliScript = String.raw`
link=/usr/local/bin/agy
if [ "$(readlink "$link" || :)" = "${installedBin}/agy" ]; then rm -f "$link"; fi
rm -rf /root/.looi-agy
`;

/** Executes `agy` inside the App's Debian ARM64 Linux guest only, keeping auto-update behavior intact. */
export function createAgyRunner(options: {
  directory: string;
  telemetry?: PluginTelemetryCapability;
  tracer?: LangfuseTracer;
  traceContext?: () => TraceContext | undefined;
  onOutput?: (id: string, stream: "stdout" | "stderr", text: string) => void;
  onFinished?: (receipt: CliReceipt) => void;
}): AgyCliRunner {
  const pending = new Set<AgyCliHandle>();

  return {
    run(request) {
      const id = randomUUID();
      let cancel = () => {};
      let writeStdin = (_input: string) => false;
      const handle: AgyCliHandle = {
        id,
        cancel: () => cancel(),
        writeStdin: (input) => writeStdin(input),
        promise: undefined as unknown as Promise<CliReceipt>,
      };

      handle.promise = new Promise((resolve) => {
        const receipt: CliReceipt = {
          id,
          stage: request.stage,
          args: request.args,
          state: "not_started",
          exitCode: null,
          stdout: "",
          stderr: "",
        };

        let executable = `${installedBin}/agy`;
        let args = request.args;
        if (request.operation === "probe_cli") {
          executable = "/bin/sh";
          args = ["-c", probeCliScript];
        } else if (request.operation === "install_cli") {
          executable = "/bin/sh";
          args = ["-c", installCliScript, "install-agy", ...request.args];
        } else if (request.operation === "remove_cli") {
          executable = "/bin/sh";
          args = ["-ec", removeCliScript];
        } else if (request.operation === "logout_cleanup") {
          executable = "/bin/sh";
          args = ["-ec", logoutCleanupScript];
        }

        const telemetrySpan = options.telemetry?.startSpan(request.stage, {
          type: "tool",
          parent: request.traceContext,
          input: { executable, args: request.args, cwd: request.cwd },
        });
        const legacyObs = !telemetrySpan
          ? options.tracer?.start(
              request.stage,
              "tool",
              coerceTraceContext(request.traceContext) ?? options.traceContext?.(),
              { "langfuse.observation.input": { executable, args: request.args, cwd: request.cwd } },
            )
          : undefined;
        const activeParent: PluginTraceContext | TraceContext | undefined =
          telemetrySpan?.context ?? legacyObs?.context ?? request.traceContext ?? options.traceContext?.();

        let aborted = false;
        let executionFailed = false;
        const abort = () => {
          aborted = true;
          cancel();
        };

        const finish = () => {
          if (receipt.state !== "stop_unconfirmed") pending.delete(handle);
          request.signal?.removeEventListener("abort", abort);
          const hasErr = Boolean(receipt.failure || receipt.exitCode !== 0);
          if (telemetrySpan) {
            telemetrySpan.end({
              output: receipt,
              ...(hasErr
                ? { level: "ERROR", statusMessage: receipt.failure?.reason ?? `Exit ${receipt.exitCode}` }
                : {}),
            });
          } else {
            legacyObs?.end({
              "langfuse.observation.output": receipt,
              ...(hasErr ? { "langfuse.observation.level": "ERROR" } : {}),
            });
          }
          options.onFinished?.(receipt);
          resolve(receipt);
        };

        try {
          if (String(process.platform) !== "nsh") {
            throw Object.assign(new Error("Antigravity CLI must run in the App Linux environment"), {
              code: "ERR_AGY_GUEST_REQUIRED",
            });
          }
          fs.mkdirSync(options.directory, { recursive: true });
          receipt.outputFiles = {
            stdout: path.join(options.directory, `${id}.stdout`),
            stderr: path.join(options.directory, `${id}.stderr`),
          };
          fs.writeFileSync(receipt.outputFiles.stdout, "");
          fs.writeFileSync(receipt.outputFiles.stderr, "");

          if (request.signal?.aborted) {
            receipt.state = "cancelled";
            finish();
            return;
          }

          const traceCarrier = options.telemetry
            ? options.telemetry.injectHeaders({}, telemetrySpan?.context ?? request.traceContext)
            : undefined;
          const baseEnv = buildAgyProcessEnv(request.env, {
            traceparent: traceCarrier?.traceparent,
            tracestate: traceCarrier?.tracestate,
          });
          const env = options.telemetry
            ? baseEnv
            : injectShellTraceEnv(baseEnv, options.tracer, coerceTraceContext(activeParent as TraceContext | undefined));

          const child = spawn(executable, args, {
            cwd: request.cwd ?? "/workspace",
            stdio: [request.interactiveStdin ? "pipe" : "ignore", "pipe", "pipe"],
            timeout: request.timeoutMs,
            env,
          });
          const nativeChild = child as typeof child & {
            timedOut?: boolean;
            cleanupUnconfirmed?: boolean;
            shellTimings?: ShellPhaseTimings;
          };

          cancel = () => {
            aborted = true;
            child.kill("SIGTERM");
          };
          if (request.interactiveStdin && child.stdin) {
            child.stdin.on("error", (error) => {
              if (!receipt.failure) {
                receipt.failure = {
                  stage: `${request.stage}.stdin`,
                  code: (error as NodeJS.ErrnoException).code,
                  reason: redactSecretValues(error.message, request.redactSecrets),
                };
              }
            });
          }
          writeStdin = (input: string) => {
            if (
              !request.interactiveStdin ||
              !child.stdin ||
              child.stdin.destroyed ||
              child.stdin.writableEnded ||
              !child.stdin.writable
            ) {
              return false;
            }
            try {
              return child.stdin.write(input);
            } catch {
              return false;
            }
          };

          const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
          const maxSecretLen = (request.redactSecrets ?? []).reduce(
            (max, s) => (s.length > max ? s.length : max),
            0,
          );
          const streamTail = { stdout: "", stderr: "" };
          const emitRedacted = (stream: "stdout" | "stderr", chunkText: string, flush = false) => {
            let text = streamTail[stream] + chunkText;
            if (!text) return;
            if (!flush && maxSecretLen > 1) {
              const masked = redactSecretValues(text, request.redactSecrets);
              const keep = Math.min(masked.length, maxSecretLen - 1);
              streamTail[stream] = masked.slice(masked.length - keep);
              text = masked.slice(0, masked.length - keep);
            } else {
              streamTail[stream] = "";
              text = redactSecretValues(text, request.redactSecrets);
            }
            if (!text) return;
            receipt[stream] = (receipt[stream] + text).slice(-16_384);
            try {
              fs.appendFileSync(receipt.outputFiles![stream], text);
            } catch (error) {
              receipt.failure = {
                stage: `${request.stage}.output`,
                code: (error as NodeJS.ErrnoException).code,
                reason: redactSecretValues(String(error), request.redactSecrets),
              };
            }
            request.onOutput?.(stream, text);
            options.onOutput?.(id, stream, text);
          };

          child.stdout?.on("data", (chunk) => emitRedacted("stdout", decoders.stdout.write(chunk)));
          child.stderr?.on("data", (chunk) => emitRedacted("stderr", decoders.stderr.write(chunk)));
          child.once("error", (error) => {
            executionFailed = true;
            receipt.failure = {
              stage: request.stage,
              code: (error as NodeJS.ErrnoException).code,
              reason: redactSecretValues(error.message, request.redactSecrets),
            };
          });
          child.once("close", (code, signal) => {
            emitRedacted("stdout", decoders.stdout.end(), true);
            emitRedacted("stderr", decoders.stderr.end(), true);
            const closedAt = Date.now();
            receipt.exitCode = code;
            if (signal) receipt.signal = signal;
            receipt.state = nativeChild.cleanupUnconfirmed
              ? "stop_unconfirmed"
              : nativeChild.timedOut
                ? "timed_out"
                : aborted
                  ? "cancelled"
                  : executionFailed
                    ? "execution_failed"
                    : "exited";
            if (receipt.state !== "exited" && !receipt.failure) {
              receipt.failure = { stage: request.stage, reason: `Antigravity CLI process ${receipt.state}` };
            }
            if (code !== 0 && !receipt.failure) {
              const stage =
                request.operation === "install_cli"
                  ? receipt.stderr.match(/\[stage=(agy\.update\.\w+) code=\d+\]/)?.[1] ?? request.stage
                  : request.stage;
              receipt.failure = {
                stage,
                code: code ?? undefined,
                reason: redactSecretValues(
                  receipt.stderr.trim() || receipt.stdout.trim() || `agy exited with code ${code}`,
                  request.redactSecrets,
                ),
              };
            }
            recordShellPhaseSubSpans(options.telemetry, options.tracer, activeParent, nativeChild.shellTimings, closedAt);
            finish();
          });

          pending.add(handle);
          request.signal?.addEventListener("abort", abort, { once: true });
          if (request.signal?.aborted) abort();
        } catch (error) {
          receipt.state = "start_failed";
          receipt.failure = {
            stage: request.stage,
            code: (error as NodeJS.ErrnoException).code,
            reason: redactSecretValues(error instanceof Error ? error.message : String(error), request.redactSecrets),
          };
          finish();
        }
      });

      return handle;
    },

    async stop() {
      const current = [...pending];
      current.forEach((handle) => handle.cancel());
      const receipts = await Promise.all(current.map((handle) => handle.promise));
      const unconfirmed = receipts.find((receipt) => receipt.state === "stop_unconfirmed");
      if (unconfirmed) {
        throw Object.assign(new Error(unconfirmed.failure?.reason ?? "Antigravity CLI process exit is unconfirmed"), {
          code: "ERR_AGY_STOP_UNCONFIRMED",
          receipt: unconfirmed,
        });
      }
    },
  };
}
