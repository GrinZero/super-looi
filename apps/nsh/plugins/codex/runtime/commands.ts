import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type {
  CliReceipt,
  PluginContext,
  PluginFailure,
} from "../../../runtime/plugins/contracts.js";
import type { CliDownloadProgress } from "../../../runtime/plugins/shared-types.js";
import { extractPluginFailure, PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { CodexPluginCommand, CodexPluginState } from "../contracts.js";
import {
  cliArchive,
  downloadCliArchive,
  ensureStagedCloudHelper,
  latestCliVersion,
  missingCli,
  missingCloudHelper,
  versionIsNewer,
} from "./cli-update.js";
import { readCloudDirectory } from "./cloud-directory.js";
import { plainTerminalText, receiptSucceeded } from "./cloud-exec.js";
import type { CliRunner } from "./process.js";

export interface CodexCommandRuntimeHost {
  readonly ctx: PluginContext<CodexPluginState>;
  readonly runner: CliRunner;
  readonly archiveDirectory: string;
  readonly cliRetryDelayMs?: number;
  readonly cliMaxAttempts?: number;
  isStale(epoch: number): boolean;
  currentEpoch(): number;
  isBusy(): boolean;
  isClosed(): boolean;
  needsHelperInstall(): boolean;
  setNeedsHelperInstall(value: boolean): void;
  setCliUpdateController(controller: AbortController | undefined): void;
  assertCleanup(): void;
  checkCleanup(receipt: CliReceipt): void;
  setCliVersion(version: string): void;
  readAccount(): Promise<void>;
  account<T>(run: () => Promise<T>): Promise<T>;
  recordOperation(stage: string, failure?: PluginFailure): void;
}

function throwReceipt(receipt: CliReceipt): never {
  const failure = receipt.failure ?? { stage: receipt.stage, reason: receipt.stderr || receipt.stdout };
  throw new PluginKernelError({ ...failure, code: failure.code ?? receipt.exitCode ?? "ERR_CODEX_PROCESS" });
}

/** Handles CLI install/update and Cloud directory settings commands for `CodexPlugin`. */
export class CodexCommandRunner {
  private cliInstallInFlight?: Promise<CodexPluginState>;

  constructor(private readonly host: CodexCommandRuntimeHost) {}

  async waitForInFlightInstall(): Promise<void> {
    await this.cliInstallInFlight?.catch(() => {});
  }

  runInstallOrUpdate(commandType: "install_cli" | "install_cli_update"): Promise<CodexPluginState> {
    const firstInstall = commandType === "install_cli";
    const { cliVersion, latestCliVersion: checkedVersion, cliInstallRequired } = this.host.ctx.getState();
    if (firstInstall && !cliInstallRequired && !this.host.needsHelperInstall()) {
      return Promise.resolve(this.host.ctx.getState());
    }
    if (!firstInstall && (!cliVersion || !checkedVersion || !versionIsNewer(checkedVersion, cliVersion))) {
      return Promise.resolve(this.host.ctx.getState());
    }
    if (this.cliInstallInFlight) {
      return this.cliInstallInFlight;
    }

    const epoch = this.host.currentEpoch();
    const isStale = () => this.host.isStale(epoch);
    const setCliProgress = (cliProgress?: CliDownloadProgress) => {
      if (isStale()) return;
      this.host.ctx.setState((prev) => ({
        ...prev,
        cliStatus: "installing",
        cliProgress,
        cliError: undefined,
      }));
    };

    let tracked!: Promise<CodexPluginState>;
    tracked = (async (): Promise<CodexPluginState> => {
      let stage = "codex.update.registry";
      let execution: CliReceipt | undefined;
      const controller = new AbortController();
      this.host.setCliUpdateController(controller);
      const destination = path.join(this.host.archiveDirectory, `.looi-codex-${randomUUID()}.tgz`);

      try {
        this.host.assertCleanup();
        if (isStale()) {
          throw new PluginKernelError({ stage: "codex.update.prepare", code: "ERR_PLUGIN_DISABLED", reason: "Codex plugin is disabled" });
        }
        if (this.host.isBusy()) {
          throw new PluginKernelError({ stage: "codex.update.prepare", code: "ERR_CODEX_BUSY", reason: "Finish the running Codex task or login before updating" });
        }

        this.host.ctx.setLastError(undefined);
        setCliProgress({ phase: "downloading", downloadedBytes: 0, attempt: 1, maxAttempts: this.host.cliMaxAttempts ?? 3 });

        if (this.host.needsHelperInstall()) {
          stage = "codex.helper.download";
          await ensureStagedCloudHelper(this.host.archiveDirectory, controller.signal, {
            maxAttempts: this.host.cliMaxAttempts,
            retryDelayMs: this.host.cliRetryDelayMs,
            onProgress: (p) => setCliProgress(p),
          });
          if (isStale()) {
            throw new PluginKernelError({ stage: "codex.update.prepare", code: "ERR_PLUGIN_DISABLED", reason: "Codex plugin is disabled" });
          }
          const reprobe = await this.host.runner.run({
            stage: "codex.version",
            operation: "probe_cli",
            args: ["--version"],
            timeoutMs: 60_000,
            signal: controller.signal,
          }).promise;
          this.host.checkCleanup(reprobe);
          if (!receiptSucceeded(reprobe)) throwReceipt(reprobe);
          this.host.setNeedsHelperInstall(false);
          const reprobeOut = plainTerminalText(reprobe.stdout).trim();
          if (reprobeOut !== missingCli && reprobeOut !== missingCloudHelper) {
            const existingVersion = reprobeOut.replace(/^codex-cli\s+/, "");
            this.host.setCliVersion(existingVersion);
            this.host.ctx.setLastError(undefined);
            this.host.recordOperation("codex.version");
            await this.host.account(() => this.host.readAccount());
            return this.host.ctx.getState();
          }
        }

        const version = firstInstall ? await latestCliVersion(controller.signal) : checkedVersion!;
        const archive = await cliArchive(version, controller.signal);
        if (isStale()) {
          throw new PluginKernelError({ stage: "codex.update.prepare", code: "ERR_PLUGIN_DISABLED", reason: "Codex plugin is disabled" });
        }
        stage = "codex.update.download";
        await downloadCliArchive(archive.url, destination, controller.signal, {
          expectedSha512: archive.sha512,
          maxAttempts: this.host.cliMaxAttempts,
          retryDelayMs: this.host.cliRetryDelayMs,
          onProgress: (p) => setCliProgress(p),
        });
        if (isStale()) {
          throw new PluginKernelError({ stage: "codex.update.prepare", code: "ERR_PLUGIN_DISABLED", reason: "Codex plugin is disabled" });
        }
        stage = "codex.update.install";
        setCliProgress({ phase: "extracting", downloadedBytes: 0, attempt: 1, maxAttempts: 1 });
        execution = await this.host.runner.run({
          stage,
          operation: "install_cli",
          args: [destination, archive.sha512, version],
          timeoutMs: 10 * 60_000,
          signal: controller.signal,
        }).promise;
        this.host.checkCleanup(execution);
        if (!receiptSucceeded(execution)) throwReceipt(execution);
        this.host.setNeedsHelperInstall(false);
        this.host.setCliVersion(version);
        this.host.ctx.setLastError(undefined);
        if (firstInstall) {
          await this.host.account(() => this.host.readAccount());
        }
        return this.host.ctx.getState();
      } catch (error) {
        const failure = extractPluginFailure(error, stage);
        if (this.cliInstallInFlight === tracked) {
          this.cliInstallInFlight = undefined;
        }
        if (!isStale()) {
          this.host.ctx.setState((prev) => ({
            ...prev,
            cliStatus: "error",
            cliProgress: undefined,
            cliError: failure,
          }));
          this.host.ctx.setLastError(failure);
          if (!execution) this.host.recordOperation(stage, failure);
        }
        throw new PluginKernelError({ ...failure, code: failure.code ?? "ERR_CODEX_SETTINGS" });
      } finally {
        if (this.cliInstallInFlight === tracked) {
          this.cliInstallInFlight = undefined;
        }
        this.host.setCliUpdateController(undefined);
        try {
          fs.rmSync(destination, { force: true });
        } catch (error) {
          const failure = extractPluginFailure(error, "codex.update.cleanup");
          this.host.recordOperation(failure.stage, failure);
        }
      }
    })();

    this.cliInstallInFlight = tracked;
    return tracked;
  }

  async executeSettingsCommand(command: CodexPluginCommand): Promise<CodexPluginState> {
    const stage = command.type === "load_cloud_environments" ? "cloud.directory" : "codex.update.registry";
    try {
      this.host.assertCleanup();
      if (!this.host.ctx.enabled() || this.host.isClosed()) {
        throw new PluginKernelError({ stage, code: "ERR_PLUGIN_DISABLED", reason: "Codex plugin is disabled" });
      }
      if (command.type === "load_cloud_environments") {
        if (this.host.ctx.getAuth()?.state !== "signed_in") {
          throw new PluginKernelError({ stage, code: "ERR_CODEX_CHATGPT_LOGIN_REQUIRED", reason: "Sign in to Codex to read cloud environments" });
        }
        let credentials = "";
        const receipt = await this.host.runner.run({
          stage: "cloud.directory.auth",
          operation: "read_credentials",
          args: [],
          timeoutMs: 60_000,
          onOutput: (stream, text) => { if (stream === "stdout") credentials += text; },
        }).promise;
        this.host.checkCleanup(receipt);
        if (!receiptSucceeded(receipt)) throwReceipt(receipt);
        const { environments, failures } = await readCloudDirectory(credentials);
        if (environments.length || !failures.length) {
          this.host.ctx.setState((prev) => ({ ...prev, cloudEnvironments: environments }));
        }
        this.host.ctx.setLastError(failures.at(-1));
        if (failures.length) {
          for (const failure of failures) this.host.recordOperation(stage, failure);
        } else {
          this.host.recordOperation(stage);
        }
        return this.host.ctx.getState();
      }
      if (command.type === "check_cli_update") {
        const version = await latestCliVersion();
        this.host.ctx.setState((prev) => ({
          ...prev,
          latestCliVersion: version,
          cliUpdateAvailable: versionIsNewer(version, prev.cliVersion ?? ""),
        }));
        this.host.ctx.setLastError(undefined);
        this.host.recordOperation(stage);
        return this.host.ctx.getState();
      }
      throw new Error(`Unsupported Codex command: ${String((command as { type?: unknown }).type)}`);
    } catch (error) {
      const failure = extractPluginFailure(error, stage);
      this.host.ctx.setLastError(failure);
      this.host.recordOperation(stage, failure);
      throw new PluginKernelError({ ...failure, code: failure.code ?? "ERR_CODEX_SETTINGS" });
    }
  }
}
