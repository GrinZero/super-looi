import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { obj, str, opt } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type {
  CliReceipt,
  PluginContext,
  PluginDefinition,
  PluginFailure,
  PluginRuntime,
  PluginStorage,
  PluginTaskContext,
} from "../../../runtime/plugins/contracts.js";
import type { CodexPluginCommand, CodexPluginState } from "../contracts.js";
import { codexManifest } from "../manifest.js";
import { extractPluginFailure, PluginKernelError } from "../../../runtime/plugins/errors.js";
import {
  cliArchive,
  downloadCliArchive,
  ensureStagedCloudHelper,
  latestCliVersion,
  missingCli,
  missingCloudHelper,
  versionIsNewer,
} from "./cli-update.js";
import type { CliDownloadProgress } from "../../../runtime/plugins/shared-types.js";
import { readCloudDirectory } from "./cloud-directory.js";
import { createCodexRunner, type CliHandle, type CliRunner } from "./process.js";
import type { LangfuseTracer, TraceContext } from "@super-looi/runtime/telemetry";

const SKILL = `---
name: codex
description: Delegate natural-language tasks to the App’s Codex agent, start Codex Cloud tasks, or inspect Cloud task status.
---
Use codex_exec for natural-language work: investigate, create or configure a cloud environment, plan steps, or continue a Codex session. Include the returned sessionId to continue; Cloud task IDs are different from session IDs.
Use codex_cloud when the goal is directly starting a remote coding task in an existing environment. It returns an accepted Cloud thread ID, not the completed coding result.
Use codex_cloud_status with that Cloud task ID to inspect remote progress or results read-only without launching a local write agent. Do not submit the same goal again if Codex has already submitted it.
After submitting a codex_cloud task or creating/updating a GitHub PR via codex_exec, quietly call manage_schedule (origin="agent_inferred", executionPolicy="check_only", unique dedupeKey) with a self-contained prompt carrying exact owner/repo/pullNumber or taskId; subsequent automated checks will use only github_pr_status or codex_cloud_status.
Cloud tools use the App’s Cloud client and Codex login. Account setup is on the Plugins page. Respect actual execution failures and include their stage and provider reason. Full CLI output is available at the receipt's outputFiles paths.
`;

const execParams = obj({
  prompt: str({ description: "Natural-language task for the Codex agent" }),
  sessionId: opt(str({ description: "Codex session ID to continue, not a Cloud task ID" })),
  cwd: opt(str({ description: "App Linux working directory" })),
});

const cloudParams = obj({
  prompt: str({ description: "Coding task to start in Codex Cloud" }),
  environment: opt(str({ description: "Cloud environment ID or unique name; defaults to plugin setting" })),
});

const cloudStatusParams = obj({
  taskId: str({ description: "Codex Cloud task ID (4-128 characters matching ^[a-zA-Z0-9_-]{4,128}$)" }),
});

const CLOUD_TASK_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

const result = (value: unknown, isError = false) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  details: value,
  isError,
});
const plain = (text: string) => text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
const succeeded = (receipt: CliReceipt) => receipt.state === "exited" && receipt.exitCode === 0 && !receipt.failure;

export interface CodexPluginOptions {
  directory?: string;
  tracer?: LangfuseTracer;
  traceContext?: () => TraceContext | undefined;
  runner?: CliRunner;
  archiveDirectory?: string;
  cliRetryDelayMs?: number;
  cliMaxAttempts?: number;
}

function readInitialCodexState(storage: PluginStorage): CodexPluginState {
  storage.delete("branch");
  const environment = storage.get<string>("environment");
  return {
    environment: typeof environment === "string" ? environment : "asenvcfg_base",
  };
}

export function codexDefinition(
  options: CodexPluginOptions = {},
): PluginDefinition<CodexPluginState, CodexPluginCommand> {
  return {
    manifest: codexManifest,
    async uninstall() {
      const runner = options.runner ?? createCodexRunner({ directory: options.directory ?? "/home/agent/plugins/codex", tracer: options.tracer, traceContext: options.traceContext });
      const receipt = await runner.run({ operation: "remove_cli", stage: "codex.uninstall", args: [], timeoutMs: 30_000 }).promise;
      if (!succeeded(receipt)) throw new PluginKernelError({
        stage: receipt.failure?.stage ?? receipt.stage, code: receipt.failure?.code ?? receipt.exitCode ?? receipt.state,
        reason: receipt.failure?.reason ?? (receipt.stderr || receipt.state),
      });
    },
    initialState: (storage) => readInitialCodexState(storage),
    create: (context) => new CodexPlugin(context, options),
  };
}

