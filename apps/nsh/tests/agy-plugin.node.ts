import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type {
  CliReceipt,
  PluginEvent,
  PluginTaskContext,
} from "../runtime/plugins/contracts.js";
import { PluginHost } from "../runtime/plugins/host.js";
import type { Vault } from "../runtime/vault.js";
import type { AgyPluginState } from "../plugins/agy/contracts.js";
import { AGY_PLUGIN_ID } from "../plugins/agy/manifest.js";
import { AGY_MANIFEST_URL, missingCli } from "../plugins/agy/runtime/cli-update.js";
import {
  redactSecretValues,
  type AgyCliHandle,
  type AgyCliRequest,
  type AgyCliRunner,
} from "../plugins/agy/runtime/process.js";
import { agyDefinition, type AgyPlugin } from "../plugins/agy/runtime/index.js";

function createMemoryVault(): Vault {
  const store = new Map<string, string>();
  return {
    get: (key) => store.get(key) ?? null,
    set: (key, value) => store.set(key, value),
    remove: (key) => store.delete(key),
  };
}

const taskContext: PluginTaskContext = {
  taskId: "task-agy-1",
  workspaceRoot: "/workspace",
  approvalMode: "local_auto",
  commandTimeoutMs: 30_000,
};

const parseTool = (value: any) => JSON.parse(value.content.find((part: any) => part.type === "text").text);

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("AgyPlugin full lifecycle: install/update, chunked OAuth/cancel/logout, Gemini Key redaction, guards, stop_unconfirmed, and uninstall", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "looi-agy-plugin-"));
  const db = new DatabaseSync(":memory:");
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const archivePayload = Buffer.from("mock-agy-tar-gz-archive", "utf8");
  const archiveSha512 = createHash("sha512").update(archivePayload).digest("hex");
  let manifestVersion = "1.5.24";
  let simulateGeminiNetworkCause = false;
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const archiveFetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === AGY_MANIFEST_URL) {
      return new Response(
        JSON.stringify({
          version: manifestVersion,
          url: "https://storage.googleapis.com/antigravity-public/cli_linux_arm64.tar.gz",
          sha512: archiveSha512,
        }),
        { status: 200 },
      );
    }
    if (url === "https://storage.googleapis.com/antigravity-public/cli_linux_arm64.tar.gz") {
      return new Response(archivePayload, { status: 200 });
    }
    if (url.endsWith("/v1beta/models")) {
      if (simulateGeminiNetworkCause) {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
        });
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers["x-goog-api-key"] !== "AIza-valid-secret-999") {
        return new Response(JSON.stringify({ error: { message: "API key invalid" } }), { status: 401 });
      }
      return new Response(
        JSON.stringify({ models: [{ name: "models/gemini-2.5-flash" }, { name: "models/gemini-2.5-pro" }] }),
        { status: 200 },
      );
    }
    return new Response("Unexpected URL", { status: 404 });
  }) as typeof fetch;
  globalThis.fetch = archiveFetcher;

  let installed = false;
  let signedInOAuth = false;
  const requests: AgyCliRequest[] = [];
  const stdinReceived: string[] = [];
  let activeLoginFinish: ((receipt: CliReceipt) => void) | undefined;
  let activeLoginRequest: AgyCliRequest | undefined;
  let nextExecOverride: Partial<CliReceipt> | undefined;
  let nextRemoteCanceled = false;
  let splitSecretEcho = false;

  const runner: AgyCliRunner = {
    run(request) {
      requests.push(request);
      const id = `call-${requests.length}`;
      let resolvePromise!: (receipt: CliReceipt) => void;
      const promise = new Promise<CliReceipt>((resolve) => {
        resolvePromise = resolve;
      });
      const handle: AgyCliHandle = {
        id,
        promise,
        cancel() {
          resolvePromise({ id, stage: request.stage, args: request.args, state: "cancelled", exitCode: null, stdout: "", stderr: "" });
        },
        writeStdin: request.interactiveStdin
          ? (input: string) => {
              stdinReceived.push(input);
              signedInOAuth = true;
              activeLoginFinish?.({ id, stage: request.stage, args: request.args, state: "exited", exitCode: 0, stdout: "Logged in", stderr: "" });
              return true;
            }
          : undefined,
      };

      queueMicrotask(() => {
        if (request.operation === "probe_cli") {
          resolvePromise({
            id,
            stage: request.stage,
            args: request.args,
            state: "exited",
            exitCode: 0,
            stdout: installed ? `antigravity ${manifestVersion}\n` : `${missingCli}\n`,
            stderr: "",
          });
          return;
        }
        if (request.operation === "install_cli") {
          installed = true;
          resolvePromise({
            id,
            stage: request.stage,
            args: request.args,
            state: "exited",
            exitCode: 0,
            stdout: `antigravity ${manifestVersion}\n`,
            stderr: "",
          });
          return;
        }
        if (request.operation === "logout_cleanup" || request.operation === "remove_cli") {
          signedInOAuth = false;
          resolvePromise({ id, stage: request.stage, args: request.args, state: "exited", exitCode: 0, stdout: "", stderr: "" });
          return;
        }
        if (request.stage === "agy.login") {
          activeLoginFinish = resolvePromise;
          activeLoginRequest = request;
          // Emit partial URL first (must NOT challenge), then complete URL on whitespace + code prompt.
          request.onOutput?.("stdout", "Open https://accounts.google.com/o/oauth2/v2");
          return;
        }
        if (request.stage === "agy.account" || request.stage === "agy.usage") {
          resolvePromise(
            signedInOAuth
              ? {
                  id,
                  stage: request.stage,
                  args: request.args,
                  state: "exited",
                  exitCode: 0,
                  stdout: JSON.stringify({ email: "dev@example.com", plan: "Pro", remaining: "92%" }),
                  stderr: "",
                }
              : { id, stage: request.stage, args: request.args, state: "exited", exitCode: 1, stdout: "", stderr: "Authentication required" },
          );
          return;
        }
        if (request.stage === "agy.remote") {
          const out = nextRemoteCanceled
            ? '{"event":"result","result":{"status":"CANCELED","conversation_id":"rem-cancel"}}\n'
            : '{"event":"init","conversation_id":"rem-100"}\n{"event":"result","result":{"status":"SUCCESS","response":"Remote done"}}\n';
          nextRemoteCanceled = false;
          request.onOutput?.("stdout", out);
          resolvePromise({ id, stage: request.stage, args: request.args, state: "exited", exitCode: 0, stdout: out, stderr: "" });
          return;
        }
        if (request.stage === "agy.exec") {
          const secrets = request.redactSecrets ?? [];
          if (splitSecretEcho) {
            splitSecretEcho = false;
            request.onOutput?.("stdout", '{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"agent_response","text_delta":"Key AIza-valid-"}}\n');
            request.onOutput?.("stdout", '{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"agent_response","text_delta":"secret-999"}}\n');
            request.onOutput?.("stdout", '{"event":"result","result":{"status":"SUCCESS"}}\n');
            resolvePromise({ id, stage: request.stage, args: request.args, state: "exited", exitCode: 0, stdout: "", stderr: "" });
            return;
          }
          const out = redactSecretValues(
            '{"event":"init","conversation_id":"loc-200"}\n{"event":"result","result":{"status":"SUCCESS","response":"Echo ' +
              (request.env?.GEMINI_API_KEY ?? "") +
              '"}}\n',
            secrets,
          );
          const err = redactSecretValues(`debug ${request.env?.GEMINI_API_KEY ?? ""}`, secrets);
          const override = nextExecOverride;
          nextExecOverride = undefined;
          if (!override) request.onOutput?.("stdout", out);
          resolvePromise({ id, stage: request.stage, args: request.args, state: "exited", exitCode: 0, stdout: out, stderr: err, ...override });
          return;
        }
        resolvePromise({ id, stage: request.stage, args: request.args, state: "exited", exitCode: 0, stdout: "", stderr: "" });
      });
      return handle;
    },
    async stop() {},
  };

  const events: PluginEvent[] = [];
  const host = new PluginHost(
    db,
    [
      agyDefinition({
        directory: dir,
        runner,
        fetcher: archiveFetcher,
        archiveDirectory: dir,
        cliRetryDelayMs: 0,
        cliMaxAttempts: 2,
      }),
    ],
    {
      vault: createMemoryVault(),
      resolvePluginPaths: () => ({ dataDir: path.join(dir, "data"), cacheDir: path.join(dir, "cache") }),
    },
  );
  host.subscribe((evt) => events.push(evt));
  t.after(() => host.close().catch(() => {}));

  await host.setEnabled(AGY_PLUGIN_ID, true);
  await waitUntil(() => (host.snapshot(AGY_PLUGIN_ID).state as AgyPluginState).cliStatus === "ready");
  assert.equal((host.snapshot(AGY_PLUGIN_ID).state as AgyPluginState).cliVersion, "1.5.24");

  // Upgrade path to 1.5.25 + busy check + cancel flow
  manifestVersion = "1.5.25";
  const checked = await host.sendCommand<any, AgyPluginState>(AGY_PLUGIN_ID, { type: "check_cli_update" });
  assert.equal(checked.cliUpdateAvailable, true);
  const upgraded = await host.sendCommand<any, AgyPluginState>(AGY_PLUGIN_ID, { type: "install_cli_update" });
  assert.equal(upgraded.cliVersion, "1.5.25");
  assert.equal(upgraded.cliUpdateAvailable, false);

  const plugin = host.get(AGY_PLUGIN_ID) as AgyPlugin;
  await plugin.auth.begin();
  await waitUntil(() => Boolean(activeLoginRequest));
  // Partial URL without trailing whitespace must not fire auth_challenge yet.
  assert.equal(events.filter((e) => e.type === "auth_challenge").length, 0);

  // Finish login URL and verify cancel clears session cleanly
  activeLoginRequest!.onOutput?.("stdout", "/auth?code=123\n");
  await waitUntil(() => Boolean(host.snapshot(AGY_PLUGIN_ID).auth?.url));
  await assert.rejects(
    host.sendCommand(AGY_PLUGIN_ID, { type: "install_cli_update" }),
    (err: any) => err.code === "ERR_AGY_UPDATE_BUSY",
  );
  await plugin.auth.cancel();
  assert.equal(host.snapshot(AGY_PLUGIN_ID).auth?.state, "signed_out");

  // Second OAuth login with manual code stdin submission
  await plugin.auth.begin();
  await waitUntil(() => Boolean(activeLoginRequest));
  activeLoginRequest!.onOutput?.("stdout", "/auth?code=456\nPaste authorization code:\n");
  await waitUntil(() => (host.snapshot(AGY_PLUGIN_ID).state as AgyPluginState).oauthRequiresCode === true);
  await host.sendCommand(AGY_PLUGIN_ID, { type: "submit_oauth_code", code: "4/0A-code-xyz" });
  await waitUntil(() => host.snapshot(AGY_PLUGIN_ID).auth?.state === "signed_in");
  assert.deepEqual(stdinReceived, ["4/0A-code-xyz\n"]);

  const usageRes = parseTool(await plugin.tools(taskContext).find((tool) => tool.name === "agy_usage")!.execute("u1", {}));
  assert.equal(usageRes.outcome, "ok");

  const remoteRes = parseTool(
    await plugin.tools(taskContext).find((tool) => tool.name === "agy_remote")!.execute("r1", { prompt: "Check CI", project: "proj-1" }),
  );
  assert.equal(remoteRes.outcome, "completed");
  assert.equal(remoteRes.conversationId, "rem-100");

  nextRemoteCanceled = true;
  const canceledRemote = await plugin.tools(taskContext).find((tool) => tool.name === "agy_remote")!.execute("r-cancel", { prompt: "Stop" });
  assert.equal(canceledRemote.isError, true);
  assert.equal(parseTool(canceledRemote).outcome, "cancelled");

  await plugin.auth.logout();
  assert.equal(host.snapshot(AGY_PLUGIN_ID).auth?.state, "signed_out");

  // Gemini API Key mode: network cause preservation, invalid URL rejection, valid key, split-delta secret redaction
  await host.sendCommand(AGY_PLUGIN_ID, { type: "set_auth_mode", authMode: "gemini_api_key" });
  await assert.rejects(plugin.configure({ geminiBaseUrl: "ftp://invalid.host" }), (err: any) => err.code === "ERR_AGY_BASE_URL");

  simulateGeminiNetworkCause = true;
  await assert.rejects(
    host.sendCommand(AGY_PLUGIN_ID, { type: "save_api_key", apiKey: "AIza-valid-secret-999" }),
    (err: any) =>
      err.stage === "agy.auth.gemini" &&
      err.code === "ECONNREFUSED" &&
      !String(err.message).includes("AIza-valid-secret-999"),
  );
  simulateGeminiNetworkCause = false;

  const savedKeyState = await host.sendCommand<any, AgyPluginState>(AGY_PLUGIN_ID, {
    type: "save_api_key",
    apiKey: "AIza-valid-secret-999",
  });
  assert.equal(savedKeyState.hasApiKey, true);
  assert.deepEqual(savedKeyState.availableModels, ["gemini-2.5-flash", "gemini-2.5-pro"]);

  const deniedRemote = parseTool(
    await plugin.tools(taskContext).find((tool) => tool.name === "agy_remote")!.execute("r2", { prompt: "Denied" }),
  );
  assert.equal(deniedRemote.failure.code, "ERR_AGY_REMOTE_REQUIRES_GOOGLE_AUTH");

  splitSecretEcho = true;
  const updates: string[] = [];
  const execRes = parseTool(
    await plugin.tools(taskContext).find((tool) => tool.name === "agy_exec")!.execute(
      "e1",
      { prompt: "Summarize" },
      undefined,
      (u) => updates.push(JSON.stringify(u)),
    ),
  );
  assert.equal(execRes.outcome, "completed");
  assert.equal(JSON.stringify(execRes).includes("AIza-valid-secret-999"), false);
  assert.equal(updates.some((item) => item.includes("AIza-valid-secret-999")), false);

  // check_only & ask tool call interceptors
  assert.deepEqual(
    plugin.tools({ ...taskContext, scheduleExecutionPolicy: "check_only" }).map((tool) => tool.name),
    ["agy_usage"],
  );
  const askGuard = await host.ai.evaluateToolCall({
    channel: "task",
    toolName: "agy_exec",
    approvalMode: "ask",
    arguments: { prompt: "Edit file" },
  });
  assert.equal(askGuard?.decision, "ask");
  const checkGuard = await host.ai.evaluateToolCall({
    channel: "task",
    toolName: "agy_remote",
    approvalMode: "yolo",
    arguments: { prompt: "Run remote" },
    scheduleExecutionPolicy: "check_only",
  });
  assert.equal(checkGuard?.decision, "deny");
  assert.equal(checkGuard?.code, "ERR_AGY_CHECK_ONLY_DENIED");

  // stop_unconfirmed failure propagation
  nextExecOverride = {
    state: "stop_unconfirmed",
    exitCode: null,
    failure: { stage: "agy.exec", code: "ERR_SHELL_CLEANUP", reason: "Guest cleanup unconfirmed" },
  };
  const unconfirmedRes = parseTool(
    await plugin.tools(taskContext).find((tool) => tool.name === "agy_exec")!.execute("e2", { prompt: "Hang" }),
  );
  assert.equal(unconfirmedRes.outcome, "stop_unconfirmed");
  await assert.rejects(host.setEnabled(AGY_PLUGIN_ID, false), /Guest cleanup unconfirmed/);
  assert.equal(host.snapshot(AGY_PLUGIN_ID).lifecycle, "failed");

  await host.uninstall(AGY_PLUGIN_ID);
  assert.ok(requests.some((req) => req.operation === "remove_cli"));
});
