/**
 * Standalone entry logic for Runtime VM #2 (`generated/looi-runtime-worker.js`).
 * `installNodeCompatGlobals()` is executed by the esbuild worker bootstrap before importing this module.
 */

import { installWorkerWebGlobals } from "./web-globals.js";

declare const __looi_boot_options: string | undefined;
declare const __looi_rpc_reply: (id: number, ok: boolean, payloadJson: string) => void;

installWorkerWebGlobals();

function serializeError(error: unknown, redact?: (text: string) => string): string {
  const safe = (text: string) => (redact ? redact(text) : text);
  if (error && typeof error === "object") {
    const e = error as {
      message?: unknown;
      stage?: unknown;
      code?: unknown;
      reason?: unknown;
      name?: unknown;
    };
    return JSON.stringify({
      message: safe(typeof e.message === "string" ? e.message : String(error)),
      ...(typeof e.stage === "string" ? { stage: e.stage } : {}),
      ...(typeof e.code === "string" || typeof e.code === "number" ? { code: e.code } : {}),
      ...(typeof e.reason === "string" ? { reason: safe(e.reason) } : {}),
      ...(typeof e.name === "string" ? { name: e.name } : {}),
    });
  }
  return JSON.stringify({ message: safe(String(error)) });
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
