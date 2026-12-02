import { feishuAppPermission, feishuPermissionRequest } from "./permissions.js";
import type { PluginPermissionRequest } from "../../../runtime/plugins/shared-types.js";
import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { FeishuChatSummary, FeishuDomain, FeishuReceiveIdType } from "../contracts.js";

const TEXT_ENCODER = new TextEncoder();

export const MAX_FEISHU_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_FEISHU_FILE_BYTES = 30 * 1024 * 1024;

const TOKEN_INVALID_CODES = new Set([99991663, 99991661, 99991668]);

export type FeishuUploadFileType = "opus" | "mp4" | "pdf" | "doc" | "xls" | "ppt" | "stream";

export interface FeishuClientConfig {
  appId: string;
  appSecret: string;
  domain: FeishuDomain;
  fetcher?: typeof fetch;
  now?: () => number;
  onPermission?: (stage: string, request?: PluginPermissionRequest) => void;
}

export interface FeishuWsClientConfig {
  ReconnectCount?: number;
  ReconnectInterval?: number;
  ReconnectNonce?: number;
  PingInterval?: number;
}

export interface FeishuWsEndpoint {
  url: string;
  serviceId: number;
  clientConfig: FeishuWsClientConfig;
}

export interface FeishuBotInfo {
  appName: string;
  openId: string;
  activateStatus?: number;
}

export interface FeishuRawMessageItem {
  message_id?: string;
  root_id?: string;
  parent_id?: string;
  msg_type?: string;
  create_time?: string;
  chat_id?: string;
  deleted?: boolean;
  sender?: {
    id?: string;
    id_type?: string;
    sender_type?: string;
    tenant_key?: string;
  };
  body?: {
    content?: string;
  };
  mentions?: Array<{
    key?: string;
    id?: string;
    id_type?: string;
    name?: string;
  }>;
}

export interface MultipartFieldPart {
  name: string;
  value: string | Uint8Array;
  fileName?: string;
  contentType?: string;
}

export function resolveFeishuBaseUrl(domain: FeishuDomain): string {
  return domain === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";
}

