import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { LanHttpRequest, LanHttpResponse } from "../runtime/plugins/contracts.js";
import { PluginHost } from "../runtime/plugins/host.js";
import type { Vault } from "../runtime/vault.js";
import {
  MAIL_READER_SERVICE_ID,
  type MailPluginState,
  type MailReaderService,
} from "../plugins/mail/contracts.js";
import { buildGmailSearchQuery, buildHimalayaSearchTerms, buildImapWebUrl } from "../plugins/mail/runtime/presets.js";
import { buildGoogleAuthorizationUrl, parseOAuthCallbackInput } from "../plugins/mail/runtime/gmail-oauth.js";
import { extractGmailMessageDetail, parseAddressHeader, stripHtmlToText } from "../plugins/mail/runtime/gmail-mime.js";
import { buildGmailTokenHelperScript, buildHimalayaConfigToml } from "../plugins/mail/runtime/guest-cli.js";
import { groupEnvelopesIntoThreads, ImapClient } from "../plugins/mail/runtime/imap-client.js";
import { mailDefinition } from "../plugins/mail/runtime/index.js";

function createMemoryVault(): Vault & { dump(): Record<string, string> } {
  const map = new Map<string, string>();
  return {
    get: (key) => map.get(key) ?? null,
    set: (key, value) => { map.set(key, value); },
    remove: (key) => { map.delete(key); },
    dump: () => Object.fromEntries(map.entries()),
  };
}

