import fs from "node:fs";
import path from "node:path";
import type { CliReceipt, PluginContext, PluginFailure } from "../../../runtime/plugins/contracts.js";
import { extractPluginFailure, PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { AgyPluginCommand, AgyPluginState } from "../contracts.js";
import { AGY_PLUGIN_ID } from "../manifest.js";
import { fetchGeminiModels, type AgyAuthManager } from "./auth.js";
import {
  downloadAgyArchive,
  extractInstalledAgyVersion,
  fetchAgyManifest,
  versionIsNewer,
} from "./cli-update.js";
import type { AgyCliRunner } from "./process.js";
import { plainTerminalText, receiptSucceeded } from "./stream-exec.js";

export interface AgyCommandHost {
  readonly ctx: PluginContext<AgyPluginState>;
  readonly runner: AgyCliRunner;
  readonly authManager: AgyAuthManager;
  readonly archiveDirectory: string;
  readonly fetcher?: typeof fetch;
  readonly cliRetryDelayMs?: number;
  readonly cliMaxAttempts?: number;
  isStale(epoch: number): boolean;
  currentEpoch(): number;
  isBusy(): boolean;
  isClosed(): boolean;
  setCliUpdateController(controller?: AbortController): void;
  assertCleanup(): void;
  checkCleanup(receipt: CliReceipt): void;
  setCliVersion(version: string): void;
  recordOperation(stage: string, failure?: PluginFailure): void;
}

export function parseAgyModelsText(rawStdout: string): string[] {
  const clean = plainTerminalText(rawStdout).trim();
  if (!clean) return [];
  if (clean.startsWith("[") || clean.startsWith("{")) {
    try {
      const parsed = JSON.parse(clean) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { models?: unknown }).models)
          ? (parsed as { models: unknown[] }).models
          : [];
      const extracted = list
        .map((item) => (typeof item === "string" ? item : typeof (item as { id?: unknown })?.id === "string" ? String((item as { id: string }).id) : ""))
        .map((s) => s.trim())
        .filter(Boolean);
      if (extracted.length) return [...new Set(extracted)];
    } catch {
      // Fall back to line parsing if stdout is plain text.
    }
  }
  const seen = new Set<string>();
  for (const line of clean.split("\n")) {
    const token = line.trim().replace(/^[-*•]\s+/, "").split(/\s+/)[0]?.trim();
    if (!token || token.startsWith("Model") || token.startsWith("─") || token.startsWith("=")) continue;
    seen.add(token);
  }
  return [...seen];
}

/** Handles CLI install/update checks and UI configuration commands for AgyPlugin. */
export class AgyCommandRunner {
  private installOrUpdate?: Promise<AgyPluginState>;

  constructor(private readonly host: AgyCommandHost) {}

  async waitForInFlightInstall(): Promise<void> {
    await this.installOrUpdate?.catch(() => undefined);
  }

  runInstallOrUpdate(kind: "install_cli" | "install_cli_update"): Promise<AgyPluginState> {
    if (this.installOrUpdate) return this.installOrUpdate;
    const run = (async () => {
      const epoch = this.host.currentEpoch();
      const stage = kind === "install_cli" ? "agy.install" : "agy.update.check";
      this.host.assertCleanup();
      if (!this.host.ctx.enabled() || this.host.isClosed()) {
        throw new Error("Antigravity plugin is disabled");
      }
      const existing = this.host.ctx.getState();
      if (kind === "install_cli" && !existing.cliInstallRequired && existing.cliVersion) {
        return existing;
      }
      if (kind === "install_cli_update" && this.host.isBusy()) {
        throw new PluginKernelError({
          stage: "agy.update.busy",
          code: "ERR_AGY_UPDATE_BUSY",
          pluginId: AGY_PLUGIN_ID,
          reason: "Wait for the current Antigravity login or task run to finish before updating",
        });
      }

      const controller = new AbortController();
      this.host.setCliUpdateController(controller);
      this.host.ctx.setState((prev) => ({ ...prev, cliStatus: "installing", cliProgress: undefined, cliError: undefined }));
      this.host.ctx.setLastError(undefined);

      const stagedArchive = path.join(this.host.archiveDirectory, ".looi-agy-download.tar.gz");
      try {
        const manifest = await fetchAgyManifest(controller.signal, this.host.fetcher);
        if (this.host.isStale(epoch)) throw new Error("Antigravity install cancelled");
        this.host.ctx.setState((prev) => ({
          ...prev,
          latestCliVersion: manifest.version,
          cliUpdateAvailable: Boolean(prev.cliVersion && versionIsNewer(manifest.version, prev.cliVersion)),
        }));
        const currentCliVersion = this.host.ctx.getState().cliVersion;
        if (kind === "install_cli_update" && currentCliVersion && !versionIsNewer(manifest.version, currentCliVersion)) {
          this.host.setCliVersion(currentCliVersion);
          return this.host.ctx.getState();
        }

        await downloadAgyArchive(manifest.url, stagedArchive, controller.signal, {
          expectedSha512: manifest.sha512,
          maxAttempts: this.host.cliMaxAttempts,
          retryDelayMs: this.host.cliRetryDelayMs,
          onProgress: (cliProgress) => {
            if (!this.host.isStale(epoch)) {
              this.host.ctx.setState((prev) => ({ ...prev, cliStatus: "installing", cliProgress }));
            }
          },
        });
        if (this.host.isStale(epoch)) throw new Error("Antigravity install cancelled");

        this.host.ctx.setState((prev) => ({
          ...prev,
          cliProgress: {
            ...prev.cliProgress,
            phase: "extracting",
            downloadedBytes: prev.cliProgress?.downloadedBytes ?? 0,
            attempt: prev.cliProgress?.attempt ?? 1,
            maxAttempts: prev.cliProgress?.maxAttempts ?? (this.host.cliMaxAttempts ?? 3),
          },
        }));

        const receipt = await this.host.runner.run({
          stage: "agy.update.install",
          operation: "install_cli",
          args: [stagedArchive, manifest.sha512, manifest.version],
          timeoutMs: 120_000,
          signal: controller.signal,
        }).promise;
        this.host.checkCleanup(receipt);
        if (!receiptSucceeded(receipt)) {
          const failure = receipt.failure ?? {
            stage: "agy.update.install",
            code: receipt.exitCode ?? "ERR_AGY_INSTALL",
            reason: plainTerminalText(receipt.stderr || receipt.stdout).trim() || "Antigravity CLI install failed",
          };
          throw new PluginKernelError({ ...failure, code: failure.code ?? "ERR_AGY_INSTALL", pluginId: AGY_PLUGIN_ID });
        }
        if (this.host.isStale(epoch)) throw new Error("Antigravity install cancelled");

        const installedVersion = extractInstalledAgyVersion(plainTerminalText(receipt.stdout)) || manifest.version;
        this.host.setCliVersion(installedVersion);
        this.host.ctx.setLastError(undefined);
        await this.host.authManager.enqueue(() => this.host.authManager.readAccount(controller.signal));
        return this.host.ctx.getState();
      } catch (error) {
        const failure = extractPluginFailure(error, stage, "ERR_AGY_UPDATE");
        if (!this.host.isClosed() && epoch === this.host.currentEpoch()) {
          this.host.ctx.setState((prev) => ({
            ...prev,
            cliStatus: "error",
            cliProgress: undefined,
            cliError: failure,
          }));
          this.host.ctx.setLastError(failure);
          this.host.recordOperation(failure.stage, failure);
        }
        throw error;
      } finally {
        try {
          fs.rmSync(stagedArchive, { force: true });
        } catch {
          // Best-effort cleanup of downloaded staging archive.
        }
        this.host.setCliUpdateController(undefined);
      }
    })();

    const tracked = run.finally(() => {
      if (this.installOrUpdate === tracked) this.installOrUpdate = undefined;
    });
    this.installOrUpdate = tracked;
    return tracked;
  }

