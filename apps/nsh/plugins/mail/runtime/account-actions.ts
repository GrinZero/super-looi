import { randomUUID } from "node:crypto";
import { extractPluginFailure, PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { PluginFailure } from "../../../runtime/plugins/shared-types.js";
import type { SaveImapAccountInput } from "../contracts.js";
import { MAIL_PLUGIN_ID } from "../manifest.js";
import type { MailAccountStore, StoredMailAccount } from "./account-store.js";
import type { GmailClient } from "./gmail-client.js";
import { isReauthError, revokeGmailToken } from "./gmail-oauth.js";
import type { ImapClient } from "./imap-client.js";
import { normalizeAccountSlug } from "./presets.js";
import { validateSaveImapInput } from "./validators.js";

export function upsertValidatedImapAccount(params: {
  readonly store: MailAccountStore;
  readonly input: SaveImapAccountInput;
}): { readonly accountId: string } {
  const { store, input } = params;
  const existing = input.accountId ? store.findAccount(input.accountId) : undefined;
  const validated = validateSaveImapInput(
    input,
    existing ? store.readImapSecrets(existing.id) : undefined,
  );
  const accountId = existing?.id ?? `imap_${randomUUID().slice(0, 8)}`;
  const slug = existing?.slug ?? normalizeAccountSlug(
    validated.email.split("@")[0] || validated.label,
    store.listStored().map((a) => a.slug),
  );

  store.saveImapSecrets(accountId, {
    imapPassword: validated.imapPassword,
    ...(validated.smtpPassword ? { smtpPassword: validated.smtpPassword } : {}),
  });
  store.upsertAccount(
    {
      id: accountId,
      slug,
      label: validated.label,
      provider: "imap_smtp",
      email: validated.email,
      ...(validated.displayName ? { displayName: validated.displayName } : {}),
      authState: "connected",
      lastError: undefined,
      imap: {
        preset: validated.preset,
        imapHost: validated.imapHost,
        imapPort: validated.imapPort,
        imapSecurity: validated.imapSecurity,
        imapUsername: validated.imapUsername,
        sendImapId: validated.sendImapId,
        smtpEnabled: validated.smtpEnabled,
        ...(validated.smtpHost ? { smtpHost: validated.smtpHost } : {}),
        ...(validated.smtpPort ? { smtpPort: validated.smtpPort } : {}),
        ...(validated.smtpSecurity ? { smtpSecurity: validated.smtpSecurity } : {}),
        ...(validated.smtpUsername ? { smtpUsername: validated.smtpUsername } : {}),
        ...(validated.webmailUrlTemplate ? { webmailUrlTemplate: validated.webmailUrlTemplate } : {}),
      },
    },
    { setAsDefault: input.setAsDefault },
  );

  return { accountId };
}

export async function runAccountConnectionTest(params: {
  readonly account: StoredMailAccount;
  readonly store: MailAccountStore;
  readonly createGmailClient: (acc: StoredMailAccount) => GmailClient;
  readonly createImapClient: (acc: StoredMailAccount) => ImapClient;
  readonly nowIso: string;
  readonly onError: (accountId: string, failure: PluginFailure, reauth: boolean) => void;
}): Promise<{ readonly ok: boolean; readonly message: string; readonly failure?: PluginFailure }> {
  const { account, store } = params;
  try {
    let message = "";
    if (account.provider === "gmail_oauth") {
      const profile = await params.createGmailClient(account).getProfile();
      message = `Verified ${profile.emailAddress}`;
      store.updateAccountStatus(account.id, {
        authState: "connected",
        lastVerifiedAt: params.nowIso,
        lastError: undefined,
        ...(profile.historyId ? { syncCursor: { historyId: profile.historyId } } : {}),
      });
    } else {
      await params.createImapClient(account).checkAccount();
      message = `Verified IMAP ${account.imap?.imapHost ?? account.email}`;
      store.updateAccountStatus(account.id, {
        authState: "connected",
        lastVerifiedAt: params.nowIso,
        lastError: undefined,
      });
    }
    return { ok: true, message };
  } catch (error) {
    const failure = extractPluginFailure(error, "mail.account.test");
    params.onError(account.id, failure, isReauthError(failure));
    return { ok: false, message: failure.reason, failure };
  }
}

export async function deleteAccountAndRevoke(params: {
  readonly store: MailAccountStore;
  readonly accountId: string;
  readonly fetcher: typeof fetch;
}): Promise<boolean> {
  const acc = params.store.findAccount(params.accountId);
  if (!acc) return false;
  if (acc.provider === "gmail_oauth") {
    const sec = params.store.readGmailSecrets(acc.id);
    const tokenToRevoke = sec.refreshToken || sec.accessToken;
    if (tokenToRevoke) {
      await revokeGmailToken({ token: tokenToRevoke, fetcher: params.fetcher }).catch(() => {});
    }
  }
  params.store.removeAccount(acc.id);
  return true;
}

export function requireStoredAccount(
  store: MailAccountStore,
  accountId?: string,
): StoredMailAccount {
  const acc = store.findAccount(accountId);
  if (!acc) {
    throw new PluginKernelError({
      stage: "mail.account.resolve",
      code: "ERR_MAIL_ACCOUNT_NOT_FOUND",
      pluginId: MAIL_PLUGIN_ID,
      reason: accountId ? `Mail account "${accountId}" not found` : "No mail account configured yet",
    });
  }
  return acc;
}

export async function refreshAndVerifyGmailAccount(params: {
  readonly account: StoredMailAccount;
  readonly store: MailAccountStore;
  readonly ensureToken: (accountId: string, forceRefresh: boolean) => Promise<string>;
  readonly createGmailClient: (acc: StoredMailAccount) => GmailClient;
  readonly nowIso: string;
}): Promise<string> {
  await params.ensureToken(params.account.id, true);
  const profile = await params.createGmailClient(params.account).getProfile();
  params.store.updateAccountStatus(params.account.id, {
    authState: "connected",
    lastVerifiedAt: params.nowIso,
    lastError: undefined,
    ...(profile.historyId ? { syncCursor: { historyId: profile.historyId } } : {}),
  });
  return profile.emailAddress;
}
