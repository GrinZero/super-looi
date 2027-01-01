import { randomUUID } from "node:crypto";
import type { CliReceipt, PluginContext } from "../../../runtime/plugins/contracts.js";
import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { CodexPluginState } from "../contracts.js";
import { plainTerminalText, receiptSucceeded } from "./cloud-exec.js";
import type { CliHandle, CliRunner } from "./process.js";

export interface CodexAuthHost {
  readonly ctx: PluginContext<CodexPluginState>;
  readonly runner: CliRunner;
  isClosed(): boolean;
  hasStopFailure(): boolean;
  assertCleanup(): void;
  checkCleanup(receipt: CliReceipt): void;
  setChangingAccount(value: boolean): void;
}

/** Owns serialized account checks, browser OAuth login sessions, and logout lifecycle. */
export class CodexAuthManager {
  private queue: Promise<unknown> = Promise.resolve();
  private login?: { id: string; handle: CliHandle; done: Promise<void>; cancelled: boolean };

  constructor(private readonly host: CodexAuthHost) {}

  isAuthorizing(): boolean {
    return Boolean(this.login);
  }

  enqueue<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  async readAccount(): Promise<void> {
    if (this.host.isClosed() || this.host.hasStopFailure()) return;
    const receipt = await this.host.runner.run({ stage: "codex.account", args: ["login", "status"], timeoutMs: 60_000 }).promise;
    this.host.checkCleanup(receipt);
    if (this.host.isClosed()) return;
    if (receiptSucceeded(receipt)) {
      this.host.ctx.setAuth({ state: "signed_in", accountLabel: plainTerminalText(receipt.stderr || receipt.stdout).trim() });
      this.host.ctx.setLastError(undefined);
    } else if (receipt.state === "exited" && receipt.exitCode === 1 && /Not logged in/i.test(receipt.stderr + receipt.stdout)) {
      this.host.ctx.setAuth({ state: "signed_out" });
      this.host.ctx.setState((prev) => ({ ...prev, cloudEnvironments: undefined }));
      this.host.ctx.setLastError(undefined);
    } else {
      this.host.ctx.setAuth({ state: "unavailable" });
      this.host.ctx.setLastError(receipt.failure ?? { stage: "codex.account", reason: receipt.stderr || receipt.stdout });
    }
  }

  async beginLogin(): Promise<{ sessionId: string }> {
    if (!this.host.ctx.enabled() || this.host.isClosed()) throw new Error("Codex plugin is disabled");
    if (this.login) return { sessionId: this.login.id };
    await this.host.ctx.ensureStarted();
    if (!this.host.ctx.enabled() || this.host.isClosed()) throw new Error("Codex plugin is disabled");
    if (this.host.ctx.lifecycle() !== "active") {
      throw new Error(this.host.ctx.getLastError()?.reason ?? "Codex could not start");
    }

    if (this.host.ctx.getState().cliInstallRequired) {
      throw new PluginKernelError({ stage: "codex.install", code: "ERR_CODEX_NOT_INSTALLED", reason: "Install Codex on the Plugins page" });
    }
    const id = randomUUID();
    this.host.ctx.setAuth({ state: "authorizing", sessionId: id });
    this.host.ctx.setState((prev) => ({ ...prev, cloudEnvironments: undefined }));
    this.host.ctx.setLastError(undefined);

    let output = "";
    let publishedUrl = "";
    const handle = this.host.runner.run({
      stage: "codex.login",
      args: ["login"],
      timeoutMs: 16 * 60_000,
      onOutput: (_stream, text) => {
        if (this.login?.id !== id || this.login.cancelled || this.host.isClosed() || !this.host.ctx.enabled()) return;
        output = (output + text).slice(-32_768);
        const url = plainTerminalText(output).match(
          new RegExp(`https://(?:auth\\.openai\\.com|chatgpt\\.com)/[^\\s${String.fromCharCode(0x1b)}]+(?=\\s)`),
        )?.[0];
        if (url && url !== publishedUrl && !this.host.isClosed()) {
          publishedUrl = url;
          this.host.ctx.setAuth({ state: "authorizing", sessionId: id, url });
          this.host.ctx.publish({ type: "auth_challenge", pluginId: "codex", sessionId: id, url });
        }
      },
    });

    const session = { id, handle, done: Promise.resolve(), cancelled: false };
    this.login = session;
    session.done = handle.promise.then(async (receipt) => {
      this.host.checkCleanup(receipt);
      if (this.host.isClosed() || this.login !== session) return;
      await this.readAccount();
      if (this.login !== session || this.host.isClosed()) return;
      this.host.ctx.setLastExecution(receipt);
      if (!receiptSucceeded(receipt) && receipt.state !== "cancelled") {
        this.host.ctx.setLastError(receipt.failure ?? { stage: "codex.login", reason: receipt.stderr || receipt.stdout });
      }
      this.login = undefined;
    });

    return { sessionId: id };
  }

  async endLogin(): Promise<void> {
    const session = this.login;
    if (session) {
      session.cancelled = true;
      session.handle.cancel();
      await session.done;
    }
    this.host.assertCleanup();
  }

  async logout(): Promise<void> {
    this.host.setChangingAccount(true);
    this.host.ctx.setState((prev) => ({ ...prev, cloudEnvironments: undefined }));
    try {
      await this.endLogin();
      await this.host.runner.stop();
      this.host.assertCleanup();
      const receipt = await this.host.runner.run({ stage: "codex.logout", args: ["logout"], timeoutMs: 60_000 }).promise;
      await this.readAccount();
      if (!receiptSucceeded(receipt)) {
        this.host.ctx.setLastError(receipt.failure ?? { stage: "codex.logout", reason: receipt.stderr || receipt.stdout });
      }
    } finally {
      this.host.setChangingAccount(false);
    }
  }
}
