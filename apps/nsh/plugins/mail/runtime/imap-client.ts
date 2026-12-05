import type {
  PluginTelemetryCapability,
  PluginTraceContext,
} from "../../../runtime/plugins/contracts.js";
import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import type {
  MailAddress,
  MailAttachmentMeta,
  MailLocator,
  MailMessageDetail,
  MailMessageSummary,
  MailPage,
  MailQuery,
  MailThreadDetail,
  MailThreadSummary,
} from "../contracts.js";
import { MAIL_PLUGIN_ID } from "../manifest.js";
import { stripHtmlToText } from "./gmail-mime.js";
import { execHimalayaJson } from "./guest-cli.js";
import { buildHimalayaSearchTerms, buildImapWebUrl, stripMessageIdBrackets } from "./presets.js";

export type HimalayaExecutor = <T>(
  args: readonly string[],
  options?: {
    readonly accountSlug?: string;
    readonly timeoutMs?: number;
    readonly stage?: string;
    readonly telemetry?: PluginTelemetryCapability;
    readonly traceContext?: PluginTraceContext;
  },
) => Promise<T>;

export interface ImapClientOptions {
  readonly accountId: string;
  readonly accountSlug: string;
  readonly email: string;
  readonly webmailUrlTemplate?: string;
  readonly executor?: HimalayaExecutor;
  readonly telemetry?: PluginTelemetryCapability;
  readonly traceContext?: PluginTraceContext;
}

interface RawHimalayaFlag {
  readonly raw?: string;
  readonly iana?: string;
}

interface RawHimalayaAddress {
  readonly name?: string | null;
  readonly email?: string | null;
}

interface RawHimalayaEnvelope {
  readonly id: string;
  readonly messageId?: string | null;
  readonly inReplyTo?: string[] | null;
  readonly flags?: RawHimalayaFlag[];
  readonly subject?: string;
  readonly from?: RawHimalayaAddress[];
  readonly to?: RawHimalayaAddress[];
  readonly cc?: RawHimalayaAddress[];
  readonly date?: string | null;
  readonly hasAttachment?: boolean;
}

interface RawHimalayaEnvelopePage {
  readonly envelopes?: RawHimalayaEnvelope[];
  readonly nextPage?: string | null;
  readonly total?: number | null;
}

interface RawHimalayaPart {
  readonly id: string;
  readonly role?: string;
  readonly filename?: string | null;
  readonly size?: number;
  readonly contentId?: string | null;
  readonly mime?: string;
}

interface RawHimalayaMessageRead extends RawHimalayaEnvelope {
  readonly headers?: Record<string, string | string[]>;
  readonly text?: string | null;
  readonly html?: string | null;
  readonly parts?: RawHimalayaPart[];
}

interface RawHimalayaAccountCheck {
  readonly account?: string;
  readonly backends?: Array<{
    readonly backend?: string;
    readonly ok?: boolean;
    readonly code?: string | null;
    readonly error?: string | null;
  }>;
}

function mapAddresses(list: readonly RawHimalayaAddress[] | undefined): MailAddress[] {
  if (!list) return [];
  return list
    .map((item) => {
      const email = item.email?.trim() ?? "";
      if (!email) return undefined;
      const name = item.name?.trim();
      return { ...(name ? { name } : {}), email };
    })
    .filter((item): item is MailAddress => Boolean(item));
}

function isUnreadFlags(flags: readonly RawHimalayaFlag[] | undefined): boolean {
  if (!flags) return true;
  return !flags.some(
    (flag) => flag.iana === "seen" || flag.raw?.toLowerCase() === "\\seen",
  );
}

function isFlaggedFlags(flags: readonly RawHimalayaFlag[] | undefined): boolean {
  if (!flags) return false;
  return flags.some(
    (flag) => flag.iana === "flagged" || flag.raw?.toLowerCase() === "\\flagged",
  );
}

function mapFlagLabels(flags: readonly RawHimalayaFlag[] | undefined): string[] {
  if (!flags) return [];
  return flags
    .map((flag) => flag.iana || flag.raw || "")
    .filter(Boolean);
}