/** One instance owns both tools, official account operations, approval guard, and CLI processes. */
export class CodexPlugin implements PluginRuntime<CodexPluginCommand, CodexPluginState> {
  private readonly runner: CliRunner;
  readonly skillPaths: string[];
  private accountQueue: Promise<unknown> = Promise.resolve();
  private login?: { id: string; handle: CliHandle; done: Promise<void>; cancelled: boolean };
  private closed = false;
  private changingAccount = false;
  private cliUpdate?: AbortController;
  private cliInstallInFlight?: Promise<CodexPluginState>;
  private cliNeedsHelperInstall = false;
  private cliLifecycleEpoch = 0;
  private runningTools = 0;
  private stopFailure?: PluginFailure;

  readonly auth = {
    begin: () => this.account(() => this.beginLogin()),
    cancel: () => this.account(() => this.endLogin()),
    logout: () => this.account(() => this.logout()),
    refresh: () =>
      this.account(async () => {
        const wasActive = this.ctx.lifecycle() === "active";
        await this.ctx.ensureStarted();
        if (wasActive && !this.ctx.getState().cliInstallRequired && !this.login && !this.stopFailure && this.ctx.lifecycle() === "active") {
          await this.readAccount();
        }
      }),
  };

  constructor(
    private readonly ctx: PluginContext<CodexPluginState>,
    private readonly options: CodexPluginOptions = {},
  ) {
    const directory = options.directory ?? "/home/agent/plugins/codex";
    fs.mkdirSync(directory, { recursive: true });
    const skillDirectory = path.join(directory, "skill");
    fs.mkdirSync(skillDirectory, { recursive: true });
    const skillPath = path.join(skillDirectory, "SKILL.md");
    fs.writeFileSync(skillPath, SKILL);
    this.skillPaths = [skillPath];

    if (!this.ctx.getAuth()) {
      this.ctx.setAuth({ state: "signed_out" });
    }

    this.runner =
      options.runner ??
      createCodexRunner({
        directory: path.join(directory, "executions"),
        tracer: options.tracer,
        traceContext: options.traceContext,
        onOutput: (callId, stream, text) =>
          this.ctx.publish({ type: "execution_output", pluginId: "codex", callId, stream, text }),
        onFinished: (receipt) => {
          this.checkCleanup(receipt);
          this.ctx.setLastExecution(receipt);
          this.ctx.publish({ type: "execution_finished", pluginId: "codex", receipt });
        },
      });

    // Register tools, skill paths, and approval guard into the host's Dual-Loop AI Bus.
    this.ctx.ai?.useContribution({
      taskTools: (taskContext) => this.tools(taskContext),
      skillPaths: this.skillPaths,
    });

    this.ctx.ai?.interceptToolCall(({ toolName, approvalMode, arguments: input, scheduleExecutionPolicy }) => {
      if (toolName === "codex_cloud_status") {
        return { decision: "allow" };
      }
      if (toolName === "codex_exec" || toolName === "codex_cloud") {
        if (scheduleExecutionPolicy === "check_only") {
          return {
            decision: "deny",
            stage: "codex.policy",
            code: "ERR_CODEX_CHECK_ONLY_DENIED",
            reason: `${toolName} is denied under check_only schedule policy; use codex_cloud_status instead`,
          };
        }
        if (approvalMode === "ask") {
          return {
            decision: "ask",
            promptPayload: { operation: toolName, ...input },
          };
        }
      }
      return undefined;
    });
  }

  private account<T>(run: () => Promise<T>): Promise<T> {
    const next = this.accountQueue.then(run, run);
    this.accountQueue = next.catch(() => {});
    return next;
  }

  private checkCleanup(receipt: CliReceipt): void {
    if (receipt.state !== "stop_unconfirmed") return;
    this.stopFailure = receipt.failure ?? {
      stage: receipt.stage,
      code: "ERR_CODEX_STOP_UNCONFIRMED",
      reason: "Codex process exit is unconfirmed",
    };
    this.ctx.setLastExecution(receipt);
    if (this.ctx.getAuth()?.state === "authorizing") {
      this.ctx.setAuth({ state: "unavailable" });
    }
    this.ctx.markFailed(this.stopFailure);
  }

  private assertCleanup(): void {
    if (this.stopFailure) {
      throw Object.assign(new Error(this.stopFailure.reason), {
        stage: this.stopFailure.stage,
        code: this.stopFailure.code,
      });
    }
  }

