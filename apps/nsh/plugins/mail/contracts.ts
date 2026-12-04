import type { CliDownloadProgress, PluginFailure } from "../../runtime/plugins/shared-types.js";
import type {
  MailAccountSummary,
  MailMessageDetail,
  MailMessageSummary,
  MailQuery,
  MailThreadDetail,
  MailThreadSummary,
} from "../../runtime/plugins/mail-contracts.js";

export const MAIL_READER_SERVICE_ID = "mail.reader" as const;

export type {
  MailAccountSummary,
  MailAddress,
  MailAttachmentMeta,
  MailAuthState,
  MailLocator,
  MailMessageDetail,
  MailMessageSummary,
  MailPage,
  MailProviderKind,
  MailQuery,
  MailReaderService,
  MailSyncCursor,
  MailThreadDetail,
  MailThreadSummary,
} from "../../runtime/plugins/mail-contracts.js";

export type GmailOAuthClientMode = "default" | "custom";
export type GmailScopeMode = "readonly" | "modify";
export type ImapPresetKind = "gmail_app_password" | "qq" | "163" | "custom";
export type ImapSecurityMode = "tls" | "starttls";
export type MailCliStatus = "pending" | "installing" | "ready" | "error";

export interface ImapPresetSpec {
  readonly preset: ImapPresetKind;
  readonly imapHost: string;
  readonly imapPort: number;
  readonly imapSecurity: ImapSecurityMode;
  readonly sendImapId: boolean;
  readonly smtpHost: string;
  readonly smtpPort: number;
  readonly smtpSecurity: ImapSecurityMode;
  readonly webmailUrlTemplate?: string;
}

export const IMAP_PRESETS: Readonly<Record<ImapPresetKind, ImapPresetSpec>> = {
  gmail_app_password: {
    preset: "gmail_app_password",
    imapHost: "imap.gmail.com",
    imapPort: 993,
    imapSecurity: "tls",
    sendImapId: false,
    smtpHost: "smtp.gmail.com",
    smtpPort: 465,
    smtpSecurity: "tls",
    webmailUrlTemplate:
      "https://mail.google.com/mail/u/?authuser={email}#search/rfc822msgid%3A{rfcMessageId}",
  },
  qq: {
    preset: "qq",
    imapHost: "imap.qq.com",
    imapPort: 993,
    imapSecurity: "tls",
    sendImapId: true,
    smtpHost: "smtp.qq.com",
    smtpPort: 465,
    smtpSecurity: "tls",
    webmailUrlTemplate: "https://mail.qq.com",
  },
  "163": {
    preset: "163",
    imapHost: "imap.163.com",
    imapPort: 993,
    imapSecurity: "tls",
    sendImapId: true,
    smtpHost: "smtp.163.com",
    smtpPort: 465,
    smtpSecurity: "tls",
    webmailUrlTemplate: "https://mail.163.com",
  },
  custom: {
    preset: "custom",
    imapHost: "",
    imapPort: 993,
    imapSecurity: "tls",
    sendImapId: false,
    smtpHost: "",
    smtpPort: 465,
    smtpSecurity: "tls",
  },
};

export interface GmailOAuthAccountMeta {
  readonly clientMode: GmailOAuthClientMode;
  readonly clientId?: string;
  readonly hasClientSecret: boolean;
  readonly scopeMode: GmailScopeMode;
  readonly hostedDomain?: string;
  readonly loginHint?: string;
  readonly customRedirectUri?: string;
  readonly customAuthEndpoint?: string;
  readonly customTokenEndpoint?: string;
  readonly customApiBaseUrl?: string;
  readonly hasRefreshToken: boolean;
  readonly tokenExpiresAt?: string;
}

export interface ImapSmtpAccountMeta {
  readonly preset: ImapPresetKind;
  readonly imapHost: string;
  readonly imapPort: number;
  readonly imapSecurity: ImapSecurityMode;
  readonly imapUsername: string;
  readonly hasImapPassword: boolean;
  readonly sendImapId: boolean;
  readonly smtpEnabled: boolean;
  readonly smtpHost?: string;
  readonly smtpPort?: number;
  readonly smtpSecurity?: ImapSecurityMode;
  readonly smtpUsername?: string;
  readonly hasSmtpPassword: boolean;
  readonly webmailUrlTemplate?: string;
}

