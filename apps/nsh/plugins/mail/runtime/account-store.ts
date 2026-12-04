import type { PluginSecretCapability, PluginStorage } from "../../../runtime/plugins/contracts.js";
import type { PluginFailure } from "../../../runtime/plugins/shared-types.js";
import type {
  GmailOAuthAccountMeta,
  ImapSmtpAccountMeta,
  MailAccountSummary,
  MailAccountView,
  MailAuthState,
  MailProviderKind,
  MailSyncCursor,
} from "../contracts.js";
import { DEFAULT_GOOGLE_TOKEN_ENDPOINT } from "./gmail-oauth.js";
import type { HimalayaAccountInput } from "./guest-cli.js";

const ACCOUNTS_KEY = "mail.accounts.v1";
const DEFAULT_ID_KEY = "mail.defaultAccountId.v1";

export interface StoredGmailMeta {
  readonly clientMode: "default" | "custom";
  readonly clientId: string;
  readonly scopeMode: "readonly" | "modify";
  readonly hostedDomain?: string;
  readonly loginHint?: string;
  readonly customRedirectUri?: string;
  readonly customAuthEndpoint?: string;
  readonly customTokenEndpoint?: string;
  readonly customApiBaseUrl?: string;
  readonly tokenExpiresAt?: string;
}

export interface StoredImapMeta {
  readonly preset: "gmail_app_password" | "qq" | "163" | "custom";
  readonly imapHost: string;
  readonly imapPort: number;
  readonly imapSecurity: "tls" | "starttls";
  readonly imapUsername: string;
  readonly sendImapId: boolean;
  readonly smtpEnabled: boolean;
  readonly smtpHost?: string;
  readonly smtpPort?: number;
  readonly smtpSecurity?: "tls" | "starttls";
  readonly smtpUsername?: string;
  readonly webmailUrlTemplate?: string;
}

export interface StoredMailAccount {
  readonly id: string;
  readonly slug: string;
  readonly label: string;
  readonly provider: MailProviderKind;
  readonly email: string;
  readonly displayName?: string;
  readonly authState: MailAuthState;
  readonly lastVerifiedAt?: string;
  readonly syncCursor?: MailSyncCursor;
  readonly lastError?: PluginFailure;
  readonly gmail?: StoredGmailMeta;
  readonly imap?: StoredImapMeta;
}

export interface GmailAccountSecrets {
  readonly clientSecret?: string;
  readonly accessToken?: string;
  readonly refreshToken?: string;
  readonly expiresAtMs: number;
}

export interface ImapAccountSecrets {
  readonly imapPassword?: string;
  readonly smtpPassword?: string;
}

function secretKey(accountId: string, field: string): string {
  return `acc.${accountId}.${field}`;
}

export class MailAccountStore {
  private accounts: StoredMailAccount[];
  private defaultAccountId: string | undefined;

  constructor(
    private readonly storage: PluginStorage,
    private readonly secrets?: PluginSecretCapability,
  ) {
    const rawAccounts = storage.get<StoredMailAccount[]>(ACCOUNTS_KEY);
    this.accounts = Array.isArray(rawAccounts) ? rawAccounts.filter((item) => Boolean(item?.id)) : [];
    const rawDefault = storage.get<string>(DEFAULT_ID_KEY);
    this.defaultAccountId =
      typeof rawDefault === "string" && this.accounts.some((a) => a.id === rawDefault)
        ? rawDefault
        : this.accounts[0]?.id;
  }

  private persist(): void {
    this.storage.set(ACCOUNTS_KEY, this.accounts);
    if (this.defaultAccountId) {
      this.storage.set(DEFAULT_ID_KEY, this.defaultAccountId);
    } else {
      this.storage.delete(DEFAULT_ID_KEY);
    }
  }

  getDefaultAccountId(): string | undefined {
    return this.defaultAccountId;
  }

  listStored(): readonly StoredMailAccount[] {
    return this.accounts;
  }

  findAccount(idOrSlug?: string): StoredMailAccount | undefined {
    if (!idOrSlug?.trim()) {
      return this.accounts.find((a) => a.id === this.defaultAccountId) ?? this.accounts[0];
    }
    const needle = idOrSlug.trim();
    return this.accounts.find((a) => a.id === needle || a.slug === needle || a.email === needle);
  }

  upsertAccount(account: StoredMailAccount, options?: { readonly setAsDefault?: boolean }): void {
    const idx = this.accounts.findIndex((a) => a.id === account.id);
    if (idx >= 0) {
      this.accounts[idx] = account;
    } else {
      this.accounts.push(account);
    }
    if (options?.setAsDefault || !this.defaultAccountId) {
      this.defaultAccountId = account.id;
    }
    this.persist();
  }

  setDefaultAccount(accountId: string): boolean {
    if (!this.accounts.some((a) => a.id === accountId)) return false;
    this.defaultAccountId = accountId;
    this.persist();
    return true;
  }

