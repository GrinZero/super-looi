/**
 * Standalone entry logic for Runtime VM #2 (`generated/looi-runtime-worker.js`).
 * `installNodeCompatGlobals()` is executed by the esbuild worker bootstrap before importing this module.
 */

import { installWorkerWebGlobals } from "./web-globals.js";

declare const __looi_boot_options: string | undefined;
declare const __looi_rpc_reply: (id: number, ok: boolean, payloadJson: string) => void;

installWorkerWebGlobals();

const MAX_ERROR_CAUSE_DEPTH = 4;

function serializeErrorObject(
  error: unknown,
  safe: (text: string) => string,
  depth: number,
): Record<string, unknown> {
  if (error && typeof error === "object") {
    const e = error as {
      message?: unknown;
      stage?: unknown;
      code?: unknown;
      reason?: unknown;
      name?: unknown;
      line?: unknown;
      column?: unknown;
      siteId?: unknown;
      cause?: unknown;
    };
    const out: Record<string, unknown> = {
      message: safe(
        typeof e.message === "string"
          ? e.message
          : typeof e.reason === "string"
            ? e.reason
            : String(error),
      ),
    };
    if (typeof e.stage === "string") out.stage = e.stage;
    if (typeof e.code === "string" || typeof e.code === "number") out.code = e.code;
    if (typeof e.reason === "string") out.reason = safe(e.reason);
    if (typeof e.name === "string") out.name = e.name;
    if (typeof e.line === "number" && Number.isFinite(e.line)) out.line = e.line;
    if (typeof e.column === "number" && Number.isFinite(e.column)) out.column = e.column;
    if (typeof e.siteId === "number" && Number.isFinite(e.siteId)) out.siteId = e.siteId;
    if (e.cause !== undefined && depth < MAX_ERROR_CAUSE_DEPTH) {
      out.cause = serializeErrorObject(e.cause, safe, depth + 1);
    }
    return out;
  }
  return { message: safe(String(error)) };
}

function serializeError(error: unknown, redact?: (text: string) => string): string {
  const safe = (text: string) => (redact ? redact(text) : text);
  return JSON.stringify(serializeErrorObject(error, safe, 0));
}

export async function bootRuntimeWorker(): Promise<void> {
  let bootOptions: Record<string, unknown> = {};
  try {
    if (typeof __looi_boot_options === "string" && __looi_boot_options.trim()) {
      bootOptions = JSON.parse(__looi_boot_options);
    }
  } catch {
    bootOptions = {};
  }

  const [{ WorkerRuntimeServer }, { dispatchWorkerRpc }] = await Promise.all([
    import("./server.js"),
    import("./rpc-handlers.js"),
  ]);

  const server = new WorkerRuntimeServer(bootOptions as any);
  const readyPromise = server.initialize();

  (globalThis as any).__looi_rpc_dispatch = (id: number, method: string, paramsJson: string) => {
    void (async () => {
      try {
        await readyPromise;
        const params = paramsJson ? (JSON.parse(paramsJson) as Record<string, unknown>) : {};
        const result = await dispatchWorkerRpc(server, method, params);
        __looi_rpc_reply(id, true, JSON.stringify(result ?? null));
      } catch (error) {
        const redact = (text: string) => server.runtime.redactSecrets(text);
        __looi_rpc_reply(id, false, serializeError(error, redact));
      }
    })();
  };

  (globalThis as any).__looi_shutdown = () => {
    void (async () => {
      try {
        await server.close();
      } catch {
        // Best-effort cleanup during VM teardown.
      } finally {
        const done = (globalThis as any).__looi_shutdown_done;
        if (typeof done === "function") done();
      }
    })();
  };

  await readyPromise;
}