export interface MailAccountView extends MailAccountSummary {
  readonly gmail?: GmailOAuthAccountMeta;
  readonly imap?: ImapSmtpAccountMeta;
  readonly lastError?: PluginFailure;
}

export interface GmailOAuthPendingView {
  readonly status: "idle" | "authorizing" | "error";
  readonly sessionId?: string;
  readonly accountId?: string;
  readonly label?: string;
  readonly clientMode?: GmailOAuthClientMode;
  readonly authUrl?: string;
  readonly redirectUri?: string;
  readonly loopbackListening?: boolean;
  readonly expiresAt?: string;
  readonly error?: PluginFailure;
}

export interface MailExplorerView {
  readonly viewMode: "messages" | "threads";
  readonly accountId?: string;
  readonly lastQuery?: MailQuery;
  readonly loading: boolean;
  readonly messages: readonly MailMessageSummary[];
  readonly threads: readonly MailThreadSummary[];
  readonly nextPageToken?: string;
  readonly selectedMessage?: MailMessageDetail;
  readonly selectedThread?: MailThreadDetail;
  readonly error?: PluginFailure;
}

export interface MailPluginState {
  readonly defaultGmailClientConfigured: boolean;
  readonly accounts: readonly MailAccountView[];
  readonly defaultAccountId?: string;
  readonly oauth: GmailOAuthPendingView;
  readonly explorer: MailExplorerView;
  readonly cliStatus: MailCliStatus;
  readonly cliVersion?: string;
  readonly cliProgress?: CliDownloadProgress;
  readonly cliError?: PluginFailure;
  readonly installedSkills: readonly string[];
  readonly lastTestResult?: {
    readonly ok: boolean;
    readonly accountId: string;
    readonly at: string;
    readonly message: string;
  };
}

export interface SaveImapAccountInput {
  readonly accountId?: string;
  readonly label: string;
  readonly email: string;
  readonly displayName?: string;
  readonly preset: ImapPresetKind;
  readonly imapHost: string;
  readonly imapPort: number;
  readonly imapSecurity: ImapSecurityMode;
  readonly imapUsername: string;
  readonly imapPassword?: string;
  readonly sendImapId?: boolean;
  readonly smtpEnabled?: boolean;
  readonly smtpHost?: string;
  readonly smtpPort?: number;
  readonly smtpSecurity?: ImapSecurityMode;
  readonly smtpUsername?: string;
  readonly smtpPassword?: string;
  readonly webmailUrlTemplate?: string;
  readonly setAsDefault?: boolean;
}

export interface BeginGmailOAuthInput {
  readonly accountId?: string;
  readonly label?: string;
  readonly clientMode: GmailOAuthClientMode;
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly scopeMode?: GmailScopeMode;
  readonly hostedDomain?: string;
  readonly loginHint?: string;
  readonly customRedirectUri?: string;
  readonly customAuthEndpoint?: string;
  readonly customTokenEndpoint?: string;
  readonly customApiBaseUrl?: string;
}

export type MailPluginCommand =
  | ({ readonly type: "begin_gmail_oauth" } & BeginGmailOAuthInput)
  | { readonly type: "complete_gmail_oauth"; readonly callbackInput: string }
  | { readonly type: "cancel_gmail_oauth" }
  | { readonly type: "refresh_gmail_auth"; readonly accountId: string }
  | ({ readonly type: "save_imap_account" } & SaveImapAccountInput)
  | { readonly type: "test_account"; readonly accountId: string }
  | { readonly type: "set_default_account"; readonly accountId: string }
  | { readonly type: "remove_account"; readonly accountId: string }
  | { readonly type: "reinstall_cli" }
  | {
      readonly type: "search_mail";
      readonly viewMode: "messages" | "threads";
      readonly query: MailQuery;
    }
  | {
      readonly type: "open_message";
      readonly accountId?: string;
      readonly mailbox?: string;
      readonly messageId: string;
    }
  | {
      readonly type: "open_thread";
      readonly accountId?: string;
      readonly mailbox?: string;
      readonly threadId: string;
    }
  | { readonly type: "close_explorer_detail" }
  | { readonly type: "clear_explorer" };
