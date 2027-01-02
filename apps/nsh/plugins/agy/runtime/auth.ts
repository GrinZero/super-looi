import { randomUUID } from "node:crypto";
import type { CliReceipt, PluginContext } from "../../../runtime/plugins/contracts.js";
import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { AgyAuthMode, AgyPluginState, AgyUsageSummary } from "../contracts.js";
import { AGY_PLUGIN_ID } from "../manifest.js";
import { redactSecretValues, type AgyCliHandle, type AgyCliRunner } from "./process.js";
import {
  formatNetworkFailureReason,
  normalizeGeminiBaseUrl,
  plainTerminalText,
  receiptSucceeded,
} from "./stream-exec.js";

export const AGY_SECRET_KEYS = {
  geminiApiKey: "geminiApiKey",
} as const;

export const AGY_STORAGE_KEYS = {
  authMode: "authMode",
  geminiBaseUrl: "geminiBaseUrl",
  defaultModel: "defaultModel",
  defaultEffort: "defaultEffort",
  defaultProject: "defaultProject",
} as const;

const UNAUTHENTICATED_RE = /not logged in|unauthenticated|authentication required|sign in|login required/i;
const ESC = String.fromCharCode(0x1b);
const AUTH_URL_RE = new RegExp(
  `https://(?:accounts\\.google\\.com|antigravity\\.google)/[^\\s${ESC}"'>)]+(?=[\\s${ESC}"'>)])`,
);
const CODE_PROMPT_RE = /(?:paste|enter|input).{0,24}(?:authorization\s+|auth\s+|verification\s+)?code|enter code/i;

