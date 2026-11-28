import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { FeishuClient, FeishuRawMessageItem, FeishuUploadFileType } from "./client.js";

export interface FeishuAttachmentRef {
  readonly kind: "image" | "file" | "audio" | "media";
  readonly messageId: string;
  readonly fileKey: string;
  readonly fileName?: string;
  readonly downloadType: "image" | "file";
}

export interface FeishuMentionRef {
  readonly key: string;
  readonly openId?: string;
  readonly userId?: string;
  readonly name: string;
}

export interface ParsedInboundFeishuMessage {
  readonly messageId: string;
  readonly chatId: string;
  readonly chatType: "p2p" | "group" | "unknown";
  readonly messageType: string;
  readonly senderId: string;
  readonly senderType: string;
  readonly text: string;
  readonly mentionedBot: boolean;
  readonly attachments: FeishuAttachmentRef[];
  readonly createdAt: string;
}

export interface DownloadedFeishuAttachment {
  readonly kind: "image" | "file" | "audio" | "media";
  readonly fileKey: string;
  readonly localPath: string;
  readonly byteLength: number;
  readonly mimeType: string;
  readonly imageBlock?: {
    readonly type: "image";
    readonly data: string;
    readonly mimeType: string;
  };
}

export const MAX_FEISHU_MODEL_IMAGES = 4;
export const MAX_FEISHU_MODEL_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_FEISHU_RESOURCE_DIRS = 50;
export const MAX_FEISHU_TEXT_CHUNK_CHARS = 3500;

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let out = "";
  const len = bytes.byteLength;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < len;
    const has2 = i + 2 < len;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;

    const triplet = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(triplet >>> 18) & 0x3f];
    out += BASE64_ALPHABET[(triplet >>> 12) & 0x3f];
    out += has1 ? BASE64_ALPHABET[(triplet >>> 6) & 0x3f] : "=";
    out += has2 ? BASE64_ALPHABET[triplet & 0x3f] : "=";
  }
  return out;
}

export function detectImageMimeType(bytes: Uint8Array, headerContentType?: string): string | undefined {
  if (bytes.byteLength >= 4) {
    if (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47
    ) {
      return "image/png";
    }
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return "image/jpeg";
    }
    if (
      bytes[0] === 0x47 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x38
    ) {
      return "image/gif";
    }
    if (
      bytes.byteLength >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return "image/webp";
    }
  }

  const normalized = headerContentType?.split(";")[0]?.trim().toLowerCase();
  if (
    normalized === "image/png" ||
    normalized === "image/jpeg" ||
    normalized === "image/jpg" ||
    normalized === "image/gif" ||
    normalized === "image/webp"
  ) {
    return normalized === "image/jpg" ? "image/jpeg" : normalized;
  }
  return undefined;
}

function extensionForMime(mimeType?: string): string {
  switch (mimeType) {
    case "image/png":
      return ".png";
    case "image/jpeg":
      return ".jpg";
    case "image/gif":
      return ".gif";
    case "image/webp":
      return ".webp";
    default:
      return ".bin";
  }
}

export function sanitizeFsSegment(raw: string, fallback = "item"): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "");
  return (cleaned || fallback).slice(0, 96);
}

export function inferFeishuFileType(fileName: string): FeishuUploadFileType {
  const ext = path.extname(fileName).toLowerCase();
  switch (ext) {
    case ".opus":
    case ".ogg":
      return "opus";
    case ".mp4":
    case ".mov":
      return "mp4";
    case ".pdf":
      return "pdf";
    case ".doc":
    case ".docx":
      return "doc";
    case ".xls":
    case ".xlsx":
      return "xls";
    case ".ppt":
    case ".pptx":
      return "ppt";
    default:
      return "stream";
  }
}

export function chatIdToSessionId(chatId: string, seq: number): string {
  const digest = createHash("sha256").update(chatId).digest("hex").slice(0, 16);
  const normalizedSeq = Math.max(1, Math.trunc(seq));
  return `feishu_${digest}_s${normalizedSeq}`;
}

