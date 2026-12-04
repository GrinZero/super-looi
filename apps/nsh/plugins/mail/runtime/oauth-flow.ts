import { randomUUID } from "node:crypto";
import type { LanRoomSession, PluginContext } from "../../../runtime/plugins/contracts.js";
import { extractPluginFailure, PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { PluginFailure } from "../../../runtime/plugins/shared-types.js";
import type { BeginGmailOAuthInput, GmailOAuthPendingView, MailPluginState } from "../contracts.js";
import { MAIL_PLUGIN_ID } from "../manifest.js";
import type { MailAccountStore } from "./account-store.js";
import { GmailClient } from "./gmail-client.js";
import {
  buildGoogleAuthorizationUrl,
  DEFAULT_FALLBACK_REDIRECT_URI,
  DEFAULT_GMAIL_API_BASE_URL,
  DEFAULT_GOOGLE_AUTH_ENDPOINT,
  DEFAULT_GOOGLE_TOKEN_ENDPOINT,
  exchangeGmailAuthorizationCode,
  generatePkcePair,
  GMAIL_OAUTH_TTL_MS,
  isReauthError,
  parseOAuthCallbackInput,
  refreshGmailAccessToken,
  renderOAuthCallbackHtml,
  resolveDefaultGmailOAuthClient,
} from "./gmail-oauth.js";
import { normalizeAccountSlug } from "./presets.js";
import { resolveBeginGmailOAuthInput } from "./validators.js";

export interface ActiveOAuthSession {
  readonly sessionId: string;
  readonly accountId?: string;
  readonly label?: string;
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
  readonly redirectUri: string;
  readonly authUrl: string;
  readonly codeVerifier: string;
  readonly state: string;
  readonly expiresAtMs: number;
  lanRoom?: LanRoomSession;
}

export async function startGmailOAuthSession(params: {
  readonly ctx: PluginContext<MailPluginState>;
  readonly store: MailAccountStore;
  readonly input: BeginGmailOAuthInput;
  readonly nowMs: number;
  readonly onLoopbackCallback: (callbackUrl: string) => Promise<{ readonly email?: string }>;
}): Promise<{ readonly session: ActiveOAuthSession; readonly pendingView: GmailOAuthPendingView }> {
  const existing = params.input.accountId ? params.store.findAccount(params.input.accountId) : undefined;
  const existingSec = existing ? params.store.readGmailSecrets(existing.id) : undefined;
  const resolved = resolveBeginGmailOAuthInput(params.input, existing?.gmail, existingSec?.clientSecret);
  const pkce = generatePkcePair();
  const sessionId = randomUUID();

  let lanRoom: LanRoomSession | undefined;
  let redirectUri = resolved.customRedirectUri ?? "";
  let loopbackListening = false;

  if (!redirectUri && params.ctx.lan) {
    try {
      lanRoom = await params.ctx.lan.openRoom({
        scope: params.ctx.scope,
        onRequest: async (req) => {
          if (req.path !== "/oauth/callback") {
            return { status: 404, contentType: "text/plain; charset=utf-8", body: "Not found" };
          }
          const qs = new URLSearchParams(req.query);
          const callbackBase = `http://127.0.0.1:${lanRoom!.port}/oauth/callback`;
          try {
            const done = await params.onLoopbackCallback(`${callbackBase}?${qs.toString()}`);
            return {
              status: 200,
              contentType: "text/html; charset=utf-8",
              body: renderOAuthCallbackHtml({ ok: true, email: done.email }),
            };
          } catch (error) {
            const failure = extractPluginFailure(error, "mail.gmail.oauth.callback");
            return {
              status: 400,
              contentType: "text/html; charset=utf-8",
              body: renderOAuthCallbackHtml({
                ok: false,
                error: `[${failure.code ?? ""}] ${failure.reason}`,
              }),
            };
          }
        },
      });
      redirectUri = `http://127.0.0.1:${lanRoom.port}/oauth/callback`;
      loopbackListening = true;
    } catch {
      lanRoom = undefined;
    }
  }

  if (!redirectUri) redirectUri = DEFAULT_FALLBACK_REDIRECT_URI;

  const authUrl = buildGoogleAuthorizationUrl({
    authEndpoint: resolved.authEndpoint,
    clientId: resolved.clientId,
    redirectUri,
    scopeMode: resolved.scopeMode,
    codeChallenge: pkce.codeChallenge,
    state: pkce.state,
    hostedDomain: resolved.hostedDomain,
    loginHint: resolved.loginHint,
  });

  const expiresAtMs = params.nowMs + GMAIL_OAUTH_TTL_MS;
  const label = params.input.label?.trim() || existing?.label;
  const session: ActiveOAuthSession = {
    sessionId,
    accountId: existing?.id,
    label,
    clientMode: resolved.clientMode,
    clientId: resolved.clientId,
    clientSecret: resolved.clientSecret,
    scopeMode: resolved.scopeMode,
    hostedDomain: resolved.hostedDomain,
    loginHint: resolved.loginHint,
    customRedirectUri: resolved.customRedirectUri,
    authEndpoint: resolved.authEndpoint,
    tokenEndpoint: resolved.tokenEndpoint,
    apiBaseUrl: resolved.apiBaseUrl,
    redirectUri,
    authUrl,
    codeVerifier: pkce.codeVerifier,
    state: pkce.state,
    expiresAtMs,
    lanRoom,
  };

  params.ctx.publish({
    type: "auth_challenge",
    pluginId: MAIL_PLUGIN_ID,
    sessionId,
    url: authUrl,
  });

  const pendingView: GmailOAuthPendingView = {
    status: "authorizing",
    sessionId,
    ...(existing?.id ? { accountId: existing.id } : {}),
    ...(label ? { label } : {}),
    clientMode: resolved.clientMode,
    authUrl,
    redirectUri,
    loopbackListening,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };

  return { session, pendingView };
}

export async function finalizeGmailOAuthSession(params: {
  readonly session: ActiveOAuthSession;
  readonly callbackInput: string;
  readonly store: MailAccountStore;
  readonly fetcher: typeof fetch;
  readonly nowMs: number;
}): Promise<{ readonly accountId: string; readonly email: string }> {
  const { session, store } = params;
  if (params.nowMs > session.expiresAtMs) {
    throw new PluginKernelError({
      stage: "mail.gmail.oauth.callback",
      code: "ERR_GMAIL_OAUTH_EXPIRED",
      pluginId: MAIL_PLUGIN_ID,
      reason: "OAuth authorization session expired; please start login again",
    });
  }

  const { code } = parseOAuthCallbackInput(params.callbackInput, session.state);
  const tokenRes = await exchangeGmailAuthorizationCode({
    code,
    clientId: session.clientId,
    clientSecret: session.clientSecret,
    redirectUri: session.redirectUri,
    codeVerifier: session.codeVerifier,
    tokenEndpoint: session.tokenEndpoint,
    fetcher: params.fetcher,
    nowMs: params.nowMs,
  });

  const verifier = new GmailClient({
    accountId: "pending",
    email: session.loginHint || "",
    apiBaseUrl: session.apiBaseUrl,
    fetcher: params.fetcher,
    getAccessToken: async () => tokenRes.accessToken,
  });
  const profile = await verifier.getProfile();
  const email = profile.emailAddress.trim();
  const existing =
    (session.accountId ? store.findAccount(session.accountId) : undefined) ??
    store.listStored().find((a) => a.provider === "gmail_oauth" && a.email.toLowerCase() === email.toLowerCase());

  const accountId = existing?.id ?? `gmail_${randomUUID().slice(0, 8)}`;
  const slug = existing?.slug ?? normalizeAccountSlug(
    email.split("@")[0] || "gmail",
    store.listStored().map((a) => a.slug),
  );
  const previousRefresh = existing ? store.readGmailSecrets(existing.id).refreshToken : undefined;

  store.saveGmailSecrets(accountId, {
    ...(session.clientMode === "custom" ? { clientSecret: session.clientSecret ?? "" } : {}),
    accessToken: tokenRes.accessToken,
    refreshToken: tokenRes.refreshToken ?? previousRefresh,
    expiresAtMs: tokenRes.expiresAtMs,
  });

  store.upsertAccount(
    {
      id: accountId,
      slug,
      label: session.label || existing?.label || email,
      provider: "gmail_oauth",
      email,
      authState: "connected",
      lastVerifiedAt: new Date(params.nowMs).toISOString(),
      ...(profile.historyId ? { syncCursor: { historyId: profile.historyId } } : {}),
      gmail: {
        clientMode: session.clientMode,
        clientId: session.clientId,
        scopeMode: session.scopeMode,
        ...(session.hostedDomain ? { hostedDomain: session.hostedDomain } : {}),
        ...(session.loginHint ? { loginHint: session.loginHint } : {}),
        ...(session.customRedirectUri ? { customRedirectUri: session.customRedirectUri } : {}),
        ...(session.authEndpoint !== DEFAULT_GOOGLE_AUTH_ENDPOINT ? { customAuthEndpoint: session.authEndpoint } : {}),
        ...(session.tokenEndpoint !== DEFAULT_GOOGLE_TOKEN_ENDPOINT ? { customTokenEndpoint: session.tokenEndpoint } : {}),
        ...(session.apiBaseUrl !== DEFAULT_GMAIL_API_BASE_URL ? { customApiBaseUrl: session.apiBaseUrl } : {}),
        tokenExpiresAt: new Date(tokenRes.expiresAtMs).toISOString(),
      },
    },
    { setAsDefault: !existing || existing.id === store.getDefaultAccountId() },
  );

  return { accountId, email };
}

export function buildOAuthErrorPendingView(session: ActiveOAuthSession, failure: PluginFailure): GmailOAuthPendingView {
  return {
    status: "error",
    sessionId: session.sessionId,
    authUrl: session.authUrl,
    redirectUri: session.redirectUri,
    error: failure,
  };
}

export async function resolveValidGmailAccessToken(params: {
  readonly accountId: string;
  readonly forceRefresh: boolean;
  readonly store: MailAccountStore;
  readonly refreshInFlight: Map<string, Promise<string>>;
  readonly fetcher: typeof fetch;
  readonly now: () => number;
  readonly onUpdated: () => void;
  readonly onError: (accountId: string, failure: PluginFailure, reauth: boolean) => void;
}): Promise<string> {
  const { accountId, store, refreshInFlight } = params;
  const existing = refreshInFlight.get(accountId);
  if (existing) return existing;

  const acc = store.findAccount(accountId);
  if (!acc) {
    throw new PluginKernelError({
      stage: "mail.account.resolve",
      code: "ERR_MAIL_ACCOUNT_NOT_FOUND",
      pluginId: MAIL_PLUGIN_ID,
      reason: `Mail account "${accountId}" not found`,
    });
  }
  if (acc.provider !== "gmail_oauth" || !acc.gmail) {
    throw new PluginKernelError({
      stage: "mail.gmail.token",
      code: "ERR_MAIL_PROVIDER_MISMATCH",
      pluginId: MAIL_PLUGIN_ID,
      reason: `Account "${acc.email}" is not a Gmail OAuth account`,
    });
  }

  const sec = store.readGmailSecrets(accountId);
  if (!params.forceRefresh && sec.accessToken && params.now() + 60_000 < sec.expiresAtMs) {
    return sec.accessToken;
  }

  const run = (async () => {
    try {
      const defClient = resolveDefaultGmailOAuthClient();
      const clientSecret =
        acc.gmail!.clientMode === "default" ? sec.clientSecret ?? defClient?.clientSecret : sec.clientSecret;

      const refreshed = await refreshGmailAccessToken({
        refreshToken: sec.refreshToken ?? "",
        clientId: acc.gmail!.clientId,
        clientSecret,
        tokenEndpoint: acc.gmail!.customTokenEndpoint || DEFAULT_GOOGLE_TOKEN_ENDPOINT,
        fetcher: params.fetcher,
        nowMs: params.now(),
      });

      store.saveGmailSecrets(accountId, {
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken ?? sec.refreshToken,
        expiresAtMs: refreshed.expiresAtMs,
      });
      store.upsertAccount({
        ...acc,
        authState: "connected",
        lastError: undefined,
        gmail: { ...acc.gmail!, tokenExpiresAt: new Date(refreshed.expiresAtMs).toISOString() },
      });
      params.onUpdated();
      return refreshed.accessToken;
    } catch (error) {
      const failure = extractPluginFailure(error, "mail.gmail.oauth.refresh");
      params.onError(accountId, failure, isReauthError(failure));
      throw error;
    } finally {
      refreshInFlight.delete(accountId);
    }
  })();

  refreshInFlight.set(accountId, run);
  return run;
}