  updateAccountStatus(
    accountId: string,
    patch: Partial<Pick<StoredMailAccount, "authState" | "lastVerifiedAt" | "lastError" | "syncCursor">>,
  ): void {
    const existing = this.accounts.find((a) => a.id === accountId);
    if (!existing) return;
    const updated: StoredMailAccount = {
      ...existing,
      ...patch,
      ...(patch.lastError === undefined && "lastError" in patch ? { lastError: undefined } : {}),
    };
    this.upsertAccount(updated);
  }

  removeAccount(accountId: string): StoredMailAccount | undefined {
    const idx = this.accounts.findIndex((a) => a.id === accountId);
    if (idx < 0) return undefined;
    const [removed] = this.accounts.splice(idx, 1);
    if (this.defaultAccountId === accountId) {
      this.defaultAccountId = this.accounts[0]?.id;
    }
    this.persist();
    for (const field of [
      "client_secret",
      "access_token",
      "refresh_token",
      "token_expires_at",
      "imap_password",
      "smtp_password",
    ]) {
      this.secrets?.delete(secretKey(accountId, field));
    }
    return removed;
  }

  saveGmailSecrets(
    accountId: string,
    tokens: {
      readonly clientSecret?: string;
      readonly accessToken: string;
      readonly refreshToken?: string;
      readonly expiresAtMs: number;
    },
  ): void {
    if (!this.secrets) return;
    if (tokens.clientSecret !== undefined) {
      if (tokens.clientSecret.trim()) {
        this.secrets.set(secretKey(accountId, "client_secret"), tokens.clientSecret.trim());
      } else {
        this.secrets.delete(secretKey(accountId, "client_secret"));
      }
    }
    this.secrets.set(secretKey(accountId, "access_token"), tokens.accessToken);
    this.secrets.set(secretKey(accountId, "token_expires_at"), String(tokens.expiresAtMs));
    if (tokens.refreshToken?.trim()) {
      this.secrets.set(secretKey(accountId, "refresh_token"), tokens.refreshToken.trim());
    }
  }

  readGmailSecrets(accountId: string): GmailAccountSecrets {
    const clientSecret = this.secrets?.get(secretKey(accountId, "client_secret"))?.trim() || undefined;
    const accessToken = this.secrets?.get(secretKey(accountId, "access_token"))?.trim() || undefined;
    const refreshToken = this.secrets?.get(secretKey(accountId, "refresh_token"))?.trim() || undefined;
    const expiresRaw = this.secrets?.get(secretKey(accountId, "token_expires_at")) ?? "0";
    const expiresAtMs = Number(expiresRaw) || 0;
    return { clientSecret, accessToken, refreshToken, expiresAtMs };
  }

  saveImapSecrets(
    accountId: string,
    secretsInput: { readonly imapPassword?: string; readonly smtpPassword?: string },
  ): void {
    if (!this.secrets) return;
    if (secretsInput.imapPassword !== undefined && secretsInput.imapPassword !== "") {
      this.secrets.set(secretKey(accountId, "imap_password"), secretsInput.imapPassword);
    }
    if (secretsInput.smtpPassword !== undefined && secretsInput.smtpPassword !== "") {
      this.secrets.set(secretKey(accountId, "smtp_password"), secretsInput.smtpPassword);
    }
  }

  readImapSecrets(accountId: string): ImapAccountSecrets {
    const imapPassword = this.secrets?.get(secretKey(accountId, "imap_password")) || undefined;
    const smtpPassword = this.secrets?.get(secretKey(accountId, "smtp_password")) || undefined;
    return { imapPassword, smtpPassword };
  }

  toPublicSummaries(): MailAccountSummary[] {
    return this.accounts.map((acc) => ({
      id: acc.id,
      slug: acc.slug,
      label: acc.label,
      provider: acc.provider,
      email: acc.email,
      ...(acc.displayName ? { displayName: acc.displayName } : {}),
      isDefault: acc.id === this.defaultAccountId,
      authState: acc.authState,
      ...(acc.lastVerifiedAt ? { lastVerifiedAt: acc.lastVerifiedAt } : {}),
      ...(acc.syncCursor ? { syncCursor: acc.syncCursor } : {}),
    }));
  }