function normalizeIsoDate(raw: string | null | undefined): string {
  if (!raw?.trim()) return new Date(0).toISOString();
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : raw.trim();
}

export function normalizeSubjectForThread(subject: string): string {
  let current = subject.trim();
  const prefixRe = /^(re|fwd?|aw|sv|回复|转发|答复)\s*[:：]\s*/i;
  while (prefixRe.test(current)) {
    current = current.replace(prefixRe, "").trim();
  }
  return current.toLowerCase();
}

function buildLocator(
  opts: ImapClientOptions,
  mailbox: string,
  messageId: string,
  threadId: string,
  rfcMessageId?: string,
): MailLocator {
  const webUrl = buildImapWebUrl(opts.webmailUrlTemplate, {
    email: opts.email,
    messageId,
    threadId,
    rfcMessageId,
  });
  return {
    provider: "imap_smtp",
    accountId: opts.accountId,
    accountEmail: opts.email,
    mailbox,
    messageId,
    threadId,
    ...(rfcMessageId ? { rfcMessageId } : {}),
    ...(webUrl ? { webUrl } : {}),
  };
}

function mapEnvelopeToSummary(
  env: RawHimalayaEnvelope,
  opts: ImapClientOptions,
  mailbox: string,
): MailMessageSummary {
  const rfcMessageId = env.messageId?.trim() || undefined;
  const inReplyTo = env.inReplyTo?.map((id) => id.trim()).filter(Boolean);
  const threadId = stripMessageIdBrackets(inReplyTo?.[0] ?? rfcMessageId) || env.id;

  return {
    id: env.id,
    threadId,
    accountId: opts.accountId,
    mailbox,
    ...(rfcMessageId ? { rfcMessageId } : {}),
    ...(inReplyTo && inReplyTo.length > 0 ? { inReplyTo } : {}),
    subject: env.subject?.trim() || "(No Subject)",
    from: mapAddresses(env.from),
    to: mapAddresses(env.to),
    ...(env.cc && env.cc.length > 0 ? { cc: mapAddresses(env.cc) } : {}),
    date: normalizeIsoDate(env.date),
    snippet: "",
    unread: isUnreadFlags(env.flags),
    flagged: isFlaggedFlags(env.flags),
    labels: mapFlagLabels(env.flags),
    hasAttachments: Boolean(env.hasAttachment),
    locator: buildLocator(opts, mailbox, env.id, threadId, rfcMessageId),
  };
}

