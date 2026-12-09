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
import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { LangfuseTracer, TraceContext } from "@super-looi/runtime/telemetry";
import type { AgyAuthMode, AgyEffortLevel, AgyPluginCommand, AgyPluginState } from "../contracts.js";
import { AGY_PLUGIN_ID, agyManifest } from "../manifest.js";
import { AGY_SECRET_KEYS, AGY_STORAGE_KEYS, AgyAuthManager } from "./auth.js";
import { extractInstalledAgyVersion, missingCli, versionIsNewer } from "./cli-update.js";
import { AgyCommandRunner } from "./commands.js";
import { createAgyRunner, type AgyCliRunner } from "./process.js";
import { AGY_SKILL, DEFAULT_GEMINI_BASE_URL, normalizeGeminiBaseUrl, plainTerminalText, receiptSucceeded } from "./stream-exec.js";
import { createAgyTools } from "./tools.js";

const VALID_EFFORTS = new Set<AgyEffortLevel>(["low", "medium", "high", "xhigh", "max"]);

export interface AgyPluginOptions {
  directory?: string;
  tracer?: LangfuseTracer;
  traceContext?: () => TraceContext | undefined;
  runner?: AgyCliRunner;
  fetcher?: typeof fetch;
  archiveDirectory?: string;
  cliRetryDelayMs?: number;
  cliMaxAttempts?: number;
}

function readInitialAgyState(storage: PluginStorage): AgyPluginState {
  const storedMode = storage.get<string>(AGY_STORAGE_KEYS.authMode);
  const authMode: AgyAuthMode = storedMode === "gemini_api_key" ? "gemini_api_key" : "google_oauth";
  const geminiBaseUrl = normalizeGeminiBaseUrl(storage.get<string>(AGY_STORAGE_KEYS.geminiBaseUrl) ?? DEFAULT_GEMINI_BASE_URL);
  const defaultModel = typeof storage.get<string>(AGY_STORAGE_KEYS.defaultModel) === "string"
    ? storage.get<string>(AGY_STORAGE_KEYS.defaultModel)! : "";
  const storedEffort = storage.get<string>(AGY_STORAGE_KEYS.defaultEffort) as AgyEffortLevel | undefined;
  const defaultEffort: AgyEffortLevel = storedEffort && VALID_EFFORTS.has(storedEffort) ? storedEffort : "medium";
  const defaultProject = typeof storage.get<string>(AGY_STORAGE_KEYS.defaultProject) === "string"
    ? storage.get<string>(AGY_STORAGE_KEYS.defaultProject)! : "";
  return { authMode, hasApiKey: false, geminiBaseUrl, remoteAgentSupported: false, defaultModel, defaultEffort, defaultProject };
}

export function agyDefinition(
  options: AgyPluginOptions = {},
): PluginDefinition<AgyPluginState, AgyPluginCommand> {
  return {
    manifest: agyManifest,
    async uninstall() {
      const runner =
        options.runner ??
        createAgyRunner({
          directory: options.directory ?? "/home/agent/plugins/agy",
          tracer: options.tracer,
          traceContext: options.traceContext,
        });
      const receipt = await runner.run({
        operation: "remove_cli",
        stage: "agy.uninstall",
        args: [],
        timeoutMs: 30_000,
      }).promise;
      if (!receiptSucceeded(receipt)) {
        throw new PluginKernelError({
          stage: receipt.failure?.stage ?? receipt.stage,
          code: receipt.failure?.code ?? receipt.exitCode ?? receipt.state,
          pluginId: AGY_PLUGIN_ID,
          reason: receipt.failure?.reason ?? (receipt.stderr || receipt.state),
        });
      }
    },
    initialState: (storage) => readInitialAgyState(storage),
    create: (context) => new AgyPlugin(context, options),
  };
}

