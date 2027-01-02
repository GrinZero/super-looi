import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { updatePermissionPrompts } from "../runtime/plugins/permission-prompts.js";
import type { PluginEvent } from "../runtime/plugins/shared-types.js";
import { feishuDefinition } from "../plugins/feishu/runtime/index.js";
import { FeishuClient, buildMultipartBody } from "../plugins/feishu/runtime/client.js";
import {
  buildMarkdownCardContent,
  chatIdToSessionId,
  decodeFeishuMessageContent,
  detectImageMimeType,
  downloadAndPersistAttachments,
  parseInboundFeishuEvent,
  splitFeishuText,
} from "../plugins/feishu/runtime/message-codec.js";
import {
  createAckFrame,
  createPingFrame,
  decodeFrame,
  encodeFrame,
  FrameFragmentAssembler,
  getFrameHeader,
  PBBP2_METHOD_CONTROL,
  PBBP2_METHOD_DATA,
} from "../plugins/feishu/runtime/pbbp2.js";
import {
  DEFAULT_FEISHU_VOICE_ALERT_PROMPT,
  evaluateFeishuVoiceAlert,
} from "../plugins/feishu/runtime/voice-alert.js";
import {
  beginFeishuRegistration,
  buildFeishuAppLinkUrl,
  decorateFeishuQrUrl,
  pollFeishuRegistration,
  resolveFeishuAccountsDomain,
  resolveFeishuAppLinkDomain,
} from "../plugins/feishu/runtime/registration.js";
import { FeishuLongConnection } from "../plugins/feishu/runtime/ws-connection.js";
import { createEffectScope } from "../runtime/plugins/effect-scope.js";
import { PluginKernelError } from "../runtime/plugins/errors.js";
import { PluginHost } from "../runtime/plugins/host.js";
import type {
  PluginBackgroundTaskOptions,
  PluginLlmCompleteRequest,
  PluginSpeakOptions,
} from "../runtime/plugins/contracts.js";
import type { PluginWebSocketConnection } from "../runtime/plugins/shared-types.js";
import type { Vault } from "../runtime/vault.js";

const TINY_PNG_BYTES = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  ),
);

function createMemoryVault(): Vault & { dump(): Record<string, string> } {
  const map = new Map<string, string>();
  return {
    get: (key) => map.get(key) ?? null,
    set: (key, value) => {
      map.set(key, value);
    },
    remove: (key) => {
      map.delete(key);
    },
    dump: () => Object.fromEntries(map.entries()),
  };
}

class MockWebSocketConnection implements PluginWebSocketConnection {
  readonly sentFrames: Array<Uint8Array | string> = [];
  private readonly incomingQueue: Array<Uint8Array | string | null> = [];
  private waiters: Array<(value: Uint8Array | string | null) => void> = [];
  closed = false;
  closeCode: number | null = null;
  closeReason: string | null = null;

  pushServerMessage(data: Uint8Array | string | null): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(data);
    } else {
      this.incomingQueue.push(data);
    }
  }

  write(data: string | Uint8Array): void {
    if (this.closed) {
      throw new Error("MockWebSocketConnection already closed");
    }
    this.sentFrames.push(typeof data === "string" ? data : new Uint8Array(data));
  }

  read(): Promise<string | Uint8Array | null> {
    if (this.incomingQueue.length > 0) {
      return Promise.resolve(this.incomingQueue.shift()!);
    }
    if (this.closed) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  close(code?: number | null, reason?: string | null): void {
    if (this.closed) return;
    this.closed = true;
    this.closeCode = code ?? 1000;
    this.closeReason = reason ?? "closed";
    while (this.waiters.length > 0) {
      this.waiters.shift()!(null);
    }
  }

  dispose(): void {
    this.close(1000, "disposed");
  }
}

test("pbbp2 encodes/decodes 64-bit bigints, Ping/ACK frames, malformed rejection, and fragments", () => {
  const incomingPayload = new TextEncoder().encode('{"header":{"event_type":"im.message.receive_v1"}}');
  const frame = {
    seqId: 9007199254740995n,
    logId: 18014398509481989n,
    service: 33101,
    method: PBBP2_METHOD_DATA,
    headers: [
      { key: "type", value: "event" },
      { key: "message_id", value: "msg_1" },
      { key: "sum", value: "1" },
    ],
    payloadEncoding: "utf-8",
    payloadType: "json",
    payload: incomingPayload,
    logIdNew: "log_new_abc",
  };

  const encoded = encodeFrame(frame);
  const decoded = decodeFrame(encoded);
  assert.equal(decoded.seqId, 9007199254740995n);
  assert.equal(decoded.logId, 18014398509481989n);
  assert.equal(decoded.service, 33101);
  assert.equal(decoded.method, PBBP2_METHOD_DATA);
  assert.equal(getFrameHeader(decoded, "type"), "event");
  assert.equal(decoded.payloadEncoding, "utf-8");
  assert.equal(decoded.payloadType, "json");
  assert.equal(decoded.logIdNew, "log_new_abc");
  assert.deepEqual(decoded.payload, incomingPayload);

  const ping = decodeFrame(encodeFrame(createPingFrame(33101, 42n)));
  assert.equal(ping.method, PBBP2_METHOD_CONTROL);
  assert.equal(ping.service, 33101);
  assert.equal(ping.seqId, 42n);
  assert.equal(getFrameHeader(ping, "type"), "ping");

  const ack = decodeFrame(encodeFrame(createAckFrame(decoded, 12.6, 200)));
  assert.equal(ack.seqId, decoded.seqId);
  assert.equal(ack.logId, decoded.logId);
  assert.equal(getFrameHeader(ack, "biz_rt"), "13");
  assert.equal(new TextDecoder().decode(ack.payload), '{"code":200}');

  assert.throws(
    () => decodeFrame(Uint8Array.from([0x0a, 0x05, 0x41])),
    (err: any) => err?.stage === "feishu.ws.decode" && err?.code === "ERR_FEISHU_FRAME_DECODE",
  );

  // Fragment reassembly out-of-order + TTL & capacity eviction
  let clockMs = 1_000;
  const assembler = new FrameFragmentAssembler({
    now: () => clockMs,
    ttlMs: 500,
    maxBuckets: 2,
  });
  const part1 = new TextEncoder().encode('{"hello":');
  const part2 = new TextEncoder().encode('"world"}');
  assert.equal(
    assembler.push({
      seqId: 1n,
      logId: 1n,
      service: 1,
      method: 1,
      headers: [
        { key: "message_id", value: "frag_1" },
        { key: "sum", value: "2" },
        { key: "seq", value: "1" },
      ],
      payload: part2,
    }),
    null,
  );
  const reassembled = assembler.push({
    seqId: 2n,
    logId: 1n,
    service: 1,
    method: 1,
    headers: [
      { key: "message_id", value: "frag_1" },
      { key: "sum", value: "2" },
      { key: "seq", value: "0" },
    ],
    payload: part1,
  });
  assert.equal(new TextDecoder().decode(reassembled!), '{"hello":"world"}');

  // Capacity bound (maxBuckets = 2)
  for (const id of ["stale_a", "stale_b", "stale_c"]) {
    assembler.push({
      seqId: 1n,
      logId: 1n,
      service: 1,
      method: 1,
      headers: [
        { key: "message_id", value: id },
        { key: "sum", value: "2" },
        { key: "seq", value: "0" },
      ],
      payload: part1,
    });
  }
  assert.equal(assembler.size(), 2);

  // TTL eviction
  clockMs += 1_000;
  assembler.push({
    seqId: 1n,
    logId: 1n,
    service: 1,
    method: 1,
    headers: [
      { key: "message_id", value: "fresh_d" },
      { key: "sum", value: "2" },
      { key: "seq", value: "0" },
    ],
    payload: part1,
  });
  assert.equal(assembler.size(), 1);

  // Invalid fragment header throws ERR_FEISHU_FRAME_DECODE instead of ACKing 200
  assert.throws(
    () =>
      assembler.push({
        seqId: 3n,
        logId: 1n,
        service: 1,
        method: 1,
        headers: [
          { key: "message_id", value: "bad_frag" },
          { key: "sum", value: "2" },
          { key: "seq", value: "2" },
        ],
        payload: part1,
      }),
    (err: any) => err?.stage === "feishu.ws.decode" && err?.code === "ERR_FEISHU_FRAME_DECODE",
  );
  assert.throws(
    () =>
      assembler.push({
        seqId: 4n,
        logId: 1n,
        service: 1,
        method: 1,
        headers: [
          { key: "message_id", value: "huge_frag" },
          { key: "sum", value: "65" },
          { key: "seq", value: "0" },
        ],
        payload: part1,
      }),
    (err: any) => err?.stage === "feishu.ws.decode" && err?.code === "ERR_FEISHU_FRAME_DECODE",
  );
});