export async function fetchGeminiModels(
  apiKey: string,
  baseUrl?: string,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<string[]> {
  const stage = "agy.auth.gemini";
  const resolvedBase = normalizeGeminiBaseUrl(baseUrl);
  const endpoint = `${resolvedBase}/v1beta/models`;
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) controller.abort(signal.reason);
  else signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new DOMException("Gemini API request timed out", "TimeoutError")),
    15_000,
  );

  try {
    const response = await fetcher(endpoint, {
      method: "GET",
      headers: { "x-goog-api-key": apiKey },
      signal: controller.signal,
    });
    if (!response.ok) {
      let bodyText = "";
      try {
        bodyText = await response.text();
      } catch {
        // Keep HTTP status fallback if response stream cannot be read.
      }
      throw new PluginKernelError({
        stage,
        code: response.status,
        pluginId: AGY_PLUGIN_ID,
        reason: redactSecretValues(bodyText.trim() || response.statusText || `HTTP ${response.status}`, [apiKey]),
      });
    }
    const payload = (await response.json()) as { models?: Array<{ name?: unknown }> };
    const names = new Set<string>();
    for (const item of payload.models ?? []) {
      if (typeof item?.name !== "string") continue;
      const cleaned = item.name.trim().replace(/^models\//, "");
      if (cleaned) names.add(cleaned);
    }
    return [...names].sort();
  } catch (error) {
    if (error instanceof PluginKernelError) throw error;
    const detail = formatNetworkFailureReason(error, "Gemini API request failed");
    throw new PluginKernelError({
      stage,
      code: detail.code ?? "ERR_GEMINI_API",
      pluginId: AGY_PLUGIN_ID,
      reason: redactSecretValues(detail.reason, [apiKey]),
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export function parseAgyUsageOutput(rawStdout: string): { accountLabel: string; usageSummary: AgyUsageSummary } {
  const clean = plainTerminalText(rawStdout).trim();
  const updatedAt = new Date().toISOString();
  if (!clean) {
    return {
      accountLabel: "Google OAuth",
      usageSummary: { summary: "Google OAuth active", updatedAt },
    };
  }
  try {
    const parsed = JSON.parse(clean) as Record<string, unknown>;
    const email =
      typeof parsed.email === "string"
        ? parsed.email
        : typeof parsed.account === "string"
          ? parsed.account
          : typeof (parsed.user as { email?: unknown } | undefined)?.email === "string"
            ? String((parsed.user as { email: string }).email)
            : undefined;
    const plan =
      typeof parsed.plan === "string"
        ? parsed.plan
        : typeof parsed.tier === "string"
          ? parsed.tier
          : undefined;
    const quota =
      typeof parsed.summary === "string"
        ? parsed.summary
        : typeof parsed.remaining === "string" || typeof parsed.remaining === "number"
          ? `remaining: ${parsed.remaining}`
          : plan
            ? `plan: ${plan}`
            : clean.slice(0, 160);
    return {
      accountLabel: email || (plan ? `Google (${plan})` : "Google OAuth"),
      usageSummary: { summary: quota, updatedAt, raw: parsed },
    };
  } catch {
    return {
      accountLabel: "Google OAuth",
      usageSummary: { summary: clean.slice(0, 160), updatedAt },
    };
  }
}

export interface AgyAuthHost {
  readonly ctx: PluginContext<AgyPluginState>;
  readonly runner: AgyCliRunner;
  readonly fetcher?: typeof fetch;
  isClosed(): boolean;
  hasStopFailure(): boolean;
  assertCleanup(): void;
  checkCleanup(receipt: CliReceipt): void;
  setChangingAccount(value: boolean): void;
}

/** Owns serialized auth checks, Google OAuth flow, and Gemini API Key management. */
export class AgyAuthManager {
  private queue: Promise<unknown> = Promise.resolve();
  private login?: { id: string; handle: AgyCliHandle; done: Promise<void>; cancelled: boolean };

  constructor(private readonly host: AgyAuthHost) {}

  isAuthorizing(): boolean {
    return Boolean(this.login);
  }

  enqueue<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  readGeminiApiKey(): string {
    return this.host.ctx.secrets?.get(AGY_SECRET_KEYS.geminiApiKey)?.trim() ?? "";
  }

  async readAccount(signal?: AbortSignal): Promise<void> {
    if (this.host.isClosed() || this.host.hasStopFailure() || !this.host.ctx.enabled() || signal?.aborted) return;
    const mode = this.host.ctx.getState().authMode;

    if (mode === "gemini_api_key") {
      const hasKey = Boolean(this.readGeminiApiKey());
      this.host.ctx.setState((prev) => ({
        ...prev,
        hasApiKey: hasKey,
        remoteAgentSupported: false,
        oauthRequiresCode: false,
      }));
      this.host.ctx.setAuth(
        hasKey ? { state: "signed_in", accountLabel: "Gemini API Key" } : { state: "signed_out" },
      );
      this.host.ctx.setLastError(undefined);
      return;
    }

    if (this.host.ctx.getState().cliInstallRequired) {
      this.host.ctx.setState((prev) => ({
        ...prev,
        remoteAgentSupported: false,
        oauthRequiresCode: false,
        usageSummary: undefined,
      }));
      this.host.ctx.setAuth({ state: "signed_out" });
      return;
    }

    const receipt = await this.host.runner.run({
      stage: "agy.account",
      args: ["usage", "--json"],
      timeoutMs: 60_000,
      signal,
    }).promise;
    this.host.checkCleanup(receipt);
    if (this.host.isClosed() || !this.host.ctx.enabled() || signal?.aborted || receipt.state === "cancelled") return;

    if (receiptSucceeded(receipt)) {
      const { accountLabel, usageSummary } = parseAgyUsageOutput(receipt.stdout);
      this.host.ctx.setState((prev) => ({
        ...prev,
        remoteAgentSupported: true,
        oauthRequiresCode: false,
        usageSummary,
      }));
      this.host.ctx.setAuth({ state: "signed_in", accountLabel });
      this.host.ctx.setLastError(undefined);
      return;
    }

    const combined = plainTerminalText(`${receipt.stderr}\n${receipt.stdout}`).trim();
    if (receipt.state === "exited" && UNAUTHENTICATED_RE.test(combined)) {
      this.host.ctx.setState((prev) => ({
        ...prev,
        remoteAgentSupported: false,
        oauthRequiresCode: false,
        usageSummary: undefined,
      }));
      this.host.ctx.setAuth({ state: "signed_out" });
      this.host.ctx.setLastError(undefined);
      return;
    }

    this.host.ctx.setState((prev) => ({ ...prev, remoteAgentSupported: false }));
    this.host.ctx.setAuth({ state: "unavailable" });
    this.host.ctx.setLastError(
      receipt.failure ?? {
        stage: "agy.account",
        code: receipt.exitCode ?? undefined,
        reason: combined || "Unable to inspect Antigravity account state",
      },
    );
  }

  async beginLogin(): Promise<{ sessionId: string }> {
    if (!this.host.ctx.enabled() || this.host.isClosed()) throw new Error("Antigravity plugin is disabled");
    if (this.login) return { sessionId: this.login.id };
    await this.host.ctx.ensureStarted();
    if (!this.host.ctx.enabled() || this.host.isClosed()) throw new Error("Antigravity plugin is disabled");
    if (this.host.ctx.lifecycle() !== "active") {
      throw new Error(this.host.ctx.getLastError()?.reason ?? "Antigravity plugin could not start");
    }
    if (this.host.ctx.getState().cliInstallRequired) {
      throw new PluginKernelError({
        stage: "agy.install",
        code: "ERR_AGY_NOT_INSTALLED",
        pluginId: AGY_PLUGIN_ID,
        reason: "Install agy CLI on the Plugins page first",
      });
    }
    if (this.host.ctx.getState().authMode === "gemini_api_key") {
      throw new PluginKernelError({
        stage: "agy.login",
        code: "ERR_AGY_API_KEY_MODE",
        pluginId: AGY_PLUGIN_ID,
        reason: "Switch authentication mode to Google OAuth to sign in",
      });
    }

    const id = randomUUID();
    this.host.ctx.setAuth({ state: "authorizing", sessionId: id });
    this.host.ctx.setState((prev) => ({ ...prev, oauthRequiresCode: false, usageSummary: undefined }));
    this.host.ctx.setLastError(undefined);

    let output = "";
    let publishedUrl = "";
    const handle = this.host.runner.run({
      stage: "agy.login",
      args: ["acp", "--login"],
      timeoutMs: 16 * 60_000,
      interactiveStdin: true,
      onOutput: (_stream, text) => {
        if (this.login?.id !== id || this.login.cancelled || this.host.isClosed() || !this.host.ctx.enabled()) {
          return;
        }
        output = (output + text).slice(-32_768);
        const clean = plainTerminalText(output);
        const url = clean.match(AUTH_URL_RE)?.[0];
        if (url && url !== publishedUrl && !this.host.isClosed()) {
          publishedUrl = url;
          this.host.ctx.setAuth({ state: "authorizing", sessionId: id, url });
          this.host.ctx.publish({ type: "auth_challenge", pluginId: AGY_PLUGIN_ID, sessionId: id, url });
        }
        if (CODE_PROMPT_RE.test(clean) && !this.host.ctx.getState().oauthRequiresCode) {
          this.host.ctx.setState((prev) => ({ ...prev, oauthRequiresCode: true }));
        }
      },
    });

    const session = { id, handle, done: Promise.resolve(), cancelled: false };
    this.login = session;
    session.done = handle.promise.then(async (receipt) => {
      try {
        this.host.checkCleanup(receipt);
        if (this.host.isClosed() || this.login !== session) return;
        await this.readAccount();
        if (this.login !== session || this.host.isClosed()) return;
        this.host.ctx.setLastExecution(receipt);
        if (!receiptSucceeded(receipt) && receipt.state !== "cancelled") {
          this.host.ctx.setLastError(
            receipt.failure ?? {
              stage: "agy.login",
              code: receipt.exitCode ?? undefined,
              reason: plainTerminalText(receipt.stderr || receipt.stdout).trim() || "Google OAuth login failed",
            },
          );
        }
      } finally {
        if (this.login === session) {
          this.host.ctx.setState((prev) => ({ ...prev, oauthRequiresCode: false }));
          this.login = undefined;
        }
      }
    });

    return { sessionId: id };
  }

  submitOAuthCode(code: string): AgyPluginState {
    const trimmed = code.trim();
    if (!trimmed) {
      throw new PluginKernelError({
        stage: "agy.login.code",
        code: "ERR_AGY_OAUTH_CODE_EMPTY",
        pluginId: AGY_PLUGIN_ID,
        reason: "Enter the authorization code shown in the browser",
      });
    }
    if (!this.login || this.login.cancelled) {
      throw new PluginKernelError({
        stage: "agy.login.code",
        code: "ERR_AGY_OAUTH_NOT_ACTIVE",
        pluginId: AGY_PLUGIN_ID,
        reason: "No active Google OAuth login session",
      });
    }
    const wrote = this.login.handle.writeStdin?.(`${trimmed}\n`) ?? false;
    if (!wrote) {
      throw new PluginKernelError({
        stage: "agy.login.code",
        code: "ERR_AGY_STDIN_UNAVAILABLE",
        pluginId: AGY_PLUGIN_ID,
        reason: "Login process standard input is no longer writable",
      });
    }
    this.host.ctx.setState((prev) => ({ ...prev, oauthRequiresCode: false }));
    return this.host.ctx.getState();
  }

  async endLogin(): Promise<void> {
    const session = this.login;
    if (session) {
      session.cancelled = true;
      session.handle.cancel();
      await session.done;
    }
    this.host.ctx.setState((prev) => ({ ...prev, oauthRequiresCode: false }));
    this.host.assertCleanup();
  }

  async setAuthMode(mode: AgyAuthMode): Promise<AgyPluginState> {
    if (this.login) {
      await this.endLogin();
    }
    this.host.ctx.storage.set(AGY_STORAGE_KEYS.authMode, mode);
    this.host.ctx.setState((prev) => ({
      ...prev,
      authMode: mode,
      remoteAgentSupported: mode === "google_oauth" && Boolean(prev.usageSummary),
      oauthRequiresCode: false,
    }));
    await this.readAccount();
    return this.host.ctx.getState();
  }

  async saveApiKey(apiKey: string, baseUrl?: string): Promise<AgyPluginState> {
    const trimmedKey = apiKey.trim();
    if (!trimmedKey) {
      throw new PluginKernelError({
        stage: "agy.auth.gemini",
        code: "ERR_AGY_API_KEY_EMPTY",
        pluginId: AGY_PLUGIN_ID,
        reason: "Gemini API Key must not be empty",
      });
    }
    if (!this.host.ctx.secrets) {
      throw new PluginKernelError({
        stage: "agy.auth.gemini",
        code: "ERR_AGY_SECRETS_UNAVAILABLE",
        pluginId: AGY_PLUGIN_ID,
        reason: "Host credential vault capability (storage.secrets) is unavailable",
      });
    }
    if (this.login) {
      await this.endLogin();
    }

    const normalizedUrl = normalizeGeminiBaseUrl(baseUrl ?? this.host.ctx.getState().geminiBaseUrl);
    if (!/^https?:\/\//i.test(normalizedUrl)) {
      throw new PluginKernelError({
        stage: "agy.auth.gemini",
        code: "ERR_AGY_BASE_URL",
        pluginId: AGY_PLUGIN_ID,
        reason: "Gemini API Base URL must start with http:// or https://",
      });
    }
    const models = await fetchGeminiModels(trimmedKey, normalizedUrl, undefined, this.host.fetcher);
    if (this.host.isClosed() || !this.host.ctx.enabled()) {
      throw new PluginKernelError({
        stage: "agy.auth.gemini",
        code: "ERR_PLUGIN_DISABLED",
        pluginId: AGY_PLUGIN_ID,
        reason: "Antigravity plugin is disabled",
      });
    }
    this.host.ctx.secrets.set(AGY_SECRET_KEYS.geminiApiKey, trimmedKey);
    this.host.ctx.storage.set(AGY_STORAGE_KEYS.authMode, "gemini_api_key");
    this.host.ctx.storage.set(AGY_STORAGE_KEYS.geminiBaseUrl, normalizedUrl);

    this.host.ctx.setLastError(undefined);
    this.host.ctx.setAuth({ state: "signed_in", accountLabel: "Gemini API Key" });
    this.host.ctx.setState((prev) => ({
      ...prev,
      authMode: "gemini_api_key",
      hasApiKey: true,
      geminiBaseUrl: normalizedUrl,
      remoteAgentSupported: false,
      oauthRequiresCode: false,
      usageSummary: undefined,
      ...(models.length ? { availableModels: models } : {}),
    }));
    return this.host.ctx.getState();
  }

  async clearApiKey(): Promise<AgyPluginState> {
    this.host.ctx.secrets?.delete(AGY_SECRET_KEYS.geminiApiKey);
    this.host.ctx.setState((prev) => ({ ...prev, hasApiKey: false }));
    if (this.host.ctx.getState().authMode === "gemini_api_key") {
      this.host.ctx.setAuth({ state: "signed_out" });
      this.host.ctx.setLastError(undefined);
    }
    return this.host.ctx.getState();
  }

  async logout(): Promise<void> {
    this.host.setChangingAccount(true);
    try {
      await this.endLogin();
      if (this.host.ctx.getState().authMode === "gemini_api_key") {
        await this.clearApiKey();
        return;
      }
      await this.host.runner.stop();
      this.host.assertCleanup();
      const receipt = await this.host.runner.run({
        operation: "logout_cleanup",
        stage: "agy.logout",
        args: [],
        timeoutMs: 30_000,
      }).promise;
      this.host.checkCleanup(receipt);
      this.host.ctx.setState((prev) => ({
        ...prev,
        usageSummary: undefined,
        remoteAgentSupported: false,
      }));
      await this.readAccount();
      if (!receiptSucceeded(receipt)) {
        this.host.ctx.setLastError(
          receipt.failure ?? {
            stage: "agy.logout",
            code: receipt.exitCode ?? undefined,
            reason: plainTerminalText(receipt.stderr || receipt.stdout).trim() || "Logout cleanup failed",
          },
        );
      }
    } finally {
      this.host.setChangingAccount(false);
    }
  }
}
