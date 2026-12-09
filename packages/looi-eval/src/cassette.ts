import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CassetteEntry, CassetteFile, EvalUsage } from "./types.js";

export interface ModelPricePerMillion {
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

const MODEL_PRICING: ReadonlyArray<{ readonly pattern: RegExp; readonly price: ModelPricePerMillion }> = [
  { pattern: /^gpt-5\.4/i, price: { input: 2.5, output: 10, cacheRead: 0.25 } },
  { pattern: /^gpt-5/i, price: { input: 1.25, output: 10, cacheRead: 0.125 } },
  { pattern: /^gpt-4o-mini/i, price: { input: 0.15, output: 0.6, cacheRead: 0.075 } },
  { pattern: /^gpt-4o/i, price: { input: 2.5, output: 10, cacheRead: 1.25 } },
  { pattern: /claude-sonnet-4|claude-3-7-sonnet|claude-3-5-sonnet/i, price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
  { pattern: /claude-haiku/i, price: { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 } },
  { pattern: /deepseek-chat|deepseek-v3/i, price: { input: 0.27, output: 1.1, cacheRead: 0.07 } },
  { pattern: /deepseek-reasoner|deepseek-r1/i, price: { input: 0.55, output: 2.19, cacheRead: 0.14 } },
  { pattern: /minimax/i, price: { input: 0.2, output: 1.1 } },
  { pattern: /kimi|moonshot/i, price: { input: 0.6, output: 2.5 } },
  { pattern: /qwen/i, price: { input: 0.3, output: 1.2 } },
];

export function estimateCostUsd(
  modelId: string,
  usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens?: number;
    readonly cacheWriteTokens?: number;
  },
): number {
  const matched = MODEL_PRICING.find((entry) => entry.pattern.test(modelId));
  if (!matched) return 0;
  const { input, output, cacheRead = 0, cacheWrite = 0 } = matched.price;
  const usd =
    (usage.inputTokens * input +
      usage.outputTokens * output +
      (usage.cacheReadTokens ?? 0) * cacheRead +
      (usage.cacheWriteTokens ?? 0) * cacheWrite) /
    1_000_000;
  return Number(usd.toFixed(6));
}

export function emptyUsage(): EvalUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    calls: 0,
  };
}

const SECRET_KEYS = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "api_key",
  "apikey",
  "access_token",
  "refresh_token",
  "secret",
  "token",
  "password",
]);

export function createSecretRedactor(secrets: readonly string[]): (text: string) => string {
  const list = [...new Set(secrets.filter((s) => s.trim().length >= 4))];
  return (raw: string): string => {
    let out = raw;
    for (const secret of list) {
      out = out.replaceAll(secret, "[redacted]");
    }
    return out
      .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]")
      .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, "[redacted]");
  };
}

export function redactValue<T>(value: T, redactStr: (s: string) => string): T {
  if (typeof value === "string") return redactStr(value) as T;
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, redactStr)) as T;
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue;
    if (SECRET_KEYS.has(key.toLowerCase()) && typeof item === "string" && item.length > 0) {
      out[key] = "[redacted]";
    } else {
      out[key] = redactValue(item, redactStr);
    }
  }
  return out as T;
}

export function buildCassetteKey(parts: {
  readonly suite: string;
  readonly caseId: string;
  readonly callLabel: string;
  readonly callIndex: number;
}): string {
  return `${parts.suite}::${parts.caseId}::${parts.callLabel}::#${parts.callIndex}`;
}

export function computeRequestDigest(payload: unknown): string {
  const stable = stableStringify(payload);
  return createHash("sha256").update(stable, "utf8").digest("hex").slice(0, 16);
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

/**
 * Deterministic Record/Replay cassette store backed by a single versioned JSON file.
 */
export class CassetteStore {
  private readonly entries = new Map<string, CassetteEntry>();
  private readonly byDigest = new Map<string, CassetteEntry>();

  constructor(initial?: CassetteFile) {
    if (initial?.entries) {
      for (const [key, entry] of Object.entries(initial.entries)) {
        this.entries.set(key, entry);
        if (entry.requestDigest) {
          this.byDigest.set(`${entry.suite}::${entry.caseId}::${entry.requestDigest}`, entry);
        }
      }
    }
  }

  static loadFromFile(filePath: string): CassetteStore {
    if (!fs.existsSync(filePath)) {
      throw Object.assign(new Error(`Cassette file does not exist: ${filePath}`), {
        stage: "eval.cassette.load",
        code: "ERR_CASSETTE_FILE_NOT_FOUND",
      });
    }
    let parsed: CassetteFile;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as CassetteFile;
    } catch (error) {
      throw Object.assign(
        new Error(
          `Failed to parse cassette JSON at ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
        ),
        { stage: "eval.cassette.parse", code: "ERR_CASSETTE_PARSE_FAILED" },
      );
    }
    if (parsed?.schemaVersion !== 1 || !parsed.entries || typeof parsed.entries !== "object") {
      throw Object.assign(new Error(`Invalid cassette schemaVersion in ${filePath}`), {
        stage: "eval.cassette.validate",
        code: "ERR_CASSETTE_INVALID_SCHEMA",
      });
    }
    return new CassetteStore(parsed);
  }

  size(): number {
    return this.entries.size;
  }

  lookup(parts: {
    readonly suite: string;
    readonly caseId: string;
    readonly callLabel: string;
    readonly callIndex: number;
    readonly requestDigest: string;
    readonly strictDigest?: boolean;
  }): CassetteEntry | undefined {
    const exactKey = buildCassetteKey(parts);
    const byKey = this.entries.get(exactKey);
    if (byKey) {
      if (parts.strictDigest && byKey.requestDigest !== parts.requestDigest) {
        return undefined;
      }
      return byKey;
    }
    if (!parts.strictDigest) {
      return this.byDigest.get(`${parts.suite}::${parts.caseId}::${parts.requestDigest}`);
    }
    return undefined;
  }

  record(entry: CassetteEntry, redactStr: (s: string) => string): void {
    const clean = redactValue(entry, redactStr);
    this.entries.set(clean.key, clean);
    if (clean.requestDigest) {
      this.byDigest.set(`${clean.suite}::${clean.caseId}::${clean.requestDigest}`, clean);
    }
  }

  toJSON(): CassetteFile {
    const sortedEntries: Record<string, CassetteEntry> = {};
    for (const key of [...this.entries.keys()].sort()) {
      sortedEntries[key] = this.entries.get(key)!;
    }
    return {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      entries: sortedEntries,
    };
  }

  saveToFile(filePath: string): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.toJSON(), null, 2) + "\n", "utf8");
    fs.renameSync(tmpPath, filePath);
  }
}
