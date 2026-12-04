import { Buffer } from "node:buffer";
import type {
  MailAddress,
  MailAttachmentMeta,
  MailLocator,
  MailMessageDetail,
  MailThreadSummary,
} from "../contracts.js";
import { buildGmailWebUrl } from "./presets.js";

export interface RawGmailHeader {
  name?: string;
  value?: string;
}

export interface RawGmailPart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: RawGmailHeader[];
  body?: {
    attachmentId?: string;
    size?: number;
    data?: string;
  };
  parts?: RawGmailPart[];
}

export interface RawGmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  historyId?: string;
  internalDate?: string;
  payload?: RawGmailPart;
}

export interface RawGmailThread {
  id: string;
  historyId?: string;
  messages?: RawGmailMessage[];
}

export function decodeBase64UrlUtf8(data: string): string {
  if (!data) return "";
  const normalized = data.replace(/-/g, "+").replace(/_/g, "/");
  const padding = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + padding, "base64").toString("utf8");
}

export function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

export function stripHtmlToText(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t]{2,}/g, " ")
    .replace(/^[ \t]+|[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function parseAddressHeader(raw: string | undefined): MailAddress[] {
  if (!raw?.trim()) return [];
  const entries: string[] = [];
  let current = "";
  let inQuotes = false;
  let angleDepth = 0;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '"' && raw[i - 1] !== "\\") {
      inQuotes = !inQuotes;
      current += ch;
    } else if (!inQuotes && ch === "<") {
      angleDepth += 1;
      current += ch;
    } else if (!inQuotes && ch === ">" && angleDepth > 0) {
      angleDepth -= 1;
      current += ch;
    } else if (!inQuotes && angleDepth === 0 && ch === ",") {
      if (current.trim()) entries.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) entries.push(current.trim());

  const addresses: MailAddress[] = [];
  for (const entry of entries) {
    const angled = /^(.*)<([^<>]+)>\s*$/.exec(entry);
    if (angled) {
      const name = angled[1]!.trim().replace(/^"(.*)"$/, "$1").trim();
      const email = angled[2]!.trim();
      if (email) addresses.push({ ...(name ? { name } : {}), email });
    } else {
      const email = entry.replace(/^"(.*)"$/, "$1").trim();
      if (email) addresses.push({ email });
    }
  }
  return addresses;
}

function readHeader(headers: RawGmailHeader[] | undefined, targetName: string): string | undefined {
  if (!headers) return undefined;
  const lower = targetName.toLowerCase();
  return headers.find((h) => h.name?.toLowerCase() === lower)?.value?.trim();
}

function parseRefList(raw: string | undefined): string[] | undefined {
  if (!raw?.trim()) return undefined;
  const tokens = raw.trim().split(/\s+/).map((item) => item.trim()).filter(Boolean);
  return tokens.length > 0 ? tokens : undefined;
}

function parseIsoDate(dateHeader: string | undefined, internalDateMs: string | undefined): string {
  if (dateHeader) {
    const parsed = Date.parse(dateHeader);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  if (internalDateMs && /^\d+$/.test(internalDateMs)) {
    return new Date(Number(internalDateMs)).toISOString();
  }
  return new Date(0).toISOString();
}

function walkMimeParts(
  part: RawGmailPart | undefined,
  acc: { texts: string[]; htmls: string[]; attachments: MailAttachmentMeta[] },
): void {
  if (!part) return;
  const mimeType = (part.mimeType ?? "application/octet-stream").toLowerCase();
  const filename = part.filename?.trim() || undefined;
  const disposition = readHeader(part.headers, "content-disposition")?.toLowerCase() ?? "";
  const contentId = readHeader(part.headers, "content-id")?.replace(/^<|>$/g, "");
  const isAttachment =
    Boolean(filename) || Boolean(part.body?.attachmentId) || disposition.startsWith("attachment");

  if (!part.parts?.length) {
    if (isAttachment) {
      acc.attachments.push({
        partId: part.partId || String(acc.attachments.length),
        ...(filename ? { filename } : {}),
        mimeType,
        ...(typeof part.body?.size === "number" ? { size: part.body.size } : {}),
        ...(part.body?.attachmentId ? { attachmentId: part.body.attachmentId } : {}),
        ...(contentId ? { contentId } : {}),
        ...(disposition.startsWith("inline") ? { inline: true } : {}),
      });
      return;
    }
    const decoded = part.body?.data ? decodeBase64UrlUtf8(part.body.data) : "";
    if (decoded) {
      if (mimeType === "text/plain") acc.texts.push(decoded);
      else if (mimeType === "text/html") acc.htmls.push(decoded);
    }
    return;
  }

  for (const child of part.parts) {
    walkMimeParts(child, acc);
  }
}

export function extractGmailMessageDetail(
  raw: RawGmailMessage,
  context: { readonly accountId: string; readonly accountEmail: string; readonly mailbox: string },
): MailMessageDetail {
  const headers = raw.payload?.headers;
  const from = parseAddressHeader(readHeader(headers, "from"));
  const to = parseAddressHeader(readHeader(headers, "to"));
  const cc = parseAddressHeader(readHeader(headers, "cc"));
  const subject = readHeader(headers, "subject") || "(No Subject)";
  const rfcMessageId = readHeader(headers, "message-id");
  const inReplyTo = parseRefList(readHeader(headers, "in-reply-to"));
  const references = parseRefList(readHeader(headers, "references"));
  const date = parseIsoDate(readHeader(headers, "date"), raw.internalDate);
  const labels = raw.labelIds ?? [];

  const acc = { texts: [] as string[], htmls: [] as string[], attachments: [] as MailAttachmentMeta[] };
  walkMimeParts(raw.payload, acc);

  const htmlBody = acc.htmls[0];
  const textBody =
    acc.texts.length > 0 ? acc.texts.join("\n\n") : htmlBody ? stripHtmlToText(htmlBody) : undefined;

  const locator: MailLocator = {
    provider: "gmail_oauth",
    accountId: context.accountId,
    accountEmail: context.accountEmail,
    mailbox: context.mailbox,
    messageId: raw.id,
    threadId: raw.threadId,
    ...(rfcMessageId ? { rfcMessageId } : {}),
    webUrl: buildGmailWebUrl(context.accountEmail, raw.id),
  };

  return {
    id: raw.id,
    threadId: raw.threadId,
    accountId: context.accountId,
    mailbox: context.mailbox,
    ...(rfcMessageId ? { rfcMessageId } : {}),
    ...(inReplyTo ? { inReplyTo } : {}),
    ...(references ? { references } : {}),
    subject,
    from,
    to,
    ...(cc.length > 0 ? { cc } : {}),
    date,
    snippet: decodeHtmlEntities(raw.snippet ?? ""),
    unread: labels.includes("UNREAD"),
    flagged: labels.includes("STARRED"),
    labels,
    hasAttachments: acc.attachments.length > 0,
    locator,
    ...(textBody !== undefined ? { textBody } : {}),
    ...(htmlBody !== undefined ? { htmlBody } : {}),
    attachments: acc.attachments,
    ...(raw.historyId ? { historyId: raw.historyId } : {}),
  };
}

export function summarizeGmailThread(
  raw: RawGmailThread,
  context: { readonly accountId: string; readonly accountEmail: string; readonly mailbox: string },
): MailThreadSummary {
  const messages = [...(raw.messages ?? [])]
    .sort((a, b) => Number(a.internalDate ?? 0) - Number(b.internalDate ?? 0))
    .map((msg) => extractGmailMessageDetail(msg, context));

  const first = messages[0];
  const latest = messages[messages.length - 1];
  const participantMap = new Map<string, MailAddress>();
  const labelSet = new Set<string>();
  let unreadCount = 0;

  for (const msg of messages) {
    if (msg.unread) unreadCount += 1;
    for (const label of msg.labels) labelSet.add(label);
    for (const addr of [...msg.from, ...msg.to]) {
      const key = addr.email.toLowerCase();
      if (!participantMap.has(key) || (!participantMap.get(key)?.name && addr.name)) {
        participantMap.set(key, addr);
      }
    }
  }

  return {
    id: raw.id,
    accountId: context.accountId,
    mailbox: context.mailbox,
    subject: first?.subject || latest?.subject || "(No Subject)",
    participants: [...participantMap.values()],
    latestDate: latest?.date ?? new Date(0).toISOString(),
    snippet: latest?.snippet ?? first?.snippet ?? "",
    messageCount: messages.length,
    unreadCount,
    unread: unreadCount > 0,
    labels: [...labelSet],
    messageIds: messages.map((m) => m.id),
    locator: {
      provider: "gmail_oauth",
      accountId: context.accountId,
      accountEmail: context.accountEmail,
      mailbox: context.mailbox,
      messageId: latest?.id ?? raw.id,
      threadId: raw.id,
      ...(latest?.rfcMessageId ? { rfcMessageId: latest.rfcMessageId } : {}),
      webUrl: buildGmailWebUrl(context.accountEmail, raw.id),
    },
  };
}
