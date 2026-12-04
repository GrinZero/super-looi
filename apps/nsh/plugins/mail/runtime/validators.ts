import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import type {
  BeginGmailOAuthInput,
  ImapSecurityMode,
  SaveImapAccountInput,
} from "../contracts.js";
import { MAIL_PLUGIN_ID } from "../manifest.js";
import {
  DEFAULT_GMAIL_API_BASE_URL,
  DEFAULT_GOOGLE_AUTH_ENDPOINT,
  DEFAULT_GOOGLE_TOKEN_ENDPOINT,
  resolveDefaultGmailOAuthClient,
} from "./gmail-oauth.js";
import { normalizeOptionalWebmailTemplate, validateMailUrl } from "./presets.js";

export interface ResolvedGmailOAuthConfig {
  readonly clientMode: "default" | "custom";
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly scopeMode: "readonly" | "modify";
  readonly hostedDomain?: string;
  readonly loginHint?: string;
  readonly customRedirectUri?: string;
  readonly authEndpoint: string;
  readonly tokenEndpoint: string;
  readonly apiBaseUrl: string;
}

export function resolveBeginGmailOAuthInput(
  input: BeginGmailOAuthInput,
  existingAccount?: {
    readonly clientMode: "default" | "custom";
    readonly clientId: string;
    readonly scopeMode: "readonly" | "modify";
    readonly hostedDomain?: string;
    readonly loginHint?: string;
    readonly customRedirectUri?: string;
    readonly customAuthEndpoint?: string;
    readonly customTokenEndpoint?: string;
    readonly customApiBaseUrl?: string;
  },
  existingClientSecret?: string,
): ResolvedGmailOAuthConfig {
  const stage = "mail.gmail.oauth.begin";
  const clientMode = input.clientMode;
  const scopeMode = input.scopeMode ?? existingAccount?.scopeMode ?? "readonly";

  let clientId = "";
  let clientSecret: string | undefined;

  if (clientMode === "default") {
    const def = resolveDefaultGmailOAuthClient();
    if (!def) {
      throw new PluginKernelError({
        stage,
        code: "ERR_GMAIL_DEFAULT_CLIENT_UNCONFIGURED",
        pluginId: MAIL_PLUGIN_ID,
        reason:
          "Built-in default Google OAuth client is not configured in this build; switch to Custom Google OAuth Client and provide your Client ID",
      });
    }
    clientId = def.clientId;
    clientSecret = def.clientSecret;
  } else {
    clientId = (input.clientId ?? existingAccount?.clientId ?? "").trim();
    if (!clientId) {
      throw new PluginKernelError({
        stage,
        code: "ERR_GMAIL_CLIENT_ID_REQUIRED",
        pluginId: MAIL_PLUGIN_ID,
        reason: "Enter your Google Cloud OAuth Client ID",
      });
    }
    const providedSecret = input.clientSecret?.trim();
    clientSecret = providedSecret !== undefined && providedSecret !== ""
      ? providedSecret
      : existingClientSecret;
  }

  const rawRedirect = input.customRedirectUri?.trim() ?? existingAccount?.customRedirectUri;
  const customRedirectUri = rawRedirect
    ? validateMailUrl(rawRedirect, stage, "Custom Redirect URI", { allowLoopbackHttp: true })
    : undefined;

  const rawAuth = input.customAuthEndpoint?.trim() ?? existingAccount?.customAuthEndpoint;
  const authEndpoint = rawAuth
    ? validateMailUrl(rawAuth, stage, "Authorization endpoint")
    : DEFAULT_GOOGLE_AUTH_ENDPOINT;

  const rawToken = input.customTokenEndpoint?.trim() ?? existingAccount?.customTokenEndpoint;
  const tokenEndpoint = rawToken
    ? validateMailUrl(rawToken, stage, "Token endpoint")
    : DEFAULT_GOOGLE_TOKEN_ENDPOINT;

  const rawApi = input.customApiBaseUrl?.trim() ?? existingAccount?.customApiBaseUrl;
  const apiBaseUrl = rawApi
    ? validateMailUrl(rawApi, stage, "Gmail API base URL")
    : DEFAULT_GMAIL_API_BASE_URL;

  const hostedDomain = (input.hostedDomain ?? existingAccount?.hostedDomain)?.trim() || undefined;
  const loginHint = (input.loginHint ?? existingAccount?.loginHint)?.trim() || undefined;

  return {
    clientMode,
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
    scopeMode,
    ...(hostedDomain ? { hostedDomain } : {}),
    ...(loginHint ? { loginHint } : {}),
    ...(customRedirectUri ? { customRedirectUri } : {}),
    authEndpoint,
    tokenEndpoint,
    apiBaseUrl,
  };
}