  async configure(values: Record<string, string>): Promise<void> {
    const current = this.ctx.getState();
    const environment = values.environment !== undefined ? values.environment.trim() : current.environment;
    this.ctx.storage.set("environment", environment);
    this.ctx.setState((prev) => ({ ...prev, environment }));
  }

  async handleCommand(command: CodexPluginCommand): Promise<CodexPluginState> {
    if (command.type === "save_cloud_defaults") {
      await this.configure({ environment: command.environment });
      return this.ctx.getState();
    }
    if (command.type === "install_cli" || command.type === "install_cli_update") {
      return this.runCliInstallOrUpdate(command.type);
    }

    return this.account(() => this.executeSettingsCommand(command));
  }

  private startBackgroundCliInstall(): Promise<CodexPluginState> {
    return this.runCliInstallOrUpdate("install_cli").catch(() => this.ctx.getState());
  }

  private runCliInstallOrUpdate(commandType: "install_cli" | "install_cli_update"): Promise<CodexPluginState> {
    const firstInstall = commandType === "install_cli";
    const { cliVersion, latestCliVersion: checkedVersion, cliInstallRequired } = this.ctx.getState();
    if (firstInstall && !cliInstallRequired && !this.cliNeedsHelperInstall) {
      return Promise.resolve(this.ctx.getState());
    }
    if (!firstInstall && (!cliVersion || !checkedVersion || !versionIsNewer(checkedVersion, cliVersion))) {
      return Promise.resolve(this.ctx.getState());
    }
    if (this.cliInstallInFlight) {
      return this.cliInstallInFlight;
    }

    const epoch = this.cliLifecycleEpoch;
    const isStale = () => this.closed || !this.ctx.enabled() || epoch !== this.cliLifecycleEpoch;
    const setCliProgress = (cliProgress?: CliDownloadProgress) => {
      if (isStale()) return;
      this.ctx.setState((prev) => ({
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
      this.cliUpdate = controller;
      const archiveDir = this.options.archiveDirectory ?? "/workspace";
      const destination = path.join(archiveDir, `.looi-codex-${randomUUID()}.tgz`);

      try {
        this.assertCleanup();
        if (isStale()) {
          throw new PluginKernelError({ stage: "codex.update.prepare", code: "ERR_PLUGIN_DISABLED", reason: "Codex plugin is disabled" });
        }
        if (this.runningTools || this.login) {
          throw new PluginKernelError({ stage: "codex.update.prepare", code: "ERR_CODEX_BUSY", reason: "Finish the running Codex task or login before updating" });
        }

        this.ctx.setLastError(undefined);
        setCliProgress({ phase: "downloading", downloadedBytes: 0, attempt: 1, maxAttempts: this.options.cliMaxAttempts ?? 3 });

        if (this.cliNeedsHelperInstall) {
          stage = "codex.helper.download";
          await ensureStagedCloudHelper(archiveDir, controller.signal, {
            maxAttempts: this.options.cliMaxAttempts,
            retryDelayMs: this.options.cliRetryDelayMs,
            onProgress: (p) => setCliProgress(p),
          });
          if (isStale()) {
            throw new PluginKernelError({ stage: "codex.update.prepare", code: "ERR_PLUGIN_DISABLED", reason: "Codex plugin is disabled" });
          }
          const reprobe = await this.runner.run({
            stage: "codex.version",
            operation: "probe_cli",
            args: ["--version"],
            timeoutMs: 60_000,
            signal: controller.signal,
          }).promise;
          this.checkCleanup(reprobe);
          if (!succeeded(reprobe)) this.throwReceipt(reprobe);
          this.cliNeedsHelperInstall = false;
          const reprobeOut = plain(reprobe.stdout).trim();
          if (reprobeOut !== missingCli && reprobeOut !== missingCloudHelper) {
            const existingVersion = reprobeOut.replace(/^codex-cli\s+/, "");
            this.setCliVersion(existingVersion);
            this.ctx.setLastError(undefined);
            this.recordOperation("codex.version");
            await this.account(() => this.readAccount());
            return this.ctx.getState();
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
          maxAttempts: this.options.cliMaxAttempts,
          retryDelayMs: this.options.cliRetryDelayMs,
          onProgress: (p) => setCliProgress(p),
        });
        if (isStale()) {
          throw new PluginKernelError({ stage: "codex.update.prepare", code: "ERR_PLUGIN_DISABLED", reason: "Codex plugin is disabled" });
        }
        stage = "codex.update.install";
        setCliProgress({ phase: "extracting", downloadedBytes: 0, attempt: 1, maxAttempts: 1 });
        execution = await this.runner.run({
          stage,
          operation: "install_cli",
          args: [destination, archive.sha512, version],
          timeoutMs: 10 * 60_000,
          signal: controller.signal,
        }).promise;
        this.checkCleanup(execution);
        if (!succeeded(execution)) this.throwReceipt(execution);
        this.cliNeedsHelperInstall = false;
        this.setCliVersion(version);
        this.ctx.setLastError(undefined);
        if (firstInstall) {
          await this.account(() => this.readAccount());
        }
        return this.ctx.getState();
      } catch (error) {
        const failure = extractPluginFailure(error, stage);
        if (this.cliInstallInFlight === tracked) {
          this.cliInstallInFlight = undefined;
        }
        if (!isStale()) {
          this.ctx.setState((prev) => ({
            ...prev,
            cliStatus: "error",
            cliProgress: undefined,
            cliError: failure,
          }));
          this.ctx.setLastError(failure);
          if (!execution) this.recordOperation(stage, failure);
        }
        throw new PluginKernelError({ ...failure, code: failure.code ?? "ERR_CODEX_SETTINGS" });
      } finally {
        if (this.cliInstallInFlight === tracked) {
          this.cliInstallInFlight = undefined;
        }
        if (this.cliUpdate === controller) this.cliUpdate = undefined;
        try {
          fs.rmSync(destination, { force: true });
        } catch (error) {
          const failure = extractPluginFailure(error, "codex.update.cleanup");
          this.recordOperation(failure.stage, failure);
        }
      }
    })();

    this.cliInstallInFlight = tracked;
    return tracked;
  }

  private async executeSettingsCommand(command: CodexPluginCommand): Promise<CodexPluginState> {
    const stage = command.type === "load_cloud_environments" ? "cloud.directory" : "codex.update.registry";
    try {
      this.assertCleanup();
      if (!this.ctx.enabled() || this.closed) {
        throw new PluginKernelError({ stage, code: "ERR_PLUGIN_DISABLED", reason: "Codex plugin is disabled" });
      }
      if (command.type === "load_cloud_environments") {
        if (this.ctx.getAuth()?.state !== "signed_in") {
          throw new PluginKernelError({ stage, code: "ERR_CODEX_CHATGPT_LOGIN_REQUIRED", reason: "Sign in to Codex to read cloud environments" });
        }
        let credentials = "";
        const receipt = await this.runner.run({
          stage: "cloud.directory.auth",
          operation: "read_credentials",
          args: [],
          timeoutMs: 60_000,
          onOutput: (stream, text) => { if (stream === "stdout") credentials += text; },
        }).promise;
        this.checkCleanup(receipt);
        if (!succeeded(receipt)) this.throwReceipt(receipt);
        const { environments, failures } = await readCloudDirectory(credentials);
        if (environments.length || !failures.length) {
          this.ctx.setState((prev) => ({ ...prev, cloudEnvironments: environments }));
        }
        this.ctx.setLastError(failures.at(-1));
        if (failures.length) {
          for (const failure of failures) this.recordOperation(stage, failure);
        } else {
          this.recordOperation(stage);
        }
        return this.ctx.getState();
      } else if (command.type === "check_cli_update") {
        const version = await latestCliVersion();
        this.ctx.setState((prev) => ({
          ...prev,
          latestCliVersion: version,
          cliUpdateAvailable: versionIsNewer(version, prev.cliVersion ?? ""),
        }));
      } else {
        throw new Error(`Unsupported Codex command: ${String((command as { type?: unknown }).type)}`);
      }

      this.ctx.setLastError(undefined);
      this.recordOperation(stage);
      return this.ctx.getState();
    } catch (error) {
      const failure = extractPluginFailure(error, stage);
      this.ctx.setLastError(failure);
      this.recordOperation(stage, failure);
      throw new PluginKernelError({ ...failure, code: failure.code ?? "ERR_CODEX_SETTINGS" });
    }
  }

  private throwReceipt(receipt: CliReceipt): never {
    const failure = receipt.failure ?? { stage: receipt.stage, reason: receipt.stderr || receipt.stdout };
    throw new PluginKernelError({ ...failure, code: failure.code ?? receipt.exitCode ?? "ERR_CODEX_PROCESS" });
  }

  private setCliVersion(cliVersion: string): void {
    this.ctx.setState((prev) => ({
      ...prev,
      cliVersion,
      cliInstallRequired: false,
      cliStatus: "ready",
      cliProgress: undefined,
      cliError: undefined,
      cliUpdateAvailable: Boolean(prev.latestCliVersion && versionIsNewer(prev.latestCliVersion, cliVersion)),
    }));
  }

  private recordOperation(stage: string, failure?: PluginFailure): void {
    const receipt: CliReceipt = {
      id: randomUUID(),
      stage: failure?.stage ?? stage,
      args: [],
      state: failure ? "execution_failed" : "exited",
      exitCode: null,
      stdout: "",
      stderr: "",
      failure,
    };
    this.ctx.setLastExecution(receipt);
    this.ctx.publish({ type: "execution_finished", pluginId: "codex", receipt });
  }

  async start(): Promise<void> {
    this.assertCleanup();
    if (this.closed) throw new Error("Codex plugin is closed");
    if (!this.ctx.enabled()) return;

    this.cliLifecycleEpoch += 1;
    this.ctx.setLastError(undefined);
    const receipt = await this.runner.run({ stage: "codex.version", operation: "probe_cli", args: ["--version"], timeoutMs: 60_000 }).promise;
    this.checkCleanup(receipt);
    if (!succeeded(receipt)) {
      const failure = receipt.failure ?? { stage: "codex.version", reason: receipt.stderr || receipt.stdout };
      this.ctx.markFailed(failure);
      return;
    }

    const probeOut = plain(receipt.stdout).trim();
    if (probeOut === missingCloudHelper || probeOut === missingCli) {
      this.cliNeedsHelperInstall = probeOut === missingCloudHelper;
      this.ctx.setState((prev) => ({
        ...prev,
        cliInstallRequired: true,
        cliStatus: "installing",
        cliProgress: undefined,
        cliError: undefined,
        cliVersion: undefined,
        cliUpdateAvailable: false,
      }));
      this.ctx.setAuth({ state: "signed_out" });
      void this.startBackgroundCliInstall();
      return;
    }
    this.cliNeedsHelperInstall = false;
    const cliVersion = probeOut.replace(/^codex-cli\s+/, "");
    this.setCliVersion(cliVersion);
    if (this.closed || !this.ctx.enabled()) return;
    await this.readAccount();
  }

  private async readAccount(): Promise<void> {
    if (this.closed || this.stopFailure) return;
    const receipt = await this.runner.run({ stage: "codex.account", args: ["login", "status"], timeoutMs: 60_000 }).promise;
    this.checkCleanup(receipt);
    if (this.closed) return;
    if (succeeded(receipt)) {
      this.ctx.setAuth({ state: "signed_in", accountLabel: plain(receipt.stderr || receipt.stdout).trim() });
      this.ctx.setLastError(undefined);
    } else if (receipt.state === "exited" && receipt.exitCode === 1 && /Not logged in/i.test(receipt.stderr + receipt.stdout)) {
      this.ctx.setAuth({ state: "signed_out" });
      this.ctx.setState((prev) => ({ ...prev, cloudEnvironments: undefined }));
      this.ctx.setLastError(undefined);
    } else {
      this.ctx.setAuth({ state: "unavailable" });
      this.ctx.setLastError(receipt.failure ?? { stage: "codex.account", reason: receipt.stderr || receipt.stdout });
    }
  }

  private async beginLogin(): Promise<{ sessionId: string }> {
    if (!this.ctx.enabled() || this.closed) throw new Error("Codex plugin is disabled");
    if (this.login) return { sessionId: this.login.id };
    await this.ctx.ensureStarted();
    if (!this.ctx.enabled() || this.closed) throw new Error("Codex plugin is disabled");
    if (this.ctx.lifecycle() !== "active") {
      throw new Error(this.ctx.getLastError()?.reason ?? "Codex could not start");
    }

    if (this.ctx.getState().cliInstallRequired) throw new PluginKernelError({
      stage: "codex.install", code: "ERR_CODEX_NOT_INSTALLED", reason: "Install Codex on the Plugins page",
    });
    const id = randomUUID();
    this.ctx.setAuth({ state: "authorizing", sessionId: id });
    this.ctx.setState((prev) => ({ ...prev, cloudEnvironments: undefined }));
    this.ctx.setLastError(undefined);

    let output = "";
    let publishedUrl = "";
    const handle = this.runner.run({
      stage: "codex.login",
      args: ["login"],
      timeoutMs: 16 * 60_000,
      onOutput: (_stream, text) => {
        if (this.login?.id !== id || this.login.cancelled || this.closed || !this.ctx.enabled()) return;
        output = (output + text).slice(-32_768);
        const url = plain(output).match(/https:\/\/(?:auth\.openai\.com|chatgpt\.com)\/[^\s\u001b]+(?=\s)/)?.[0];
        if (url && url !== publishedUrl && !this.closed) {
          publishedUrl = url;
          this.ctx.setAuth({ state: "authorizing", sessionId: id, url });
          this.ctx.publish({ type: "auth_challenge", pluginId: "codex", sessionId: id, url });
        }
      },
    });

    const session = { id, handle, done: Promise.resolve(), cancelled: false };
    this.login = session;
    session.done = handle.promise.then(async (receipt) => {
      this.checkCleanup(receipt);
      if (this.closed || this.login !== session) return;
      await this.readAccount();
      if (this.login !== session || this.closed) return;
      this.ctx.setLastExecution(receipt);
      if (!succeeded(receipt) && receipt.state !== "cancelled") {
        this.ctx.setLastError(receipt.failure ?? { stage: "codex.login", reason: receipt.stderr || receipt.stdout });
      }
      this.login = undefined;
    });

    return { sessionId: id };
  }

  private async endLogin(): Promise<void> {
    const session = this.login;
    if (session) {
      session.cancelled = true;
      session.handle.cancel();
      await session.done;
    }
    this.assertCleanup();
  }

  private async logout(): Promise<void> {
    this.changingAccount = true;
    this.ctx.setState((prev) => ({ ...prev, cloudEnvironments: undefined }));
    try {
      await this.endLogin();
      await this.runner.stop();
      this.assertCleanup();
      const receipt = await this.runner.run({ stage: "codex.logout", args: ["logout"], timeoutMs: 60_000 }).promise;
      await this.readAccount();
      if (!succeeded(receipt)) {
        this.ctx.setLastError(receipt.failure ?? { stage: "codex.logout", reason: receipt.stderr || receipt.stdout });
      }
    } finally {
      this.changingAccount = false;
    }
  }

  async stop(reason: "disabled" | "dependency_lost" | "app_shutdown"): Promise<void> {
    if (reason === "app_shutdown") this.closed = true;
    this.cliLifecycleEpoch += 1;
    this.cliUpdate?.abort();
    await this.cliInstallInFlight?.catch(() => {});
    try {
      await this.account(async () => {
        try {
          await this.endLogin();
        } finally {
          await this.runner.stop();
        }
      });
      this.assertCleanup();
    } catch (error) {
      const failure = this.stopFailure ?? {
        stage: "codex.stop",
        code: (error as { code?: string }).code,
        reason: String(error),
      };
      this.ctx.markFailed(failure);
      throw error;
    }
  }

  private unavailable(stage: string, reason: string, code: string | number): CliReceipt {
    return {
      id: randomUUID(),
      stage,
      args: [],
      state: "not_started",
      exitCode: null,
      stdout: "",
      stderr: "",
      failure: { stage, code, reason },
    };
  }

  private async invoke(
    context: PluginTaskContext,
    stage: string,
    args: string[],
    signal?: AbortSignal,
    onOutput?: (stream: "stdout" | "stderr", text: string) => void,
    cwd?: string,
  ): Promise<CliReceipt> {
    if (!this.ctx.enabled() || this.closed) {
      return this.unavailable(stage, "Codex plugin is disabled", "plugin_disabled");
    }
    try {
      await this.ctx.ensureStarted();
    } catch (error) {
      return this.unavailable(
        this.stopFailure?.stage ?? stage,
        this.stopFailure?.reason ?? String(error),
        this.stopFailure?.code ?? (error as { code?: string }).code ?? "cli_unavailable",
      );
    }
    if (!this.ctx.enabled() || this.closed) {
      return this.unavailable(stage, "Codex plugin is disabled", "plugin_disabled");
    }
    if (this.changingAccount) {
      return this.unavailable("codex.account", "Codex is signing out", "account_changing");
    }
    const lastError = this.ctx.getLastError();
    if (this.ctx.lifecycle() !== "active") {
      return this.unavailable(stage, lastError?.reason ?? "Codex could not start", String(lastError?.code ?? "cli_unavailable"));
    }
    if (this.ctx.getState().cliInstallRequired) {
      return this.unavailable("codex.install", "Install Codex on the Plugins page", "ERR_CODEX_NOT_INSTALLED");
    }
    const auth = this.ctx.getAuth();
    if (auth?.state === "unavailable" && lastError) {
      return this.unavailable(lastError.stage, lastError.reason, lastError.code ?? "account_unavailable");
    }
    if (auth?.state !== "signed_in") {
      return this.unavailable("codex.auth", "Sign in to Codex on the Plugins page", "authorization_required");
    }
    if (this.cliUpdate) {
      return this.unavailable("codex.update.install", "Codex CLI is updating", "cli_updating");
    }
    this.runningTools += 1;
    try {
      const receipt = await this.runner.run({ stage, args, signal, cwd: cwd ?? context.workspaceRoot, timeoutMs: context.commandTimeoutMs, onOutput }).promise;
      this.checkCleanup(receipt);
      return receipt;
    } finally {
      this.runningTools -= 1;
    }
  }

  tools(context: PluginTaskContext): AgentTool<any>[] {
    const state = this.ctx.getState();
    const defaults = `Default Cloud environment: ${state.environment || "unset"}.`;

    const cloudStatusTool: AgentTool<typeof cloudStatusParams> = {
      name: "codex_cloud_status",
      label: "Codex Cloud Status",
      description:
        "Read-only status lookup for an existing Codex Cloud task ID via the Cloud thread history service. Does not modify files or start a local agent.",
      parameters: cloudStatusParams,
      executionMode: "sequential",
      execute: async (_id, params, signal) => {
        const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";
        if (!CLOUD_TASK_ID_RE.test(taskId)) {
          return result(
            {
              taskId: params.taskId,
              outcome: "failed",
              failure: {
                stage: "codex.cloud_status.validate",
                code: "ERR_INVALID_ARGUMENT",
                reason: "taskId must match ^[a-zA-Z0-9_-]{4,128}$",
              },
            },
            true,
          );
        }
        const receipt = await this.invoke(
          context,
          "cloud.status",
          ["status", taskId],
          signal,
        );
        if (succeeded(receipt)) {
          let output = receipt.stdout;
          if (receipt.outputFiles) {
            try {
              output = fs.readFileSync(receipt.outputFiles.stdout, "utf8");
            } catch (error) {
              const failure = extractPluginFailure(error, "cloud.history.output");
              this.recordOperation(failure.stage, failure);
              return result({ taskId, outcome: "failed", execution: receipt, failure }, true);
            }
          }
          return result(
            {
              taskId,
              outcome: "ok",
              statusText: plain(output).trim(),
              execution: receipt,
            },
            false,
          );
        }
        const baseFailure = receipt.failure ?? {
          stage: receipt.stage, code: receipt.exitCode ?? "ERR_CODEX_CLOUD_STATUS",
          reason: receipt.stderr.trim() || `Cloud status ended with ${receipt.state}`,
        };
        const outcome =
          receipt.state === "cancelled" ||
          receipt.state === "timed_out" ||
          receipt.state === "stop_unconfirmed"
            ? receipt.state
            : "failed";
        return result(
          {
            taskId,
            outcome,
            execution: receipt,
            failure: baseFailure,
          },
          true,
        );
      },
    };

    if (context.scheduleExecutionPolicy === "check_only") {
      return [cloudStatusTool];
    }

    return [
      {
        name: "codex_exec",
        label: "Codex EXEC",
        description: `Delegate a natural-language task to the App's Codex agent, including environment setup, complex work and follow-up. Return answer and Codex session ID. ${defaults}`,
        parameters: execParams,
        executionMode: "sequential",
        execute: async (_id, params, signal, onUpdate) => {
          let sessionId = params.sessionId;
          let answer = "";
          let buffer = "";
          let turnFailed: PluginFailure | undefined;
          let completed = false;
          const args = [
            "exec",
            "--json",
            "--skip-git-repo-check",
            "--sandbox",
            context.approvalMode === "yolo" ? "danger-full-access" : "workspace-write",
            "-c",
            'approval_policy="never"',
            "-c",
            "sandbox_workspace_write.network_access=true",
          ];
          if (params.sessionId) args.push("resume", params.sessionId);
          args.push("--", params.prompt);
          const receipt = await this.invoke(
            context,
            "codex.exec",
            args,
            signal,
            (stream, text) => {
              if (stream !== "stdout") return;
              buffer += text;
              let newline: number;
              while ((newline = buffer.indexOf("\n")) >= 0) {
                const line = buffer.slice(0, newline);
                buffer = buffer.slice(newline + 1);
                let event: any;
                try {
                  event = JSON.parse(line);
                } catch {
                  continue;
                }
                if (event.type === "thread.started") sessionId = event.thread_id;
                if (event.type === "item.completed" && event.item?.type === "agent_message") {
                  answer = event.item.text;
                  onUpdate?.(result({ sessionId, answer, state: "working" }));
                }
                if (event.type === "turn.failed") {
                  turnFailed = {
                    stage: "codex.exec.turn",
                    code: event.error?.code,
                    reason: event.error?.message ?? JSON.stringify(event.error),
                  };
                }
                if (event.type === "turn.completed") completed = true;
              }
            },
            params.cwd,
          );
          const outcome =
            receipt.state === "cancelled" || receipt.state === "timed_out" || receipt.state === "stop_unconfirmed"
              ? receipt.state
              : succeeded(receipt) && completed && !turnFailed
                ? "completed"
                : "failed";
          const failure =
            turnFailed ??
            receipt.failure ??
            (outcome === "failed"
              ? { stage: "codex.exec", reason: "Codex did not emit a completed turn", code: receipt.exitCode ?? undefined }
              : undefined);
          return result({ sessionId, outcome, answer, execution: receipt, failure }, outcome !== "completed");
        },
      },
      {
        name: "codex_cloud",
        label: "Codex Cloud",
        description: `Start a coding task directly in Codex Cloud. Returns accepted Cloud thread ID; remote execution continues after return. Use codex_cloud_status to inspect that task later. ${defaults}`,
        parameters: cloudParams,
        executionMode: "sequential",
        execute: async (_id, params, signal) => {
          const latestState = this.ctx.getState();
          const environment = params.environment ?? latestState.environment;

          if (!environment?.trim()) {
            return result(
              {
                outcome: "not_submitted",
                execution: this.unavailable("cloud.configuration", "Choose a Codex Cloud environment", "configuration_required"),
              },
              true,
            );
          }
          let configId = environment.trim();
          if (!/(?:^|~)asenvcfg_[^\s]+$/.test(configId)) {
            try {
              await this.ctx.ensureStarted();
              const catalog = await this.handleCommand({ type: "load_cloud_environments" });
              const matches = catalog.cloudEnvironments?.filter(entry => entry.name === configId) ?? [];
              const catalogError = this.ctx.getLastError();
              if (catalogError) throw new PluginKernelError({ ...catalogError, code: catalogError.code ?? "ERR_CLOUD_DIRECTORY" });
              if (matches.length !== 1) throw new PluginKernelError({
                stage: "cloud.configuration", code: "ERR_CLOUD_ENVIRONMENT",
                reason: matches.length ? `Multiple environments named ${configId}; select an ID` : `Cloud environment not found: ${configId}`,
              });
              configId = matches[0]!.id;
            } catch (error) {
              const failure = extractPluginFailure(error, "cloud.configuration");
              this.recordOperation(failure.stage, failure);
              return result({ outcome: "not_submitted", failure }, true);
            }
          }
          const messageId = randomUUID();
          const execution = await this.invoke(context, "cloud.submit", ["submit", configId, messageId, params.prompt], signal);
          if (succeeded(execution)) {
            try {
              const task = JSON.parse(execution.stdout.trim().split("\n").at(-1)!);
              if (task.messageId === messageId && typeof task.id === "string" && CLOUD_TASK_ID_RE.test(task.id)) {
                return result({ outcome: "accepted", task, execution });
              }
            } catch { /* Missing admission receipt leaves the message unconfirmed. */ }
            execution.failure = { stage: "cloud.admission", code: "ERR_CLOUD_RECEIPT", reason: "Missing Cloud admission receipt" };
            this.ctx.setLastExecution(execution);
            this.ctx.publish({ type: "execution_finished", pluginId: "codex", receipt: execution });
          }
          const stage = execution.failure?.stage ?? execution.stage;
          const beforeAdmission = ["cloud.prewarm", "cloud.auth", "cloud.auth.refresh", "cloud.connect", "cloud.configuration"].includes(stage);
          const outcome = beforeAdmission || execution.state === "not_started" || execution.state === "start_failed"
            ? "not_submitted" : "submission_unconfirmed";
          const prepared = execution.stdout.match(/^\{"preparedThreadId":"([a-zA-Z0-9_-]+)"\}$/m)?.[1];
          return result({ outcome, messageId, ...(prepared ? { task: { id: prepared } } : {}), execution, failure: execution.failure }, true);
        },
      },
      cloudStatusTool,
    ];
  }
}

export default codexDefinition;