/** One instance owns `agy` lifecycle, dual authentication modes, tools, and approval rules. */
export class AgyPlugin implements PluginRuntime<AgyPluginCommand, AgyPluginState> {
  private readonly runner: AgyCliRunner;
  private readonly authManager: AgyAuthManager;
  private readonly commands: AgyCommandRunner;
  readonly skillPaths: string[];
  private closed = false;
  private changingAccount = false;
  private cliUpdate?: AbortController;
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
    private readonly ctx: PluginContext<AgyPluginState>,
    options: AgyPluginOptions = {},
  ) {
    const directory = options.directory ?? "/home/agent/plugins/agy";
    fs.mkdirSync(directory, { recursive: true });
    const skillDirectory = path.join(directory, "skill");
    fs.mkdirSync(skillDirectory, { recursive: true });
    const skillPath = path.join(skillDirectory, "SKILL.md");
    fs.writeFileSync(skillPath, AGY_SKILL);
    this.skillPaths = [skillPath];

    const hasApiKey = Boolean(this.ctx.secrets?.get(AGY_SECRET_KEYS.geminiApiKey)?.trim());
    if (hasApiKey) {
      this.ctx.setState((prev) => ({ ...prev, hasApiKey: true }));
    }

    if (!this.ctx.getAuth()) {
      const initial = this.ctx.getState();
      this.ctx.setAuth(
        initial.authMode === "gemini_api_key" && hasApiKey
          ? { state: "signed_in", accountLabel: "Gemini API Key" }
          : { state: "signed_out" },
      );
    }

    this.runner =
      options.runner ??
      createAgyRunner({
        directory: path.join(directory, "executions"),
        telemetry: this.ctx.telemetry,
        tracer: options.tracer,
        traceContext: options.traceContext,
        onOutput: (callId, stream, text) =>
          this.ctx.publish({ type: "execution_output", pluginId: AGY_PLUGIN_ID, callId, stream, text }),
        onFinished: (receipt) => {
          this.checkCleanup(receipt);
          this.ctx.setLastExecution(receipt);
          this.ctx.publish({ type: "execution_finished", pluginId: AGY_PLUGIN_ID, receipt });
        },
      });

    this.authManager = new AgyAuthManager({
      ctx: this.ctx,
      runner: this.runner,
      fetcher: options.fetcher,
      isClosed: () => this.closed,
      hasStopFailure: () => Boolean(this.stopFailure),
      assertCleanup: () => this.assertCleanup(),
      checkCleanup: (receipt) => this.checkCleanup(receipt),
      setChangingAccount: (value) => {
        this.changingAccount = value;
      },
    });

    this.commands = new AgyCommandRunner({
      ctx: this.ctx,
      runner: this.runner,
      authManager: this.authManager,
      archiveDirectory: options.archiveDirectory ?? "/workspace",
      fetcher: options.fetcher,
      cliRetryDelayMs: options.cliRetryDelayMs,
      cliMaxAttempts: options.cliMaxAttempts,
      isStale: (epoch) => this.closed || !this.ctx.enabled() || epoch !== this.cliLifecycleEpoch,
      currentEpoch: () => this.cliLifecycleEpoch,
      isBusy: () => Boolean(this.runningTools || this.authManager.isAuthorizing()),
      isClosed: () => this.closed,
      setCliUpdateController: (controller) => {
        this.cliUpdate = controller;
      },
      assertCleanup: () => this.assertCleanup(),
      checkCleanup: (receipt) => this.checkCleanup(receipt),
      setCliVersion: (version) => this.setCliVersion(version),
      recordOperation: (stage, failure) => this.recordOperation(stage, failure),
    });

    this.ctx.ai?.useContribution({
      taskTools: (taskContext) => this.tools(taskContext),
      skillPaths: this.skillPaths,
    });

    this.ctx.ai?.interceptToolCall(({ toolName, approvalMode, arguments: input, scheduleExecutionPolicy }) => {
      if (toolName === "agy_usage") {
        return { decision: "allow" };
      }
      if (toolName === "agy_exec" || toolName === "agy_remote") {
        if (scheduleExecutionPolicy === "check_only") {
          return {
            decision: "deny",
            stage: "agy.policy",
            code: "ERR_AGY_CHECK_ONLY_DENIED",
            reason: `${toolName} is denied under check_only schedule policy; use agy_usage instead`,
          };
        }
        if (approvalMode === "ask") return { decision: "ask", promptPayload: { operation: toolName, ...input } };
      }
      return undefined;
    });
  }

  private checkCleanup(receipt: CliReceipt): void {
    if (receipt.state !== "stop_unconfirmed") return;
    this.stopFailure = receipt.failure ?? {
      stage: receipt.stage,
      code: "ERR_AGY_STOP_UNCONFIRMED",
      reason: "Antigravity CLI process exit is unconfirmed",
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
    const prev = this.ctx.getState();
    const defaultModel = values.defaultModel !== undefined ? values.defaultModel.trim() : prev.defaultModel;
    const rawEffort = values.defaultEffort?.trim().toLowerCase() as AgyEffortLevel | undefined;
    const defaultEffort = rawEffort && VALID_EFFORTS.has(rawEffort) ? rawEffort : prev.defaultEffort;
    const defaultProject = values.defaultProject !== undefined ? values.defaultProject.trim() : prev.defaultProject;
    const geminiBaseUrl =
      values.geminiBaseUrl !== undefined ? normalizeGeminiBaseUrl(values.geminiBaseUrl) : prev.geminiBaseUrl;
    if (!/^https?:\/\//i.test(geminiBaseUrl)) {
      throw new PluginKernelError({
        stage: "agy.configure",
        code: "ERR_AGY_BASE_URL",
        pluginId: AGY_PLUGIN_ID,
        reason: "Gemini API Base URL must start with http:// or https://",
      });
    }

    this.ctx.storage.set(AGY_STORAGE_KEYS.defaultModel, defaultModel);
    this.ctx.storage.set(AGY_STORAGE_KEYS.defaultEffort, defaultEffort);
    this.ctx.storage.set(AGY_STORAGE_KEYS.defaultProject, defaultProject);
    this.ctx.storage.set(AGY_STORAGE_KEYS.geminiBaseUrl, geminiBaseUrl);
    this.ctx.setState((state) => ({
      ...state,
      defaultModel,
      defaultEffort,
      defaultProject,
      geminiBaseUrl,
    }));
  }

  async handleCommand(command: AgyPluginCommand): Promise<AgyPluginState> {
    this.assertCleanup();
    if (!this.ctx.enabled() || this.closed) {
      throw new Error("Antigravity plugin is disabled");
    }
    if (command.type === "save_defaults") {
      await this.configure({
        defaultModel: command.defaultModel,
        defaultEffort: command.defaultEffort,
        defaultProject: command.defaultProject,
        ...(command.geminiBaseUrl !== undefined ? { geminiBaseUrl: command.geminiBaseUrl } : {}),
      });
      return this.ctx.getState();
    }
    if (command.type === "submit_oauth_code") {
      return this.authManager.submitOAuthCode(command.code);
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
    this.ctx.publish({ type: "execution_finished", pluginId: AGY_PLUGIN_ID, receipt });
  }

  async start(): Promise<void> {
    this.assertCleanup();
    if (this.closed) throw new Error("Antigravity plugin is closed");
    if (!this.ctx.enabled()) return;

    this.cliLifecycleEpoch += 1;
    this.ctx.setLastError(undefined);
    const receipt = await this.runner.run({
      stage: "agy.version",
      operation: "probe_cli",
      args: ["--version"],
      timeoutMs: 60_000,
    }).promise;
    this.checkCleanup(receipt);
    if (!receiptSucceeded(receipt)) {
      const failure = receipt.failure ?? {
        stage: "agy.version",
        code: receipt.exitCode ?? undefined,
        reason: plainTerminalText(receipt.stderr || receipt.stdout).trim() || "Failed to probe agy CLI",
      };
      this.ctx.markFailed(failure);
      return;
    }

    const probeOut = plainTerminalText(receipt.stdout || receipt.stderr).trim();
    if (probeOut === missingCli) {
      this.ctx.setState((prev) => ({
        ...prev,
        cliInstallRequired: true,
        cliStatus: "installing",
        cliProgress: undefined,
        cliError: undefined,
        cliVersion: undefined,
        cliUpdateAvailable: false,
      }));
      if (this.ctx.getState().authMode === "google_oauth") {
        this.ctx.setAuth({ state: "signed_out" });
      }
      void this.commands.runInstallOrUpdate("install_cli").catch(() => this.ctx.getState());
      return;
    }

    const cliVersion = extractInstalledAgyVersion(probeOut) || probeOut;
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
        stage: "agy.stop",
        code: (error as { code?: string }).code,
        reason: String(error),
      };
      this.ctx.markFailed(failure);
      throw error;
    }
  }

  private unavailable(stage: string, reason: string, code: string | number): CliReceipt {
    return { id: randomUUID(), stage, args: [], state: "not_started", exitCode: null, stdout: "", stderr: "", failure: { stage, code, reason } };
  }

  private async invoke(input: {
    context: PluginTaskContext;
    stage: string;
    args: string[];
    signal?: AbortSignal;
    cwd?: string;
    toolCallId?: string;
    env?: Record<string, string | undefined>;
    redactSecrets?: readonly string[];
    onOutput?: (stream: "stdout" | "stderr", text: string) => void;
  }): Promise<CliReceipt> {
    if (!this.ctx.enabled() || this.closed) {
      return this.unavailable(input.stage, "Antigravity plugin is disabled", "plugin_disabled");
    }
    try {
      await this.ctx.ensureStarted();
    } catch (error) {
      return this.unavailable(
        this.stopFailure?.stage ?? input.stage,
        this.stopFailure?.reason ?? String(error),
        this.stopFailure?.code ?? (error as { code?: string }).code ?? "cli_unavailable",
      );
    }
    if (!this.ctx.enabled() || this.closed) {
      return this.unavailable(input.stage, "Antigravity plugin is disabled", "plugin_disabled");
    }
    if (this.changingAccount) {
      return this.unavailable("agy.account", "Antigravity is signing out", "account_changing");
    }
    const lastError = this.ctx.getLastError();
    if (this.ctx.lifecycle() !== "active") {
      return this.unavailable(
        input.stage,
        lastError?.reason ?? "Antigravity plugin could not start",
        String(lastError?.code ?? "cli_unavailable"),
      );
    }
    if (this.ctx.getState().cliInstallRequired) {
      return this.unavailable("agy.install", "Install agy CLI on the Plugins page first", "ERR_AGY_NOT_INSTALLED");
    }
    if (this.cliUpdate) {
      return this.unavailable(
        "agy.update",
        "Wait for the current Antigravity CLI install or update to finish",
        "ERR_AGY_UPDATE_IN_FLIGHT",
      );
    }
    this.runningTools += 1;
    try {
      const commandLabel = `agy ${input.args[0] ?? input.stage}`;
      const streamCallId = input.toolCallId ?? input.stage;
      const receipt = await this.runner.run({
        stage: input.stage,
        args: input.args,
        cwd: input.cwd ?? input.context.workspaceRoot,
        timeoutMs: input.context.commandTimeoutMs,
        signal: input.signal,
        env: input.env,
        redactSecrets: input.redactSecrets,
        traceContext: (input.toolCallId ? input.context.getToolTraceContext?.(input.toolCallId) : undefined) ?? input.context.traceContext,
        onOutput: (stream, text) => {
          input.onOutput?.(stream, text);
          input.context.onShellOutput?.({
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
    if (!this.ctx.enabled() || this.closed) return [];
    return createAgyTools(
      {
        getState: () => this.ctx.getState(),
        getApiKey: () => this.authManager.readGeminiApiKey(),
        recordOperation: (stage, failure) => this.recordOperation(stage, failure),
        invoke: (req) => this.invoke(req),
      },
      context,
    );
  }
}

export default agyDefinition;