export interface ValidatedImapAccountInput {
  readonly label: string;
  readonly email: string;
  readonly displayName?: string;
  readonly preset: SaveImapAccountInput["preset"];
  readonly imapHost: string;
  readonly imapPort: number;
  readonly imapSecurity: ImapSecurityMode;
  readonly imapUsername: string;
  readonly imapPassword: string;
  readonly sendImapId: boolean;
  readonly smtpEnabled: boolean;
  readonly smtpHost?: string;
  readonly smtpPort?: number;
  readonly smtpSecurity?: ImapSecurityMode;
  readonly smtpUsername?: string;
  readonly smtpPassword?: string;
  readonly webmailUrlTemplate?: string;
}

function validatePort(port: number, field: string, fallback: number): number {
  const value = Number.isFinite(port) && port > 0 ? Math.trunc(port) : fallback;
  if (value < 1 || value > 65535) {
    throw new PluginKernelError({
      stage: "mail.imap.save",
      code: "ERR_MAIL_INVALID_PORT",
      pluginId: MAIL_PLUGIN_ID,
      reason: `${field} must be between 1 and 65535`,
    });
  }
  return value;
}

export function validateSaveImapInput(
  input: SaveImapAccountInput,
  existingSecrets?: { readonly imapPassword?: string; readonly smtpPassword?: string },
): ValidatedImapAccountInput {
  const stage = "mail.imap.save";
  const email = input.email.trim();
  if (!email || !email.includes("@")) {
    throw new PluginKernelError({
      stage,
      code: "ERR_MAIL_INVALID_EMAIL",
      pluginId: MAIL_PLUGIN_ID,
      reason: "Enter a valid mailbox email address",
    });
  }
  const imapHost = input.imapHost.trim();
  if (!imapHost) {
    throw new PluginKernelError({
      stage,
      code: "ERR_MAIL_IMAP_HOST_REQUIRED",
      pluginId: MAIL_PLUGIN_ID,
      reason: "Enter an IMAP server host",
    });
  }
  const imapUsername = (input.imapUsername || email).trim();
  const imapPassword = input.imapPassword?.trim()
    ? input.imapPassword
    : existingSecrets?.imapPassword ?? "";
  if (!imapPassword) {
    throw new PluginKernelError({
      stage,
      code: "ERR_MAIL_IMAP_PASSWORD_REQUIRED",
      pluginId: MAIL_PLUGIN_ID,
      reason: "Enter an IMAP password or app password",
    });
  }

  const smtpEnabled = Boolean(input.smtpEnabled && input.smtpHost?.trim());
  const smtpHost = smtpEnabled ? input.smtpHost!.trim() : undefined;
  const smtpPort = smtpEnabled ? validatePort(input.smtpPort ?? 465, "SMTP port", 465) : undefined;
  const smtpSecurity: ImapSecurityMode | undefined = smtpEnabled
    ? input.smtpSecurity ?? "tls"
    : undefined;
  const smtpUsername = smtpEnabled ? (input.smtpUsername?.trim() || imapUsername) : undefined;
  const smtpPassword = smtpEnabled
    ? input.smtpPassword?.trim() || existingSecrets?.smtpPassword || imapPassword
    : undefined;

  return {
    label: input.label.trim() || email,
    email,
    ...(input.displayName?.trim() ? { displayName: input.displayName.trim() } : {}),
    preset: input.preset,
    imapHost,
    imapPort: validatePort(input.imapPort, "IMAP port", 993),
    imapSecurity: input.imapSecurity,
    imapUsername,
    imapPassword,
    sendImapId: Boolean(input.sendImapId),
    smtpEnabled,
    ...(smtpHost ? { smtpHost } : {}),
    ...(smtpPort ? { smtpPort } : {}),
    ...(smtpSecurity ? { smtpSecurity } : {}),
    ...(smtpUsername ? { smtpUsername } : {}),
    ...(smtpPassword ? { smtpPassword } : {}),
    ...(input.webmailUrlTemplate?.trim()
      ? { webmailUrlTemplate: normalizeOptionalWebmailTemplate(input.webmailUrlTemplate) }
      : {}),
  };
}