export function groupEnvelopesIntoThreads(
  messages: readonly MailMessageSummary[],
  webmailUrlTemplate?: string,
): MailThreadSummary[] {
  if (messages.length === 0) return [];

  const parent = messages.map((_, idx) => idx);
  const find = (i: number): number => {
    let root = i;
    while (parent[root] !== root) root = parent[root]!;
    let cur = i;
    while (cur !== root) {
      const next = parent[cur]!;
      parent[cur] = root;
      cur = next;
    }
    return root;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const byRfcId = new Map<string, number>();
  const bySubject = new Map<string, number>();

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    const cleanRfc = stripMessageIdBrackets(msg.rfcMessageId).toLowerCase();
    if (cleanRfc) {
      const existing = byRfcId.get(cleanRfc);
      if (existing !== undefined) union(existing, i);
      else byRfcId.set(cleanRfc, i);
    }
    for (const ref of [...(msg.inReplyTo ?? []), ...(msg.references ?? [])]) {
      const cleanRef = stripMessageIdBrackets(ref).toLowerCase();
      if (!cleanRef) continue;
      const existing = byRfcId.get(cleanRef);
      if (existing !== undefined) union(existing, i);
      else byRfcId.set(cleanRef, i);
    }
    if ((msg.inReplyTo?.length ?? 0) === 0 && (msg.references?.length ?? 0) === 0) {
      const normSubject = normalizeSubjectForThread(msg.subject);
      if (normSubject && normSubject !== "(no subject)") {
        const existing = bySubject.get(normSubject);
        if (existing !== undefined) union(existing, i);
        else bySubject.set(normSubject, i);
      }
    }
  }

  const buckets = new Map<number, MailMessageSummary[]>();
  for (let i = 0; i < messages.length; i += 1) {
    const root = find(i);
    const list = buckets.get(root) ?? [];
    list.push(messages[i]!);
    buckets.set(root, list);
  }

  const threads: MailThreadSummary[] = [];
  for (const group of buckets.values()) {
    const ordered = [...group].sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
    const first = ordered[0]!;
    const latest = ordered[ordered.length - 1]!;
    const rootRfc = stripMessageIdBrackets(first.inReplyTo?.[0] ?? first.rfcMessageId);
    const threadId = rootRfc || `imap-thread:${first.id}`;

    const participantsMap = new Map<string, MailAddress>();
    const labelSet = new Set<string>();
    let unreadCount = 0;

    for (const msg of ordered) {
      if (msg.unread) unreadCount += 1;
      for (const label of msg.labels) labelSet.add(label);
      for (const addr of [...msg.from, ...msg.to]) {
        const key = addr.email.toLowerCase();
        if (!participantsMap.has(key) || (!participantsMap.get(key)?.name && addr.name)) {
          participantsMap.set(key, addr);
        }
      }
    }

    const webUrl = buildImapWebUrl(webmailUrlTemplate, {
      email: latest.locator.accountEmail,
      messageId: latest.id,
      threadId,
      rfcMessageId: latest.rfcMessageId,
    });

    threads.push({
      id: threadId,
      accountId: latest.accountId,
      mailbox: latest.mailbox,
      subject: first.subject,
      participants: [...participantsMap.values()],
      latestDate: latest.date,
      snippet: latest.snippet || latest.subject,
      messageCount: ordered.length,
      unreadCount,
      unread: unreadCount > 0,
      labels: [...labelSet],
      messageIds: ordered.map((item) => item.id),
      locator: {
        ...latest.locator,
        threadId,
        ...(webUrl ? { webUrl } : {}),
      },
    });
  }

  return threads.sort((a, b) => Date.parse(b.latestDate) - Date.parse(a.latestDate));
}

export class ImapClient {
  private readonly execute: HimalayaExecutor;

  constructor(private readonly options: ImapClientOptions) {
    this.execute = options.executor ?? execHimalayaJson;
  }

  async checkAccount(): Promise<void> {
    const stage = "mail.imap.check";
    const report = await this.execute<RawHimalayaAccountCheck>(
      ["account", "check"],
      { accountSlug: this.options.accountSlug, stage, timeoutMs: 30_000, telemetry: this.options.telemetry, traceContext: this.options.traceContext },
    );
    const failed = (report.backends ?? []).filter((entry) => entry.ok === false);
    if (failed.length > 0) {
      const first = failed[0]!;
      throw new PluginKernelError({
        stage,
        code: first.code || "ERR_IMAP_CHECK_FAILED",
        pluginId: MAIL_PLUGIN_ID,
        reason: failed
          .map((item) => `${item.backend ?? "mail"}: ${item.error ?? item.code ?? "failed"}`)
          .join("; "),
      });
    }
  }

  async searchMessages(query?: MailQuery): Promise<MailPage<MailMessageSummary>> {
    const mailbox = query?.mailbox?.trim() || "INBOX";
    const limit = Math.min(Math.max(query?.limit ?? 20, 1), 50);
    const terms = buildHimalayaSearchTerms(query);
    const args: string[] = [
      "envelope",
      terms.length > 0 ? "search" : "list",
      "-m",
      mailbox,
      "--page-size",
      String(limit),
    ];
    if (terms.length > 0) {
      args.push("--sort", "newest-first");
    }
    if (query?.pageToken?.trim()) {
      args.push("--page-token", query.pageToken.trim());
    }
    if (terms.length > 0) {
      args.push("--", ...terms);
    }

    const page = await this.execute<RawHimalayaEnvelopePage>(args, {
      accountSlug: this.options.accountSlug,
      stage: "mail.imap.messages.search",
      telemetry: this.options.telemetry,
      traceContext: this.options.traceContext,
    });

    const items = (page.envelopes ?? []).map((env) =>
      mapEnvelopeToSummary(env, this.options, mailbox),
    );
    return {
      items,
      ...(page.nextPage ? { nextPageToken: page.nextPage } : {}),
      ...(typeof page.total === "number" ? { totalEstimate: page.total } : {}),
      accountId: this.options.accountId,
      mailbox,
    };
  }

