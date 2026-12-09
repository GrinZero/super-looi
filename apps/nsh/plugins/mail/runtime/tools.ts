import type { AgentTool } from "@earendil-works/pi-agent-core";
import { bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import { extractPluginFailure } from "../../../runtime/plugins/errors.js";
import type { MailQuery, MailReaderService } from "../contracts.js";

function okResult(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    details: value,
    isError: false,
  };
}

function errorResult(error: unknown, stage: string) {
  const failure = extractPluginFailure(error, stage);
  const payload = { ok: false, error: failure };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    details: payload,
    isError: true,
  };
}

const listAccountsSchema = obj({});

const searchSchema = obj({
  accountId: opt(str({ description: "Mail account ID, slug, or email; defaults to default account" })),
  mailbox: opt(str({ description: "Mailbox folder or Gmail label (default INBOX, or ALL for all mail)" })),
  from: opt(str({ description: "Filter by sender name, email address, or @domain" })),
  after: opt(str({ description: "Lower date bound (YYYY-MM-DD or ISO-8601 timestamp)" })),
  before: opt(str({ description: "Upper date bound (YYYY-MM-DD or ISO-8601 timestamp)" })),
  unreadOnly: opt(bool({ description: "Only return unread emails/threads" })),
  query: opt(str({ description: "Keyword or subject/body search query" })),
  limit: opt(num({ description: "Maximum number of results (1-50, default 20)" })),
  pageToken: opt(str({ description: "Pagination token from a previous search response" })),
});

const getMessageSchema = obj({
  messageId: str({ description: "Message ID returned by mail_search_messages or mail_get_thread" }),
  accountId: opt(str({ description: "Mail account ID, slug, or email; defaults to default account" })),
  mailbox: opt(str({ description: "Mailbox folder (default INBOX)" })),
});

const getThreadSchema = obj({
  threadId: str({ description: "Thread ID returned by mail_search_threads or mail_search_messages" }),
  accountId: opt(str({ description: "Mail account ID, slug, or email; defaults to default account" })),
  mailbox: opt(str({ description: "Mailbox folder (default INBOX)" })),
});

function toQuery(params: Record<string, unknown>): MailQuery {
  return {
    ...(typeof params.accountId === "string" && params.accountId.trim() ? { accountId: params.accountId.trim() } : {}),
    ...(typeof params.mailbox === "string" && params.mailbox.trim() ? { mailbox: params.mailbox.trim() } : {}),
    ...(typeof params.from === "string" && params.from.trim() ? { from: params.from.trim() } : {}),
    ...(typeof params.after === "string" && params.after.trim() ? { after: params.after.trim() } : {}),
    ...(typeof params.before === "string" && params.before.trim() ? { before: params.before.trim() } : {}),
    ...(typeof params.unreadOnly === "boolean" ? { unreadOnly: params.unreadOnly } : {}),
    ...(typeof params.query === "string" && params.query.trim() ? { query: params.query.trim() } : {}),
    ...(typeof params.limit === "number" && Number.isFinite(params.limit) ? { limit: params.limit } : {}),
    ...(typeof params.pageToken === "string" && params.pageToken.trim() ? { pageToken: params.pageToken.trim() } : {}),
  };
}

export function buildMailTools(reader: MailReaderService): {
  readonly taskTools: readonly AgentTool<any>[];
} {
  const executeListAccounts = () => ({
    ok: true,
    accounts: reader.listAccounts(),
  });

  const executeSearchMessages = async (params: Record<string, unknown>) => ({
    ok: true,
    ...(await reader.searchMessages(toQuery(params))),
  });

  const executeSearchThreads = async (params: Record<string, unknown>) => ({
    ok: true,
    ...(await reader.searchThreads(toQuery(params))),
  });

  const executeGetMessage = async (params: Record<string, unknown>) => ({
    ok: true,
    message: await reader.getMessage(String(params.messageId ?? ""), {
      accountId: typeof params.accountId === "string" ? params.accountId : undefined,
      mailbox: typeof params.mailbox === "string" ? params.mailbox : undefined,
    }),
  });

  const executeGetThread = async (params: Record<string, unknown>) => ({
    ok: true,
    thread: await reader.getThread(String(params.threadId ?? ""), {
      accountId: typeof params.accountId === "string" ? params.accountId : undefined,
      mailbox: typeof params.mailbox === "string" ? params.mailbox : undefined,
    }),
  });

  const taskTools: AgentTool<any>[] = [
    {
      name: "mail_list_accounts",
      label: "Mail: List Accounts",
      description: "List configured Gmail OAuth and custom IMAP/SMTP mail accounts.",
      parameters: listAccountsSchema,
      execute: async () => okResult(executeListAccounts()),
    },
    {
      name: "mail_search_messages",
      label: "Mail: Search Messages",
      description: "Search individual emails by sender, date bounds, unread state, mailbox, or query.",
      parameters: searchSchema,
      execute: async (_id, params) => {
        try {
          return okResult(await executeSearchMessages(params as Record<string, unknown>));
        } catch (error) {
          return errorResult(error, "mail.tool.search_messages");
        }
      },
    },
    {
      name: "mail_search_threads",
      label: "Mail: Search Threads",
      description: "Search grouped email conversation threads with message count, unread count, and original webUrl.",
      parameters: searchSchema,
      execute: async (_id, params) => {
        try {
          return okResult(await executeSearchThreads(params as Record<string, unknown>));
        } catch (error) {
          return errorResult(error, "mail.tool.search_threads");
        }
      },
    },
    {
      name: "mail_get_message",
      label: "Mail: Read Message",
      description: "Read a single email's full text/HTML body, attachments, and original email locator.",
      parameters: getMessageSchema,
      execute: async (_id, params) => {
        try {
          return okResult(await executeGetMessage(params as Record<string, unknown>));
        } catch (error) {
          return errorResult(error, "mail.tool.get_message");
        }
      },
    },
    {
      name: "mail_get_thread",
      label: "Mail: Read Thread",
      description: "Read every message inside an email thread chronologically with original email locators.",
      parameters: getThreadSchema,
      execute: async (_id, params) => {
        try {
          return okResult(await executeGetThread(params as Record<string, unknown>));
        } catch (error) {
          return errorResult(error, "mail.tool.get_thread");
        }
      },
    },
  ];

  return { taskTools };
}
