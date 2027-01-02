import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { PluginFailure } from "../../../runtime/plugins/shared-types.js";
import type {
  MailMessageDetail,
  MailMessageSummary,
  MailPage,
  MailQuery,
  MailThreadDetail,
  MailThreadSummary,
} from "../contracts.js";
import { MAIL_PLUGIN_ID } from "../manifest.js";
import {
  extractGmailMessageDetail,
  summarizeGmailThread,
  type RawGmailMessage,
  type RawGmailThread,
} from "./gmail-mime.js";
import { DEFAULT_GMAIL_API_BASE_URL, isReauthError } from "./gmail-oauth.js";
import { buildGmailSearchQuery } from "./presets.js";

export {
  decodeBase64UrlUtf8,
  decodeHtmlEntities,
  extractGmailMessageDetail,
  parseAddressHeader,
  stripHtmlToText,
  summarizeGmailThread,
  type RawGmailMessage,
  type RawGmailThread,
} from "./gmail-mime.js";

export interface GmailProfile {
  readonly emailAddress: string;
  readonly messagesTotal?: number;
  readonly threadsTotal?: number;
  readonly historyId?: string;
}

export interface GmailClientOptions {
  readonly accountId: string;
  readonly email: string;
  readonly apiBaseUrl?: string;
  readonly getAccessToken: (forceRefresh?: boolean) => Promise<string>;
  readonly onReauthRequired?: (failure: PluginFailure) => void;
  readonly fetcher?: typeof fetch;
}

const METADATA_HEADERS = [
  "From",
  "To",
  "Cc",
  "Subject",
  "Date",
  "Message-ID",
  "In-Reply-To",
  "References",
];

async function mapWithConcurrency<TInput, TOutput>(
  items: readonly TInput[],
  concurrency: number,
  worker: (item: TInput) => Promise<TOutput>,
): Promise<TOutput[]> {
  const results = Array.from<TOutput>({ length: items.length });
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index]!);
    }
  });
  await Promise.all(runners);
  return results;
}

export class GmailClient {
  private readonly apiBaseUrl: string;
  private readonly fetcher: typeof fetch;

  constructor(private readonly options: GmailClientOptions) {
    this.apiBaseUrl = (options.apiBaseUrl?.trim() || DEFAULT_GMAIL_API_BASE_URL).replace(/\/+$/, "");
    this.fetcher = options.fetcher ?? fetch;
  }

  private async requestJson<T>(
    stage: string,
    endpointPath: string,
    query?: URLSearchParams,
  ): Promise<T> {
    const suffix = query && [...query.keys()].length > 0 ? `?${query.toString()}` : "";
    const url = `${this.apiBaseUrl}${endpointPath}${suffix}`;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let token: string;
      try {
        token = await this.options.getAccessToken(attempt > 0);
      } catch (error) {
        if (isReauthError(error)) {
          this.options.onReauthRequired?.({
            stage,
            code: "ERR_GMAIL_REAUTH_REQUIRED",
            reason: error instanceof Error ? error.message : String(error),
          });
        }
        throw error;
      }

      let response: Response;
      try {
        response = await this.fetcher(url, {
          method: "GET",
          headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        });
      } catch (error) {
        throw new PluginKernelError({
          stage,
          code: "ERR_GMAIL_NETWORK",
          pluginId: MAIL_PLUGIN_ID,
          reason: error instanceof Error ? error.message : String(error),
          cause: error,
        });
      }

      if (response.status === 401 && attempt === 0) continue;

      const rawText = await response.text();
      let payload: Record<string, unknown> = {};
      if (rawText) {
        try {
          payload = JSON.parse(rawText) as Record<string, unknown>;
        } catch {
          payload = {};
        }
      }

      if (!response.ok) {
        const apiError = payload.error as
          | { code?: number; message?: string; status?: string; errors?: Array<{ reason?: string }> }
          | undefined;
        const code =
          response.status === 401
            ? "ERR_GMAIL_REAUTH_REQUIRED"
            : apiError?.errors?.[0]?.reason || apiError?.status || `HTTP_${response.status}`;
        const reason = apiError?.message || rawText.trim() || `Gmail API HTTP ${response.status}`;
        if (response.status === 401) {
          this.options.onReauthRequired?.({ stage, code, reason });
        }
        throw new PluginKernelError({ stage, code, pluginId: MAIL_PLUGIN_ID, reason });
      }
      return payload as T;
    }