  async checkCliUpdate(): Promise<AgyPluginState> {
    if (!this.host.ctx.enabled() || this.host.isClosed()) throw new Error("Antigravity plugin is disabled");
    const epoch = this.host.currentEpoch();
    const manifest = await fetchAgyManifest(undefined, this.host.fetcher);
    if (this.host.isStale(epoch)) return this.host.ctx.getState();
    this.host.ctx.setState((prev) => ({
      ...prev,
      latestCliVersion: manifest.version,
      cliUpdateAvailable: Boolean(prev.cliVersion && versionIsNewer(manifest.version, prev.cliVersion)),
    }));
    return this.host.ctx.getState();
  }

  async loadModels(): Promise<AgyPluginState> {
    const state = this.host.ctx.getState();
    if (state.authMode === "gemini_api_key") {
      const key = this.host.authManager.readGeminiApiKey();
      if (!key) {
        throw new PluginKernelError({
          stage: "agy.models",
          code: "ERR_AGY_API_KEY_MISSING",
          pluginId: AGY_PLUGIN_ID,
          reason: "Save a Gemini API Key before refreshing models",
        });
      }
      const models = await fetchGeminiModels(key, state.geminiBaseUrl, undefined, this.host.fetcher);
      this.host.ctx.setLastError(undefined);
      this.host.ctx.setState((prev) => ({ ...prev, availableModels: models }));
      return this.host.ctx.getState();
    }

    const receipt = await this.host.runner.run({
      stage: "agy.models",
      args: ["models"],
      timeoutMs: 30_000,
    }).promise;
    this.host.checkCleanup(receipt);
    if (!receiptSucceeded(receipt)) {
      const failure = receipt.failure ?? {
        stage: "agy.models",
        code: receipt.exitCode ?? "ERR_AGY_MODELS",
        reason: plainTerminalText(receipt.stderr || receipt.stdout).trim() || "Failed to list agy models",
      };
      this.host.ctx.setLastError(failure);
      throw new PluginKernelError({ ...failure, code: failure.code ?? "ERR_AGY_MODELS", pluginId: AGY_PLUGIN_ID });
    }
    const models = parseAgyModelsText(receipt.stdout);
    this.host.ctx.setLastError(undefined);
    this.host.ctx.setState((prev) => ({ ...prev, availableModels: models }));
    return this.host.ctx.getState();
  }

  async executeSettingsCommand(command: AgyPluginCommand): Promise<AgyPluginState> {
    this.host.assertCleanup();
    if (!this.host.ctx.enabled() || this.host.isClosed()) {
      throw new Error("Antigravity plugin is disabled");
    }

    switch (command.type) {
      case "check_cli_update":
        return this.checkCliUpdate();
      case "set_auth_mode":
        return this.host.authManager.setAuthMode(command.authMode);
      case "save_api_key":
        return this.host.authManager.saveApiKey(command.apiKey, command.baseUrl);
      case "clear_api_key":
        return this.host.authManager.clearApiKey();
      case "submit_oauth_code":
        return this.host.authManager.submitOAuthCode(command.code);
      case "load_models":
        return this.loadModels();
      default:
        return this.host.ctx.getState();
    }
  }
}