function escapeHeaderParam(value: string): string {
  return value.replace(/[\r\n"]/g, "_");
}

export function buildMultipartBody(
  parts: readonly MultipartFieldPart[],
  boundary?: string,
): { contentType: string; body: Uint8Array } {
  const actualBoundary =
    boundary ?? `----SuperLooiFeishuForm${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  const chunks: Uint8Array[] = [];

  for (const part of parts) {
    const disposition =
      part.fileName !== undefined
        ? `Content-Disposition: form-data; name="${escapeHeaderParam(part.name)}"; filename="${escapeHeaderParam(part.fileName)}"`
        : `Content-Disposition: form-data; name="${escapeHeaderParam(part.name)}"`;
    const typeHeader = part.contentType ? `\r\nContent-Type: ${part.contentType}` : "";
    chunks.push(TEXT_ENCODER.encode(`--${actualBoundary}\r\n${disposition}${typeHeader}\r\n\r\n`));
    chunks.push(typeof part.value === "string" ? TEXT_ENCODER.encode(part.value) : part.value);
    chunks.push(TEXT_ENCODER.encode("\r\n"));
  }

  chunks.push(TEXT_ENCODER.encode(`--${actualBoundary}--\r\n`));

  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return {
    contentType: `multipart/form-data; boundary=${actualBoundary}`,
    body,
  };
}

function extractFilenameFromDisposition(headerValue: string | null): string | undefined {
  if (!headerValue) return undefined;
  const starMatch = headerValue.match(/filename\*=UTF-8''([^;\r\n]+)/i);
  if (starMatch?.[1]) {
    try {
      return decodeURIComponent(starMatch[1].trim());
    } catch {
      return starMatch[1].trim();
    }
  }
  const quotedMatch = headerValue.match(/filename="([^"]+)"/i);
  if (quotedMatch?.[1]) {
    return quotedMatch[1].trim();
  }
  const plainMatch = headerValue.match(/filename=([^;\r\n]+)/i);
  return plainMatch?.[1]?.trim() || undefined;
}

export class FeishuClient {
  private readonly appId: string;
  private readonly appSecret: string;
  private readonly domain: FeishuDomain;
  private readonly baseUrl: string;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;

  private cachedToken?: { value: string; expiresAtMs: number };
  private tokenVersion = 0;
  private tokenInFlight?: { version: number; promise: Promise<string> };

  constructor(private readonly config: FeishuClientConfig) {
    this.appId = config.appId.trim();
    this.appSecret = config.appSecret;
    this.domain = config.domain;
    this.baseUrl = resolveFeishuBaseUrl(config.domain);
    this.fetcher = config.fetcher ?? fetch;
    this.now = config.now ?? (() => Date.now());
  }

  getAppId(): string {
    return this.appId;
  }

  getDomain(): FeishuDomain {
    return this.domain;
  }

  private redact(text: string): string {
    let out = text;
    if (this.appSecret.length >= 4) {
      out = out.split(this.appSecret).join("[redacted]");
    }
    if (this.cachedToken && this.cachedToken.value.length >= 4) {
      out = out.split(this.cachedToken.value).join("[redacted]");
    }
    return out;
  }

  private makeError(
    stage: string,
    code: string | number,
    reason: string,
    cause?: unknown,
  ): PluginKernelError {
    const sanitizedCause =
      cause !== undefined
        ? new Error(this.redact(cause instanceof Error ? cause.message : String(cause)))
        : undefined;
    return new PluginKernelError({
      stage,
      code,
      pluginId: "feishu",
      reason: this.redact(reason),
      cause: sanitizedCause,
    });
  }

  private async fetchRaw(
    stage: string,
    url: string,
    init: RequestInit,
  ): Promise<Response> {
    try {
      return await this.fetcher(url, init);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw this.makeError(
        stage,
        "ERR_FEISHU_NETWORK",
        `Feishu request failed: ${msg}`,
        error,
      );
    }
  }

  private observePermission(stage: string, ok: boolean, envelope: { code?: number; msg?: string; error?: unknown; data?: unknown }) {
    if (!this.config.onPermission) return;
    if (ok && !envelope.code) this.config.onPermission(stage);
    else {
      const request = feishuPermissionRequest(this.appId, this.baseUrl, stage, { ...envelope, msg: envelope.msg && this.redact(envelope.msg) });
      if (request) this.config.onPermission(stage, request);
    }
  }

  private async parseJsonEnvelope<T>(
    stage: string,
    response: Response,
  ): Promise<{ code?: number; msg?: string; data?: T; [key: string]: unknown }> {
    const rawText = await response.text();
    let parsed: unknown;
    try {
      parsed = rawText ? JSON.parse(rawText) : {};
    } catch (error) {
      if (!response.ok) {
        throw this.makeError(
          stage,
          response.status,
          `HTTP ${response.status}: ${rawText.slice(0, 240) || response.statusText}`,
          error,
        );
      }
      throw this.makeError(
        stage,
        "ERR_FEISHU_INVALID_JSON",
        `Invalid JSON response from Feishu (${response.status})`,
        error,
      );
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw this.makeError(
        stage,
        response.status || "ERR_FEISHU_INVALID_RESPONSE",
        "Unexpected non-object response from Feishu",
      );
    }

    this.observePermission(stage, response.ok, parsed);
    return parsed as { code?: number; msg?: string; data?: T; [key: string]: unknown };
  }

  async getTenantAccessToken(forceRefresh = false): Promise<string> {
    const nowMs = this.now();
    if (
      !forceRefresh &&
      this.cachedToken &&
      nowMs < this.cachedToken.expiresAtMs - 120_000
    ) {
      return this.cachedToken.value;
    }

    const baseVersion = this.tokenVersion;
    if (this.tokenInFlight && this.tokenInFlight.version === baseVersion) {
      return this.tokenInFlight.promise;
    }

    const stage = "feishu.auth.tenant_token";
    const promise = (async () => {
      const response = await this.fetchRaw(
        stage,
        `${this.baseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json; charset=utf-8",
          },
          body: JSON.stringify({
            app_id: this.appId,
            app_secret: this.appSecret,
          }),
        },
      );

      const envelope = await this.parseJsonEnvelope(stage, response);
      const apiCode = typeof envelope.code === "number" ? envelope.code : undefined;
      const token =
        typeof envelope.tenant_access_token === "string"
          ? envelope.tenant_access_token
          : undefined;
      const expireSec = typeof envelope.expire === "number" ? envelope.expire : 7200;

      if (!response.ok || (apiCode !== undefined && apiCode !== 0) || !token) {
        throw this.makeError(
          stage,
          apiCode ?? (response.status || "ERR_FEISHU_AUTH_FAILED"),
          typeof envelope.msg === "string" && envelope.msg
            ? envelope.msg
            : `Failed to obtain tenant_access_token (HTTP ${response.status})`,
        );
      }

      const ttlMs = Math.max(30, expireSec) * 1000;
      this.cachedToken = {
        value: token,
        expiresAtMs: this.now() + ttlMs,
      };
      this.tokenVersion += 1;
      return token;
    })();

    const tracker = { version: baseVersion, promise };
    this.tokenInFlight = tracker;
    try {
      return await promise;
    } finally {
      if (this.tokenInFlight === tracker) {
        this.tokenInFlight = undefined;
      }
    }
  }

  private async requestAuthedJson<T>(
    stage: string,
    method: string,
    pathWithQuery: string,
    options?: {
      body?: string | Uint8Array;
      contentType?: string;
    },
  ): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.getTenantAccessToken(attempt > 0);
      const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
      };
      if (options?.contentType) {
        headers["content-type"] = options.contentType;
      }

      const response = await this.fetchRaw(stage, `${this.baseUrl}${pathWithQuery}`, {
        method,
        headers,
        ...(options?.body !== undefined
          ? { body: options.body as RequestInit["body"] }
          : {}),
      });

      const envelope = await this.parseJsonEnvelope<T>(stage, response);
      const apiCode = typeof envelope.code === "number" ? envelope.code : undefined;

      if (
        attempt === 0 &&
        (response.status === 401 || (apiCode !== undefined && TOKEN_INVALID_CODES.has(apiCode)))
      ) {
        this.cachedToken = undefined;
        continue;
      }

      if (!response.ok || (apiCode !== undefined && apiCode !== 0)) {
        throw this.makeError(
          stage,
          apiCode ?? (response.status || "ERR_FEISHU_API_FAILED"),
          typeof envelope.msg === "string" && envelope.msg
            ? envelope.msg
            : `Feishu API failed (${response.status})`,
        );
      }

      return envelope as unknown as T;
    }

    throw this.makeError(stage, "ERR_FEISHU_AUTH_RETRY_EXHAUSTED", "Tenant token refresh retry failed");
  }

  async fetchWsEndpoint(): Promise<FeishuWsEndpoint> {
    const stage = "feishu.ws.endpoint";
    const response = await this.fetchRaw(
      stage,
      `${this.baseUrl}/callback/ws/endpoint`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          locale: "zh",
        },
        body: JSON.stringify({
          AppID: this.appId,
          AppSecret: this.appSecret,
        }),
      },
    );

    const envelope = await this.parseJsonEnvelope<{
      URL?: string;
      ClientConfig?: FeishuWsClientConfig;
    }>(stage, response);
    const apiCode = typeof envelope.code === "number" ? envelope.code : undefined;

    if (!response.ok || (apiCode !== undefined && apiCode !== 0)) {
      throw this.makeError(
        stage,
        apiCode ?? (response.status || "ERR_FEISHU_WS_ENDPOINT"),
        typeof envelope.msg === "string" && envelope.msg
          ? envelope.msg
          : `Failed to fetch Feishu WS endpoint (HTTP ${response.status})`,
      );
    }

    const wsUrl = envelope.data?.URL;
    if (typeof wsUrl !== "string" || !wsUrl) {
      throw this.makeError(
        stage,
        "ERR_FEISHU_WS_ENDPOINT_EMPTY",
        "Feishu WS endpoint response did not include data.URL",
      );
    }

    let serviceId = 0;
    try {
      const parsed = new URL(wsUrl);
      const rawServiceId = parsed.searchParams.get("service_id");
      if (rawServiceId && /^-?\d+$/.test(rawServiceId)) {
        serviceId = Number(rawServiceId);
      }
    } catch {
      // Keep 0 fallback if URL parser fails on nonstandard scheme; connectWebSocket validates further.
    }

    return {
      url: wsUrl,
      serviceId,
      clientConfig: envelope.data?.ClientConfig ?? {},
    };
  }

  async checkGroupMessagePermission(): Promise<void> {
    const stage = "feishu.permissions.group_messages";
    const result = await this.requestAuthedJson<{
      data?: { app?: { scopes?: { scope: string; token_types?: string[] }[] } };
    }>("feishu.api.read_app_scopes", "GET", `/open-apis/application/v6/applications/${encodeURIComponent(this.appId)}?lang=zh_cn`);
    const scopes = result.data?.app?.scopes;
    if (!Array.isArray(scopes)) {
      throw this.makeError(stage, "ERR_FEISHU_SCOPE_LIST_UNAVAILABLE", "Feishu did not return data.app.scopes");
    }
    if (scopes.some(item => ["im:message.group_msg", "im:message.group_msg:readonly"].includes(item.scope)
      && (item.token_types == null || item.token_types.includes("tenant")))) {
      this.observePermission(stage, true, {});
      return;
    }
    const reason = "当前应用的已开通权限中缺少获取群组中所有消息的权限";
    const request = feishuAppPermission(this.appId, this.baseUrl, stage, ["im:message.group_msg"]);
    this.config.onPermission?.(stage, request);
    throw this.makeError(stage, "ERR_FEISHU_GROUP_SCOPE_MISSING", reason);
  }

  async getBotInfo(): Promise<FeishuBotInfo> {
    const res = await this.requestAuthedJson<{
      bot?: {
        app_name?: string;
        open_id?: string;
        activate_status?: number;
      };
    }>("feishu.api.bot_info", "GET", "/open-apis/bot/v3/info");

    return {
      appName: res.bot?.app_name ?? "Feishu Bot",
      openId: res.bot?.open_id ?? "",
      activateStatus: res.bot?.activate_status,
    };
  }

  async listChats(options?: {
    pageSize?: number;
    pageToken?: string;
  }): Promise<{
    items: FeishuChatSummary[];
    pageToken?: string;
    hasMore: boolean;
  }> {
    const params = new URLSearchParams();
    if (options?.pageSize !== undefined) {
      params.set("page_size", String(Math.max(1, Math.min(100, options.pageSize))));
    }
    if (options?.pageToken) {
      params.set("page_token", options.pageToken);
    }
    const qs = params.toString();
    const res = await this.requestAuthedJson<{
      data?: {
        items?: Array<{
          chat_id?: string;
          name?: string;
          description?: string;
          chat_mode?: string;
          chat_type?: string;
          external?: boolean;
          owner_id?: string;
        }>;
        page_token?: string;
        has_more?: boolean;
      };
    }>("feishu.api.list_chats", "GET", `/open-apis/im/v1/chats${qs ? `?${qs}` : ""}`);

    const items: FeishuChatSummary[] = (res.data?.items ?? [])
      .filter((item) => typeof item.chat_id === "string" && item.chat_id.length > 0)
      .map((item) => ({
        chatId: item.chat_id!,
        name: item.name || item.chat_id!,
        ...(item.description ? { description: item.description } : {}),
        ...(item.chat_mode ? { chatMode: item.chat_mode } : {}),
        ...(item.chat_type ? { chatType: item.chat_type } : {}),
        ...(item.external !== undefined ? { external: item.external } : {}),
        ...(item.owner_id ? { ownerId: item.owner_id } : {}),
      }));

    return {
      items,
      ...(res.data?.page_token ? { pageToken: res.data.page_token } : {}),
      hasMore: Boolean(res.data?.has_more),
    };
  }

  async listMessages(options: {
    containerId: string;
    containerIdType?: "chat" | "thread";
    pageSize?: number;
    pageToken?: string;
    startTime?: string;
    endTime?: string;
    sortType?: "ByCreateTimeAsc" | "ByCreateTimeDesc";
  }): Promise<{
    items: FeishuRawMessageItem[];
    pageToken?: string;
    hasMore: boolean;
  }> {
    const params = new URLSearchParams();
    params.set("container_id_type", options.containerIdType ?? "chat");
    params.set("container_id", options.containerId);
    if (options.pageSize !== undefined) {
      params.set("page_size", String(Math.max(1, Math.min(50, options.pageSize))));
    }
    if (options.pageToken) {
      params.set("page_token", options.pageToken);
    }
    if (options.startTime) {
      params.set("start_time", options.startTime);
    }
    if (options.endTime) {
      params.set("end_time", options.endTime);
    }
    if (options.sortType) {
      params.set("sort_type", options.sortType);
    }

    const res = await this.requestAuthedJson<{
      data?: {
        items?: FeishuRawMessageItem[];
        page_token?: string;
        has_more?: boolean;
      };
    }>("feishu.api.list_messages", "GET", `/open-apis/im/v1/messages?${params.toString()}`);

    return {
      items: res.data?.items ?? [],
      ...(res.data?.page_token ? { pageToken: res.data.page_token } : {}),
      hasMore: Boolean(res.data?.has_more),
    };
  }

  async sendMessage(options: {
    receiveId: string;
    receiveIdType?: FeishuReceiveIdType;
    msgType: string;
    content: string;
    uuid?: string;
  }): Promise<{ messageId: string; chatId?: string }> {
    const receiveIdType = options.receiveIdType ?? "chat_id";
    const res = await this.requestAuthedJson<{
      data?: {
        message_id?: string;
        chat_id?: string;
      };
    }>(
      "feishu.api.send_message",
      "POST",
      `/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(receiveIdType)}`,
      {
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({
          receive_id: options.receiveId,
          msg_type: options.msgType,
          content: options.content,
          ...(options.uuid ? { uuid: options.uuid } : {}),
        }),
      },
    );

    const messageId = res.data?.message_id;
    if (!messageId) {
      throw this.makeError(
        "feishu.api.send_message",
        "ERR_FEISHU_EMPTY_MESSAGE_ID",
        "Feishu sendMessage did not return message_id",
      );
    }
    return {
      messageId,
      ...(res.data?.chat_id ? { chatId: res.data.chat_id } : {}),
    };
  }

  async addProcessingReaction(messageId: string): Promise<string> {
    const stage = "feishu.api.add_reaction";
    const response = await this.requestAuthedJson<{ data?: { reaction_id?: string } }>(
      stage,
      "POST",
      `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
      {
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({ reaction_type: { emoji_type: "Typing" } }),
      },
    );
    const reactionId = response.data?.reaction_id;
    if (!reactionId) {
      throw this.makeError(stage, "ERR_FEISHU_EMPTY_REACTION_ID", "Feishu did not return reaction_id");
    }
    return reactionId;
  }

  async removeReaction(messageId: string, reactionId: string): Promise<void> {
    await this.requestAuthedJson(
      "feishu.api.remove_reaction",
      "DELETE",
      `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(reactionId)}`,
    );
  }

  async replyMessage(options: {
    messageId: string;
    msgType: string;
    content: string;
    replyInThread?: boolean;
    uuid?: string;
  }): Promise<{ messageId: string; chatId?: string }> {
    const res = await this.requestAuthedJson<{
      data?: {
        message_id?: string;
        chat_id?: string;
      };
    }>(
      "feishu.api.reply_message",
      "POST",
      `/open-apis/im/v1/messages/${encodeURIComponent(options.messageId)}/reply`,
      {
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({
          msg_type: options.msgType,
          content: options.content,
          ...(options.replyInThread !== undefined ? { reply_in_thread: options.replyInThread } : {}),
          ...(options.uuid ? { uuid: options.uuid } : {}),
        }),
      },
    );

    const messageId = res.data?.message_id;
    if (!messageId) {
      throw this.makeError(
        "feishu.api.reply_message",
        "ERR_FEISHU_EMPTY_MESSAGE_ID",
        "Feishu replyMessage did not return message_id",
      );
    }
    return {
      messageId,
      ...(res.data?.chat_id ? { chatId: res.data.chat_id } : {}),
    };
  }

  async uploadImage(
    bytes: Uint8Array,
    fileName: string,
    imageType: "message" | "avatar" = "message",
  ): Promise<string> {
    if (bytes.byteLength === 0) {
      throw this.makeError("feishu.api.upload_image", "ERR_FEISHU_EMPTY_FILE", "Image payload is empty");
    }
    if (bytes.byteLength > MAX_FEISHU_IMAGE_BYTES) {
      throw this.makeError(
        "feishu.api.upload_image",
        "ERR_FEISHU_IMAGE_TOO_LARGE",
        `Image exceeds 10 MiB Feishu limit (${bytes.byteLength} bytes)`,
      );
    }

    const form = buildMultipartBody([
      { name: "image_type", value: imageType },
      { name: "image", value: bytes, fileName, contentType: "application/octet-stream" },
    ]);

    const res = await this.requestAuthedJson<{ data?: { image_key?: string } }>(
      "feishu.api.upload_image",
      "POST",
      "/open-apis/im/v1/images",
      {
        contentType: form.contentType,
        body: form.body,
      },
    );

    const imageKey = res.data?.image_key;
    if (!imageKey) {
      throw this.makeError(
        "feishu.api.upload_image",
        "ERR_FEISHU_EMPTY_IMAGE_KEY",
        "Feishu uploadImage did not return image_key",
      );
    }
    return imageKey;
  }

  async uploadFile(
    bytes: Uint8Array,
    fileName: string,
    fileType: FeishuUploadFileType,
    durationMs?: number,
  ): Promise<string> {
    if (bytes.byteLength === 0) {
      throw this.makeError("feishu.api.upload_file", "ERR_FEISHU_EMPTY_FILE", "File payload is empty");
    }
    if (bytes.byteLength > MAX_FEISHU_FILE_BYTES) {
      throw this.makeError(
        "feishu.api.upload_file",
        "ERR_FEISHU_FILE_TOO_LARGE",
        `File exceeds 30 MiB Feishu limit (${bytes.byteLength} bytes)`,
      );
    }

    const parts: MultipartFieldPart[] = [
      { name: "file_type", value: fileType },
      { name: "file_name", value: fileName },
    ];
    if (durationMs !== undefined) {
      parts.push({ name: "duration", value: String(Math.round(durationMs)) });
    }
    parts.push({
      name: "file",
      value: bytes,
      fileName,
      contentType: "application/octet-stream",
    });

    const form = buildMultipartBody(parts);
    const res = await this.requestAuthedJson<{ data?: { file_key?: string } }>(
      "feishu.api.upload_file",
      "POST",
      "/open-apis/im/v1/files",
      {
        contentType: form.contentType,
        body: form.body,
      },
    );

    const fileKey = res.data?.file_key;
    if (!fileKey) {
      throw this.makeError(
        "feishu.api.upload_file",
        "ERR_FEISHU_EMPTY_FILE_KEY",
        "Feishu uploadFile did not return file_key",
      );
    }
    return fileKey;
  }

  async downloadMessageResource(options: {
    messageId: string;
    fileKey: string;
    type: "image" | "file";
  }): Promise<{ bytes: Uint8Array; contentType?: string; fileName?: string }> {
    const stage = "feishu.api.download_resource";
    const pathWithQuery = `/open-apis/im/v1/messages/${encodeURIComponent(options.messageId)}/resources/${encodeURIComponent(options.fileKey)}?type=${encodeURIComponent(options.type)}`;

    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.getTenantAccessToken(attempt > 0);
      const response = await this.fetchRaw(stage, `${this.baseUrl}${pathWithQuery}`, {
        method: "GET",
        headers: {
          authorization: `Bearer ${token}`,
        },
      });

      const contentType = response.headers.get("content-type") ?? undefined;
      if (!response.ok) {
        let code: string | number = response.status;
        let reason = `Failed to download resource (HTTP ${response.status})`;
        const rawText = await response.text().catch(() => "");
        if (rawText) {
          try {
            const parsed = JSON.parse(rawText) as { code?: number; msg?: string };
            this.observePermission(stage, false, parsed);
            if (typeof parsed.code === "number") code = parsed.code;
            if (typeof parsed.msg === "string" && parsed.msg) reason = parsed.msg;
          } catch {
            reason = `HTTP ${response.status}: ${rawText.slice(0, 200)}`;
          }
        }
        if (
          attempt === 0 &&
          (response.status === 401 || (typeof code === "number" && TOKEN_INVALID_CODES.has(code)))
        ) {
          this.cachedToken = undefined;
          continue;
        }
        throw this.makeError(stage, code, reason);
      }

      if (contentType && contentType.toLowerCase().includes("application/json")) {
        const rawText = await response.text();
        try {
          const parsed = JSON.parse(rawText) as { code?: number; msg?: string };
          this.observePermission(stage, true, parsed);
          if (typeof parsed.code === "number" && parsed.code !== 0) {
            if (attempt === 0 && TOKEN_INVALID_CODES.has(parsed.code)) {
              this.cachedToken = undefined;
              continue;
            }
            throw this.makeError(
              stage,
              parsed.code,
              parsed.msg || `Feishu resource error ${parsed.code}`,
            );
          }
        } catch (error) {
          if (error instanceof PluginKernelError) throw error;
        }
        const fileName = extractFilenameFromDisposition(response.headers.get("content-disposition"));
        return {
          bytes: TEXT_ENCODER.encode(rawText),
          contentType,
          ...(fileName ? { fileName } : {}),
        };
      }

      const buffer = await response.arrayBuffer();
      this.observePermission(stage, true, {});
      const fileName = extractFilenameFromDisposition(response.headers.get("content-disposition"));
      return {
        bytes: new Uint8Array(buffer),
        ...(contentType ? { contentType } : {}),
        ...(fileName ? { fileName } : {}),
      };
    }

    throw this.makeError(stage, "ERR_FEISHU_AUTH_RETRY_EXHAUSTED", "Resource download token retry failed");
  }
}
