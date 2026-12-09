import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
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
import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import { CodexAuthManager } from "./auth.js";
import {
  missingCli,
  missingCloudHelper,
  supportsNativeCloudExec,
  versionIsNewer,
} from "./cli-update.js";
import { CODEX_SKILL, plainTerminalText, receiptSucceeded } from "./cloud-exec.js";
import { CodexCommandRunner } from "./commands.js";
import { createCodexRunner, type CliRunner } from "./process.js";
import { createCodexTools } from "./tools.js";
import type { LangfuseTracer, TraceContext } from "@super-looi/runtime/telemetry";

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
      const runner =
        options.runner ??
        createCodexRunner({
          directory: options.directory ?? "/home/agent/plugins/codex",
          tracer: options.tracer,
          traceContext: options.traceContext,
        });
      const receipt = await runner.run({
        operation: "remove_cli",
        stage: "codex.uninstall",
        args: [],
        timeoutMs: 30_000,
      }).promise;
      if (!receiptSucceeded(receipt)) {
        throw new PluginKernelError({
          stage: receipt.failure?.stage ?? receipt.stage,
          code: receipt.failure?.code ?? receipt.exitCode ?? receipt.state,
          reason: receipt.failure?.reason ?? (receipt.stderr || receipt.state),
        });
      }
    },
    initialState: (storage) => readInitialCodexState(storage),
    create: (context) => new CodexPlugin(context, options),
  };
}

/** One instance owns tools, official account operations, approval guard, and CLI processes. */
export class CodexPlugin implements PluginRuntime<CodexPluginCommand, CodexPluginState> {
  private readonly runner: CliRunner;
  private readonly commands: CodexCommandRunner;
  private readonly authManager: CodexAuthManager;
  readonly skillPaths: string[];
  private closed = false;
  private changingAccount = false;
  private cliUpdate?: AbortController;
  private cliNeedsHelperInstall = false;
  private cliLifecycleEpoch = 0;
  private runningTools = 0;
  private stopFailure?: PluginFailure;