function extractPostParagraphs(
  postRoot: unknown,
  messageId: string,
  attachments: FeishuAttachmentRef[],
): string {
  if (!postRoot || typeof postRoot !== "object") return "";
  const record = postRoot as Record<string, unknown>;
  const localeBody =
    (record.zh_cn as Record<string, unknown> | undefined) ??
    (record.en_us as Record<string, unknown> | undefined) ??
    (record.ja_jp as Record<string, unknown> | undefined) ??
    record;

  const lines: string[] = [];
  if (typeof localeBody.title === "string" && localeBody.title.trim()) {
    lines.push(localeBody.title.trim());
  }
  const paragraphs = Array.isArray(localeBody.content) ? localeBody.content : [];
  for (const lineNodes of paragraphs) {
    if (!Array.isArray(lineNodes)) continue;
    const chunks: string[] = [];
    for (const rawNode of lineNodes) {
      if (!rawNode || typeof rawNode !== "object") continue;
      const node = rawNode as Record<string, unknown>;
      const tag = typeof node.tag === "string" ? node.tag : "";
      if (tag === "text" || tag === "md") {
        if (typeof node.text === "string") chunks.push(node.text);
      } else if (tag === "a") {
        const label = typeof node.text === "string" ? node.text : "";
        const href = typeof node.href === "string" ? node.href : "";
        chunks.push(href ? (label ? `[${label}](${href})` : href) : label);
      } else if (tag === "at") {
        const name =
          typeof node.user_name === "string"
            ? node.user_name
            : typeof node.user_id === "string"
              ? node.user_id
              : "";
        if (name) chunks.push(`@${name}`);
      } else if (tag === "img" || tag === "media") {
        const imageKey = typeof node.image_key === "string" ? node.image_key : "";
        if (imageKey) {
          attachments.push({
            kind: "image",
            messageId,
            fileKey: imageKey,
            downloadType: "image",
          });
          chunks.push(`[图片 ${imageKey}]`);
        }
        const fileKey = typeof node.file_key === "string" ? node.file_key : "";
        if (fileKey) {
          attachments.push({
            kind: "media",
            messageId,
            fileKey,
            downloadType: "file",
          });
          chunks.push(`[媒体 ${fileKey}]`);
        }
      } else if (tag === "emotion" && typeof node.emoji_type === "string") {
        chunks.push(`[${node.emoji_type}]`);
      }
    }
    const mergedLine = chunks.join("").trim();
    if (mergedLine) {
      lines.push(mergedLine);
    }
  }
  return lines.join("\n").trim();
}

function extractInteractiveCardText(parsed: Record<string, unknown>): string {
  const parts: string[] = [];
  const header = parsed.header as { title?: { content?: unknown } } | undefined;
  if (typeof header?.title?.content === "string" && header.title.content.trim()) {
    parts.push(header.title.content.trim());
  }

  const visit = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (typeof obj.content === "string" && obj.content.trim()) {
      parts.push(obj.content.trim());
    }
    if (obj.text && typeof obj.text === "object") {
      const inner = (obj.text as { content?: unknown }).content;
      if (typeof inner === "string" && inner.trim()) {
        parts.push(inner.trim());
      }
    }
    if (Array.isArray(obj.elements)) {
      visit(obj.elements);
    }
    if (Array.isArray(obj.fields)) {
      visit(obj.fields);
    }
    if (Array.isArray(obj.columns)) {
      visit(obj.columns);
    }
    if (obj.body && typeof obj.body === "object") {
      visit(obj.body);
    }
  };

  visit(parsed);
  return parts.join("\n").trim() || "[交互卡片消息]";
}