    throw new PluginKernelError({
      stage,
      code: "ERR_GMAIL_REAUTH_REQUIRED",
      pluginId: MAIL_PLUGIN_ID,
      reason: "Gmail access token rejected after refresh",
    });
  }

  async getProfile(): Promise<GmailProfile> {
    return this.requestJson<GmailProfile>("mail.gmail.profile", "/users/me/profile");
  }

  async searchMessages(query?: MailQuery): Promise<MailPage<MailMessageSummary>> {
    const mailbox = query?.mailbox?.trim() || "INBOX";
    const limit = Math.min(Math.max(query?.limit ?? 20, 1), 50);
    const params = new URLSearchParams({ maxResults: String(limit) });
    const q = buildGmailSearchQuery(query);
    if (q) params.set("q", q);
    if (query?.pageToken?.trim()) params.set("pageToken", query.pageToken.trim());

    const list = await this.requestJson<{
      messages?: Array<{ id: string; threadId: string }>;
      nextPageToken?: string;
      resultSizeEstimate?: number;
    }>("mail.gmail.messages.search", "/users/me/messages", params);

    const items = await mapWithConcurrency(list.messages ?? [], 5, async (row) => {
      const metaParams = new URLSearchParams({ format: "metadata" });
      for (const h of METADATA_HEADERS) metaParams.append("metadataHeaders", h);
      const raw = await this.requestJson<RawGmailMessage>(
        "mail.gmail.messages.meta",
        `/users/me/messages/${encodeURIComponent(row.id)}`,
        metaParams,
      );
      return extractGmailMessageDetail(raw, {
        accountId: this.options.accountId,
        accountEmail: this.options.email,
        mailbox,
      });
    });

    return {
      items,
      ...(list.nextPageToken ? { nextPageToken: list.nextPageToken } : {}),
      ...(typeof list.resultSizeEstimate === "number" ? { totalEstimate: list.resultSizeEstimate } : {}),
      accountId: this.options.accountId,
      mailbox,
    };
  }

  async searchThreads(query?: MailQuery): Promise<MailPage<MailThreadSummary>> {
    const mailbox = query?.mailbox?.trim() || "INBOX";
    const limit = Math.min(Math.max(query?.limit ?? 20, 1), 30);
    const params = new URLSearchParams({ maxResults: String(limit) });
    const q = buildGmailSearchQuery(query);
    if (q) params.set("q", q);
    if (query?.pageToken?.trim()) params.set("pageToken", query.pageToken.trim());

    const list = await this.requestJson<{
      threads?: Array<{ id: string }>;
      nextPageToken?: string;
      resultSizeEstimate?: number;
    }>("mail.gmail.threads.search", "/users/me/threads", params);

    const items = await mapWithConcurrency(list.threads ?? [], 5, async (row) => {
      const metaParams = new URLSearchParams({ format: "metadata" });
      for (const h of METADATA_HEADERS) metaParams.append("metadataHeaders", h);
      const raw = await this.requestJson<RawGmailThread>(
        "mail.gmail.threads.meta",
        `/users/me/threads/${encodeURIComponent(row.id)}`,
        metaParams,
      );
      return summarizeGmailThread(raw, {
        accountId: this.options.accountId,
        accountEmail: this.options.email,
        mailbox,
      });
    });

    return {
      items,
      ...(list.nextPageToken ? { nextPageToken: list.nextPageToken } : {}),
      ...(typeof list.resultSizeEstimate === "number" ? { totalEstimate: list.resultSizeEstimate } : {}),
      accountId: this.options.accountId,
      mailbox,
    };
  }

  async getMessage(messageId: string, mailbox = "INBOX"): Promise<MailMessageDetail> {
    const raw = await this.requestJson<RawGmailMessage>(
      "mail.gmail.messages.get",
      `/users/me/messages/${encodeURIComponent(messageId)}`,
      new URLSearchParams({ format: "full" }),
    );
    return extractGmailMessageDetail(raw, {
      accountId: this.options.accountId,
      accountEmail: this.options.email,
      mailbox,
    });
  }

  async getThread(threadId: string, mailbox = "INBOX"): Promise<MailThreadDetail> {
    const raw = await this.requestJson<RawGmailThread>(
      "mail.gmail.threads.get",
      `/users/me/threads/${encodeURIComponent(threadId)}`,
      new URLSearchParams({ format: "full" }),
    );
    const context = { accountId: this.options.accountId, accountEmail: this.options.email, mailbox };
    const messages = [...(raw.messages ?? [])]
      .sort((a, b) => Number(a.internalDate ?? 0) - Number(b.internalDate ?? 0))
      .map((msg) => extractGmailMessageDetail(msg, context));
    return {
      ...summarizeGmailThread(raw, context),
      messages,
      ...(raw.historyId ? { historyId: raw.historyId } : {}),
    };
  }
}