  readonly auth = {
    begin: () => this.authManager.enqueue(() => this.authManager.beginLogin()),
    cancel: () => this.authManager.enqueue(() => this.authManager.endLogin()),
    logout: () => this.authManager.enqueue(() => this.authManager.logout()),
    refresh: () =>
      this.authManager.enqueue(async () => {
        const wasActive = this.ctx.lifecycle() === "active";
        await this.ctx.ensureStarted();
        if (
          wasActive &&
          !this.ctx.getState().cliInstallRequired &&
          !this.authManager.isAuthorizing() &&
          !this.stopFailure &&
          this.ctx.lifecycle() === "active"
        ) {
          await this.authManager.readAccount();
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
    fs.writeFileSync(skillPath, CODEX_SKILL);
    this.skillPaths = [skillPath];

    if (!this.ctx.getAuth()) {
      this.ctx.setAuth({ state: "signed_out" });
    }

    this.runner =
      options.runner ??
      createCodexRunner({
        directory: path.join(directory, "executions"),
        telemetry: this.ctx.telemetry,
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

    this.authManager = new CodexAuthManager({
      ctx: this.ctx,
      runner: this.runner,
      isClosed: () => this.closed,
      hasStopFailure: () => Boolean(this.stopFailure),
      assertCleanup: () => this.assertCleanup(),
      checkCleanup: (receipt) => this.checkCleanup(receipt),
      setChangingAccount: (value) => { this.changingAccount = value; },
    });

    this.commands = new CodexCommandRunner({
      ctx: this.ctx,
      runner: this.runner,
      archiveDirectory: options.archiveDirectory ?? "/workspace",
      cliRetryDelayMs: options.cliRetryDelayMs,
      cliMaxAttempts: options.cliMaxAttempts,
      isStale: (epoch) => this.closed || !this.ctx.enabled() || epoch !== this.cliLifecycleEpoch,
      currentEpoch: () => this.cliLifecycleEpoch,
      isBusy: () => Boolean(this.runningTools || this.authManager.isAuthorizing()),
      isClosed: () => this.closed,
      needsHelperInstall: () => this.cliNeedsHelperInstall,
      setNeedsHelperInstall: (value) => { this.cliNeedsHelperInstall = value; },
      setCliUpdateController: (controller) => {
        this.cliUpdate = controller;
      },
      assertCleanup: () => this.assertCleanup(),
      checkCleanup: (receipt) => this.checkCleanup(receipt),
      setCliVersion: (version) => this.setCliVersion(version),
      readAccount: () => this.authManager.readAccount(),
      account: (run) => this.authManager.enqueue(run),
      recordOperation: (stage, failure) => this.recordOperation(stage, failure),
    });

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
      return this.commands.runInstallOrUpdate(command.type);
    }
    return this.authManager.enqueue(() => this.commands.executeSettingsCommand(command));
  }

  private setCliVersion(cliVersion: string): void {
    this.ctx.setState((prev) => ({
      ...prev,
      cliVersion,
      cliInstallRequired: false,
      cliStatus: "ready",
      cliProgress: undefined,
      cliError: undefined,
      cloudResumeSupported: supportsNativeCloudExec(cliVersion),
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
    this.recordExecution(receipt);
  }

  private recordExecution(receipt: CliReceipt): void {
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
    if (!receiptSucceeded(receipt)) {
      const failure = receipt.failure ?? { stage: "codex.version", reason: receipt.stderr || receipt.stdout };
      this.ctx.markFailed(failure);
      return;
    }

    const probeOut = plainTerminalText(receipt.stdout).trim();
    if (probeOut === missingCloudHelper || probeOut === missingCli) {
      this.cliNeedsHelperInstall = probeOut === missingCloudHelper;
      this.ctx.setState((prev) => ({
        ...prev,
        cliInstallRequired: true,
        cliStatus: "installing",
        cliProgress: undefined,
        cliError: undefined,
        cliVersion: undefined,
        cloudResumeSupported: false,
        cliUpdateAvailable: false,
      }));
      this.ctx.setAuth({ state: "signed_out" });
      void this.commands.runInstallOrUpdate("install_cli").catch(() => this.ctx.getState());
      return;
    }
    this.cliNeedsHelperInstall = false;
    const cliVersion = probeOut.replace(/^codex-cli\s+/, "");
    this.setCliVersion(cliVersion);
    if (this.closed || !this.ctx.enabled()) return;
    await this.authManager.readAccount();
  }

  async stop(reason: "disabled" | "dependency_lost" | "app_shutdown"): Promise<void> {
    if (reason === "app_shutdown") this.closed = true;
    this.cliLifecycleEpoch += 1;
    this.cliUpdate?.abort();
    await this.commands.waitForInFlightInstall();
    try {
      await this.authManager.enqueue(async () => {
        try {
          await this.authManager.endLogin();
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

  private async resolveEnvironmentId(requestedNameOrId: string): Promise<string> {
    const configId = requestedNameOrId.trim();
    if (/(?:^|~)asenvcfg_[^\s]+$/.test(configId)) {
      return configId;
    }
    await this.ctx.ensureStarted();
    const catalog = await this.handleCommand({ type: "load_cloud_environments" });
    const matches = catalog.cloudEnvironments?.filter((entry) => entry.name === configId) ?? [];
    const catalogError = this.ctx.getLastError();
    if (catalogError) {
      throw new PluginKernelError({ ...catalogError, code: catalogError.code ?? "ERR_CLOUD_DIRECTORY" });
    }
    if (matches.length !== 1) {
      throw new PluginKernelError({
        stage: "cloud.configuration",
        code: "ERR_CLOUD_ENVIRONMENT",
        reason: matches.length ? `Multiple environments named ${configId}; select an ID` : `Cloud environment not found: ${configId}`,
      });
    }
    return matches[0]!.id;
  }

  private async invoke(
    context: PluginTaskContext,
    stage: string,
    args: string[],
    signal?: AbortSignal,
    onOutput?: (stream: "stdout" | "stderr", text: string) => void,
    cwd?: string,
    toolCallId?: string,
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
      const traceContext =
        (toolCallId ? context.getToolTraceContext?.(toolCallId) : undefined) ??
        context.traceContext;
      const commandLabel = `codex ${args[0] ?? stage}`;
      const streamCallId = toolCallId ?? stage;
      const receipt = await this.runner.run({
        stage,
        args,
        signal,
        cwd: cwd ?? context.workspaceRoot,
        timeoutMs: context.commandTimeoutMs,
        traceContext,
        onOutput: (stream, text) => {
          onOutput?.(stream, text);
          context.onShellOutput?.({
            callId: streamCallId,
            command: commandLabel,
            stream,
            chunk: text,
          });
        },
      }).promise;
      this.checkCleanup(receipt);
      return receipt;
    } finally {
      this.runningTools -= 1;
    }
  }

  tools(context: PluginTaskContext): AgentTool<any>[] {
    return createCodexTools(
      {
        getState: () => this.ctx.getState(),
        getLastError: () => this.ctx.getLastError(),
        unavailable: (stage, reason, code) => this.unavailable(stage, reason, code),
        resolveEnvironmentId: (requested) => this.resolveEnvironmentId(requested),
        recordOperation: (stage, failure) => this.recordOperation(stage, failure),
        recordExecution: (receipt) => this.recordExecution(receipt),
        invoke: (ctx, stage, args, signal, onOutput, cwd, callId) =>
          this.invoke(ctx, stage, args, signal, onOutput, cwd, callId),
      },
      context,
    );
  }
}

export default codexDefinition;