export function decodeFeishuMessageContent(
  messageId: string,
  messageType: string,
  rawContent: string | undefined,
): { text: string; attachments: FeishuAttachmentRef[] } {
  const attachments: FeishuAttachmentRef[] = [];
  if (!rawContent) {
    return { text: `[${messageType}]`, attachments };
  }

  let parsed: Record<string, unknown>;
  try {
    const candidate = JSON.parse(rawContent) as unknown;
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      return { text: String(rawContent), attachments };
    }
    parsed = candidate as Record<string, unknown>;
  } catch {
    return { text: rawContent, attachments };
  }

  switch (messageType) {
    case "text":
      return {
        text: typeof parsed.text === "string" ? parsed.text : rawContent,
        attachments,
      };
    case "post":
      return {
        text: extractPostParagraphs(parsed, messageId, attachments) || "[富文本消息]",
        attachments,
      };
    case "image": {
      const imageKey = typeof parsed.image_key === "string" ? parsed.image_key : "";
      if (imageKey) {
        attachments.push({
          kind: "image",
          messageId,
          fileKey: imageKey,
          downloadType: "image",
        });
      }
      return {
        text: imageKey ? `[图片 ${imageKey}]` : "[图片]",
        attachments,
      };
    }
    case "file": {
      const fileKey = typeof parsed.file_key === "string" ? parsed.file_key : "";
      const fileName = typeof parsed.file_name === "string" ? parsed.file_name : undefined;
      if (fileKey) {
        attachments.push({
          kind: "file",
          messageId,
          fileKey,
          ...(fileName ? { fileName } : {}),
          downloadType: "file",
        });
      }
      return {
        text: fileName ? `[文件 ${fileName}]` : fileKey ? `[文件 ${fileKey}]` : "[文件]",
        attachments,
      };
    }
    case "audio": {
      const fileKey = typeof parsed.file_key === "string" ? parsed.file_key : "";
      if (fileKey) {
        attachments.push({
          kind: "audio",
          messageId,
          fileKey,
          fileName: `${fileKey}.opus`,
          downloadType: "file",
        });
      }
      return {
        text: fileKey ? `[语音消息 ${fileKey}]` : "[语音消息]",
        attachments,
      };
    }
    case "media": {
      const fileKey = typeof parsed.file_key === "string" ? parsed.file_key : "";
      const fileName = typeof parsed.file_name === "string" ? parsed.file_name : undefined;
      const imageKey = typeof parsed.image_key === "string" ? parsed.image_key : "";
      if (fileKey) {
        attachments.push({
          kind: "media",
          messageId,
          fileKey,
          ...(fileName ? { fileName } : {}),
          downloadType: "file",
        });
      }
      if (imageKey) {
        attachments.push({
          kind: "image",
          messageId,
          fileKey: imageKey,
          downloadType: "image",
        });
      }
      return {
        text: fileName ? `[视频 ${fileName}]` : "[视频消息]",
        attachments,
      };
    }
    case "interactive":
      return {
        text: extractInteractiveCardText(parsed),
        attachments,
      };
    default:
      return {
        text: `[飞书消息类型: ${messageType}]`,
        attachments,
      };
  }
}

function applyMentions(
  rawText: string,
  mentions: readonly FeishuMentionRef[],
  botOpenId?: string,
  botName?: string,
): { text: string; mentionedBot: boolean } {
  let mentionedBot = false;
  let cleaned = rawText;

  for (const mention of mentions) {
    const isBot =
      (Boolean(botOpenId) && mention.openId === botOpenId) ||
      (!botOpenId && Boolean(botName) && mention.name === botName);
    if (isBot) {
      mentionedBot = true;
      if (mention.key) {
        cleaned = cleaned.split(mention.key).join("");
      }
    } else if (mention.key) {
      const replacement = mention.name ? `@${mention.name}` : "";
      cleaned = cleaned.split(mention.key).join(replacement);
    }
  }

  // Strip any leftover @_user_N placeholders if mentions metadata omitted them.
  cleaned = cleaned.replace(/@_user_\d+/g, "").replace(/[ \t]{2,}/g, " ").trim();
  return { text: cleaned, mentionedBot };
}

function normalizeCreateTimeIso(raw: string | undefined, nowMs: number): string {
  if (raw && /^\d+$/.test(raw)) {
    const num = Number(raw);
    const ms = raw.length <= 10 ? num * 1000 : num;
    if (Number.isFinite(ms)) {
      return new Date(ms).toISOString();
    }
  }
  return new Date(nowMs).toISOString();
}