test("FeishuClient caches/refreshes tenant token, hits /callback/ws/endpoint, uploads multipart bytes, and redacts secrets", async () => {
  let tokenCalls = 0;
  let sendAttempts = 0;
  let clockMs = 10_000;
  const requests: Array<{ url: string; method: string; body?: Uint8Array | string }> = [];

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    requests.push({ url, method, body: init?.body as Uint8Array | string | undefined });

    if (url === "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal") {
      tokenCalls += 1;
      return new Response(
        JSON.stringify({
          code: 0,
          tenant_access_token: `t-secret-token-${tokenCalls}`,
          expire: 7200,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (url === "https://open.feishu.cn/callback/ws/endpoint") {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            URL: "wss://msg-frontier.feishu.cn/ws/v2?service_id=7788",
            ClientConfig: { PingInterval: 60, ReconnectInterval: 5, ReconnectNonce: 2 },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (url === "https://open.feishu.cn/open-apis/bot/v3/info") {
      return new Response(
        JSON.stringify({
          code: 0,
          bot: { app_name: "LOOI Assistant", open_id: "ou_bot_001", activate_status: 2 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (url.startsWith("https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id")) {
      sendAttempts += 1;
      if (sendAttempts === 1) {
        return new Response(
          JSON.stringify({ code: 99991663, msg: "token expired" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ code: 0, data: { message_id: "om_out_1", chat_id: "oc_1" } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (url === "https://open.feishu.cn/open-apis/im/v1/images") {
      return new Response(
        JSON.stringify({ code: 0, data: { image_key: "img_v3_uploaded" } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (url === "https://open.feishu.cn/open-apis/im/v1/files") {
      return new Response(
        JSON.stringify({ code: 0, data: { file_key: "file_v3_uploaded" } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (
      url ===
      "https://open.feishu.cn/open-apis/im/v1/messages/om_in_9/resources/img_key_9?type=image"
    ) {
      return new Response(TINY_PNG_BYTES, {
        status: 200,
        headers: {
          "content-type": "image/png",
          "content-disposition": 'attachment; filename="shot.png"',
        },
      });
    }

    if (url === "https://open.feishu.cn/open-apis/im/v1/chats?page_size=10") {
      return new Response(
        JSON.stringify({
          code: 230002,
          msg: "forbidden secret app_secret_987654 and t-secret-token-2",
        }),
        { status: 403, headers: { "content-type": "application/json" } },
      );
    }

    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;

  const client = new FeishuClient({
    appId: "cli_test_app",
    appSecret: "app_secret_987654",
    domain: "feishu",
    fetcher: mockFetch,
    now: () => clockMs,
  });

  const wsEndpoint = await client.fetchWsEndpoint();
  assert.equal(wsEndpoint.serviceId, 7788);
  assert.equal(wsEndpoint.clientConfig.PingInterval, 60);
  assert.ok(requests.some((r) => r.url === "https://open.feishu.cn/callback/ws/endpoint"));

  const bot = await client.getBotInfo();
  assert.equal(bot.appName, "LOOI Assistant");
  assert.equal(bot.openId, "ou_bot_001");
  assert.equal(tokenCalls, 1);

  // Send triggers 99991663 once and succeeds after transparent token refresh
  const sent = await client.sendMessage({
    receiveId: "oc_1",
    receiveIdType: "chat_id",
    msgType: "text",
    content: JSON.stringify({ text: "hello" }),
  });
  assert.equal(sent.messageId, "om_out_1");
  assert.equal(tokenCalls, 2);

  // Multipart image upload
  const imgKey = await client.uploadImage(TINY_PNG_BYTES, 'bad"name.png');
  assert.equal(imgKey, "img_v3_uploaded");
  const imgReq = requests.find((r) => r.url.endsWith("/im/v1/images"));
  assert.ok(imgReq?.body instanceof Uint8Array);
  const imgReqText = new TextDecoder().decode(imgReq!.body as Uint8Array);
  assert.ok(imgReqText.includes('filename="bad_name.png"'));
  assert.ok(imgReqText.includes("image_type"));

  // Multipart file upload
  const fileKey = await client.uploadFile(Uint8Array.from([1, 2, 3]), "report.pdf", "pdf");
  assert.equal(fileKey, "file_v3_uploaded");

  // Size limit enforcement
  await assert.rejects(
    () => client.uploadImage(new Uint8Array(10 * 1024 * 1024 + 1), "huge.png"),
    (err: any) => err?.code === "ERR_FEISHU_IMAGE_TOO_LARGE",
  );

  // Download resource via message resource API
  const downloaded = await client.downloadMessageResource({
    messageId: "om_in_9",
    fileKey: "img_key_9",
    type: "image",
  });
  assert.equal(downloaded.fileName, "shot.png");
  assert.deepEqual(downloaded.bytes, TINY_PNG_BYTES);

  // Error redacts both appSecret and cached token while keeping real API code
  await assert.rejects(
    () => client.listChats({ pageSize: 10 }),
    (err: any) =>
      err instanceof PluginKernelError &&
      err.stage === "feishu.api.list_chats" &&
      err.code === 230002 &&
      err.message.includes("[redacted]") &&
      !err.message.includes("app_secret_987654") &&
      !err.message.includes("t-secret-token-2"),
  );

  // Concurrent forceRefresh coalesces into a single HTTP request
  const callsBeforeBurst = tokenCalls;
  const [tokA, tokB] = await Promise.all([
    client.getTenantAccessToken(true),
    client.getTenantAccessToken(true),
  ]);
  assert.equal(tokA, tokB);
  assert.equal(tokenCalls, callsBeforeBurst + 1);

  // Underlying cause errors also redact secrets when converted via toFailure()
  const leakedNetClient = new FeishuClient({
    appId: "cli_leak",
    appSecret: "sec_cause_leak_123",
    domain: "feishu",
    fetcher: (async () => {
      throw new Error("socket reset carrying sec_cause_leak_123");
    }) as typeof fetch,
  });
  await assert.rejects(
    () => leakedNetClient.getBotInfo(),
    (err: any) =>
      err instanceof PluginKernelError &&
      !err.toFailure().reason.includes("sec_cause_leak_123") &&
      err.toFailure().reason.includes("[redacted]"),
  );

  // Direct multipart body helper sanity check
  const mp = buildMultipartBody(
    [
      { name: "a", value: "1" },
      { name: "b", value: Uint8Array.from([65, 66]), fileName: "ab.bin" },
    ],
    "boundary123",
  );
  assert.equal(mp.contentType, "multipart/form-data; boundary=boundary123");
  assert.ok(new TextDecoder().decode(mp.body).includes("--boundary123--"));
});

test("FeishuLongConnection sends immediate ACK before slow handler, deduplicates, wakes on foreground, and stops on auth error", async (t) => {
  let wsAttempts = 0;
  let currentSocket: MockWebSocketConnection | undefined;
  let authErrorMode = false;

  const client = new FeishuClient({
    appId: "cli_ws",
    appSecret: "sec_ws",
    domain: "feishu",
    fetcher: (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/callback/ws/endpoint")) {
        if (authErrorMode) {
          return new Response(
            JSON.stringify({ code: 10014, msg: "invalid AppSecret sec_ws" }),
            { status: 403, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              URL: "wss://ws.feishu.cn/v2?service_id=42",
              ClientConfig: { PingInterval: 5, ReconnectInterval: 5, ReconnectNonce: 0 },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch,
  });

  const states: string[] = [];
  const receivedEvents: string[] = [];
  let releaseHandler!: () => void;
  const slowGate = new Promise<void>((resolve) => {
    releaseHandler = resolve;
  });

  const scope = createEffectScope("plugin:feishu", "feishu");
  const ws = new FeishuLongConnection({
    client,
    scope,
    connectWebSocket: async () => {
      wsAttempts += 1;
      currentSocket = new MockWebSocketConnection();
      return currentSocket;
    },
    onStateChange: (s) => states.push(s),
    onEvent: async (ev) => {
      const id = String((ev.header as any)?.event_id ?? "");
      receivedEvents.push(id);
      if (id === "ev_1") {
        await slowGate;
      }
    },
    onError: () => {},
  });
  t.after(async () => {
    await ws.stop();
    await scope.dispose();
  });

  ws.start();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ws.getState(), "connected");
  assert.equal(wsAttempts, 1);

  const eventBytes = new TextEncoder().encode(
    JSON.stringify({
      header: { event_id: "ev_1", event_type: "im.message.receive_v1" },
      event: { message: { message_id: "m1" } },
    }),
  );
  const frame1 = encodeFrame({
    seqId: 101n,
    logId: 202n,
    service: 42,
    method: PBBP2_METHOD_DATA,
    headers: [{ key: "type", value: "event" }],
    payload: eventBytes,
  });

  // Push slow event: ACK MUST be sent immediately even while onEvent is still awaiting slowGate!
  currentSocket!.pushServerMessage(frame1);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(currentSocket!.sentFrames.length, 1);
  const ack = decodeFrame(currentSocket!.sentFrames[0] as Uint8Array);
  assert.equal(ack.seqId, 101n);
  assert.equal(new TextDecoder().decode(ack.payload), '{"code":200}');
  assert.ok(getFrameHeader(ack, "biz_rt") !== undefined);

  // Duplicate event_id should still be ACKed once received by socket, but handler runs once
  currentSocket!.pushServerMessage(frame1);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(receivedEvents.length, 1);
  releaseHandler();

  // Drop socket to enter reconnecting backoff, then wake immediately via notifyForegroundActive(true)
  currentSocket!.close(1006, "network_drop");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(ws.getState(), "reconnecting");
  ws.notifyForegroundActive(true);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(wsAttempts, 2);
  assert.equal(ws.getState(), "connected");

  // ws.stop() during reconnecting backoff settles immediately without deadlock
  currentSocket!.close(1006, "enter_backoff_for_stop");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(ws.getState(), "reconnecting");
  const stopStarted = Date.now();
  await ws.stop();
  assert.ok(Date.now() - stopStarted < 500);
  assert.equal(ws.getState(), "stopped");

  // Deterministic auth error stops reconnecting and moves to "error"
  ws.start();
  await new Promise((r) => setTimeout(r, 30));
  authErrorMode = true;
  currentSocket!.close(1006, "drop_before_auth_fail");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(ws.getState(), "reconnecting");
  ws.notifyForegroundActive(true);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(ws.getState(), "error");
  assert.ok(states.includes("error"));

  await ws.stop();
  await scope.dispose();
  assert.equal(currentSocket!.closed, true);
});

test("message-codec parses multimodal Feishu messages, detects @bot, persists attachments, and rotates /new sessions", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-codec-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  // Ignore non-user sender
  assert.equal(
    parseInboundFeishuEvent({
      header: { event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_type: "app" },
        message: { message_id: "m_bot", chat_id: "oc_1", message_type: "text", content: '{"text":"loop"}' },
      },
    }),
    null,
  );

  // Group @bot stripping + multi-type decoding
  const groupParsed = parseInboundFeishuEvent(
    {
      header: { event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_type: "user", sender_id: { open_id: "ou_alice" } },
        message: {
          message_id: "m_grp_1",
          chat_id: "oc_group",
          chat_type: "group",
          message_type: "text",
          content: JSON.stringify({ text: "@_user_1 帮我看看 @_user_2 的图" }),
          mentions: [
            { key: "@_user_1", name: "LOOI", id: { open_id: "ou_bot" } },
            { key: "@_user_2", name: "Bob", id: { open_id: "ou_bob" } },
          ],
        },
      },
    },
    { botOpenId: "ou_bot", botName: "LOOI" },
  );
  assert.ok(groupParsed);
  assert.equal(groupParsed.mentionedBot, true);
  assert.equal(groupParsed.text, "帮我看看 @Bob 的图");

  // Post + image + file + audio + media + interactive decoding
  const postDecoded = decodeFeishuMessageContent(
    "m_post",
    "post",
    JSON.stringify({
      zh_cn: {
        title: "周报",
        content: [
          [
            { tag: "text", text: "详情见" },
            { tag: "a", text: "链接", href: "https://feishu.cn" },
            { tag: "img", image_key: "img_post_1" },
          ],
        ],
      },
    }),
  );
  assert.ok(postDecoded.text.includes("周报"));
  assert.ok(postDecoded.text.includes("[链接](https://feishu.cn)"));
  assert.equal(postDecoded.attachments[0]?.fileKey, "img_post_1");

  const cardDecoded = decodeFeishuMessageContent(
    "m_card",
    "interactive",
    JSON.stringify({
      header: { title: { content: "发布通知" } },
      elements: [{ tag: "markdown", content: "**上线完成**" }],
    }),
  );
  assert.ok(cardDecoded.text.includes("发布通知"));
  assert.ok(cardDecoded.text.includes("**上线完成**"));

  // Attachment download + PNG detection + 4-image / 4MiB cap + 50-dir cap
  const client = new FeishuClient({
    appId: "cli_1",
    appSecret: "sec_1",
    domain: "feishu",
    fetcher: (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/tenant_access_token/internal")) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: "tok", expire: 7200 }), {
          status: 200,
        });
      }
      if (url.includes("img_big")) {
        return new Response(new Uint8Array(4 * 1024 * 1024 + 16), {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      return new Response(TINY_PNG_BYTES, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }) as typeof fetch,
  });

  assert.equal(detectImageMimeType(TINY_PNG_BYTES), "image/png");
  const downloaded = await downloadAndPersistAttachments(
    client,
    [
      { kind: "image", messageId: "m_att", fileKey: "img_1", downloadType: "image" },
      { kind: "image", messageId: "m_att", fileKey: "img_2", downloadType: "image" },
      { kind: "image", messageId: "m_att", fileKey: "img_3", downloadType: "image" },
      { kind: "image", messageId: "m_att", fileKey: "img_big", downloadType: "image" },
      { kind: "image", messageId: "m_att", fileKey: "img_4", downloadType: "image" },
      { kind: "image", messageId: "m_att", fileKey: "img_5", downloadType: "image" },
      { kind: "file", messageId: "m_att", fileKey: "file_1", fileName: "notes.txt", downloadType: "file" },
    ],
    tempDir,
  );
  assert.equal(downloaded.length, 7);
  const imageBlocks = downloaded.filter((d) => Boolean(d.imageBlock));
  assert.equal(imageBlocks.length, 4); // max 4 images; img_big was skipped
  assert.ok(fs.existsSync(downloaded[6]!.localPath));

  // Markdown card & chunking & sessionId rotation
  const cardJson = JSON.parse(buildMarkdownCardContent("**Hi**", "Title"));
  assert.equal(cardJson.header.title.content, "Title");
  assert.equal(splitFeishuText("a".repeat(8000), 3500).length, 3);
  assert.notEqual(chatIdToSessionId("oc_same", 1), chatIdToSessionId("oc_same", 2));
});

test("voice-alert honors quiet hours, injects custom prompt, calls ai.speak on hit, and degrades cleanly on parse/LLM failures", async () => {
  let quietHours = true;
  let llmCalls = 0;
  let nextLlmOutput = "";
  let throwLlm = false;
  let lastSystemPrompt = "";
  const spoken: PluginSpeakOptions[] = [];

  const mockAi = {
    isQuietHoursNow: () => quietHours,
    complete: async (req: PluginLlmCompleteRequest) => {
      llmCalls += 1;
      lastSystemPrompt = req.systemPrompt ?? "";
      if (throwLlm) {
        throw new PluginKernelError({
          stage: "ai.complete.model",
          code: 503,
          reason: "model overloaded",
        });
      }
      return { text: nextLlmOutput };
    },
    speak: async (opts: PluginSpeakOptions) => {
      spoken.push(opts);
      return { completed: true };
    },
  } as any;

  const baseMsg = {
    messageId: "m_va_1",
    chatId: "oc_va",
    chatType: "p2p" as const,
    messageType: "text",
    senderId: "ou_boss",
    senderType: "user",
    text: "线上接口 500 报警，立刻排查",
    mentionedBot: false,
    attachments: [],
    createdAt: "2026-11-28T10:00:00.000Z",
  };

  // Quiet hours skips LLM completely
  const quietDecision = await evaluateFeishuVoiceAlert({
    ai: mockAi,
    config: { enabled: true, prompt: "只提醒故障" },
    message: baseMsg,
  });
  assert.equal(quietDecision.skippedReason, "quiet_hours");
  assert.equal(llmCalls, 0);

  // Custom prompt notify hit -> calls speak with respectQuietHours: true
  quietHours = false;
  nextLlmOutput = '```json\n{"shouldNotify":true,"spokenText":"飞书收到线上报警消息，请及时排查。","reason":"命中故障规则"}\n```';
  const hitDecision = await evaluateFeishuVoiceAlert({
    ai: mockAi,
    config: { enabled: true, prompt: "只提醒故障" },
    message: baseMsg,
  });
  assert.equal(hitDecision.shouldNotify, true);
  assert.ok(lastSystemPrompt.includes("只提醒故障"));
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0]?.respectQuietHours, true);
  assert.equal(spoken[0]?.capturePolicy, "muted_broadcast");

  // Silent decision -> no speak
  nextLlmOutput = '{"shouldNotify":false,"spokenText":"","reason":"普通寒暄"}';
  const silentDecision = await evaluateFeishuVoiceAlert({
    ai: mockAi,
    config: { enabled: true, prompt: DEFAULT_FEISHU_VOICE_ALERT_PROMPT },
    message: { ...baseMsg, text: "收到谢谢" },
  });
  assert.equal(silentDecision.shouldNotify, false);
  assert.equal(spoken.length, 1);

  // Invalid JSON -> diagnostic parse_error
  nextLlmOutput = "not json";
  const badJsonDecision = await evaluateFeishuVoiceAlert({
    ai: mockAi,
    config: { enabled: true, prompt: "" },
    message: baseMsg,
  });
  assert.equal(badJsonDecision.skippedReason, "parse_error");

  // LLM failure -> diagnostic llm_error preserving stage/code
  throwLlm = true;
  const errDecision = await evaluateFeishuVoiceAlert({
    ai: mockAi,
    config: { enabled: true, prompt: "" },
    message: baseMsg,
  });
  assert.equal(errDecision.skippedReason, "llm_error");
  assert.ok(errDecision.reason.includes("ai.complete.model"));
  assert.ok(errDecision.reason.includes("503"));

  // ai.speak failure/interruption -> marks shouldNotify=false and records interruptedReason
  throwLlm = false;
  nextLlmOutput = '{"shouldNotify":true,"spokenText":"收到测试报警","reason":"命中规则"}';
  const failSpeakAi = {
    ...mockAi,
    speak: async () => ({ completed: false, interruptedReason: "voice_provider_unconfigured" }),
  };
  const speakFailDecision = await evaluateFeishuVoiceAlert({
    ai: failSpeakAi,
    config: { enabled: true, prompt: "只提醒故障" },
    message: baseMsg,
  });
  assert.equal(speakFailDecision.shouldNotify, false);
  assert.equal(speakFailDecision.skippedReason, "speak_interrupted");
  assert.ok(speakFailDecision.reason.includes("voice_provider_unconfigured"));
});

test("FeishuPlugin E2E inside PluginHost: cold boot, secrets isolation, p2p/group/@bot routing, ask-approval, dual-loop tools, and DAG service", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-e2e-"));
  const db = new DatabaseSync(":memory:");
  const vault = createMemoryVault();

  let wsSocket: MockWebSocketConnection | undefined;
  let wsEndpointCalls = 0;
  let globalApprovalMode: "ask" | "local_auto" | "yolo" = "local_auto";
  const sentOutbound: Array<{ url: string; body: any }> = [];
  const botRuns: Array<{ prompt: string; options?: PluginBackgroundTaskOptions }> = [];
  const spokenAlerts: PluginSpeakOptions[] = [];

  const reactionRequests: string[] = [];
  let beforeAnswer: (() => Promise<void>) | undefined;
  let overrideResponse: ((path: string, init?: RequestInit) => Promise<Response | undefined>) | undefined;

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const pathname = new URL(url).pathname;
    if (pathname.includes("/reactions")) {
      reactionRequests.push(`${init?.method} ${pathname}`);
    }
    const override = await overrideResponse?.(pathname, init);
    if (override) return override;
    if (pathname.endsWith("/reactions")) {
      assert.deepEqual(JSON.parse(String(init?.body)), { reaction_type: { emoji_type: "Typing" } });
      return Response.json({ code: 0, data: { reaction_id: "reaction/" + pathname.split("/").at(-2) } });
    }
    if (init?.method === "DELETE" && pathname.includes("/reactions/")) {
      return Response.json({ code: 0 });
    }
    if (url.endsWith("/tenant_access_token/internal")) {
      return new Response(
        JSON.stringify({ code: 0, tenant_access_token: "t-e2e-secret", expire: 7200 }),
        { status: 200 },
      );
    }
    if (url.endsWith("/bot/v3/info")) {
      return new Response(
        JSON.stringify({ code: 0, bot: { app_name: "LOOI Bot", open_id: "ou_looi_bot" } }),
        { status: 200 },
      );
    }
    if (url.endsWith("/callback/ws/endpoint")) {
      wsEndpointCalls += 1;
      return new Response(
        JSON.stringify({
          code: 0,
          data: { URL: "wss://ws.feishu.cn/v2?service_id=99", ClientConfig: { PingInterval: 120 } },
        }),
        { status: 200 },
      );
    }
    if (url.includes("/resources/img_user_1")) {
      return new Response(TINY_PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } });
    }
    if (url.endsWith("/im/v1/images")) {
      return new Response(JSON.stringify({ code: 0, data: { image_key: "img_up_1" } }), { status: 200 });
    }
    if (url.endsWith("/im/v1/files")) {
      return new Response(JSON.stringify({ code: 0, data: { file_key: "file_up_1" } }), { status: 200 });
    }
    if (url.includes("/im/v1/chats")) {
      return new Response(
        JSON.stringify({ code: 0, data: { items: [{ chat_id: "oc_team", name: "研发群", chat_type: "group" }], has_more: false } }),
        { status: 200 },
      );
    }
    if (url.includes("/im/v1/messages?")) {
      if (init?.method === "POST") {
        sentOutbound.push({ url, body: JSON.parse(String(init.body)) });
        return new Response(
          JSON.stringify({ code: 0, data: { message_id: `om_send_${sentOutbound.length}`, chat_id: "oc_team" } }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            items: [
              {
                message_id: "om_hist_1",
                chat_id: "oc_team",
                msg_type: "image",
                create_time: "1732780800",
                sender: { id: "ou_u1", sender_type: "user" },
                body: { content: JSON.stringify({ image_key: "img_user_1" }) },
              },
            ],
            has_more: false,
          },
        }),
        { status: 200 },
      );
    }
    if (url.includes("/reply")) {
      sentOutbound.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
      return new Response(
        JSON.stringify({ code: 0, data: { message_id: `om_reply_${sentOutbound.length}`, chat_id: "oc_p2p" } }),
        { status: 200 },
      );
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;

  let consumerService: any;
  const consumerPlugin = {
    manifest: {
      id: "feishu-consumer",
      version: "1.0.0",
      minHostApiVersion: 2,
      category: "utilities" as const,
      icon: "wrench",
      name: { "zh-CN": "Consumer", "en-US": "Consumer" },
      summary: { "zh-CN": "Consumer", "en-US": "Consumer" },
      author: { name: "Test" },
      permissions: [] as const,
      activation: "startup" as const,
      dependencies: [{ service: "connector.feishu" as const, versionRange: "^1.0.0" }],
    },
    initialState: () => ({}),
    create: (ctx: any) => ({
      start: async () => {
        consumerService = ctx.services.get("connector.feishu");
      },
    }),
  };

  const cliOperations: Array<{ operation: string; appId?: string }> = [];
  const plugin = feishuDefinition({
    syncCli: async (operation, account) => { cliOperations.push({ operation, appId: account?.appId }); },
    fetcher: mockFetch,
  });
  const host = new PluginHost(db, [plugin, consumerPlugin], {
    vault,
    connectWebSocket: async () => {
      wsSocket = new MockWebSocketConnection();
      return wsSocket;
    },
    resolvePluginPaths: (id) => ({
      dataDir: path.join(tempDir, id),
      cacheDir: path.join(tempDir, id, "cache"),
    }),
    aiBridge: {
      isQuietHoursNow: () => false,
      complete: async ({ request }) => ({
        text: request.prompt.includes("紧急")
          ? JSON.stringify({ shouldNotify: true, spokenText: "飞书群里有人发了紧急消息。", reason: "紧急" })
          : JSON.stringify({ shouldNotify: false, spokenText: "", reason: "日常对话" }),
      }),
      speak: async (opts) => {
        spokenAlerts.push(opts);
        return { completed: true };
      },
      runBackgroundTask: async ({ prompt, options }) => {
        botRuns.push({ prompt, options });
        await beforeAnswer?.();
        if (globalApprovalMode === "ask") {
          return {
            sessionId: options?.sessionId ?? "s",
            answer: "我想执行操作但被拦截了",
            blockedApprovals: [{ toolName: "control_home_device" }],
          };
        }
        return {
          sessionId: options?.sessionId ?? "s",
          answer: "已收到图片并分析完成",
        };
      },
    },
  });
  t.after(async () => {
    await host.close();
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  await host.startStartupPlugins();
  // 1. Cold boot unconfigured: 0 network calls, 0 errors
  const coldSnap = host.snapshot("feishu");
  assert.equal((coldSnap.state as any).connectionState, "unconfigured");
  assert.equal(coldSnap.lastError, undefined);
  assert.equal(wsEndpointCalls, 0);

  // 2. Save credentials -> stored in vault (plugin.feishu) ONLY, never in SQLite or state.
  //    New binding leaves inbound listening OFF by default (configured_idle, 0 ws endpoint calls).
  await host.sendCommand("feishu", {
    type: "save_credentials",
    domain: "feishu",
    appId: "cli_live_1",
    appSecret: "super_secret_feishu_xyz",
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(cliOperations.slice(-2), [{ operation: "enable", appId: undefined }, { operation: "enable", appId: "cli_live_1" }]);
  const idleSnap = host.snapshot("feishu");
  assert.equal((idleSnap.state as any).connectionState, "configured_idle");
  assert.equal((idleSnap.state as any).receiveMessages, false);
  assert.equal((idleSnap.state as any).hasAppSecret, true);
  assert.equal((idleSnap.state as any).botName, "LOOI Bot");
  assert.equal(wsEndpointCalls, 0);
  assert.equal(wsSocket, undefined);
  assert.equal(consumerService.isConnected(), false);
  assert.equal(consumerService.getAppIdentity().configured, true);
  assert.ok(!JSON.stringify(idleSnap).includes("super_secret_feishu_xyz"));
  assert.ok(vault.dump()["plugin.feishu"]?.includes("super_secret_feishu_xyz"));
  const kvRows = db.prepare("SELECT value FROM plugin_kv_storage").all() as Array<{ value: string }>;
  assert.ok(kvRows.every((r) => !r.value.includes("super_secret_feishu_xyz")));

  // Reconnect and foreground return while receiveMessages=false must NOT open a WebSocket
  await host.sendCommand("feishu", { type: "reconnect" });
  host.setForegroundActive(false);
  host.setForegroundActive(true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(wsEndpointCalls, 0);
  assert.equal(wsSocket, undefined);
  assert.equal((host.snapshot("feishu").state as any).connectionState, "configured_idle");

  // Explicitly enable inbound listening to exercise routing, reactions, and voice alerts
  await host.sendCommand("feishu", { type: "set_receive_messages", enabled: true });
  await new Promise((r) => setTimeout(r, 30));
  const connSnap = host.snapshot("feishu");
  assert.equal((connSnap.state as any).connectionState, "connected");
  assert.equal((connSnap.state as any).receiveMessages, true);
  assert.equal(wsEndpointCalls, 1);
  assert.ok(wsSocket);

  // Helper to push a Feishu event into the live WebSocket
  const pushEvent = async (eventObj: Record<string, unknown>) => {
    wsSocket!.pushServerMessage(
      encodeFrame({
        seqId: BigInt(sentOutbound.length + 1),
        logId: 1n,
        service: 99,
        method: PBBP2_METHOD_DATA,
        headers: [{ key: "type", value: "event" }],
        payload: new TextEncoder().encode(JSON.stringify(eventObj)),
      }),
    );
    await new Promise((r) => setTimeout(r, 50));
  };

  beforeAnswer = async () => {
    const tools = host.contribution({
      taskId: "feishu_turn",
      workspaceRoot: tempDir,
      approvalMode: "local_auto",
      commandTimeoutMs: 5000,
    }).tools;
    const send = tools.find((tool) => tool.name === "feishu_send_message")!;
    for (const target of [{ receiveId: "oc_p2p_1" }, { replyToMessageId: "om_p2p_1" }, { receiveId: "ou_user", receiveIdType: "open_id" }]) {
      const decision = await host.ai.evaluateToolCall({
        channel: "task", toolName: send.name, approvalMode: "ask",
        sessionId: botRuns.at(-1)?.options?.sessionId,
        arguments: { ...target, text: "收到" },
      });
      assert.equal(decision?.code, "ERR_FEISHU_USE_TURN_REPLY");
    }
    assert.equal(await host.ai.evaluateToolCall({
      channel: "task", toolName: send.name, approvalMode: "local_auto",
      sessionId: botRuns.at(-1)?.options?.sessionId,
      arguments: { receiveId: "oc_team", text: "转发到研发群" },
    }), undefined);
    await send.execute("forward", { receiveId: "oc_team", text: "转发到研发群" }, new AbortController().signal);
  };
  // 3. P2P multimodal image drives BOT + multi-turn sessionId reuse + /new rotation
  await pushEvent({
    header: { event_id: "e_p2p_1", event_type: "im.message.receive_v1" },
    event: {
      sender: { sender_type: "user", sender_id: { open_id: "ou_user" } },
      message: {
        message_id: "om_p2p_1",
        chat_id: "oc_p2p_1",
        chat_type: "p2p",
        message_type: "post",
        content: JSON.stringify({
          zh_cn: { content: [[{ tag: "text", text: "看看" }, { tag: "img", image_key: "img_user_1" }]] },
        }),
      },
    },
  });
  assert.equal(botRuns.length, 1);
  assert.equal(botRuns[0]?.options?.images?.length, 1);
  const firstSession = botRuns[0]?.options?.sessionId;
  assert.ok(firstSession?.endsWith("_s1"));
  beforeAnswer = undefined;
  assert.deepEqual(sentOutbound.map((s) => s.body.receive_id ?? s.url.split("/").slice(-2).join("/")), [
    "oc_team",
    "om_p2p_1/reply",
  ]);

  // Follow-up in same p2p reuses same sessionId
  await pushEvent({
    header: { event_id: "e_p2p_2", event_type: "im.message.receive_v1" },
    event: {
      sender: { sender_type: "user", sender_id: { open_id: "ou_user" } },
      message: {
        message_id: "om_p2p_2",
        chat_id: "oc_p2p_1",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "继续刚才的话题" }),
      },
    },
  });
  assert.equal(botRuns.length, 2);
  assert.equal(botRuns[1]?.options?.sessionId, firstSession);

  // /new resets session sequence without calling LLM
  await pushEvent({
    header: { event_id: "e_p2p_new", event_type: "im.message.receive_v1" },
    event: {
      sender: { sender_type: "user", sender_id: { open_id: "ou_user" } },
      message: {
        message_id: "om_p2p_new",
        chat_id: "oc_p2p_1",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "/new" }),
      },
    },
  });
  assert.equal(botRuns.length, 2);

  await pushEvent({
    header: { event_id: "e_p2p_3", event_type: "im.message.receive_v1" },
    event: {
      sender: { sender_type: "user", sender_id: { open_id: "ou_user" } },
      message: {
        message_id: "om_p2p_3",
        chat_id: "oc_p2p_1",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "新会话你好" }),
      },
    },
  });
  assert.equal(botRuns.length, 3);
  assert.ok(botRuns[2]?.options?.sessionId?.endsWith("_s2"));

  // 4. Group non-@bot triggers voice alert on urgent text, NOT BOT
  await pushEvent({
    header: { event_id: "e_grp_plain", event_type: "im.message.receive_v1" },
    event: {
      sender: { sender_type: "user", sender_id: { open_id: "ou_colleague" } },
      message: {
        message_id: "om_grp_plain",
        chat_id: "oc_team",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "紧急：测试服挂了" }),
      },
    },
  });
  assert.equal(botRuns.length, 3);
  assert.equal(spokenAlerts.length, 1);

  // 5. Group @bot drives BOT under global ask mode -> explains approval block
  globalApprovalMode = "ask";
  await pushEvent({
    header: { event_id: "e_grp_at", event_type: "im.message.receive_v1" },
    event: {
      sender: { sender_type: "user", sender_id: { open_id: "ou_colleague" } },
      message: {
        message_id: "om_grp_at",
        chat_id: "oc_team",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1 帮我部署" }),
        mentions: [{ key: "@_user_1", name: "LOOI Bot", id: { open_id: "ou_looi_bot" } }],
      },
    },
  });
  assert.equal(botRuns.length, 4);
  const lastReplyBody = JSON.stringify(sentOutbound[sentOutbound.length - 1]);
  assert.ok(lastReplyBody.includes("任务审批模式"));
  assert.ok(lastReplyBody.includes("control_home_device"));
  assert.ok(!lastReplyBody.includes("undefined"));

  // /new error never poisons botQueueChain for subsequent p2p turns
  await pushEvent({
    header: { event_id: "e_p2p_new_recover", event_type: "im.message.receive_v1" },
    event: {
      sender: { sender_type: "user", sender_id: { open_id: "ou_user" } },
      message: {
        message_id: "om_p2p_new_rec",
        chat_id: "oc_p2p_1",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "/reset" }),
      },
    },
  });
  await pushEvent({
    header: { event_id: "e_p2p_after_reset", event_type: "im.message.receive_v1" },
    event: {
      sender: { sender_type: "user", sender_id: { open_id: "ou_user" } },
      message: {
        message_id: "om_p2p_after_reset",
        chat_id: "oc_p2p_1",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "reset 之后还能继续回" }),
      },
    },
  });
  assert.equal(botRuns.length, 5);

  // 6. Dual-loop tools + voice schema validation + interceptToolCall + upload image/file + DAG service
  const contrib = host.contribution({
    taskId: "t_1",
    workspaceRoot: tempDir,
    approvalMode: "local_auto",
    commandTimeoutMs: 5000,
  });
  const sendTool = contrib.tools.find((tool) => tool.name === "feishu_send_message")!;
  const feishuTaskTools = contrib.tools.filter((tool) => tool.name.startsWith("feishu_"));
  assert.deepEqual(
    feishuTaskTools.map((tool) => tool.name).sort(),
    ["feishu_read_inbox", "feishu_send_message"],
  );
  assert.ok(feishuTaskTools.every((tool) => tool.exposure === "deferred"));
  assert.ok(contrib.skillPaths.some((p) => fs.existsSync(p)));
  assert.deepEqual(
    host.ai.voiceTools().filter((v) => v.name.startsWith("feishu_")),
    [],
    "Feishu plugin must not crowd voice channel tools; delegate_task routes to taskTools",
  );
  for (const tt of feishuTaskTools) {
    const props = (tt.parameters as { properties?: Record<string, { type?: string }> }).properties ?? {};
    for (const [key, propSchema] of Object.entries(props)) {
      if (Array.isArray((propSchema as any).enum)) {
        assert.equal(propSchema.type, "string", `${tt.name}.${key} enum must declare type="string"`);
      }
    }
  }
  const imgLocal = path.join(tempDir, "out.png");
  fs.writeFileSync(imgLocal, TINY_PNG_BYTES);
  const sendRes: any = await sendTool.execute(
    "call_1",
    { receiveId: "oc_team", markdown: "结果如下", imagePath: imgLocal },
    new AbortController().signal,
  );
  assert.equal(sendRes.isError, false);
  assert.ok(sentOutbound.some((s) => s.body.msg_type === "image"));

  const inboxTool = feishuTaskTools.find((tool) => tool.name === "feishu_read_inbox")!;
  const inboxOut: any = await inboxTool.execute("call_inbox_1", { chatId: "oc_team" }, new AbortController().signal);
  const inboxRes = inboxOut.details;
  assert.ok(inboxRes.items.every((item: { chatId: string }) => item.chatId === "oc_team"));
  assert.equal(inboxRes.source, "inbox");
  assert.ok(inboxRes.items.length >= 2);
  const latestOut: any = await inboxTool.execute("call_inbox_2", { chatId: "oc_team", pageSize: 1 }, new AbortController().signal);
  const latest = latestOut.details;
  assert.deepEqual(latest.items, inboxRes.items.slice(-1));
  assert.equal(latest.hasMore, true);

  const guardAsk = await host.ai.evaluateToolCall({
    channel: "voice",
    toolName: "feishu_send_message",
    approvalMode: "ask",
    arguments: { receiveId: "oc_team", text: "hi" },
  });
  assert.equal(guardAsk?.decision, "ask");

  const guardCheckOnly = await host.ai.evaluateToolCall({
    channel: "task",
    toolName: "feishu_send_message",
    approvalMode: "yolo",
    arguments: { receiveId: "oc_team", text: "hi" },
    scheduleExecutionPolicy: "check_only",
  });
  assert.equal(guardCheckOnly?.decision, "deny");
  assert.equal(guardCheckOnly?.code, "ERR_FEISHU_CHECK_ONLY_DENIED");

  assert.ok(consumerService);
  assert.equal(consumerService.isConnected(), true);
  const chats = await consumerService.listChats({ pageSize: 5 });
  assert.equal(chats.items[0]?.chatId, "oc_team");

  const pushText = (messageId: string) => pushEvent({
    header: { event_id: `e_${messageId}`, event_type: "im.message.receive_v1" },
    event: {
      sender: { sender_type: "user", sender_id: { open_id: "ou_user" } },
      message: {
        message_id: messageId, chat_id: "oc_p2p_1", chat_type: "p2p",
        message_type: "text", content: JSON.stringify({ text: messageId }),
      },
    },
  });

  await t.test("acknowledges queued messages immediately and cleans up each delivered reply", async () => {
    const answer = Promise.withResolvers<void>();
    const lateReaction = Promise.withResolvers<Response>();
    const firstReply = Promise.withResolvers<Response>();
    const firstReplyStarted = Promise.withResolvers<void>();
    beforeAnswer = () => answer.promise;
    overrideResponse = async (pathname) => {
      if (pathname.endsWith("/om_second/reactions")) return lateReaction.promise;
      if (pathname.endsWith("/om_first/reply")) {
        firstReplyStarted.resolve();
        return firstReply.promise;
      }
    };
    const prefix = "/open-apis/im/v1/messages";
    const start = reactionRequests.length;
    await pushText("om_first");
    await pushText("om_second");
    assert.deepEqual(reactionRequests.slice(start), [
      `POST ${prefix}/om_first/reactions`, `POST ${prefix}/om_second/reactions`,
    ]);
    assert.ok(botRuns.at(-1)?.prompt.includes("om_first"));
    assert.ok(!sentOutbound.some((s) => s.url.includes("/om_first/reply")));
    answer.resolve();
    await firstReplyStarted.promise;
    assert.ok(!reactionRequests.some((req) => req.startsWith("DELETE") && req.includes("om_first")));
    firstReply.resolve(Response.json({ code: 0, data: { message_id: "om_first_reply" } }));
    // A third event passes through the same serial queue while the second add is pending.
    await pushText("om_third");
    assert.ok(sentOutbound.some((s) => s.url.includes("/om_second/reply")));
    assert.ok(sentOutbound.some((s) => s.url.includes("/om_third/reply")));
    assert.ok(reactionRequests.includes(`DELETE ${prefix}/om_first/reactions/reaction%2Fom_first`));
    lateReaction.resolve(Response.json({ code: 0, data: { reaction_id: "late-id" } }));
    await t.waitFor(() => assert.equal(reactionRequests.at(-1), `DELETE ${prefix}/om_second/reactions/late-id`));
    assert.ok(!reactionRequests.some((req) => req.includes("om_grp_plain")));
    beforeAnswer = undefined;
    overrideResponse = undefined;
  });

  await t.test("cleans the original message after a successful chat-level reply", async () => {
    const receipt = Promise.withResolvers<Response>();
    const fallbackStarted = Promise.withResolvers<void>();
    overrideResponse = async (pathname, init) => {
      if (pathname.endsWith("/om_fallback/reply")) {
        return Response.json({ code: 230001, msg: "reply rejected" });
      }
      if (init?.method === "POST" && pathname.endsWith("/messages")) {
        fallbackStarted.resolve();
        return receipt.promise;
      }
    };
    await pushText("om_fallback");
    await fallbackStarted.promise;
    const cleanup = "DELETE /open-apis/im/v1/messages/om_fallback/reactions/reaction%2Fom_fallback";
    assert.ok(!reactionRequests.includes(cleanup));
    receipt.resolve(Response.json({ code: 0, data: { message_id: "om_chat_reply" } }));
    await t.waitFor(() => assert.ok(reactionRequests.includes(cleanup)));
    overrideResponse = undefined;
  });

  await t.test("keeps the reaction when every reply attempt fails", async () => {
    const attempts: string[] = [];
    overrideResponse = async (pathname, init) => {
      if (pathname.endsWith("/reply") || (init?.method === "POST" && pathname.endsWith("/messages"))) {
        attempts.push(pathname);
        return Response.json({ code: 230001, msg: "send rejected" });
      }
    };
    await pushText("om_failed");
    assert.equal(attempts.length, 3);
    assert.deepEqual(reactionRequests.filter((req) => req.includes("om_failed")), [
      "POST /open-apis/im/v1/messages/om_failed/reactions",
    ]);
    assert.equal(host.snapshot("feishu").lastError?.code, 230001);
    overrideResponse = undefined;
  });

  await t.test("reaction rejections leave bot replies and subsequent turns operational", async () => {
    overrideResponse = async (pathname, init) => {
      if (pathname.endsWith("/om_no_add/reactions") || init?.method === "DELETE") {
        return Response.json({ code: 99991672, msg: "reaction rejected" });
      }
    };
    await pushText("om_no_add");
    await pushText("om_no_remove");
    await pushText("om_after");
    for (const id of ["om_no_add", "om_no_remove", "om_after"]) {
      assert.ok(sentOutbound.some((s) => s.url.endsWith(`/${id}/reply`)));
    }
    assert.ok(!reactionRequests.some((req) => req.startsWith("DELETE") && req.includes("om_no_add")));
    assert.ok(reactionRequests.some((req) => req.endsWith("/om_no_remove/reactions/reaction%2Fom_no_remove")));
    overrideResponse = undefined;
  });

  await t.test("keeps confirmed scope failures for the homepage and clears them after a successful retry", async () => {
    const cmd = "lark-cli im +chat-messages-list --as bot";
    const source = JSON.stringify({ ok: false, error: { type: "authorization", code: 99991672,
      message: "Access denied", missing_scopes: ["im:message.group_msg"] } });
    host.reportGuestCommand(cmd, 3, source);
    const events: Extract<PluginEvent, { type: "permission_changed" }>[] = [];
    const off = host.subscribe(event => {
      if (event.type === "permission_changed" && event.operation === "feishu.cli.im.+chat-messages-list") events.push(event);
    });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.request?.actor, "admin");
    assert.match(events[0]!.request!.copyText["zh-CN"], /im:message.group_msg/);
    assert.equal(new URL(events[0]!.request!.url).hostname, "open.feishu.cn");
    const initial = updatePermissionPrompts([], events[0]!);
    const dismissed = initial.map(item => ({ ...item, dismissed: true }));
    assert.deepEqual(updatePermissionPrompts(dismissed, events[0]!), dismissed);
    host.reportGuestCommand(cmd + " --dry-run", 0, "");
    assert.equal(events.length, 1);
    host.reportGuestCommand(cmd, 0, "");
    assert.deepEqual(updatePermissionPrompts(dismissed, events[1]!), []);
    host.reportGuestCommand(cmd, 3, JSON.stringify({ ok: false, error: {
      type: "authorization", subtype: "missing_scope", identity: "bot",
      missing_scopes: ["im:message.group_msg"], message: "Missing bot scope",
    } }));
    assert.deepEqual(events[2]?.request?.scopes, ["im:message.group_msg"]);
    assert.equal(events[2]?.request?.actor, "admin");
    off();
  });

  const clearedState = await host.sendCommand("feishu", { type: "clear_credentials" });
  assert.equal(cliOperations.at(-1)?.operation, "clear");
  assert.equal((clearedState as any).connectionState, "unconfigured");
  assert.equal((clearedState as any).receiveMessages, false);
  assert.equal((clearedState as any).hasAppSecret, false);
  assert.equal(vault.dump()["plugin.feishu"], undefined);

  await host.close();
  assert.equal(wsSocket!.closed, true);
});

test("registration protocol helpers cover RFC 8628 begin/poll, HTTP 400 pending/slow_down, symmetric brand switch, and redaction", async () => {
  assert.equal(resolveFeishuAccountsDomain("feishu"), "https://accounts.feishu.cn");
  assert.equal(resolveFeishuAccountsDomain("lark"), "https://accounts.larksuite.com");
  assert.equal(resolveFeishuAppLinkDomain("feishu"), "https://applink.feishu.cn");
  assert.equal(resolveFeishuAppLinkDomain("lark"), "https://applink.larksuite.com");

  const decorated = decorateFeishuQrUrl("https://open.feishu.cn/page/launcher?user_code=ABCD-1234", {
    namePreset: "LOOI",
  });
  const parsedQr = new URL(decorated);
  assert.equal(parsedQr.searchParams.get("user_code"), "ABCD-1234");
  assert.equal(parsedQr.searchParams.get("from"), "sdk");
  assert.equal(parsedQr.searchParams.get("tp"), "sdk");
  assert.equal(parsedQr.searchParams.get("source"), "super-looi");
  assert.equal(parsedQr.searchParams.get("name"), "LOOI");

  const feishuAppLink = buildFeishuAppLinkUrl(decorated, "feishu");
  const parsedFeishuAppLink = new URL(feishuAppLink);
  assert.equal(parsedFeishuAppLink.origin, "https://applink.feishu.cn");
  assert.equal(parsedFeishuAppLink.pathname, "/client/web_url/open");
  assert.equal(parsedFeishuAppLink.searchParams.get("mode"), "window");
  assert.equal(parsedFeishuAppLink.searchParams.get("url"), decorated);
  assert.equal(buildFeishuAppLinkUrl(feishuAppLink, "feishu"), feishuAppLink);

  const larkDecorated = decorateFeishuQrUrl("https://open.larksuite.com/page/launcher?user_code=LARK-9999", {
    namePreset: "LOOI",
  });
  const larkAppLink = buildFeishuAppLinkUrl(larkDecorated, "lark");
  const parsedLarkAppLink = new URL(larkAppLink);
  assert.equal(parsedLarkAppLink.origin, "https://applink.larksuite.com");
  assert.equal(parsedLarkAppLink.pathname, "/client/web_url/open");
  assert.equal(parsedLarkAppLink.searchParams.get("mode"), "window");
  assert.equal(parsedLarkAppLink.searchParams.get("url"), larkDecorated);
  assert.equal(buildFeishuAppLinkUrl("  ", "feishu"), "");

  assert.throws(
    () => decorateFeishuQrUrl("javascript:alert(1)"),
    (err: any) => err instanceof PluginKernelError && err.code === "ERR_FEISHU_INVALID_QR_URL",
  );

  // Begin parses both expire_in and expires_in and verifies form-urlencoded payload
  const seenBeginBodies: string[] = [];
  const beginRes = await beginFeishuRegistration({
    domain: "lark",
    namePreset: "LOOI",
    fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(input), "https://accounts.larksuite.com/oauth/v1/app/registration");
      assert.equal((init?.headers as Record<string, string> | undefined)?.["content-type"], "application/x-www-form-urlencoded");
      seenBeginBodies.push(String(init?.body ?? ""));
      return new Response(
        JSON.stringify({
          device_code: "dev_code_secret_1",
          verification_uri_complete: "https://open.larksuite.com/page/launcher?user_code=LARK-9999",
          expire_in: 1800,
          interval: 7,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch,
  });
  assert.ok(seenBeginBodies[0]?.includes("action=begin"));
  assert.ok(seenBeginBodies[0]?.includes("archetype=PersonalAgent"));
  assert.ok(seenBeginBodies[0]?.includes("auth_method=client_secret"));
  assert.ok(seenBeginBodies[0]?.includes("request_user_info=open_id"));
  assert.equal(beginRes.domain, "lark");
  assert.equal(beginRes.deviceCode, "dev_code_secret_1");
  assert.equal(beginRes.userCode, "LARK-9999");
  assert.equal(beginRes.intervalSec, 7);
  assert.equal(beginRes.expiresInSec, 1800);

  // HTTP 400 JSON authorization_pending & slow_down
  const pendingRes = await pollFeishuRegistration({
    domain: "feishu",
    deviceCode: "dev_code_secret_1",
    fetcher: (async () =>
      new Response(JSON.stringify({ error: "authorization_pending" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      })) as typeof fetch,
  });
  assert.deepEqual(pendingRes, { kind: "pending" });

  const slowDownRes = await pollFeishuRegistration({
    domain: "feishu",
    deviceCode: "dev_code_secret_1",
    fetcher: (async () =>
      new Response(JSON.stringify({ error: "slow_down" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      })) as typeof fetch,
  });
  assert.deepEqual(slowDownRes, { kind: "slow_down" });

  // Symmetric tenant_brand domain switching
  const switchToLark = await pollFeishuRegistration({
    domain: "feishu",
    deviceCode: "dev_code_secret_1",
    fetcher: (async () =>
      new Response(JSON.stringify({ user_info: { tenant_brand: "lark" } }), { status: 200 })) as typeof fetch,
  });
  assert.deepEqual(switchToLark, { kind: "switch_domain", domain: "lark" });

  const switchToFeishu = await pollFeishuRegistration({
    domain: "lark",
    deviceCode: "dev_code_secret_1",
    fetcher: (async () =>
      new Response(JSON.stringify({ user_info: { tenant_brand: "feishu" } }), { status: 200 })) as typeof fetch,
  });
  assert.deepEqual(switchToFeishu, { kind: "switch_domain", domain: "feishu" });

  // Terminal denied / expired / partial credentials
  const deniedRes = await pollFeishuRegistration({
    domain: "feishu",
    deviceCode: "dev_code_secret_1",
    fetcher: (async () =>
      new Response(
        JSON.stringify({ error: "access_denied", error_description: "User rejected dev_code_secret_1" }),
        { status: 400 },
      )) as typeof fetch,
  });
  assert.equal(deniedRes.kind, "failed");
  if (deniedRes.kind === "failed") {
    assert.equal(deniedRes.status, "denied");
    assert.equal(deniedRes.failure.code, "access_denied");
    assert.ok(!deniedRes.failure.reason.includes("dev_code_secret_1"));
    assert.ok(deniedRes.failure.reason.includes("[redacted]"));
  }

  const expiredRes = await pollFeishuRegistration({
    domain: "feishu",
    deviceCode: "dev_code_secret_1",
    fetcher: (async () =>
      new Response(JSON.stringify({ error: "expired_token" }), { status: 400 })) as typeof fetch,
  });
  assert.equal(expiredRes.kind, "failed");
  if (expiredRes.kind === "failed") {
    assert.equal(expiredRes.status, "expired");
    assert.equal(expiredRes.failure.code, "expired_token");
  }

  const partialRes = await pollFeishuRegistration({
    domain: "feishu",
    deviceCode: "dev_code_secret_1",
    fetcher: (async () =>
      new Response(JSON.stringify({ client_id: "cli_partial" }), { status: 200 })) as typeof fetch,
  });
  assert.equal(partialRes.kind, "failed");
  if (partialRes.kind === "failed") {
    assert.equal(partialRes.failure.code, "ERR_FEISHU_INVALID_RESPONSE");
  }

  // Success returns minted credentials (and honors tenant_brand when returned in the same payload)
  const okRes = await pollFeishuRegistration({
    domain: "feishu",
    deviceCode: "dev_code_secret_1",
    fetcher: (async () =>
      new Response(
        JSON.stringify({
          client_id: "cli_minted_1",
          client_secret: "sec_minted_1",
          user_info: { open_id: "ou_owner_1", tenant_brand: "lark" },
        }),
        { status: 200 },
      )) as typeof fetch,
  });
  assert.deepEqual(okRes, {
    kind: "authorized",
    domain: "lark",
    appId: "cli_minted_1",
    appSecret: "sec_minted_1",
    installerOpenId: "ou_owner_1",
  });

  // HTTP 200 non-JSON response yields ERR_FEISHU_INVALID_JSON instead of HTTP 200 code
  const badJsonRes = await pollFeishuRegistration({
    domain: "feishu",
    deviceCode: "dev_code_secret_1",
    fetcher: (async () => new Response("<html>gateway</html>", { status: 200 })) as typeof fetch,
  });
  assert.equal(badJsonRes.kind, "failed");
  if (badJsonRes.kind === "failed") {
    assert.equal(badJsonRes.failure.code, "ERR_FEISHU_INVALID_JSON");
  }

  // Network rejection preserves ERR_FEISHU_NETWORK and redacts deviceCode
  await assert.rejects(
    () =>
      pollFeishuRegistration({
        domain: "feishu",
        deviceCode: "dev_net_secret_xyz",
        fetcher: (async () => {
          throw new Error("socket reset dev_net_secret_xyz");
        }) as typeof fetch,
      }),
    (err: any) =>
      err instanceof PluginKernelError &&
      err.stage === "feishu.registration.poll" &&
      err.code === "ERR_FEISHU_NETWORK" &&
      !err.toFailure().reason.includes("dev_net_secret_xyz") &&
      err.toFailure().reason.includes("[redacted]"),
  );
});

test("FeishuPlugin one-click QR binding handles slow_down, transient network retry, cross-region switch, vault persistence, cancellation, and terminal failures", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-qr-e2e-"));
  const db = new DatabaseSync(":memory:");
  const vault = createMemoryVault();

  let wsSocket: MockWebSocketConnection | undefined;
  let wsEndpointCalls = 0;
  let pollStep = 0;
  let scenario: "success_with_switch" | "expired" | "denied" | "cancel_pending" = "success_with_switch";
  const pollHosts: string[] = [];
  const openApiHosts: string[] = [];

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/oauth/v1/app/registration")) {
      const bodyStr = String(init?.body ?? "");
      const params = new URLSearchParams(bodyStr);
      const action = params.get("action");
      const host = new URL(url).origin;

      if (action === "begin") {
        pollStep = 0;
        return new Response(
          JSON.stringify({
            device_code: "dev_qr_secret_999",
            user_code: "LOOI-8888",
            verification_uri_complete: "https://open.feishu.cn/page/launcher?user_code=LOOI-8888",
            expires_in: 3600,
            interval: 5,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (action === "poll") {
        pollHosts.push(host);
        pollStep += 1;

        if (scenario === "expired") {
          return new Response(JSON.stringify({ error: "expired_token" }), { status: 400 });
        }
        if (scenario === "denied") {
          return new Response(JSON.stringify({ error: "access_denied" }), { status: 400 });
        }
        if (scenario === "cancel_pending") {
          return new Response(JSON.stringify({ error: "authorization_pending" }), { status: 400 });
        }

        if (pollStep === 1) {
          return new Response(JSON.stringify({ error: "authorization_pending" }), { status: 400 });
        }
        if (pollStep === 2) {
          return new Response(JSON.stringify({ error: "slow_down" }), { status: 400 });
        }
        if (pollStep === 3) {
          throw new Error("temporary socket drop while switching apps");
        }
        if (pollStep === 4) {
          return new Response(JSON.stringify({ user_info: { tenant_brand: "lark" } }), { status: 200 });
        }
        assert.equal(host, "https://accounts.larksuite.com");
        return new Response(
          JSON.stringify({
            client_id: "cli_qr_lark_1",
            client_secret: "sec_qr_lark_secret_xyz",
            user_info: { open_id: "ou_installer_qr", tenant_brand: "lark" },
          }),
          { status: 200 },
        );
      }
    }

    const parsed = new URL(url);
    openApiHosts.push(parsed.origin);

    if (url.endsWith("/tenant_access_token/internal")) {
      return new Response(
        JSON.stringify({ code: 0, tenant_access_token: "t-qr-lark-tok", expire: 7200 }),
        { status: 200 },
      );
    }
    if (url.endsWith("/bot/v3/info")) {
      return new Response(
        JSON.stringify({ code: 0, bot: { app_name: "LOOI Lark Bot", open_id: "ou_lark_bot" } }),
        { status: 200 },
      );
    }
    if (url.endsWith("/callback/ws/endpoint")) {
      wsEndpointCalls += 1;
      return new Response(
        JSON.stringify({
          code: 0,
          data: { URL: "wss://ws.larksuite.com/v2?service_id=77", ClientConfig: { PingInterval: 120 } },
        }),
        { status: 200 },
      );
    }

    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;

  const cliCalls: Array<[string, string | undefined]> = [];
  const host = new PluginHost(
    db,
    [
      feishuDefinition({
        syncCli: async (op, account) => { cliCalls.push([op, account?.appId]); },
        fetcher: mockFetch,
        registrationPollDelayMs: () => 5,
      }),
    ],
    {
      vault,
      connectWebSocket: async () => {
        wsSocket = new MockWebSocketConnection();
        return wsSocket;
      },
      resolvePluginPaths: (id) => ({
        dataDir: path.join(tempDir, id),
        cacheDir: path.join(tempDir, id, "cache"),
      }),
    },
  );
  t.after(async () => {
    await host.close();
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  await host.startStartupPlugins();

  // 1. begin_registration returns immediately in "pending", never leaks device_code
  const beginSnapState = (await host.sendCommand("feishu", {
    type: "begin_registration",
    domain: "feishu",
  })) as any;
  assert.equal(beginSnapState.registration.status, "pending");
  assert.equal(beginSnapState.registration.userCode, "LOOI-8888");
  assert.ok(beginSnapState.registration.qrCodeUrl.includes("from=sdk"));
  assert.ok(beginSnapState.registration.qrCodeUrl.includes("name=LOOI"));
  assert.ok(!JSON.stringify(host.snapshot("feishu")).includes("dev_qr_secret_999"));

  // Wait for background polling + brand switch + connectConfigured to finish (defaults to configured_idle)
  for (let i = 0; i < 60; i++) {
    const snap = host.snapshot("feishu");
    if ((snap.state as any).connectionState === "configured_idle") break;
    await new Promise((r) => setTimeout(r, 15));
  }

  const idleSnap = host.snapshot("feishu");
  const st = idleSnap.state as any;
  assert.equal(st.connectionState, "configured_idle");
  assert.equal(st.receiveMessages, false);
  assert.equal(wsEndpointCalls, 0);
  assert.equal(wsSocket, undefined);
  assert.equal(st.domain, "lark");
  assert.equal(st.appId, "cli_qr_lark_1");
  assert.equal(st.hasAppSecret, true);
  assert.equal(st.botName, "LOOI Lark Bot");
  assert.equal(st.registration.status, "succeeded");
  assert.equal(st.registration.domain, "lark");
  assert.ok(!JSON.stringify(idleSnap).includes("sec_qr_lark_secret_xyz"));
  assert.ok(!JSON.stringify(idleSnap).includes("dev_qr_secret_999"));
  assert.ok(vault.dump()["plugin.feishu"]?.includes("sec_qr_lark_secret_xyz"));
  const kvRows = db.prepare("SELECT value FROM plugin_kv_storage").all() as Array<{ value: string }>;
  assert.ok(kvRows.every((r) => !r.value.includes("sec_qr_lark_secret_xyz") && !r.value.includes("dev_qr_secret_999")));
  assert.equal(pollHosts[0], "https://accounts.feishu.cn");
  assert.equal(pollHosts[pollHosts.length - 1], "https://accounts.larksuite.com");
  assert.ok(openApiHosts.every((origin) => origin === "https://open.larksuite.com"));

  // Explicitly enable listening -> connects WebSocket
  await host.sendCommand("feishu", { type: "set_receive_messages", enabled: true });
  for (let i = 0; i < 40; i++) {
    if ((host.snapshot("feishu").state as any).connectionState === "connected") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal((host.snapshot("feishu").state as any).connectionState, "connected");
  assert.equal(wsEndpointCalls, 1);
  assert.ok(wsSocket);

  // 2. expired_token surfaces terminal "expired" state without erasing existing credentials
  scenario = "expired";
  await host.sendCommand("feishu", { type: "begin_registration", domain: "feishu" });
  for (let i = 0; i < 40; i++) {
    if ((host.snapshot("feishu").state as any).registration?.status === "expired") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal((host.snapshot("feishu").state as any).registration?.status, "expired");
  assert.equal(host.snapshot("feishu").lastError?.code, "expired_token");
  assert.equal((host.snapshot("feishu").state as any).appId, "cli_qr_lark_1");

  // 3. access_denied surfaces terminal "denied" state
  scenario = "denied";
  await host.sendCommand("feishu", { type: "begin_registration", domain: "feishu" });
  for (let i = 0; i < 40; i++) {
    if ((host.snapshot("feishu").state as any).registration?.status === "denied") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal((host.snapshot("feishu").state as any).registration?.status, "denied");
  assert.equal(host.snapshot("feishu").lastError?.code, "access_denied");

  // 4. cancel_registration clears state and aborts polling
  scenario = "cancel_pending";
  await host.sendCommand("feishu", { type: "begin_registration", domain: "feishu" });
  assert.equal((host.snapshot("feishu").state as any).registration?.status, "pending");
  await host.sendCommand("feishu", { type: "cancel_registration" });
  assert.equal((host.snapshot("feishu").state as any).registration, undefined);
  assert.equal(host.snapshot("feishu").lastError, undefined);
  const pollCountAfterCancel = pollHosts.length;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(pollHosts.length, pollCountAfterCancel);

  // 5. Invalid save_credentials during pending QR flow does NOT abort the active QR registration
  await host.sendCommand("feishu", { type: "begin_registration", domain: "feishu" });
  assert.equal((host.snapshot("feishu").state as any).registration?.status, "pending");
  await assert.rejects(
    () =>
      host.sendCommand("feishu", {
        type: "save_credentials",
        domain: "feishu",
        appId: "   ",
        appSecret: "sec_unused",
      }),
    (err: any) => err?.code === "ERR_FEISHU_INVALID_APP_ID",
  );
  assert.equal((host.snapshot("feishu").state as any).registration?.status, "pending");

  // 6. Valid save_credentials during pending QR flow cancels QR registration and resets receiveMessages
  await host.sendCommand("feishu", {
    type: "save_credentials",
    domain: "feishu",
    appId: "cli_manual_override",
    appSecret: "sec_manual_override",
  });
  assert.equal((host.snapshot("feishu").state as any).registration, undefined);
  assert.equal((host.snapshot("feishu").state as any).appId, "cli_manual_override");
  assert.equal((host.snapshot("feishu").state as any).receiveMessages, false);
  assert.equal((host.snapshot("feishu").state as any).connectionState, "configured_idle");
  assert.deepEqual(cliCalls.slice(-2), [["clear", undefined], ["enable", "cli_manual_override"]]);

  // 7. begin_registration is rejected cleanly after stop() (host.setEnabled(false))
  await host.setEnabled("feishu", false);
  assert.deepEqual(cliCalls.at(-1), ["disable", undefined]);
  await assert.rejects(
    () => host.sendCommand("feishu", { type: "begin_registration", domain: "feishu" }),
    (err: any) => err?.code === "ERR_PLUGIN_DISABLED" || err?.code === "ERR_PLUGIN_SCOPE_DISPOSED",
  );

  await host.close();
  assert.equal(wsSocket!.closed, true);
});

test("FeishuPlugin wakes QR poll immediately on foreground return and preserves ERR_FEISHU_NETWORK after 5 consecutive failures", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-qr-wake-"));
  const db = new DatabaseSync(":memory:");
  const vault = createMemoryVault();

  let wsSocket: MockWebSocketConnection | undefined;
  let mode: "wake_authorize" | "net_fail" = "wake_authorize";
  let netFailures = 0;

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/oauth/v1/app/registration")) {
      const params = new URLSearchParams(String(init?.body ?? ""));
      const action = params.get("action");
      if (action === "begin") {
        netFailures = 0;
        return new Response(
          JSON.stringify({
            device_code: "dev_wake_secret_1",
            user_code: "WAKE-1111",
            verification_uri_complete: "https://open.feishu.cn/page/launcher?user_code=WAKE-1111",
            expires_in: 3600,
            interval: 60,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (action === "poll") {
        if (mode === "net_fail") {
          netFailures += 1;
          throw new Error(`network unreachable attempt ${netFailures}`);
        }
        return new Response(
          JSON.stringify({
            client_id: "cli_wake_ok",
            client_secret: "sec_wake_ok",
            user_info: { open_id: "ou_wake_user", tenant_brand: "feishu" },
          }),
          { status: 200 },
        );
      }
    }
    if (url.endsWith("/tenant_access_token/internal")) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: "t-wake", expire: 7200 }), {
        status: 200,
      });
    }
    if (url.endsWith("/bot/v3/info")) {
      return new Response(
        JSON.stringify({ code: 0, bot: { app_name: "Wake Bot", open_id: "ou_wake_bot" } }),
        { status: 200 },
      );
    }
    if (url.endsWith("/callback/ws/endpoint")) {
      wakeWsEndpointCalls += 1;
      return new Response(
        JSON.stringify({
          code: 0,
          data: { URL: "wss://ws.feishu.cn/v2?service_id=88", ClientConfig: { PingInterval: 120 } },
        }),
        { status: 200 },
      );
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;

  let delayMode: "long" | "short" = "long";
  let wakeWsEndpointCalls = 0;
  const host = new PluginHost(
    db,
    [
      feishuDefinition({
        syncCli: async () => {},
        fetcher: mockFetch,
        registrationPollDelayMs: () => (delayMode === "long" ? 60_000 : 2),
      }),
    ],
    {
      vault,
      connectWebSocket: async () => {
        wsSocket = new MockWebSocketConnection();
        return wsSocket;
      },
      resolvePluginPaths: (id) => ({
        dataDir: path.join(tempDir, id),
        cacheDir: path.join(tempDir, id, "cache"),
      }),
    },
  );
  t.after(async () => {
    await host.close();
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  await host.startStartupPlugins();

  // 1. With a 60s poll timer, transitioning background -> foreground triggers an immediate poll and settles in configured_idle in < 500ms without opening WebSocket
  const startedAt = Date.now();
  await host.sendCommand("feishu", { type: "begin_registration", domain: "feishu" });
  await new Promise((r) => setTimeout(r, 10));
  host.setForegroundActive(false);
  host.setForegroundActive(true);
  for (let i = 0; i < 30; i++) {
    if ((host.snapshot("feishu").state as any).connectionState === "configured_idle") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal((host.snapshot("feishu").state as any).connectionState, "configured_idle");
  assert.equal((host.snapshot("feishu").state as any).receiveMessages, false);
  assert.equal((host.snapshot("feishu").state as any).appId, "cli_wake_ok");
  assert.equal(wsSocket, undefined);
  assert.equal(wakeWsEndpointCalls, 0);
  assert.ok(Date.now() - startedAt < 500);

  // 2. Five consecutive transient network failures stop with exact stage + ERR_FEISHU_NETWORK
  mode = "net_fail";
  delayMode = "short";
  await host.sendCommand("feishu", { type: "begin_registration", domain: "feishu" });
  for (let i = 0; i < 60; i++) {
    if ((host.snapshot("feishu").state as any).registration?.status === "error") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  const errSnap = host.snapshot("feishu");
  assert.equal(netFailures, 5);
  assert.equal((errSnap.state as any).registration?.status, "error");
  assert.equal((errSnap.state as any).registration?.error?.stage, "feishu.registration.poll");
  assert.equal((errSnap.state as any).registration?.error?.code, "ERR_FEISHU_NETWORK");
  assert.equal(errSnap.lastError?.stage, "feishu.registration.poll");
  assert.equal(errSnap.lastError?.code, "ERR_FEISHU_NETWORK");

  // 3. Vault write failure in onAuthorized preserves existing storage and redacts appSecret
  mode = "wake_authorize";
  const throwingVault: Vault = {
    get: (key) => vault.get(key),
    set: (_key, value) => {
      throw new Error(`keychain locked while storing ${value}`);
    },
    remove: (key) => vault.remove(key),
  };
  const errDb = new DatabaseSync(":memory:");
  const errTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-vault-err-"));
  const errHost = new PluginHost(
    errDb,
    [
      feishuDefinition({
        syncCli: async () => {},
        fetcher: mockFetch,
        registrationPollDelayMs: () => 2,
      }),
    ],
    {
      vault: throwingVault,
      connectWebSocket: async () => new MockWebSocketConnection(),
      resolvePluginPaths: (id) => ({
        dataDir: path.join(errTempDir, id),
        cacheDir: path.join(errTempDir, id, "cache"),
      }),
    },
  );
  t.after(async () => {
    await errHost.close();
    errDb.close();
    fs.rmSync(errTempDir, { recursive: true, force: true });
  });
  await errHost.startStartupPlugins();
  await errHost.sendCommand("feishu", { type: "begin_registration", domain: "feishu" });
  for (let i = 0; i < 60; i++) {
    if ((errHost.snapshot("feishu").state as any).registration?.status === "error") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  const vaultErrSnap = errHost.snapshot("feishu");
  assert.equal((vaultErrSnap.state as any).appId, "");
  assert.equal((vaultErrSnap.state as any).registration?.status, "error");
  assert.ok(!vaultErrSnap.lastError?.reason.includes("sec_wake_ok"));
  assert.ok(vaultErrSnap.lastError?.reason.includes("[redacted]"));

  await host.close();
  assert.equal(wsSocket, undefined);
});

test("FeishuPlugin self-test send targets installerOpenId or recent p2p, populates group chatName, and resets on credential change", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-self-test-"));
  const db = new DatabaseSync(":memory:");
  const vault = createMemoryVault();

  let wsSocket: MockWebSocketConnection | undefined;
  const sentRequests: Array<{ receiveIdType: string; receiveId: string; text: string }> = [];

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/oauth/v1/app/registration")) {
      const params = new URLSearchParams(String(init?.body ?? ""));
      if (params.get("action") === "begin") {
        return new Response(
          JSON.stringify({
            device_code: "dev_self_test_1",
            user_code: "SELF-1234",
            verification_uri_complete: "https://open.feishu.cn/page/launcher?user_code=SELF-1234",
            expires_in: 3600,
            interval: 5,
          }),
          { status: 200 },
        );
      }
      if (params.get("action") === "poll") {
        return new Response(
          JSON.stringify({
            client_id: "cli_qr_self_1",
            client_secret: "sec_qr_self_1",
            user_info: { open_id: "ou_installer_self", tenant_brand: "feishu" },
          }),
          { status: 200 },
        );
      }
    }
    if (url.endsWith("/tenant_access_token/internal")) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: "t-self", expire: 7200 }), {
        status: 200,
      });
    }
    if (url.endsWith("/bot/v3/info")) {
      return new Response(
        JSON.stringify({ code: 0, bot: { app_name: "Self Test Bot", open_id: "ou_bot_self" } }),
        { status: 200 },
      );
    }
    if (url.endsWith("/callback/ws/endpoint")) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: { URL: "wss://ws.feishu.cn/v2?service_id=99", ClientConfig: { PingInterval: 120 } },
        }),
        { status: 200 },
      );
    }
    if (url.includes("/open-apis/im/v1/chats")) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            items: [{ chat_id: "oc_group_alpha", name: "产品研发群", chat_type: "group" }],
            has_more: false,
          },
        }),
        { status: 200 },
      );
    }
    if (url.includes("/open-apis/im/v1/messages?")) {
      const parsed = new URL(url);
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        receive_id: string;
        content: string;
      };
      const contentObj = JSON.parse(body.content) as { text: string };
      sentRequests.push({
        receiveIdType: parsed.searchParams.get("receive_id_type") ?? "",
        receiveId: body.receive_id,
        text: contentObj.text,
      });
      return new Response(
        JSON.stringify({
          code: 0,
          data: { message_id: `om_out_${sentRequests.length}`, chat_id: "oc_dm_self" },
        }),
        { status: 200 },
      );
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;

  const host = new PluginHost(
    db,
    [
      feishuDefinition({
        syncCli: async () => {},
        fetcher: mockFetch,
        registrationPollDelayMs: () => 2,
      }),
    ],
    {
      vault,
      connectWebSocket: async () => {
        wsSocket = new MockWebSocketConnection();
        return wsSocket;
      },
      resolvePluginPaths: (id) => ({
        dataDir: path.join(tempDir, id),
        cacheDir: path.join(tempDir, id, "cache"),
      }),
    },
  );
  t.after(async () => {
    await host.close();
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  await host.startStartupPlugins();

  // 1. QR bind stores installerOpenId -> defaults to configured_idle, outbound self-test send still works via open_id
  await host.sendCommand("feishu", { type: "begin_registration", domain: "feishu" });
  for (let i = 0; i < 40; i++) {
    if ((host.snapshot("feishu").state as any).connectionState === "configured_idle") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  const qrState = host.snapshot("feishu").state as any;
  assert.equal(qrState.connectionState, "configured_idle");
  assert.equal(qrState.receiveMessages, false);
  assert.equal(wsSocket, undefined);
  assert.equal(qrState.testTargetSource, "bound_user");
  assert.ok(!JSON.stringify(qrState).includes("ou_installer_self"));

  await host.sendCommand("feishu", { type: "send_test_message" });
  assert.deepEqual(sentRequests[0], {
    receiveIdType: "open_id",
    receiveId: "ou_installer_self",
    text: "你好，这是来自 LOOI 的飞书测试消息",
  });

  // Enable inbound listening to test group chatName enrichment
  await host.sendCommand("feishu", { type: "set_receive_messages", enabled: true });
  for (let i = 0; i < 40; i++) {
    if ((host.snapshot("feishu").state as any).connectionState === "connected") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal((host.snapshot("feishu").state as any).connectionState, "connected");

  // 2. Inbound group message gets chatName from listChats
  const groupFrame = encodeFrame({
    seqId: 1n,
    logId: 1n,
    service: 99,
    method: PBBP2_METHOD_DATA,
    headers: [{ key: "type", value: "event" }],
    payload: new TextEncoder().encode(
      JSON.stringify({
        header: { event_type: "im.message.receive_v1", event_id: "evt_grp_1" },
        event: {
          sender: { sender_id: { open_id: "ou_other" }, sender_type: "user" },
          message: {
            message_id: "om_grp_1",
            chat_id: "oc_group_alpha",
            chat_type: "group",
            message_type: "text",
            content: JSON.stringify({ text: "大家好" }),
          },
        },
      }),
    ),
  });
  wsSocket!.pushServerMessage(groupFrame);
  for (let i = 0; i < 30; i++) {
    const msgs = (host.snapshot("feishu").state as any).recentMessages as any[];
    if (msgs.some((m) => m.messageId === "om_grp_1" && m.chatName === "产品研发群")) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  const afterGroup = (host.snapshot("feishu").state as any).recentMessages as any[];
  assert.equal(afterGroup.find((m) => m.messageId === "om_grp_1")?.chatName, "产品研发群");

  // 3. Switching to a different manual appId clears installerOpenId and prior app's recentMessages/testTargetSource
  await host.sendCommand("feishu", {
    type: "save_credentials",
    domain: "feishu",
    appId: "cli_manual_new",
    appSecret: "sec_manual_new",
  });
  const switchedState = host.snapshot("feishu").state as any;
  assert.equal(switchedState.testTargetSource, undefined);
  assert.deepEqual(switchedState.recentMessages, []);

  await host.sendCommand("feishu", { type: "clear_credentials" });
  assert.equal((host.snapshot("feishu").state as any).testTargetSource, undefined);
  assert.deepEqual((host.snapshot("feishu").state as any).recentMessages, []);

  // Manual setup without recent p2p has no target and rejects with ERR_FEISHU_NO_TEST_TARGET
  const freshDb = new DatabaseSync(":memory:");
  const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-manual-test-"));
  let freshWs: MockWebSocketConnection | undefined;
  const freshHost = new PluginHost(
    freshDb,
    [feishuDefinition({ syncCli: async () => {}, fetcher: mockFetch })],
    {
      vault: createMemoryVault(),
      connectWebSocket: async () => {
        freshWs = new MockWebSocketConnection();
        return freshWs;
      },
      resolvePluginPaths: (id) => ({
        dataDir: path.join(freshDir, id),
        cacheDir: path.join(freshDir, id, "cache"),
      }),
    },
  );
  t.after(async () => {
    await freshHost.close();
    freshDb.close();
    fs.rmSync(freshDir, { recursive: true, force: true });
  });
  await freshHost.startStartupPlugins();
  await freshHost.sendCommand("feishu", {
    type: "save_credentials",
    domain: "feishu",
    appId: "cli_fresh_manual",
    appSecret: "sec_fresh_manual",
  });
  assert.equal((freshHost.snapshot("feishu").state as any).receiveMessages, false);
  assert.equal((freshHost.snapshot("feishu").state as any).connectionState, "configured_idle");
  assert.equal((freshHost.snapshot("feishu").state as any).testTargetSource, undefined);
  await assert.rejects(
    () => freshHost.sendCommand("feishu", { type: "send_test_message" }),
    (err: any) => err?.code === "ERR_FEISHU_NO_TEST_TARGET",
  );

  await freshHost.sendCommand("feishu", { type: "set_receive_messages", enabled: true });
  for (let i = 0; i < 40; i++) {
    if ((freshHost.snapshot("feishu").state as any).connectionState === "connected") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal((freshHost.snapshot("feishu").state as any).connectionState, "connected");

  // Receiving a p2p message promotes testTargetSource to "recent_p2p" and sends via chat_id
  const p2pFrame = encodeFrame({
    seqId: 2n,
    logId: 2n,
    service: 99,
    method: PBBP2_METHOD_DATA,
    headers: [{ key: "type", value: "event" }],
    payload: new TextEncoder().encode(
      JSON.stringify({
        header: { event_type: "im.message.receive_v1", event_id: "evt_p2p_1" },
        event: {
          sender: { sender_id: { open_id: "ou_dm_user" }, sender_type: "user" },
          message: {
            message_id: "om_p2p_1",
            chat_id: "oc_dm_from_user",
            chat_type: "p2p",
            message_type: "text",
            content: JSON.stringify({ text: "hello bot" }),
          },
        },
      }),
    ),
  });
  freshWs!.pushServerMessage(p2pFrame);
  for (let i = 0; i < 30; i++) {
    if ((freshHost.snapshot("feishu").state as any).testTargetSource === "recent_p2p") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal((freshHost.snapshot("feishu").state as any).testTargetSource, "recent_p2p");
  await freshHost.sendCommand("feishu", { type: "send_test_message", text: "custom ping" });
  const lastSent = sentRequests[sentRequests.length - 1];
  assert.deepEqual(lastSent, {
    receiveIdType: "chat_id",
    receiveId: "oc_dm_from_user",
    text: "custom ping",
  });
});


test("group permission checks distinguish unavailable scope data from an ungranted tenant scope", async () => {
  let app: Record<string, unknown> = {};
  const client = new FeishuClient({ appId: "cli_test", appSecret: "secret", domain: "lark",
    fetcher: async input => Response.json(String(input).includes("tenant_access_token")
      ? { code: 0, tenant_access_token: "token", expire: 7200 } : { code: 0, data: { app } }),
  });
  await assert.rejects(client.checkGroupMessagePermission(), { code: "ERR_FEISHU_SCOPE_LIST_UNAVAILABLE" });
  for (const token_types of [[], ["user"]]) {
    app = { scopes: [{ scope: "im:message.group_msg", token_types }] };
    await assert.rejects(client.checkGroupMessagePermission(), { code: "ERR_FEISHU_GROUP_SCOPE_MISSING" });
  }
  app = { scopes: [{ scope: "im:message.group_msg", token_types: ["tenant"] }] };
  await client.checkGroupMessagePermission();
});

test("connector.feishu delegates user OAuth exchange and refresh without exposing appSecret", async () => {
  const { exchangeFeishuUserOAuthCode, refreshFeishuUserOAuthToken } = await import(
    "../plugins/feishu/runtime/user-oauth.js"
  );
  const requests: Array<{ url: string; body?: Record<string, unknown> }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    requests.push({ url, body });
    if (url.endsWith("/open-apis/authen/v2/oauth/token")) {
      if (body?.grant_type === "authorization_code") {
        return Response.json({
          code: 0,
          access_token: "u_tok_1",
          refresh_token: "u_ref_1",
          expires_in: 7200,
          scope: "calendar:calendar",
        });
      }
      if (body?.grant_type === "refresh_token" && body.refresh_token === "bad_refresh") {
        return Response.json(
          { code: 20003, msg: "refresh_token expired for sec_hidden_secret" },
          { status: 400 },
        );
      }
      return Response.json({
        code: 0,
        access_token: "u_tok_2",
        refresh_token: "u_ref_2",
        expires_in: 3600,
      });
    }
    if (url.endsWith("/open-apis/authen/v1/user_info")) {
      return Response.json({
        code: 0,
        data: { name: "Alice", open_id: "ou_alice" },
      });
    }
    return new Response("Not found", { status: 404 });
  };

  const creds = {
    domain: "feishu" as const,
    appId: "cli_calendar",
    appSecret: "sec_hidden_secret",
    fetcher,
    now: () => 1_700_000_000_000,
  };
  const exchanged = await exchangeFeishuUserOAuthCode(creds, {
    code: "auth_code_1",
    redirectUri: "http://127.0.0.1:4500/oauth/callback",
    codeVerifier: "pkce_verifier",
  });
  assert.equal(exchanged.accessToken, "u_tok_1");
  assert.equal(exchanged.refreshToken, "u_ref_1");
  assert.equal(exchanged.accountName, "Alice");
  assert.equal(exchanged.openId, "ou_alice");
  assert.equal(requests[0]?.body?.client_secret, "sec_hidden_secret");

  const refreshed = await refreshFeishuUserOAuthToken(creds, "u_ref_1");
  assert.equal(refreshed.accessToken, "u_tok_2");
  assert.equal(refreshed.refreshToken, "u_ref_2");

  await assert.rejects(
    refreshFeishuUserOAuthToken(creds, "bad_refresh"),
    (err: unknown) =>
      err instanceof PluginKernelError &&
      err.stage === "feishu.oauth.refresh_token" &&
      err.code === 20003 &&
      !err.message.includes("sec_hidden_secret") &&
      err.message.includes("[REDACTED]"),
  );
});

test("legacy binding migrates receiveMessages once to true, preserves choice on same-identity secret rotation, resets on identity switch/clear, and keeps outbound APIs active when idle", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-migrate-"));
  const db = new DatabaseSync(":memory:");
  const vault = createMemoryVault();

  let wsEndpointCalls = 0;
  let wsAttempts = 0;
  const sockets: MockWebSocketConnection[] = [];
  const outboundCalls: Array<{ url: string; body: unknown }> = [];
  const cliOps: Array<{ operation: string; appId?: string; brand?: string }> = [];

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/tenant_access_token/internal")) {
      return Response.json({ code: 0, tenant_access_token: "t-mig", expire: 7200 });
    }
    if (url.endsWith("/bot/v3/info")) {
      return Response.json({ code: 0, bot: { app_name: "Migrated Bot", open_id: "ou_bot_mig" } });
    }
    if (url.endsWith("/callback/ws/endpoint")) {
      wsEndpointCalls += 1;
      return Response.json({
        code: 0,
        data: { URL: "wss://ws.feishu.cn/v2?service_id=88", ClientConfig: { PingInterval: 120 } },
      });
    }
    if (url.includes("/im/v1/chats")) {
      return Response.json({
        code: 0,
        data: { items: [{ chat_id: "oc_mig_group", name: "迁移群", chat_type: "group" }], has_more: false },
      });
    }
    if (url.includes("/im/v1/messages?")) {
      outboundCalls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
      return Response.json({ code: 0, data: { message_id: `om_mig_${outboundCalls.length}`, chat_id: "oc_mig_group" } });
    }
    if (url.endsWith("/oauth/v1/token") || url.endsWith("/authen/v2/oauth/token")) {
      return Response.json({
        code: 0,
        access_token: "oauth_acc_1",
        expires_in: 3600,
        refresh_token: "oauth_ref_1",
      });
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;

  const createHost = () => {
    let consumerService: any;
    const consumer = {
      manifest: {
        id: "calendar-like-consumer",
        version: "1.0.0",
        minHostApiVersion: 2,
        category: "utilities" as const,
        icon: "calendar",
        name: { "zh-CN": "Calendar", "en-US": "Calendar" },
        summary: { "zh-CN": "Calendar", "en-US": "Calendar" },
        author: { name: "Test" },
        permissions: [] as const,
        activation: "startup" as const,
        dependencies: [{ service: "connector.feishu" as const, versionRange: "^1.0.0" }],
      },
      initialState: () => ({}),
      create: (ctx: any) => ({
        start: async () => {
          consumerService = ctx.services.get("connector.feishu");
        },
      }),
    };
    const host = new PluginHost(
      db,
      [
        feishuDefinition({
          syncCli: async (operation, account) => {
            cliOps.push({ operation, appId: account?.appId, brand: account?.brand });
          },
          fetcher: mockFetch,
        }),
        consumer,
      ],
      {
        vault,
        connectWebSocket: async () => {
          wsAttempts += 1;
          const sock = new MockWebSocketConnection();
          sockets.push(sock);
          return sock;
        },
        resolvePluginPaths: (id) => ({
          dataDir: path.join(tempDir, id),
          cacheDir: path.join(tempDir, id, "cache"),
        }),
      },
    );
    return { host, getConsumer: () => consumerService };
  };

  t.after(() => {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // 1. Seed a legacy bound installation (has domain/appId + vault secret, NO receiveMessagesConfig key)
  const seed = createHost();
  await seed.host.startStartupPlugins();
  await seed.host.sendCommand("feishu", {
    type: "save_credentials",
    domain: "feishu",
    appId: "cli_legacy_1",
    appSecret: "sec_legacy_1",
  });
  await seed.host.close();
  db.prepare("DELETE FROM plugin_kv_storage WHERE plugin_id = 'feishu' AND key = 'receiveMessagesConfig'").run();
  wsEndpointCalls = 0;
  wsAttempts = 0;

  // 2. First boot after upgrade migrates once to enabled=true and connects normally
  const upgraded = createHost();
  await upgraded.host.startStartupPlugins();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal((upgraded.host.snapshot("feishu").state as any).receiveMessages, true);
  assert.equal((upgraded.host.snapshot("feishu").state as any).connectionState, "connected");
  assert.equal(wsEndpointCalls, 1);
  assert.equal(wsAttempts, 1);
  const migratedRow = db
    .prepare("SELECT value FROM plugin_kv_storage WHERE plugin_id = 'feishu' AND key = 'receiveMessagesConfig'")
    .get() as { value: string } | undefined;
  assert.deepEqual(JSON.parse(migratedRow!.value), {
    domain: "feishu",
    appId: "cli_legacy_1",
    enabled: true,
  });

  // 3. Same identity (domain + appId) rotating appSecret preserves receiveMessages=true
  await upgraded.host.sendCommand("feishu", {
    type: "save_credentials",
    domain: "feishu",
    appId: "cli_legacy_1",
    appSecret: "sec_legacy_2",
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal((upgraded.host.snapshot("feishu").state as any).receiveMessages, true);
  assert.equal((upgraded.host.snapshot("feishu").state as any).connectionState, "connected");
  assert.equal(wsEndpointCalls, 2);

  // 4. User disables listening -> state becomes configured_idle, outbound APIs and Calendar identity still work
  await upgraded.host.sendCommand("feishu", { type: "set_receive_messages", enabled: false });
  assert.equal((upgraded.host.snapshot("feishu").state as any).receiveMessages, false);
  assert.equal((upgraded.host.snapshot("feishu").state as any).connectionState, "configured_idle");
  assert.equal((upgraded.host.snapshot("feishu").state as any).connectedAt, undefined);
  const svc = upgraded.getConsumer();
  assert.equal(svc.isConnected(), false);
  assert.deepEqual(svc.getAppIdentity(), { domain: "feishu", appId: "cli_legacy_1", configured: true });
  const chats = await svc.listChats({ pageSize: 10 });
  assert.equal(chats.items[0]?.chatId, "oc_mig_group");
  const sent = await svc.sendMessage({ receiveId: "oc_mig_group", text: "主动发送仍可用" });
  assert.equal(sent.messageId, "om_mig_1");
  const token = await svc.exchangeUserOAuthCode({ code: "c1", redirectUri: "http://127.0.0.1/cb" });
  assert.equal(token.accessToken, "oauth_acc_1");
  assert.ok(cliOps.some((op) => op.operation === "enable" && op.appId === "cli_legacy_1"));
  await upgraded.host.close();

  // 5. Cold reboot after user turned it off MUST NOT re-migrate to true
  wsEndpointCalls = 0;
  wsAttempts = 0;
  const rebooted = createHost();
  await rebooted.host.startStartupPlugins();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((rebooted.host.snapshot("feishu").state as any).receiveMessages, false);
  assert.equal((rebooted.host.snapshot("feishu").state as any).connectionState, "configured_idle");
  assert.equal(wsEndpointCalls, 0);
  assert.equal(wsAttempts, 0);

  // 6. Re-enable, then switch domain with same appId -> resets receiveMessages to false
  await rebooted.host.sendCommand("feishu", { type: "set_receive_messages", enabled: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((rebooted.host.snapshot("feishu").state as any).receiveMessages, true);
  assert.equal(wsEndpointCalls, 1);

  await rebooted.host.sendCommand("feishu", {
    type: "save_credentials",
    domain: "lark",
    appId: "cli_legacy_1",
    appSecret: "sec_lark_1",
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((rebooted.host.snapshot("feishu").state as any).receiveMessages, false);
  assert.equal((rebooted.host.snapshot("feishu").state as any).connectionState, "configured_idle");
  assert.equal(wsEndpointCalls, 1);
  await rebooted.host.close();
});

test("disabling receiveMessages stops socket immediately and blocks late reactions, replies, and voice alerts", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-stop-race-"));
  const db = new DatabaseSync(":memory:");
  const vault = createMemoryVault();

  let wsSocket: MockWebSocketConnection | undefined;
  const reactionAdds = Promise.withResolvers<Response>();
  const bgAnswer = Promise.withResolvers<void>();
  const bgStarted = Promise.withResolvers<void>();
  const voiceGate = Promise.withResolvers<string>();
  const voiceStarted = Promise.withResolvers<void>();
  const reactionLog: string[] = [];
  const replyLog: string[] = [];

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const pathname = new URL(url).pathname;
    if (url.endsWith("/tenant_access_token/internal")) {
      return Response.json({ code: 0, tenant_access_token: "t-race", expire: 7200 });
    }
    if (url.endsWith("/bot/v3/info")) {
      return Response.json({ code: 0, bot: { app_name: "Race Bot", open_id: "ou_race_bot" } });
    }
    if (url.endsWith("/callback/ws/endpoint")) {
      return Response.json({
        code: 0,
        data: { URL: "wss://ws.feishu.cn/v2?service_id=66", ClientConfig: { PingInterval: 120 } },
      });
    }
    if (pathname.endsWith("/reactions")) {
      reactionLog.push(`POST ${pathname}`);
      return reactionAdds.promise;
    }
    if (init?.method === "DELETE" && pathname.includes("/reactions/")) {
      reactionLog.push(`DELETE ${pathname}`);
      return Response.json({ code: 0 });
    }
    if (pathname.includes("/reply") || (init?.method === "POST" && pathname.endsWith("/messages"))) {
      replyLog.push(`${init?.method} ${pathname}`);
      return Response.json({ code: 0, data: { message_id: "om_late_reply" } });
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;

  const host = new PluginHost(
    db,
    [feishuDefinition({ syncCli: async () => {}, fetcher: mockFetch })],
    {
      vault,
      connectWebSocket: async () => {
        wsSocket = new MockWebSocketConnection();
        return wsSocket;
      },
      resolvePluginPaths: (id) => ({
        dataDir: path.join(tempDir, id),
        cacheDir: path.join(tempDir, id, "cache"),
      }),
      aiBridge: {
        isQuietHoursNow: () => false,
        complete: async () => {
          voiceStarted.resolve();
          return { text: await voiceGate.promise };
        },
        speak: async () => ({ completed: true }),
        runBackgroundTask: async ({ options }) => {
          bgStarted.resolve();
          await bgAnswer.promise;
          return { sessionId: options?.sessionId ?? "s", answer: "迟到回答" };
        },
      },
    },
  );
  t.after(async () => {
    await host.close();
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  await host.startStartupPlugins();
  await host.sendCommand("feishu", {
    type: "save_credentials",
    domain: "feishu",
    appId: "cli_race_1",
    appSecret: "sec_race_1",
  });
  await host.sendCommand("feishu", { type: "set_receive_messages", enabled: true });
  for (let i = 0; i < 40; i++) {
    if ((host.snapshot("feishu").state as any).connectionState === "connected") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(wsSocket);

  // Push inbound DM that starts reaction add + background task + voice alert evaluation
  wsSocket!.pushServerMessage(
    encodeFrame({
      seqId: 1n,
      logId: 1n,
      service: 66,
      method: PBBP2_METHOD_DATA,
      headers: [{ key: "type", value: "event" }],
      payload: new TextEncoder().encode(
        JSON.stringify({
          header: { event_id: "ev_race_1", event_type: "im.message.receive_v1" },
          event: {
            sender: { sender_type: "user", sender_id: { open_id: "ou_sender" } },
            message: {
              message_id: "om_race_1",
              chat_id: "oc_race_dm",
              chat_type: "p2p",
              message_type: "text",
              content: JSON.stringify({ text: "测试竞态关闭" }),
            },
          },
        }),
      ),
    }),
  );
  await Promise.all([bgStarted.promise, voiceStarted.promise]);
  assert.equal(reactionLog.length, 1);

  // Disable inbound listening while reaction, bot turn, and voice alert are all in flight
  await host.sendCommand("feishu", { type: "set_receive_messages", enabled: false });
  assert.equal(wsSocket!.closed, true);
  assert.equal((host.snapshot("feishu").state as any).connectionState, "configured_idle");
  assert.equal((host.snapshot("feishu").state as any).connectedAt, undefined);
  assert.equal((host.snapshot("feishu").state as any).receiveMessages, false);

  // Resolve all late promises after shutdown
  reactionAdds.resolve(Response.json({ code: 0, data: { reaction_id: "r_late" } }));
  bgAnswer.resolve();
  voiceGate.resolve(JSON.stringify({ shouldNotify: true, spokenText: "迟到播报", reason: "late" }));
  await new Promise((r) => setTimeout(r, 40));

  assert.deepEqual(replyLog, [], "Must not send any reply after inbound listening is disabled");
  assert.equal(
    reactionLog.some((entry) => entry.startsWith("DELETE")),
    false,
    "Must not remove reaction after inbound listening is disabled",
  );
  assert.equal(
    (host.snapshot("feishu").state as any).lastVoiceAlertDecision,
    undefined,
    "Must not record late voice alert decision after inbound listening is disabled",
  );
});

test("disabling receiveMessages during tenant token refresh cancels late /reactions and /reply without breaking outbound send", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-tok-race-"));
  const db = new DatabaseSync(":memory:");
  const vault = createMemoryVault();

  let clockMs = 1_000;
  let gateNextTokenRefresh = false;
  let wsSocket: MockWebSocketConnection | undefined;
  const refreshStarted = Promise.withResolvers<void>();
  const refreshRelease = Promise.withResolvers<Response>();
  const inboundSideEffects: string[] = [];
  const outboundSends: string[] = [];

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const pathname = new URL(url).pathname;
    if (url.endsWith("/tenant_access_token/internal")) {
      if (gateNextTokenRefresh) {
        gateNextTokenRefresh = false;
        refreshStarted.resolve();
        return refreshRelease.promise;
      }
      return Response.json({ code: 0, tenant_access_token: "t-initial", expire: 180 });
    }
    if (url.endsWith("/bot/v3/info")) {
      return Response.json({ code: 0, bot: { app_name: "Tok Race Bot", open_id: "ou_tok_bot" } });
    }
    if (url.endsWith("/callback/ws/endpoint")) {
      return Response.json({
        code: 0,
        data: { URL: "wss://ws.feishu.cn/v2?service_id=71", ClientConfig: { PingInterval: 120 } },
      });
    }
    if (pathname.includes("/reactions")) {
      inboundSideEffects.push(`${init?.method} ${pathname}`);
      return Response.json({ code: 0, data: { reaction_id: "r_should_not_exist" } });
    }
    if (pathname.includes("/reply")) {
      inboundSideEffects.push(`${init?.method} ${pathname}`);
      return Response.json({ code: 0, data: { message_id: "om_should_not_reply" } });
    }
    if (init?.method === "POST" && pathname.endsWith("/messages")) {
      outboundSends.push(`${init?.method} ${pathname}`);
      return Response.json({ code: 0, data: { message_id: "om_outbound_ok", chat_id: "oc_team" } });
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;

  let consumerService: any;
  const consumer = {
    manifest: {
      id: "tok-consumer",
      version: "1.0.0",
      minHostApiVersion: 2,
      category: "utilities" as const,
      icon: "wrench",
      name: { "zh-CN": "Consumer", "en-US": "Consumer" },
      summary: { "zh-CN": "Consumer", "en-US": "Consumer" },
      author: { name: "Test" },
      permissions: [] as const,
      activation: "startup" as const,
      dependencies: [{ service: "connector.feishu" as const, versionRange: "^1.0.0" }],
    },
    initialState: () => ({}),
    create: (ctx: any) => ({
      start: async () => {
        consumerService = ctx.services.get("connector.feishu");
      },
    }),
  };

  const host = new PluginHost(
    db,
    [feishuDefinition({ syncCli: async () => {}, fetcher: mockFetch, now: () => clockMs }), consumer],
    {
      vault,
      connectWebSocket: async () => {
        wsSocket = new MockWebSocketConnection();
        return wsSocket;
      },
      resolvePluginPaths: (id) => ({
        dataDir: path.join(tempDir, id),
        cacheDir: path.join(tempDir, id, "cache"),
      }),
      aiBridge: {
        isQuietHoursNow: () => false,
        complete: async () => ({ text: JSON.stringify({ shouldNotify: false, spokenText: "", reason: "skip" }) }),
        speak: async () => ({ completed: true }),
        runBackgroundTask: async ({ options }) => ({
          sessionId: options?.sessionId ?? "s",
          answer: "不应发送的回复",
        }),
      },
    },
  );
  t.after(async () => {
    await host.close();
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  await host.startStartupPlugins();
  await host.sendCommand("feishu", {
    type: "save_credentials",
    domain: "feishu",
    appId: "cli_tok_race",
    appSecret: "sec_tok_race",
  });
  await host.sendCommand("feishu", { type: "set_receive_messages", enabled: true });
  for (let i = 0; i < 40; i++) {
    if ((host.snapshot("feishu").state as any).connectionState === "connected") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(wsSocket);

  // Advance clock past tenant_access_token expiry window (expire=180s, refresh margin=120s)
  clockMs += 200_000;
  gateNextTokenRefresh = true;
  wsSocket!.pushServerMessage(
    encodeFrame({
      seqId: 1n,
      logId: 1n,
      service: 71,
      method: PBBP2_METHOD_DATA,
      headers: [{ key: "type", value: "event" }],
      payload: new TextEncoder().encode(
        JSON.stringify({
          header: { event_id: "ev_tok_race", event_type: "im.message.receive_v1" },
          event: {
            sender: { sender_type: "user", sender_id: { open_id: "ou_user" } },
            message: {
              message_id: "om_tok_race",
              chat_id: "oc_tok_dm",
              chat_type: "p2p",
              message_type: "text",
              content: JSON.stringify({ text: "刷新令牌时关闭开关" }),
            },
          },
        }),
      ),
    }),
  );

  // Wait until token refresh is in flight, then disable inbound listening BEFORE refresh resolves
  await refreshStarted.promise;
  await host.sendCommand("feishu", { type: "set_receive_messages", enabled: false });
  assert.equal((host.snapshot("feishu").state as any).connectionState, "configured_idle");
  assert.equal(wsSocket!.closed, true);

  // Complete token refresh and verify zero /reactions or /reply requests are emitted
  refreshRelease.resolve(Response.json({ code: 0, tenant_access_token: "t-refreshed", expire: 7200 }));
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(inboundSideEffects, [], "Must not emit /reactions or /reply after refresh when disabled");

  // Proactive outbound messaging remains unaffected while idle
  const sent = await consumerService.sendMessage({ receiveId: "oc_team", text: "主动发送仍正常" });
  assert.equal(sent.messageId, "om_outbound_ok");
  assert.equal(outboundSends.length, 1);
});

test("failing vault write during same-identity secret rotation keeps active connection alive and processing messages", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-vault-rot-"));
  const db = new DatabaseSync(":memory:");
  const baseVault = createMemoryVault();
  let failNextSet = false;
  const vault: Vault = {
    get: (key) => baseVault.get(key),
    set: (key, value) => {
      if (failNextSet) {
        failNextSet = false;
        throw new Error("keychain locked during rotation");
      }
      baseVault.set(key, value);
    },
    remove: (key) => baseVault.remove(key),
  };

  let wsSocket: MockWebSocketConnection | undefined;
  const botRuns: string[] = [];
  const replies: string[] = [];

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const pathname = new URL(url).pathname;
    if (url.endsWith("/tenant_access_token/internal")) {
      return Response.json({ code: 0, tenant_access_token: "t-rot", expire: 7200 });
    }
    if (url.endsWith("/bot/v3/info")) {
      return Response.json({ code: 0, bot: { app_name: "Rot Bot", open_id: "ou_rot_bot" } });
    }
    if (url.endsWith("/callback/ws/endpoint")) {
      return Response.json({
        code: 0,
        data: { URL: "wss://ws.feishu.cn/v2?service_id=72", ClientConfig: { PingInterval: 120 } },
      });
    }
    if (pathname.endsWith("/reactions")) {
      return Response.json({ code: 0, data: { reaction_id: "r_rot_1" } });
    }
    if (init?.method === "DELETE" && pathname.includes("/reactions/")) {
      return Response.json({ code: 0 });
    }
    if (pathname.includes("/reply")) {
      replies.push(pathname);
      return Response.json({ code: 0, data: { message_id: "om_rot_reply" } });
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;

  const host = new PluginHost(
    db,
    [feishuDefinition({ syncCli: async () => {}, fetcher: mockFetch })],
    {
      vault,
      connectWebSocket: async () => {
        wsSocket = new MockWebSocketConnection();
        return wsSocket;
      },
      resolvePluginPaths: (id) => ({
        dataDir: path.join(tempDir, id),
        cacheDir: path.join(tempDir, id, "cache"),
      }),
      aiBridge: {
        isQuietHoursNow: () => false,
        complete: async () => ({ text: JSON.stringify({ shouldNotify: false, spokenText: "", reason: "skip" }) }),
        speak: async () => ({ completed: true }),
        runBackgroundTask: async ({ prompt, options }) => {
          botRuns.push(prompt);
          return { sessionId: options?.sessionId ?? "s", answer: "旧连接正常回复" };
        },
      },
    },
  );
  t.after(async () => {
    await host.close();
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  await host.startStartupPlugins();
  await host.sendCommand("feishu", {
    type: "save_credentials",
    domain: "feishu",
    appId: "cli_rot_1",
    appSecret: "sec_rot_old",
  });
  await host.sendCommand("feishu", { type: "set_receive_messages", enabled: true });
  for (let i = 0; i < 40; i++) {
    if ((host.snapshot("feishu").state as any).connectionState === "connected") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  const activeSocket = wsSocket!;
  assert.ok(activeSocket);
  assert.equal(activeSocket.closed, false);

  // Attempt same-identity secret rotation while vault.set throws
  failNextSet = true;
  await assert.rejects(
    () =>
      host.sendCommand("feishu", {
        type: "save_credentials",
        domain: "feishu",
        appId: "cli_rot_1",
        appSecret: "sec_rot_new",
      }),
    /keychain locked during rotation/,
  );

  // Existing connection must remain connected and must NOT silently drop ACKed messages
  assert.equal(activeSocket.closed, false);
  assert.equal((host.snapshot("feishu").state as any).connectionState, "connected");
  assert.equal((host.snapshot("feishu").state as any).receiveMessages, true);

  activeSocket.pushServerMessage(
    encodeFrame({
      seqId: 2n,
      logId: 2n,
      service: 72,
      method: PBBP2_METHOD_DATA,
      headers: [{ key: "type", value: "event" }],
      payload: new TextEncoder().encode(
        JSON.stringify({
          header: { event_id: "ev_after_rot_fail", event_type: "im.message.receive_v1" },
          event: {
            sender: { sender_type: "user", sender_id: { open_id: "ou_user" } },
            message: {
              message_id: "om_after_rot_fail",
              chat_id: "oc_rot_dm",
              chat_type: "p2p",
              message_type: "text",
              content: JSON.stringify({ text: "轮换失败后消息不应被吞" }),
            },
          },
        }),
      ),
    }),
  );
  for (let i = 0; i < 40; i++) {
    if (replies.length > 0) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(botRuns.length, 1);
  assert.ok(botRuns[0]?.includes("轮换失败后消息不应被吞"));
  assert.ok(replies.some((p) => p.includes("om_after_rot_fail/reply")));
  assert.ok(activeSocket.sentFrames.length >= 1);
});
