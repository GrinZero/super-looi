import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ImapClient } from "../plugins/mail/runtime/imap-client.js";
import { execHimalayaJson } from "../plugins/mail/runtime/guest-cli.js";
import { createPluginTelemetryCapability } from "../runtime/plugins/telemetry.js";
import { createLangfuseTracer, type TraceObservation } from "@super-looi/runtime/telemetry";
import {
  buildGmailTokenHelperScript,
  encodeOAuthBundlesForShell,
  MAIL_OAUTH_BUNDLE_WRITER_SHELL,
} from "../plugins/mail/runtime/guest-cli.js";

async function runShell(
  shPath: string,
  args: readonly string[],
  env: Record<string, string>,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(shPath, [...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function createFilteredBinDir(commands: readonly string[]): string {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "looi-mail-bin-"));
  const searchDirs = (process.env.PATH ?? "/usr/bin:/bin").split(path.delimiter).filter(Boolean);
  for (const cmd of commands) {
    for (const dir of searchDirs) {
      const candidate = path.join(dir, cmd);
      if (fs.existsSync(candidate)) {
        fs.symlinkSync(candidate, path.join(binDir, cmd));
        break;
      }
    }
  }
  return binDir;
}

test("OAuth bundle shell writer provisions JSON files without python3", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "looi-mail-bundle-"));
  const binDir = createFilteredBinDir(["sh", "rm", "printf", "base64", "chmod", "mv", "cat"]);
  try {
    const encoded = encodeOAuthBundlesForShell([
      {
        kind: "gmail_oauth",
        slug: "work_main",
        email: "alice@example.com",
        isDefault: true,
        clientId: "cid-123",
        clientSecret: "sec-456",
        tokenEndpoint: "https://oauth2.googleapis.com/token",
        accessToken: "ya29.initial",
        refreshToken: "1//refresh",
        expiresAtMs: 1_800_000_000_000,
      },
    ]);
    assert.ok(encoded.startsWith("work_main "));

    const script = `set -eu\nprofile=${JSON.stringify(tempRoot)}\n${MAIL_OAUTH_BUNDLE_WRITER_SHELL}\n`;
    execFileSync(path.join(binDir, "sh"), ["-c", script], {
      env: { PATH: binDir, LOOI_MAIL_OAUTH_BUNDLES: encoded },
    });

    const outPath = path.join(tempRoot, "oauth-work_main.json");
    const parsed = JSON.parse(fs.readFileSync(outPath, "utf8"));
    assert.equal(parsed.client_id, "cid-123");
    assert.equal(parsed.access_token, "ya29.initial");
    assert.equal(fs.statSync(outPath).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test("gmail-token.sh works without python3 (cached fallback, explicit expired error, and curl+jq refresh)", async () => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "looi-mail-tok-"));
  const minimalBin = createFilteredBinDir(["sh", "tr", "sed", "date", "chmod", "mv"]);
  const curlJqBin = createFilteredBinDir(["sh", "tr", "sed", "date", "chmod", "mv", "curl", "jq"]);
  const helperPath = path.join(profileDir, "gmail-token.sh");
  fs.writeFileSync(helperPath, buildGmailTokenHelperScript(), { mode: 0o700 });

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk.toString(); });
    req.on("end", () => {
      const form = new URLSearchParams(body);
      assert.equal(form.get("grant_type"), "refresh_token");
      assert.equal(form.get("refresh_token"), "ref_tok");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ access_token: "ya29.refreshed_by_curl", expires_in: 3600 }));
    });
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address() as { port: number };
    const tokenPath = path.join(profileDir, "oauth-work.json");

    // 1. Unexpired token without python3 or curl/jq
    fs.writeFileSync(
      tokenPath,
      JSON.stringify({
        client_id: "cid",
        token_endpoint: `http://127.0.0.1:${address.port}/token`,
        access_token: "ya29.cached_valid",
        refresh_token: "ref_tok",
        expires_at_ms: Date.now() + 300_000,
      }),
      { mode: 0o600 },
    );
    const cachedRes = await runShell(path.join(minimalBin, "sh"), [helperPath, "work"], {
      PATH: minimalBin,
      LOOI_MAIL_PROFILE_DIR: profileDir,
    });
    assert.equal(cachedRes.status, 0, cachedRes.stderr);
    assert.equal(cachedRes.stdout, "ya29.cached_valid");

    // 2. Expired token without python3 or curl/jq returns exit 1 (not 127)
    fs.writeFileSync(
      tokenPath,
      JSON.stringify({
        client_id: "cid",
        client_secret: "csec",
        token_endpoint: `http://127.0.0.1:${address.port}/token`,
        access_token: "ya29.expired",
        refresh_token: "ref_tok",
        expires_at_ms: Date.now() - 10_000,
      }),
      { mode: 0o600 },
    );
    const missingToolsRes = await runShell(path.join(minimalBin, "sh"), [helperPath, "work"], {
      PATH: minimalBin,
      LOOI_MAIL_PROFILE_DIR: profileDir,
    });
    assert.equal(missingToolsRes.status, 1);
    assert.match(missingToolsRes.stderr, /requires python3 or curl\+jq/);

    // 3. Expired token with curl + jq (still no python3) refreshes & persists atomically
    if (fs.existsSync(path.join(curlJqBin, "curl")) && fs.existsSync(path.join(curlJqBin, "jq"))) {
      const refreshRes = await runShell(path.join(curlJqBin, "sh"), [helperPath, "work"], {
        PATH: curlJqBin,
        LOOI_MAIL_PROFILE_DIR: profileDir,
      });
      assert.equal(refreshRes.status, 0, refreshRes.stderr);
      assert.equal(refreshRes.stdout, "ya29.refreshed_by_curl");
      const persisted = JSON.parse(fs.readFileSync(tokenPath, "utf8"));
      assert.equal(persisted.access_token, "ya29.refreshed_by_curl");
      assert.ok(persisted.expires_at_ms > Date.now() + 3_000_000);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(profileDir, { recursive: true, force: true });
    fs.rmSync(minimalBin, { recursive: true, force: true });
    fs.rmSync(curlJqBin, { recursive: true, force: true });
  }
});

