import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NSH_ROOT = path.resolve(__dirname, "../..");

export interface RustSandboxBridge {
  open(requestJson: string): Promise<string>;
  step(requestJson: string): Promise<string>;
  close(sid: string, epoch: string, reason: string): Promise<void>;
  dispose(): Promise<void>;
}

interface PendingRpc {
  readonly resolve: (value: string) => void;
  readonly reject: (reason: Error) => void;
}

interface BridgeResponse {
  readonly id: number;
  readonly ok: boolean;
  readonly result?: string;
  readonly error?: string;
}

let cachedBinaryPath: string | undefined;

/**
 * Resolves (and lazily compiles once if missing) the real Rust `iui-sandbox-cli` binary
 * backed by `apps/nsh/src/intelligent_ui` (`Supervisor` + QuickJS `StreamingCompiler` + validators).
 */
export function resolveRustIuiSandboxBinary(): string {
  if (cachedBinaryPath && fs.existsSync(cachedBinaryPath)) {
    return cachedBinaryPath;
  }
  const explicit = process.env.LOOI_IUI_SANDBOX_BIN?.trim();
  if (explicit && fs.existsSync(explicit)) {
    cachedBinaryPath = explicit;
    return explicit;
  }
  const ext = process.platform === "win32" ? ".exe" : "";
  const candidates = [
    path.join(NSH_ROOT, "target", "release", `iui-sandbox-cli${ext}`),
    path.join(NSH_ROOT, "target", "debug", `iui-sandbox-cli${ext}`),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      cachedBinaryPath = candidate;
      return candidate;
    }
  }
  const build = spawnSync(
    "cargo",
    ["build", "--manifest-path", path.join(NSH_ROOT, "Cargo.toml"), "--bin", "iui-sandbox-cli"],
    { encoding: "utf8", stdio: "pipe" },
  );
  if (build.status !== 0) {
    throw Object.assign(
      new Error(`Failed to build iui-sandbox-cli: ${(build.stderr || build.stdout || "").slice(0, 400)}`),
      { stage: "eval.genui.rust_build", code: "ERR_IUI_RUST_BUILD_FAILED" },
    );
  }
  const debugBin = candidates[1]!;
  if (!fs.existsSync(debugBin)) {
    throw Object.assign(new Error(`iui-sandbox-cli binary missing at ${debugBin}`), {
      stage: "eval.genui.rust_build",
      code: "ERR_IUI_RUST_BIN_MISSING",
    });
  }
  cachedBinaryPath = debugBin;
  return debugBin;
}

/**
 * Spawns an isolated `iui-sandbox-cli` process so concurrent eval trials never contend
 * on the process-global single-live `Supervisor` slot.
 */
export function createRustSandboxBridge(binaryPath = resolveRustIuiSandboxBinary()): RustSandboxBridge {
  const child: ChildProcessWithoutNullStreams = spawn(binaryPath, [], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map<number, PendingRpc>();
  let nextId = 1;
  let closed = false;
  let stderrTail = "";

  child.stderr.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
  });

  const rl = readline.createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: BridgeResponse;
    try {
      parsed = JSON.parse(trimmed) as BridgeResponse;
    } catch {
      return;
    }
    const waiter = pending.get(parsed.id);
    if (!waiter) return;
    pending.delete(parsed.id);
    if (parsed.ok) {
      waiter.resolve(parsed.result ?? "");
    } else {
      waiter.reject(new Error(parsed.error || "Rust sandbox bridge error"));
    }
  });

  const rejectAll = (reason: string) => {
    if (closed) return;
    closed = true;
    rl.close();
    for (const waiter of pending.values()) {
      waiter.reject(new Error(reason));
    }
    pending.clear();
  };

  child.on("error", (err) => rejectAll(`iui-sandbox-cli spawn error: ${err.message}`));
  child.on("exit", (code, sig) => {
    rejectAll(
      `iui-sandbox-cli exited unexpectedly (code=${String(code)}, signal=${String(sig)}): ${stderrTail}`,
    );
  });

  const sendRpc = (payload: Record<string, unknown>): Promise<string> => {
    if (closed) {
      return Promise.reject(new Error("Rust sandbox bridge is already disposed"));
    }
    const id = nextId++;
    return new Promise<string>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`, "utf8", (err) => {
        if (err) {
          pending.delete(id);
          reject(err);
        }
      });
    });
  };

  return {
    open: (requestJson) => sendRpc({ op: "open", requestJson }),
    step: (requestJson) => sendRpc({ op: "step", requestJson }),
    close: async (sid, epoch, reason) => {
      if (closed) return;
      await sendRpc({ op: "close", sid, epoch, reason }).catch(() => {});
    },
    dispose: async () => {
      rejectAll("Rust sandbox bridge disposed");
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }, 500);
        (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}