function b64url(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

test("presets, Gmail search compiler, address parser, MIME/HTML decoder, and IMAP webmail URLs", () => {
  assert.equal(
    buildGmailSearchQuery({
      mailbox: "INBOX",
      from: "alice@example.com",
      after: "2026-12-01",
      before: "2026-12-03",
      unreadOnly: true,
      query: "invoice",
    }),
    "in:inbox from:(alice@example.com) after:2026/12/01 before:2026/12/03 is:unread invoice",
  );
  assert.deepEqual(
    buildHimalayaSearchTerms({ from: "Alice Bob", after: "2026-12-01", before: "2026-12-03", unreadOnly: true, query: "budget" }),
    ['from:"Alice Bob"', "date:2026-12-01..2026-12-03", "is:unread", "budget"],
  );
  assert.deepEqual(parseAddressHeader('"Alice, Bob" <alice@example.com>, bob@corp.org'), [
    { name: "Alice, Bob", email: "alice@example.com" },
    { email: "bob@corp.org" },
  ]);
  assert.equal(stripHtmlToText("<div>Hello<br><b>World</b> &amp; Co</div><style>.x{}</style>"), "Hello\nWorld & Co");

  const detail = extractGmailMessageDetail(
    {
      id: "msg_1",
      threadId: "thr_1",
      labelIds: ["INBOX", "UNREAD"],
      snippet: "Hello &amp; check",
      internalDate: String(Date.parse("2026-12-02T10:00:00Z")),
      payload: {
        mimeType: "multipart/mixed",
        headers: [
          { name: "From", value: "Alice <alice@example.com>" },
          { name: "To", value: "me@workspace.dev" },
          { name: "Subject", value: "Design Review" },
          { name: "Message-ID", value: "<abc-1@mail.example.com>" },
        ],
        parts: [
          { mimeType: "text/html", body: { data: b64url("<p>HTML only body</p>") } },
          { partId: "2", mimeType: "application/pdf", filename: "spec.pdf", body: { attachmentId: "att_9", size: 2048 } },
        ],
      },
    },
    { accountId: "acc_1", accountEmail: "me@workspace.dev", mailbox: "INBOX" },
  );
  assert.equal(detail.unread, true);
  assert.equal(detail.textBody, "HTML only body");
  assert.equal(detail.attachments[0]?.filename, "spec.pdf");
  assert.equal(detail.locator.webUrl, "https://mail.google.com/mail/u/?authuser=me%40workspace.dev#all/msg_1");

  assert.equal(
    buildImapWebUrl("https://mail.google.com/mail/u/?authuser={email}#search/rfc822msgid%3A{rfcMessageId}", {
      email: "user@gmail.com",
      messageId: "12",
      threadId: "t1",
      rfcMessageId: "<id+1@gmail.com>",
    }),
    "https://mail.google.com/mail/u/?authuser=user%40gmail.com#search/rfc822msgid%3Aid%2B1%40gmail.com",
  );
  assert.equal(
    buildImapWebUrl("https://mail.example.com/#msg/{rfcMessageId}", { email: "a@b.com", messageId: "1", threadId: "1" }),
    undefined,
  );
});

test("OAuth URL builder, callback parser, himalaya TOML & Python helper syntax, and IMAP thread grouping", () => {
  const url = buildGoogleAuthorizationUrl({
    clientId: "cid.apps.googleusercontent.com",
    redirectUri: "http://127.0.0.1:43195/oauth/callback",
    scopeMode: "readonly",
    codeChallenge: "chal_123",
    state: "state_xyz",
    hostedDomain: "acme.dev",
    loginHint: "bob@acme.dev",
  });
  const parsedUrl = new URL(url);
  assert.equal(parsedUrl.searchParams.get("hd"), "acme.dev");
  assert.equal(parsedUrl.searchParams.get("login_hint"), "bob@acme.dev");
  assert.equal(parsedUrl.searchParams.get("code_challenge_method"), "S256");

  assert.deepEqual(parseOAuthCallbackInput("http://127.0.0.1:43195/oauth/callback?code=auth_42&state=state_xyz", "state_xyz"), {
    code: "auth_42",
  });
  assert.throws(
    () => parseOAuthCallbackInput("http://127.0.0.1:43195/oauth/callback?code=auth_42&state=wrong", "state_xyz"),
    (e: any) => e.code === "ERR_GMAIL_OAUTH_STATE_MISMATCH",
  );
  assert.throws(
    () => parseOAuthCallbackInput("http://127.0.0.1:43195/oauth/callback?error=access_denied", "state_xyz"),
    (e: any) => e.code === "ERR_GMAIL_OAUTH_DENIED",
  );

  const toml = buildHimalayaConfigToml([
    {
      kind: "gmail_oauth",
      slug: "work",
      email: "bob@acme.dev",
      isDefault: true,
      clientId: "cid",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      accessToken: "tok",
      refreshToken: "ref",
      expiresAtMs: 9999999999999,
    },
    {
      kind: "imap_smtp",
      slug: "qqbox",
      email: "me@qq.com",
      isDefault: false,
      preset: "qq",
      imapHost: "imap.qq.com",
      imapPort: 993,
      imapSecurity: "tls",
      imapUsername: "me@qq.com",
      imapPassword: "pw",
      sendImapId: true,
      smtpEnabled: true,
      smtpHost: "smtp.qq.com",
      smtpPort: 587,
      smtpSecurity: "starttls",
      smtpUsername: "me@qq.com",
      smtpPassword: "pw",
    },
  ]);
  assert.match(toml, /\[accounts\.work\]/);
  assert.match(toml, /gmail\.auth\.token\.command = \["\/root\/\.looi-mail\/gmail-token\.sh", "work"\]/);
  assert.match(toml, /imap\.id\.auto = true/);
  assert.match(toml, /smtp\.starttls = true/);

  const tokenHelperScript = buildGmailTokenHelperScript();
  execFileSync("/bin/sh", ["-n"], { input: tokenHelperScript });
  const embeddedPy = tokenHelperScript.match(/<<'PY'\n([\s\S]*?)\nPY/)?.[1];
  assert.ok(embeddedPy, "expected embedded python fallback block");
  execFileSync("python3", ["-c", "import sys; compile(sys.stdin.read(), 'gmail-token.sh', 'exec')"], {
    input: embeddedPy,
  });

  const threads = groupEnvelopesIntoThreads([
    {
      id: "1",
      threadId: "1",
      accountId: "a",
      mailbox: "INBOX",
      rfcMessageId: "<root@ex.com>",
      subject: "Project Launch",
      from: [{ email: "alice@ex.com" }],
      to: [{ email: "me@ex.com" }],
      date: "2026-12-01T10:00:00Z",
      snippet: "",
      unread: false,
      labels: ["seen"],
      hasAttachments: false,
      locator: { provider: "imap_smtp", accountId: "a", accountEmail: "me@ex.com", mailbox: "INBOX", messageId: "1", threadId: "1" },
    },
    {
      id: "2",
      threadId: "root@ex.com",
      accountId: "a",
      mailbox: "INBOX",
      rfcMessageId: "<rep1@ex.com>",
      inReplyTo: ["<root@ex.com>"],
      subject: "Re: Project Launch",
      from: [{ email: "bob@ex.com" }],
      to: [{ email: "alice@ex.com" }],
      date: "2026-12-01T12:00:00Z",
      snippet: "",
      unread: true,
      labels: [],
      hasAttachments: false,
      locator: { provider: "imap_smtp", accountId: "a", accountEmail: "me@ex.com", mailbox: "INBOX", messageId: "2", threadId: "root@ex.com" },
    },
  ]);
  assert.equal(threads.length, 1);
  assert.deepEqual(threads[0]?.messageIds, ["1", "2"]);
  assert.equal(threads[0]?.unreadCount, 1);
});

test("ImapClient search with -- separator, account check refusal preservation, and thread reading", async () => {
  const calls: string[][] = [];
  const client = new ImapClient({
    accountId: "imap_1",
    accountSlug: "qqbox",
    email: "me@qq.com",
    webmailUrlTemplate: "https://mail.qq.com/#{messageId}",
    executor: async (args) => {
      calls.push([...args]);
      if (args[0] === "account" && args[1] === "check") {
        return { account: "qqbox", backends: [{ backend: "imap", ok: false, code: "auth-failed", error: "Bad credentials" }] } as any;
      }
      if (args[0] === "envelope") {
        return {
          envelopes: [
            { id: "10", messageId: "<m10@qq.com>", flags: [], subject: "Hello", from: [{ email: "a@qq.com" }], to: [{ email: "me@qq.com" }], date: "2026-12-02T08:00:00Z" },
          ],
        } as any;
      }
      return {
        id: "10",
        messageId: "<m10@qq.com>",
        flags: [],
        subject: "Hello",
        from: [{ email: "a@qq.com" }],
        to: [{ email: "me@qq.com" }],
        date: "2026-12-02T08:00:00Z",
        text: "Body text",
        parts: [],
      } as any;
    },
  });

  await assert.rejects(
    () => client.checkAccount(),
    (err: any) => err.code === "auth-failed" && /Bad credentials/.test(err.message),
  );
  const res = await client.searchMessages({ from: "a@qq.com", query: "-promo", unreadOnly: true });
  assert.ok(calls[1]!.includes("--"));
  assert.equal(res.items[0]?.locator.webUrl, "https://mail.qq.com/#10");
  const th = await client.getThread("m10@qq.com");
  assert.equal(th.messages[0]?.textBody, "Body text");
});

test("MailPlugin end-to-end: custom/default OAuth, loopback + refresh + invalid_grant reauth, mail.reader, tools, and secret isolation", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "looi-mail-test-"));
  const db = new DatabaseSync(":memory:");
  const vault = createMemoryVault();
  const prevClientId = process.env.LOOI_GMAIL_OAUTH_CLIENT_ID;
  delete process.env.LOOI_GMAIL_OAUTH_CLIENT_ID;

  let nowMs = Date.parse("2026-12-03T10:00:00Z");
  let tokenVersion = 1;
  let forceInvalidGrant = false;
  let rejectNextWith401 = false;
  let loopbackHandler: ((req: LanHttpRequest) => Promise<LanHttpResponse> | LanHttpResponse) | undefined;

  const mockFetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://oauth2.googleapis.com/token") {
      const form = new URLSearchParams(String(init?.body ?? ""));
      if (form.get("grant_type") === "authorization_code") {
        return new Response(JSON.stringify({ access_token: "acc_tok_1", refresh_token: "ref_tok_1", expires_in: 3600 }), { status: 200 });
      }
      if (forceInvalidGrant) {
        return new Response(JSON.stringify({ error: "invalid_grant", error_description: "Token has been expired or revoked." }), { status: 400 });
      }
      tokenVersion += 1;
      return new Response(JSON.stringify({ access_token: `acc_tok_${tokenVersion}`, expires_in: 3600 }), { status: 200 });
    }
    if (url === "https://oauth2.googleapis.com/revoke") {
      return new Response("", { status: 200 });
    }
    const authHeader = new Headers(init?.headers).get("Authorization");
    if (rejectNextWith401 && authHeader === "Bearer acc_tok_1") {
      rejectNextWith401 = false;
      return new Response(JSON.stringify({ error: { code: 401, message: "Invalid Credentials" } }), { status: 401 });
    }
    if (url.endsWith("/users/me/profile")) {
      return new Response(JSON.stringify({ emailAddress: "alice@customcorp.io", historyId: "9001" }), { status: 200 });
    }
    if (url.includes("/users/me/threads?")) {
      return new Response(JSON.stringify({ threads: [{ id: "thr_99" }], resultSizeEstimate: 1 }), { status: 200 });
    }
    if (url.includes("/users/me/threads/thr_99")) {
      return new Response(
        JSON.stringify({
          id: "thr_99",
          historyId: "9001",
          messages: [
            {
              id: "m_1",
              threadId: "thr_99",
              labelIds: ["INBOX"],
              snippet: "First message",
              internalDate: String(nowMs - 5000),
              payload: {
                mimeType: "text/plain",
                headers: [{ name: "From", value: "boss@customcorp.io" }, { name: "Subject", value: "Q4 Plan" }, { name: "Message-ID", value: "<m1@customcorp.io>" }],
                body: { data: b64url("First message body") },
              },
            },
            {
              id: "m_2",
              threadId: "thr_99",
              labelIds: ["INBOX", "UNREAD"],
              snippet: "Second message",
              internalDate: String(nowMs),
              payload: {
                mimeType: "text/plain",
                headers: [{ name: "From", value: "alice@customcorp.io" }, { name: "Subject", value: "Re: Q4 Plan" }],
                body: { data: b64url("Second reply body") },
              },
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.includes("/users/me/messages?")) {
      return new Response(JSON.stringify({ messages: [{ id: "m_2", threadId: "thr_99" }] }), { status: 200 });
    }
    if (url.includes("/users/me/messages/m_2")) {
      return new Response(
        JSON.stringify({ id: "m_2", threadId: "thr_99", labelIds: ["INBOX", "UNREAD"], snippet: "Second message", internalDate: String(nowMs), payload: { mimeType: "text/plain", headers: [{ name: "From", value: "alice@customcorp.io" }, { name: "Subject", value: "Re: Q4 Plan" }], body: { data: b64url("Second reply body") } } }),
        { status: 200 },
      );
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;

  try {
    const cliOps: string[] = [];
    const plugin = mailDefinition({ now: () => nowMs, fetcher: mockFetch, syncCli: async (op) => { cliOps.push(op); return { version: "3.0.0" }; }, himalayaExecutor: async () => ({ account: "qq", backends: [{ backend: "imap", ok: true }] }) as any });
    let reader!: MailReaderService;
    const consumerPlugin = {
      manifest: { id: "mail-consumer", version: "1.0.0", minHostApiVersion: 4, category: "utilities" as const, icon: "wrench", name: { "zh-CN": "C", "en-US": "C" }, summary: { "zh-CN": "C", "en-US": "C" }, author: { name: "T" }, permissions: [] as const, activation: "startup" as const, dependencies: [{ service: MAIL_READER_SERVICE_ID, versionRange: "^1.0.0" }] },
      initialState: () => ({}),
      create: (ctx: any) => ({ start: async () => { reader = ctx.services.get(MAIL_READER_SERVICE_ID); } }),
    };
    const host = new PluginHost(db, [plugin, consumerPlugin], {
      vault,
      resolvePluginPaths: (id) => ({ dataDir: path.join(tempDir, id), cacheDir: path.join(tempDir, id, "cache") }),
      createLanCapability: () => ({ openRoom: async ({ onRequest }) => { loopbackHandler = onRequest; return { roomId: "r1", port: 45123, lanIpv4: "127.0.0.1", baseUrl: "http://127.0.0.1:45123", close: async () => {} }; } }),
    });

    await host.startAll();

    // Default client unconfigured -> explicit error
    await assert.rejects(
      () => host.sendCommand("mail", { type: "begin_gmail_oauth", clientMode: "default" }),
      (e: any) => e.code === "ERR_GMAIL_DEFAULT_CLIENT_UNCONFIGURED",
    );

    // Custom Google OAuth + Workspace hd + loopback capture
    const beginState = await host.sendCommand<MailPluginState>("mail", {
      type: "begin_gmail_oauth",
      label: "Custom Corp",
      clientMode: "custom",
      clientId: "custom-cid.apps.googleusercontent.com",
      clientSecret: "sec_custom_123",
      hostedDomain: "customcorp.io",
    });
    assert.equal(beginState.oauth.status, "authorizing");
    assert.equal(beginState.oauth.loopbackListening, true);
    const stateParam = new URL(beginState.oauth.authUrl!).searchParams.get("state")!;

    const cbResp = await loopbackHandler!({
      requestId: "req_1",
      method: "GET",
      path: "/oauth/callback",
      query: { code: "code_from_google", state: stateParam },
      headers: {},
      bodyText: "",
      remoteAddr: "127.0.0.1",
    });
    assert.equal(cbResp.status, 200);

    const afterLogin = host.snapshot("mail")!.state as MailPluginState;
    assert.equal(afterLogin.accounts.length, 1);
    assert.equal(afterLogin.accounts[0]?.email, "alice@customcorp.io");
    assert.equal(host.snapshot("mail")?.auth?.state, "signed_in");

    // 401 triggers single-flight auto refresh + retry seamlessly
    rejectNextWith401 = true;
    const threadPage = await reader.searchThreads({ unreadOnly: true });
    assert.equal(threadPage.items.length, 1);
    assert.equal(threadPage.items[0]?.messageCount, 2);
    assert.equal(threadPage.items[0]?.locator.webUrl, "https://mail.google.com/mail/u/?authuser=alice%40customcorp.io#all/thr_99");

    const msgPage = await reader.searchMessages({ from: "alice" });
    assert.equal(msgPage.items.length, 1);
    const fullThread = await reader.getThread("thr_99");
    assert.equal(fullThread.messages[1]?.textBody, "Second reply body");
    const loc = await reader.getOriginalLocator({ messageId: "m_2" });
    assert.equal(loc.webUrl, "https://mail.google.com/mail/u/?authuser=alice%40customcorp.io#all/m_2");

    // Mail keeps voice channel clean and serves all read/search tools as deferred taskTools + SKILL.md
    assert.deepEqual(
      host.ai.voiceTools().filter((t) => t.name.startsWith("mail_")),
      [],
    );
    const taskContrib = host.ai.taskContribution({
      taskId: "t1",
      workspaceRoot: tempDir,
      approvalMode: "ask",
      commandTimeoutMs: 10_000,
    });
    const searchThreadsTool = taskContrib.tools.find((t) => t.name === "mail_search_threads")!;
    assert.ok(searchThreadsTool);
    assert.equal(searchThreadsTool.exposure, "deferred");
    const taskRes = (await searchThreadsTool.execute(
      "tc_mail_1",
      { unreadOnly: true },
      new AbortController().signal,
    )) as { details: { ok: boolean; items: Array<{ id: string }> } };
    assert.equal(taskRes.details.ok, true);
    assert.equal(taskRes.details.items[0]?.id, "thr_99");
    assert.ok(taskContrib.tools.some((t) => t.name === "mail_get_thread"));
    assert.ok(taskContrib.skillPaths.some((p) => p.endsWith("mail-connector/SKILL.md")));

    // Custom IMAP account can coexist
    await host.sendCommand("mail", {
      type: "save_imap_account",
      label: "QQ Work",
      email: "me@qq.com",
      preset: "qq",
      imapHost: "imap.qq.com",
      imapPort: 993,
      imapSecurity: "tls",
      imapUsername: "me@qq.com",
      imapPassword: "super_secret_imap_pw",
      sendImapId: true,
      smtpEnabled: false,
    });
    assert.equal(reader.listAccounts().length, 2);

    // Secret isolation check
    const dumpStr = JSON.stringify(host.snapshot("mail")) + JSON.stringify(db.prepare("SELECT * FROM plugin_kv_storage").all());
    assert.equal(dumpStr.includes("acc_tok_"), false);
    assert.equal(dumpStr.includes("ref_tok_1"), false);
    assert.equal(dumpStr.includes("sec_custom_123"), false);
    assert.equal(dumpStr.includes("super_secret_imap_pw"), false);

    // invalid_grant transitions account & auth to reauth_required
    forceInvalidGrant = true;
    await assert.rejects(
      () => host.sendCommand("mail", { type: "refresh_gmail_auth", accountId: afterLogin.accounts[0]!.id }),
      (e: any) => e.code === "invalid_grant",
    );
    assert.equal(host.snapshot("mail")?.auth?.state, "reauth_required");

    await host.sendCommand("mail", { type: "remove_account", accountId: afterLogin.accounts[0]!.id });
    assert.equal(reader.listAccounts().length, 1);

    // Built-in default OAuth Client succeeds when LOOI_GMAIL_OAUTH_CLIENT_ID is injected
    process.env.LOOI_GMAIL_OAUTH_CLIENT_ID = "default-cid.apps.googleusercontent.com";
    const defBegin = await host.sendCommand<MailPluginState>("mail", {
      type: "begin_gmail_oauth",
      clientMode: "default",
    });
    assert.equal(defBegin.defaultGmailClientConfigured, true);
    assert.ok(defBegin.oauth.authUrl?.includes("default-cid.apps.googleusercontent.com"));
    await host.sendCommand("mail", { type: "cancel_gmail_oauth" });

    await host.setEnabled("mail", false);
    assert.ok(cliOps.includes("disable"));
  } finally {
    if (prevClientId !== undefined) process.env.LOOI_GMAIL_OAUTH_CLIENT_ID = prevClientId;
    else delete process.env.LOOI_GMAIL_OAUTH_CLIENT_ID;
    fs.rmSync(tempDir, { recursive: true, force: true });
    db.close();
  }
});
