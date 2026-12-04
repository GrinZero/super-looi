import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import { IMAP_PRESETS, type ImapPresetSpec, type MailQuery } from "../contracts.js";
import { MAIL_PLUGIN_ID } from "../manifest.js";

export { IMAP_PRESETS, type ImapPresetSpec };

export function normalizeAccountSlug(raw: string, existing: Iterable<string>): string {
  const taken = new Set(existing);
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = cleaned || "account";
  if (!taken.has(base)) {
    return base;
  }
  let suffix = 2;
  while (taken.has(`${base}-${suffix}`)) {
    suffix += 1;
  }
  return `${base}-${suffix}`;
}

export function validateMailUrl(
  raw: string,
  stage: string,
  field: string,
  options?: { readonly allowLoopbackHttp?: boolean },
): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new PluginKernelError({
      stage,
      code: "ERR_MAIL_INVALID_URL",
      pluginId: MAIL_PLUGIN_ID,
      reason: `${field} cannot be empty`,
    });
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PluginKernelError({
      stage,
      code: "ERR_MAIL_INVALID_URL",
      pluginId: MAIL_PLUGIN_ID,
      reason: `Invalid URL for ${field}: "${raw}"`,
    });
  }

  const isHttps = parsed.protocol === "https:";
  const isLoopbackHttp =
    Boolean(options?.allowLoopbackHttp) &&
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");

  if (!isHttps && !isLoopbackHttp) {
    throw new PluginKernelError({
      stage,
      code: "ERR_MAIL_UNSUPPORTED_URL_SCHEME",
      pluginId: MAIL_PLUGIN_ID,
      reason: `${field} must use https://${options?.allowLoopbackHttp ? " (or loopback http://)" : ""}`,
    });
  }
  if (!parsed.hostname) {
    throw new PluginKernelError({
      stage,
      code: "ERR_MAIL_INVALID_URL",
      pluginId: MAIL_PLUGIN_ID,
      reason: `${field} must include a hostname`,
    });
  }
  return parsed.toString().replace(/\/+$/, "");
}

export function normalizeOptionalWebmailTemplate(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PluginKernelError({
      stage: "mail.imap.save",
      code: "ERR_MAIL_INVALID_WEBMAIL_URL",
      pluginId: MAIL_PLUGIN_ID,
      reason: `Invalid webmail URL template: "${trimmed}"`,
    });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new PluginKernelError({
      stage: "mail.imap.save",
      code: "ERR_MAIL_INVALID_WEBMAIL_URL",
      pluginId: MAIL_PLUGIN_ID,
      reason: "Webmail URL template must use http:// or https://",
    });
  }
  return trimmed;
}

export function buildGmailWebUrl(email: string, id: string): string {
  const authUser = email.trim() ? `?authuser=${encodeURIComponent(email.trim())}` : "";
  return `https://mail.google.com/mail/u/${authUser}#all/${encodeURIComponent(id)}`;
}

export function stripMessageIdBrackets(rfcMessageId: string | undefined): string {
  if (!rfcMessageId) return "";
  return rfcMessageId.trim().replace(/^<+|>+$/g, "");
}

export function buildImapWebUrl(
  template: string | undefined,
  params: {
    readonly email: string;
    readonly messageId: string;
    readonly threadId: string;
    readonly rfcMessageId?: string;
  },
): string | undefined {
  const trimmed = template?.trim();
  if (!trimmed) return undefined;
  const cleanRfc = stripMessageIdBrackets(params.rfcMessageId);
  if (trimmed.includes("{rfcMessageId}") && !cleanRfc) {
    return undefined;
  }
  return trimmed
    .replaceAll("{email}", encodeURIComponent(params.email))
    .replaceAll("{messageId}", encodeURIComponent(params.messageId))
    .replaceAll("{threadId}", encodeURIComponent(params.threadId))
    .replaceAll("{rfcMessageId}", encodeURIComponent(cleanRfc));
}

function formatGmailDateBound(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed.replaceAll("-", "/");
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new PluginKernelError({
      stage: "mail.query.compile",
      code: "ERR_MAIL_INVALID_DATE",
      pluginId: MAIL_PLUGIN_ID,
      reason: `Invalid date filter: "${raw}"`,
    });
  }
  return String(Math.floor(ms / 1000));
}

function formatPimdirDateBound(raw: string): string {
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }
  const parsed = new Date(trimmed);
  if (!Number.isFinite(parsed.getTime())) {
    throw new PluginKernelError({
      stage: "mail.query.compile",
      code: "ERR_MAIL_INVALID_DATE",
      pluginId: MAIL_PLUGIN_ID,
      reason: `Invalid date filter: "${raw}"`,
    });
  }
  // pimdir SEARCH §8 accepts YYYY-MM-DDTHH:MM(:SS)?(Z|±HH:MM)
  return parsed.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function mapGmailMailboxOperator(mailbox?: string): string | undefined {
  const trimmed = mailbox?.trim();
  if (!trimmed) return "in:inbox";
  const upper = trimmed.toUpperCase();
  if (upper === "ALL" || upper === "[GMAIL]/ALL MAIL") return undefined;
  if (upper === "INBOX") return "in:inbox";
  if (upper === "SENT" || upper === "[GMAIL]/SENT MAIL") return "in:sent";
  if (upper === "DRAFTS" || upper === "[GMAIL]/DRAFTS") return "in:drafts";
  if (upper === "TRASH" || upper === "[GMAIL]/TRASH") return "in:trash";
  if (upper === "SPAM" || upper === "[GMAIL]/SPAM") return "in:spam";
  if (upper === "STARRED" || upper === "[GMAIL]/STARRED") return "is:starred";
  return `label:${trimmed.replace(/\s+/g, "-")}`;
}

export function buildGmailSearchQuery(query?: MailQuery): string {
  const tokens: string[] = [];
  const mailboxOp = mapGmailMailboxOperator(query?.mailbox);
  if (mailboxOp) tokens.push(mailboxOp);

  const from = query?.from?.trim();
  if (from) {
    tokens.push(`from:(${from})`);
  }
  if (query?.after?.trim()) {
    const bound = formatGmailDateBound(query.after);
    if (bound) tokens.push(`after:${bound}`);
  }
  if (query?.before?.trim()) {
    const bound = formatGmailDateBound(query.before);
    if (bound) tokens.push(`before:${bound}`);
  }
  if (query?.unreadOnly) {
    tokens.push("is:unread");
  }
  if (query?.query?.trim()) {
    tokens.push(query.query.trim());
  }
  return tokens.join(" ");
}

export function buildHimalayaSearchTerms(query?: MailQuery): string[] {
  const terms: string[] = [];
  const from = query?.from?.trim();
  if (from) {
    terms.push(/\s/.test(from) ? `from:"${from.replace(/"/g, '\\"')}"` : `from:${from}`);
  }
  const after = query?.after?.trim() ? formatPimdirDateBound(query.after) : "";
  const before = query?.before?.trim() ? formatPimdirDateBound(query.before) : "";
  if (after || before) {
    terms.push(`date:${after}..${before}`);
  }
  if (query?.unreadOnly) {
    terms.push("is:unread");
  }
  if (query?.query?.trim()) {
    terms.push(query.query.trim());
  }
  return terms;
}
