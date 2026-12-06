import { Buffer } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";

export interface PluginApiKeyAuthOptions {
  name: string;
  envNames?: readonly string[];
}

/**
 * Self-contained ApiKeyAuth implementation for model provider plugins.
 * Does not import `@earendil-works/pi-ai` runtime code so `.nshpkg` plugin bundles
 * stay lightweight and decoupled from host SDK internals.
 */
export function createPluginApiKeyAuth(options: PluginApiKeyAuthOptions) {
  const envNames = options.envNames ?? [];
  return {
    name: options.name,
    async check({
      ctx,
      credential,
    }: {
      ctx: { env(name: string): Promise<string | undefined> };
      credential?: { type: string; key?: string };
      signal: AbortSignal;
    }) {
      if (credential?.key?.trim()) {
        return { type: "api_key" as const, source: "stored credential" };
      }
      for (const envName of envNames) {
        const val = await ctx.env(envName);
        if (val?.trim()) {
          return { type: "api_key" as const, source: envName };
        }
      }
      return undefined;
    },
    async resolve({
      ctx,
      credential,
    }: {
      ctx: { env(name: string): Promise<string | undefined> };
      credential?: { type: string; key?: string };
      signal: AbortSignal;
    }) {
      if (credential?.key?.trim()) {
        return {
          auth: { apiKey: credential.key.trim() },
          source: "stored credential",
        };
      }
      for (const envName of envNames) {
        const val = await ctx.env(envName);
        if (val?.trim()) {
          return {
            auth: { apiKey: val.trim() },
            source: envName,
          };
        }
      }
      return undefined;
    },
  };
}

export function generatePkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const digest = createHash("sha256").update(verifier).digest();
  const challenge = Buffer.from(digest).toString("base64url");
  return { verifier, challenge };
}

export type DeviceCodePollOutcome<T> =
  | { status: "pending"; slowDown?: boolean }
  | { status: "completed"; value: T }
  | { status: "failed"; message: string };

export async function pollOAuthDeviceCodeFlow<T>(input: {
  intervalSeconds: number;
  expiresInSeconds: number;
  waitBeforeFirstPoll?: boolean;
  signal: AbortSignal;
  poll: () => Promise<DeviceCodePollOutcome<T>>;
}): Promise<T> {
  const deadline = Date.now() + input.expiresInSeconds * 1000;
  let waitMs = Math.max(200, Math.round(input.intervalSeconds * 1000));

  const sleep = (ms: number) =>
    new Promise<void>((resolve, reject) => {
      if (input.signal.aborted) {
        reject(new Error("OAuth device login aborted"));
        return;
      }
      const timer = setTimeout(() => {
        input.signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error("OAuth device login aborted"));
      };
      input.signal.addEventListener("abort", onAbort, { once: true });
    });

  if (input.waitBeforeFirstPoll) {
    await sleep(waitMs);
  }

  while (Date.now() < deadline) {
    if (input.signal.aborted) {
      throw new Error("OAuth device login aborted");
    }
    const result = await input.poll();
    if (result.status === "completed") {
      return result.value;
    }
    if (result.status === "failed") {
      throw new Error(result.message);
    }
    if (result.slowDown) {
      waitMs += 5000;
    }
    await sleep(waitMs);
  }

  throw new Error("OAuth device authorization timed out before user approval");
}