  toPublicViews(): MailAccountView[] {
    return this.accounts.map((acc) => {
      const gmailSec = acc.provider === "gmail_oauth" ? this.readGmailSecrets(acc.id) : undefined;
      const imapSec = acc.provider === "imap_smtp" ? this.readImapSecrets(acc.id) : undefined;

      const gmailMeta: GmailOAuthAccountMeta | undefined = acc.gmail
        ? {
            clientMode: acc.gmail.clientMode,
            clientId: acc.gmail.clientId,
            hasClientSecret: Boolean(gmailSec?.clientSecret),
            scopeMode: acc.gmail.scopeMode,
            ...(acc.gmail.hostedDomain ? { hostedDomain: acc.gmail.hostedDomain } : {}),
            ...(acc.gmail.loginHint ? { loginHint: acc.gmail.loginHint } : {}),
            ...(acc.gmail.customRedirectUri ? { customRedirectUri: acc.gmail.customRedirectUri } : {}),
            ...(acc.gmail.customAuthEndpoint ? { customAuthEndpoint: acc.gmail.customAuthEndpoint } : {}),
            ...(acc.gmail.customTokenEndpoint ? { customTokenEndpoint: acc.gmail.customTokenEndpoint } : {}),
            ...(acc.gmail.customApiBaseUrl ? { customApiBaseUrl: acc.gmail.customApiBaseUrl } : {}),
            hasRefreshToken: Boolean(gmailSec?.refreshToken),
            ...(acc.gmail.tokenExpiresAt ? { tokenExpiresAt: acc.gmail.tokenExpiresAt } : {}),
          }
        : undefined;

      const imapMeta: ImapSmtpAccountMeta | undefined = acc.imap
        ? {
            preset: acc.imap.preset,
            imapHost: acc.imap.imapHost,
            imapPort: acc.imap.imapPort,
            imapSecurity: acc.imap.imapSecurity,
            imapUsername: acc.imap.imapUsername,
            hasImapPassword: Boolean(imapSec?.imapPassword),
            sendImapId: acc.imap.sendImapId,
            smtpEnabled: acc.imap.smtpEnabled,
            ...(acc.imap.smtpHost ? { smtpHost: acc.imap.smtpHost } : {}),
            ...(acc.imap.smtpPort ? { smtpPort: acc.imap.smtpPort } : {}),
            ...(acc.imap.smtpSecurity ? { smtpSecurity: acc.imap.smtpSecurity } : {}),
            ...(acc.imap.smtpUsername ? { smtpUsername: acc.imap.smtpUsername } : {}),
            hasSmtpPassword: Boolean(imapSec?.smtpPassword || imapSec?.imapPassword),
            ...(acc.imap.webmailUrlTemplate ? { webmailUrlTemplate: acc.imap.webmailUrlTemplate } : {}),
          }
        : undefined;

      return {
        id: acc.id,
        slug: acc.slug,
        label: acc.label,
        provider: acc.provider,
        email: acc.email,
        ...(acc.displayName ? { displayName: acc.displayName } : {}),
        isDefault: acc.id === this.defaultAccountId,
        authState: acc.authState,
        ...(acc.lastVerifiedAt ? { lastVerifiedAt: acc.lastVerifiedAt } : {}),
        ...(acc.syncCursor ? { syncCursor: acc.syncCursor } : {}),
        ...(gmailMeta ? { gmail: gmailMeta } : {}),
        ...(imapMeta ? { imap: imapMeta } : {}),
        ...(acc.lastError ? { lastError: acc.lastError } : {}),
      };
    });
  }

  toHimalayaAccounts(resolveDefaultClientSecret?: () => string | undefined): HimalayaAccountInput[] {
    const out: HimalayaAccountInput[] = [];
    for (const acc of this.accounts) {
      if (acc.provider === "gmail_oauth" && acc.gmail) {
        const sec = this.readGmailSecrets(acc.id);
        if (!sec.accessToken && !sec.refreshToken) continue;
        const clientSecret =
          acc.gmail.clientMode === "default"
            ? sec.clientSecret ?? resolveDefaultClientSecret?.()
            : sec.clientSecret;
        out.push({
          kind: "gmail_oauth",
          slug: acc.slug,
          email: acc.email,
          ...(acc.displayName ? { displayName: acc.displayName } : {}),
          isDefault: acc.id === this.defaultAccountId,
          clientId: acc.gmail.clientId,
          ...(clientSecret ? { clientSecret } : {}),
          tokenEndpoint: acc.gmail.customTokenEndpoint || DEFAULT_GOOGLE_TOKEN_ENDPOINT,
          accessToken: sec.accessToken ?? "",
          ...(sec.refreshToken ? { refreshToken: sec.refreshToken } : {}),
          expiresAtMs: sec.expiresAtMs,
        });
      } else if (acc.provider === "imap_smtp" && acc.imap) {
        const sec = this.readImapSecrets(acc.id);
        if (!sec.imapPassword) continue;
        out.push({
          kind: "imap_smtp",
          slug: acc.slug,
          email: acc.email,
          ...(acc.displayName ? { displayName: acc.displayName } : {}),
          isDefault: acc.id === this.defaultAccountId,
          preset: acc.imap.preset,
          imapHost: acc.imap.imapHost,
          imapPort: acc.imap.imapPort,
          imapSecurity: acc.imap.imapSecurity,
          imapUsername: acc.imap.imapUsername,
          imapPassword: sec.imapPassword,
          sendImapId: acc.imap.sendImapId,
          smtpEnabled: acc.imap.smtpEnabled,
          ...(acc.imap.smtpHost ? { smtpHost: acc.imap.smtpHost } : {}),
          ...(acc.imap.smtpPort ? { smtpPort: acc.imap.smtpPort } : {}),
          ...(acc.imap.smtpSecurity ? { smtpSecurity: acc.imap.smtpSecurity } : {}),
          ...(acc.imap.smtpUsername ? { smtpUsername: acc.imap.smtpUsername } : {}),
          smtpPassword: sec.smtpPassword || sec.imapPassword,
        });
      }
    }
    return out;
  }
}