export function parseInboundFeishuEvent(
  payload: Record<string, unknown>,
  options?: { botOpenId?: string; botName?: string; nowMs?: number },
): ParsedInboundFeishuMessage | null {
  const header = payload.header as { event_type?: unknown } | undefined;
  const eventType =
    typeof header?.event_type === "string"
      ? header.event_type
      : typeof payload.type === "string"
        ? payload.type
        : "";
  if (eventType !== "im.message.receive_v1") {
    return null;
  }

  const event = payload.event as Record<string, unknown> | undefined;
  if (!event || typeof event !== "object") return null;

  const sender = event.sender as {
    sender_type?: unknown;
    sender_id?: { open_id?: unknown; user_id?: unknown; union_id?: unknown };
  } | undefined;
  const senderType = typeof sender?.sender_type === "string" ? sender.sender_type : "";
  if (senderType !== "user") {
    return null;
  }

  const message = event.message as {
    message_id?: unknown;
    chat_id?: unknown;
    chat_type?: unknown;
    message_type?: unknown;
    content?: unknown;
    create_time?: unknown;
    mentions?: Array<{
      key?: unknown;
      name?: unknown;
      id?: { open_id?: unknown; user_id?: unknown };
    }>;
  } | undefined;
  if (!message || typeof message !== "object") return null;

  const messageId = typeof message.message_id === "string" ? message.message_id : "";
  const chatId = typeof message.chat_id === "string" ? message.chat_id : "";
  if (!messageId || !chatId) return null;

  const chatTypeRaw = typeof message.chat_type === "string" ? message.chat_type : "";
  const chatType: "p2p" | "group" | "unknown" =
    chatTypeRaw === "p2p" ? "p2p" : chatTypeRaw === "group" ? "group" : "unknown";
  const messageType = typeof message.message_type === "string" ? message.message_type : "text";
  const rawContent = typeof message.content === "string" ? message.content : undefined;

  const mentions: FeishuMentionRef[] = (message.mentions ?? []).map((m) => ({
    key: typeof m.key === "string" ? m.key : "",
    name: typeof m.name === "string" ? m.name : "",
    ...(typeof m.id?.open_id === "string" ? { openId: m.id.open_id } : {}),
    ...(typeof m.id?.user_id === "string" ? { userId: m.id.user_id } : {}),
  }));

  const decoded = decodeFeishuMessageContent(messageId, messageType, rawContent);
  const { text, mentionedBot } = applyMentions(
    decoded.text,
    mentions,
    options?.botOpenId,
    options?.botName,
  );

  const senderId =
    (typeof sender?.sender_id?.open_id === "string" && sender.sender_id.open_id) ||
    (typeof sender?.sender_id?.user_id === "string" && sender.sender_id.user_id) ||
    (typeof sender?.sender_id?.union_id === "string" && sender.sender_id.union_id) ||
    "unknown";

  return {
    messageId,
    chatId,
    chatType,
    messageType,
    senderId,
    senderType,
    text,
    mentionedBot,
    attachments: decoded.attachments,
    createdAt: normalizeCreateTimeIso(
      typeof message.create_time === "string" ? message.create_time : undefined,
      options?.nowMs ?? Date.now(),
    ),
  };
}

export function formatRawMessageSummary(
  item: FeishuRawMessageItem,
  nowMs = Date.now(),
): {
  messageId: string;
  chatId: string;
  msgType: string;
  senderId: string;
  createdAt: string;
  text: string;
  attachments: FeishuAttachmentRef[];
} | null {
  const messageId = item.message_id ?? "";
  if (!messageId) return null;
  const msgType = item.msg_type ?? "text";
  const decoded = decodeFeishuMessageContent(messageId, msgType, item.body?.content);
  return {
    messageId,
    chatId: item.chat_id ?? "",
    msgType,
    senderId: item.sender?.id ?? item.sender?.sender_type ?? "unknown",
    createdAt: normalizeCreateTimeIso(item.create_time, nowMs),
    text: decoded.text,
    attachments: decoded.attachments,
  };
}