  async getMessage(messageId: string, mailbox = "INBOX"): Promise<MailMessageDetail> {
    const raw = await this.execute<RawHimalayaMessageRead>(
      ["message", "read", "-m", mailbox, messageId],
      {
        accountSlug: this.options.accountSlug,
        stage: "mail.imap.messages.get",
        telemetry: this.options.telemetry,
        traceContext: this.options.traceContext,
      },
    );
    const summary = mapEnvelopeToSummary(raw, this.options, mailbox);
    const headerRefsRaw = raw.headers?.references ?? raw.headers?.References;
    const referencesStr = Array.isArray(headerRefsRaw) ? headerRefsRaw.join(" ") : headerRefsRaw;
    const references = referencesStr
      ?.trim()
      .split(/\s+/)
      .map((item) => item.trim())
      .filter(Boolean);

    const htmlBody = raw.html?.trim() || undefined;
    const textBody = raw.text?.trim() || (htmlBody ? stripHtmlToText(htmlBody) : undefined);
    const attachments: MailAttachmentMeta[] = (raw.parts ?? [])
      .filter((part) => part.role && part.role !== "body")
      .map((part) => ({
        partId: part.id,
        ...(part.filename ? { filename: part.filename } : {}),
        mimeType: part.mime || "application/octet-stream",
        ...(typeof part.size === "number" ? { size: part.size } : {}),
        ...(part.contentId ? { contentId: part.contentId } : {}),
        ...(part.role === "inline" ? { inline: true } : {}),
      }));

    return {
      ...summary,
      ...(references && references.length > 0 ? { references } : {}),
      snippet: (textBody ?? "").slice(0, 180),
      hasAttachments: summary.hasAttachments || attachments.length > 0,
      ...(textBody !== undefined ? { textBody } : {}),
      ...(htmlBody !== undefined ? { htmlBody } : {}),
      attachments,
    };
  }

  async searchThreads(query?: MailQuery): Promise<MailPage<MailThreadSummary>> {
    const limit = Math.min(Math.max(query?.limit ?? 20, 1), 30);
    const page = await this.searchMessages({
      ...query,
      limit: Math.min(Math.max(limit * 3, 30), 100),
    });
    const threads = groupEnvelopesIntoThreads(page.items, this.options.webmailUrlTemplate)
      .slice(0, limit);
    return {
      items: threads,
      ...(page.nextPageToken ? { nextPageToken: page.nextPageToken } : {}),
      accountId: this.options.accountId,
      mailbox: page.mailbox,
    };
  }

  async getThread(threadId: string, mailbox = "INBOX"): Promise<MailThreadDetail> {
    const page = await this.searchMessages({ mailbox, limit: 80 });
    const grouped = groupEnvelopesIntoThreads(page.items, this.options.webmailUrlTemplate);
    const matched = grouped.find(
      (thread) =>
        thread.id === threadId ||
        thread.messageIds.includes(threadId) ||
        stripMessageIdBrackets(thread.locator.rfcMessageId) === stripMessageIdBrackets(threadId),
    );

    const targetIds = matched?.messageIds ?? [threadId];
    const detailed = await Promise.all(targetIds.map((id) => this.getMessage(id, mailbox)));
    const ordered = [...detailed].sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
    const reGrouped = groupEnvelopesIntoThreads(ordered, this.options.webmailUrlTemplate)[0];

    if (!reGrouped) {
      throw new PluginKernelError({
        stage: "mail.imap.threads.get",
        code: "ERR_MAIL_THREAD_NOT_FOUND",
        pluginId: MAIL_PLUGIN_ID,
        reason: `Thread "${threadId}" not found in mailbox "${mailbox}"`,
      });
    }

    return {
      ...reGrouped,
      id: matched?.id ?? reGrouped.id,
      messages: ordered.map((msg) => ({
        ...msg,
        threadId: matched?.id ?? reGrouped.id,
        locator: {
          ...msg.locator,
          threadId: matched?.id ?? reGrouped.id,
        },
      })),
    };
  }
}