test("ImapClient forwards telemetry capability to Himalaya executor and injects trace context on CLI spans", async () => {
  const observations: TraceObservation[] = [];
  const tracer = createLangfuseTracer({
    baseUrl: "https://langfuse.example.com",
    publicKey: "pk",
    secretKey: "sk",
    fetch: async () => new Response("", { status: 200 }),
    onObservation: (obs) => observations.push(obs),
  });
  const telemetry = createPluginTelemetryCapability({ pluginId: "mail", tracer });

  const calls: Array<{ args: readonly string[]; hasTelemetry: boolean; headers: Record<string, string> }> = [];
  const client = new ImapClient({
    accountId: "acc_1",
    accountSlug: "work",
    email: "u@example.com",
    telemetry,
    executor: async <T>(args: readonly string[], opts?: { telemetry?: typeof telemetry; stage?: string }) => {
      const span = opts?.telemetry?.startSpan("plugin.mail.cli", { metadata: { stage: opts.stage } });
      const headers = opts?.telemetry?.injectHeaders({}, span?.context) ?? {};
      calls.push({ args, hasTelemetry: Boolean(opts?.telemetry), headers });
      span?.end({ metadata: { exitCode: 0 } });
      return { envelopes: [], nextPage: null, total: 0 } as T;
    },
  });

  await client.searchMessages({ limit: 5 });
  await tracer.shutdown();

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.hasTelemetry, true);
  assert.match(calls[0]!.headers.traceparent ?? "", /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  assert.ok(observations.some((o) => o.name === "plugin.mail.cli" && o.endedAt !== undefined));
  assert.equal(typeof execHimalayaJson, "function");
});