function pruneResourceDirs(resourcesRoot: string, maxDirs = MAX_FEISHU_RESOURCE_DIRS): void {
  if (!fs.existsSync(resourcesRoot)) return;
  const entries = fs.readdirSync(resourcesRoot, { withFileTypes: true }).filter((e) => e.isDirectory());
  if (entries.length <= maxDirs) return;

  const withMtime = entries.map((entry) => {
    const full = path.join(resourcesRoot, entry.name);
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(full).mtimeMs;
    } catch {
      // ignore stat errors
    }
    return { full, mtimeMs };
  });
  withMtime.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const toRemove = withMtime.length - maxDirs;
  for (let i = 0; i < toRemove; i++) {
    fs.rmSync(withMtime[i]!.full, { recursive: true, force: true });
  }
}

export async function downloadAndPersistAttachments(
  client: FeishuClient,
  attachments: readonly FeishuAttachmentRef[],
  cacheDir: string,
): Promise<DownloadedFeishuAttachment[]> {
  if (attachments.length === 0) return [];
  const resourcesRoot = path.join(cacheDir, "resources");
  fs.mkdirSync(resourcesRoot, { recursive: true });

  const results: DownloadedFeishuAttachment[] = [];
  let imageCount = 0;

  for (const ref of attachments) {
    const downloaded = await client.downloadMessageResource({
      messageId: ref.messageId,
      fileKey: ref.fileKey,
      type: ref.downloadType,
    });

    const detectedMime =
      ref.downloadType === "image"
        ? detectImageMimeType(downloaded.bytes, downloaded.contentType)
        : undefined;
    const effectiveMime =
      detectedMime ??
      downloaded.contentType?.split(";")[0]?.trim() ??
      "application/octet-stream";

    const dirPath = path.join(resourcesRoot, sanitizeFsSegment(ref.messageId, "msg"));
    fs.mkdirSync(dirPath, { recursive: true });

    const baseFileName = sanitizeFsSegment(
      ref.fileName ?? downloaded.fileName ?? `${ref.fileKey}${extensionForMime(detectedMime)}`,
      ref.fileKey,
    );
    const localPath = path.join(dirPath, baseFileName);
    fs.writeFileSync(localPath, downloaded.bytes);

    let imageBlock: DownloadedFeishuAttachment["imageBlock"];
    if (
      detectedMime &&
      imageCount < MAX_FEISHU_MODEL_IMAGES &&
      downloaded.bytes.byteLength <= MAX_FEISHU_MODEL_IMAGE_BYTES
    ) {
      imageCount += 1;
      imageBlock = {
        type: "image",
        data: uint8ArrayToBase64(downloaded.bytes),
        mimeType: detectedMime,
      };
    }

    results.push({
      kind: ref.kind,
      fileKey: ref.fileKey,
      localPath,
      byteLength: downloaded.bytes.byteLength,
      mimeType: effectiveMime,
      ...(imageBlock ? { imageBlock } : {}),
    });
  }

  pruneResourceDirs(resourcesRoot);
  return results;
}

export function buildMarkdownCardContent(markdown: string, title?: string): string {
  const card: Record<string, unknown> = {
    config: {
      wide_screen_mode: true,
    },
    elements: [
      {
        tag: "markdown",
        content: markdown,
      },
    ],
  };
  if (title && title.trim()) {
    card.header = {
      template: "blue",
      title: {
        tag: "plain_text",
        content: title.trim(),
      },
    };
  }
  return JSON.stringify(card);
}

export function splitFeishuText(text: string, maxChars = MAX_FEISHU_TEXT_CHUNK_CHARS): string[] {
  if (!text) return [""];
  if (text.length <= maxChars) return [text];

  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > maxChars) {
    const window = remaining.slice(0, maxChars);
    let breakAt = window.lastIndexOf("\n");
    if (breakAt < Math.floor(maxChars * 0.4)) {
      breakAt = maxChars;
    }
    chunks.push(remaining.slice(0, breakAt).trimEnd() || remaining.slice(0, maxChars));
    remaining = remaining.slice(breakAt).trimStart();
  }
  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}
