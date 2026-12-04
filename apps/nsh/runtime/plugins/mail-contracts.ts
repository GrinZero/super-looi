export const MAIL_READER_SERVICE_ID = "mail.reader" as const;

export type MailProviderKind = "gmail_oauth" | "imap_smtp";

export type MailAuthState =
  | "unconfigured"
  | "authorizing"
  | "connected"
  | "reauth_required"
  | "error";

export interface MailAddress {
  readonly name?: string;
  readonly email: string;
}

export interface MailAttachmentMeta {
  readonly partId: string;
  readonly filename?: string;
  readonly mimeType: string;
  readonly size?: number;
  readonly attachmentId?: string;
  readonly contentId?: string;
  readonly inline?: boolean;
}

export interface MailLocator {
  readonly provider: MailProviderKind;
  readonly accountId: string;
  readonly accountEmail: string;
  readonly mailbox: string;
  readonly messageId: string;
  readonly threadId: string;
  readonly rfcMessageId?: string;
  readonly webUrl?: string;
}

/** Reserved incremental cursor fields for scheduled summary (Issue #21). */
export interface MailSyncCursor {
  readonly historyId?: string;
  readonly uidValidity?: number;
  readonly lastUid?: number;
  readonly lastMessageDate?: string;
}

export interface MailAccountSummary {
  readonly id: string;
  readonly slug: string;
  readonly label: string;
  readonly provider: MailProviderKind;
  readonly email: string;
  readonly displayName?: string;
  readonly isDefault: boolean;
  readonly authState: MailAuthState;
  readonly lastVerifiedAt?: string;
  readonly syncCursor?: MailSyncCursor;
}

export interface MailQuery {
  readonly accountId?: string;
  readonly mailbox?: string;
  readonly from?: string;
  readonly after?: string;
  readonly before?: string;
  readonly unreadOnly?: boolean;
  readonly query?: string;
  readonly limit?: number;
  readonly pageToken?: string;
}

export interface MailMessageSummary {
  readonly id: string;
  readonly threadId: string;
  readonly accountId: string;
  readonly mailbox: string;
  readonly rfcMessageId?: string;
  readonly inReplyTo?: readonly string[];
  readonly references?: readonly string[];
  readonly subject: string;
  readonly from: readonly MailAddress[];
  readonly to: readonly MailAddress[];
  readonly cc?: readonly MailAddress[];
  readonly date: string;
  readonly snippet: string;
  readonly unread: boolean;
  readonly flagged?: boolean;
  readonly labels: readonly string[];
  readonly hasAttachments: boolean;
  readonly locator: MailLocator;
}

export interface MailMessageDetail extends MailMessageSummary {
  readonly textBody?: string;
  readonly htmlBody?: string;
  readonly attachments: readonly MailAttachmentMeta[];
  readonly historyId?: string;
}

export interface MailThreadSummary {
  readonly id: string;
  readonly accountId: string;
  readonly mailbox: string;
  readonly subject: string;
  readonly participants: readonly MailAddress[];
  readonly latestDate: string;
  readonly snippet: string;
  readonly messageCount: number;
  readonly unreadCount: number;
  readonly unread: boolean;
  readonly labels: readonly string[];
  readonly messageIds: readonly string[];
  readonly locator: MailLocator;
}

export interface MailThreadDetail extends MailThreadSummary {
  readonly messages: readonly MailMessageDetail[];
  readonly historyId?: string;
}

export interface MailPage<T> {
  readonly items: readonly T[];
  readonly nextPageToken?: string;
  readonly totalEstimate?: number;
  readonly accountId: string;
  readonly mailbox: string;
}

/**
 * Canonical Mail plugin reader service exposed via DAG registry (`mail.reader`).
 * Distinguishes individual messages from threaded conversations and attaches original locators.
 */
export interface MailReaderService {
  listAccounts(): readonly MailAccountSummary[];
  getAccount(accountId?: string): MailAccountSummary | undefined;
  searchMessages(query?: MailQuery): Promise<MailPage<MailMessageSummary>>;
  searchThreads(query?: MailQuery): Promise<MailPage<MailThreadSummary>>;
  getMessage(
    messageId: string,
    options?: { readonly accountId?: string; readonly mailbox?: string },
  ): Promise<MailMessageDetail>;
  getThread(
    threadId: string,
    options?: { readonly accountId?: string; readonly mailbox?: string },
  ): Promise<MailThreadDetail>;
  getOriginalLocator(target: {
    readonly messageId?: string;
    readonly threadId?: string;
    readonly accountId?: string;
    readonly mailbox?: string;
  }): Promise<MailLocator>;
}
