import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { GmailScopeMode } from "../contracts.js";
import { MAIL_PLUGIN_ID } from "../manifest.js";
import { validateMailUrl } from "./presets.js";

export const DEFAULT_GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
export const DEFAULT_GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
export const DEFAULT_GOOGLE_REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";
export const DEFAULT_GMAIL_API_BASE_URL = "https://gmail.googleapis.com/gmail/v1";
export const DEFAULT_FALLBACK_REDIRECT_URI = "http://127.0.0.1:43195/oauth/callback";
export const GMAIL_OAUTH_TTL_MS = 10 * 60_000;

export const GMAIL_SCOPES: Readonly<Record<GmailScopeMode, string>> = {
  readonly: "https://www.googleapis.com/auth/gmail.readonly email",
  modify: "https://www.googleapis.com/auth/gmail.modify email",
};

export interface DefaultGmailOAuthClient {
  readonly clientId: string;
  readonly clientSecret?: string;
}

export interface PkcePair {
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly state: string;
}

export interface GmailTokenResponse {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresInSec: number;
  readonly expiresAtMs: number;
  readonly scope?: string;
  readonly tokenType?: string;
}

export function resolveDefaultGmailOAuthClient(): DefaultGmailOAuthClient | undefined {
  const clientId = (process.env.LOOI_GMAIL_OAUTH_CLIENT_ID ?? "").trim();
  const clientSecret = (process.env.LOOI_GMAIL_OAUTH_CLIENT_SECRET ?? "").trim();
  if (!clientId) return undefined;
  return {
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
  };
}

export function generatePkcePair(): PkcePair {
  const codeVerifier = randomBytes(48).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  const state = randomBytes(24).toString("hex");
  return { codeVerifier, codeChallenge, state };
}

export function buildGoogleAuthorizationUrl(params: {
  readonly authEndpoint?: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scopeMode: GmailScopeMode;
  readonly codeChallenge: string;
  readonly state: string;
  readonly hostedDomain?: string;
  readonly loginHint?: string;
}): string {
  const base = validateMailUrl(
    params.authEndpoint?.trim() || DEFAULT_GOOGLE_AUTH_ENDPOINT,
    "mail.gmail.oauth.begin",
    "Google authorization endpoint",
  );
  const url = new URL(base);
  url.searchParams.set("client_id", params.clientId.trim());
  url.searchParams.set("redirect_uri", params.redirectUri.trim());
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", GMAIL_SCOPES[params.scopeMode]);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", params.state);
  if (params.hostedDomain?.trim()) {
    url.searchParams.set("hd", params.hostedDomain.trim());
  }
  if (params.loginHint?.trim()) {
    url.searchParams.set("login_hint", params.loginHint.trim());
  }
  return url.toString();
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function parseOAuthCallbackInput(rawInput: string, expectedState: string): { readonly code: string } {
  const stage = "mail.gmail.oauth.callback";
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new PluginKernelError({
      stage,
      code: "ERR_GMAIL_OAUTH_CODE_MISSING",
      pluginId: MAIL_PLUGIN_ID,
      reason: "Paste the callback URL or authorization code from Google login",
    });
  }

  const looksLikeUrl =
    /^https?:\/\//i.test(trimmed) || trimmed.includes("?code=") || trimmed.includes("?error=");
  if (!looksLikeUrl) {
    if (/\s/.test(trimmed)) {
      throw new PluginKernelError({
        stage,
        code: "ERR_GMAIL_OAUTH_INVALID_CODE",
        pluginId: MAIL_PLUGIN_ID,
        reason: "Authorization code cannot contain whitespace",
      });
    }
    return { code: trimmed };
  }

  let parsed: URL;
  try {
    parsed = /^https?:\/\//i.test(trimmed)
      ? new URL(trimmed)
      : new URL(trimmed.startsWith("?") ? `http://127.0.0.1/oauth/callback${trimmed}` : trimmed);
  } catch {
    throw new PluginKernelError({
      stage,
      code: "ERR_GMAIL_OAUTH_INVALID_CALLBACK_URL",
      pluginId: MAIL_PLUGIN_ID,
      reason: "Callback input is not a valid URL or authorization code",
    });
  }

  const oauthError = parsed.searchParams.get("error")?.trim();
  if (oauthError) {
    const desc = parsed.searchParams.get("error_description")?.trim();
    throw new PluginKernelError({
      stage,
      code: oauthError === "access_denied" ? "ERR_GMAIL_OAUTH_DENIED" : oauthError,
      pluginId: MAIL_PLUGIN_ID,
      reason: desc ? `${oauthError}: ${desc}` : oauthError,
    });
  }

  const returnedState = parsed.searchParams.get("state")?.trim() ?? "";
  if (!returnedState || !constantTimeEqual(returnedState, expectedState)) {
    throw new PluginKernelError({
      stage,
      code: "ERR_GMAIL_OAUTH_STATE_MISMATCH",
      pluginId: MAIL_PLUGIN_ID,
      reason: "OAuth callback state did not match the active authorization session",
    });
  }

  const code = parsed.searchParams.get("code")?.trim() ?? "";
  if (!code) {
    throw new PluginKernelError({
      stage,
      code: "ERR_GMAIL_OAUTH_CODE_MISSING",
      pluginId: MAIL_PLUGIN_ID,
      reason: "OAuth callback URL did not contain a code parameter",
    });
  }
  return { code };
}

export function isReauthError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = String((error as { code?: unknown }).code ?? "").toLowerCase();
  const reason = String((error as { reason?: unknown; message?: unknown }).reason ?? (error as { message?: unknown }).message ?? "").toLowerCase();
  return (
    code === "invalid_grant" ||
    code === "invalid_client" ||
    code === "unauthorized_client" ||
    code === "err_gmail_reauth_required" ||
    code === "401" ||
    reason.includes("invalid_grant") ||
    reason.includes("token has been expired or revoked")
  );
}

async function postTokenForm(params: {
  readonly stage: string;
  readonly tokenEndpoint: string;
  readonly body: URLSearchParams;
  readonly fetcher: typeof fetch;
  readonly nowMs: number;
}): Promise<GmailTokenResponse> {
  const endpoint = validateMailUrl(params.tokenEndpoint, params.stage, "Google token endpoint");
  let response: Response;
  try {
    response = await params.fetcher(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: params.body.toString(),
    });
  } catch (error) {
    throw new PluginKernelError({
      stage: params.stage,
      code: "ERR_GMAIL_OAUTH_NETWORK",
      pluginId: MAIL_PLUGIN_ID,
      reason: error instanceof Error ? error.message : String(error),
      cause: error,
    });
  }

  const rawText = await response.text();
  let payload: Record<string, unknown> = {};
  if (rawText) {
    try {
      payload = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      payload = {};
    }
  }

  if (!response.ok || typeof payload.error === "string") {
    const oauthErr = typeof payload.error === "string" ? payload.error : undefined;
    const oauthDesc = typeof payload.error_description === "string" ? payload.error_description : undefined;
    throw new PluginKernelError({
      stage: params.stage,
      code: oauthErr ?? `HTTP_${response.status}`,
      pluginId: MAIL_PLUGIN_ID,
      reason: oauthDesc
        ? `${oauthErr ?? response.status}: ${oauthDesc}`
        : oauthErr ?? (rawText.trim() || `HTTP ${response.status}`),
    });
  }

  const accessToken = typeof payload.access_token === "string" ? payload.access_token.trim() : "";
  if (!accessToken) {
    throw new PluginKernelError({
      stage: params.stage,
      code: "ERR_GMAIL_OAUTH_EMPTY_TOKEN",
      pluginId: MAIL_PLUGIN_ID,
      reason: "OAuth token endpoint returned an empty access_token",
    });
  }

  const expiresInSec =
    typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in) && payload.expires_in > 0
      ? payload.expires_in
      : 3600;
  const refreshToken = typeof payload.refresh_token === "string" && payload.refresh_token.trim()
    ? payload.refresh_token.trim()
    : undefined;

  return {
    accessToken,
    refreshToken,
    expiresInSec,
    expiresAtMs: params.nowMs + expiresInSec * 1000,
    scope: typeof payload.scope === "string" ? payload.scope : undefined,
    tokenType: typeof payload.token_type === "string" ? payload.token_type : undefined,
  };
}

export async function exchangeGmailAuthorizationCode(params: {
  readonly code: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly redirectUri: string;
  readonly codeVerifier: string;
  readonly tokenEndpoint?: string;
  readonly fetcher?: typeof fetch;
  readonly nowMs?: number;
}): Promise<GmailTokenResponse> {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code: params.code,
    client_id: params.clientId.trim(),
    redirect_uri: params.redirectUri.trim(),
    code_verifier: params.codeVerifier,
  });
  if (params.clientSecret?.trim()) {
    form.set("client_secret", params.clientSecret.trim());
  }
  return postTokenForm({
    stage: "mail.gmail.oauth.exchange",
    tokenEndpoint: params.tokenEndpoint?.trim() || DEFAULT_GOOGLE_TOKEN_ENDPOINT,
    body: form,
    fetcher: params.fetcher ?? fetch,
    nowMs: params.nowMs ?? Date.now(),
  });
}

export async function refreshGmailAccessToken(params: {
  readonly refreshToken: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly tokenEndpoint?: string;
  readonly fetcher?: typeof fetch;
  readonly nowMs?: number;
}): Promise<GmailTokenResponse> {
  const stage = "mail.gmail.oauth.refresh";
  if (!params.refreshToken.trim()) {
    throw new PluginKernelError({
      stage,
      code: "ERR_GMAIL_REAUTH_REQUIRED",
      pluginId: MAIL_PLUGIN_ID,
      reason: "Missing refresh_token; please sign in to Gmail again",
    });
  }
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: params.refreshToken.trim(),
    client_id: params.clientId.trim(),
  });
  if (params.clientSecret?.trim()) {
    form.set("client_secret", params.clientSecret.trim());
  }
  return postTokenForm({
    stage,
    tokenEndpoint: params.tokenEndpoint?.trim() || DEFAULT_GOOGLE_TOKEN_ENDPOINT,
    body: form,
    fetcher: params.fetcher ?? fetch,
    nowMs: params.nowMs ?? Date.now(),
  });
}

export async function revokeGmailToken(params: {
  readonly token: string;
  readonly revokeEndpoint?: string;
  readonly fetcher?: typeof fetch;
}): Promise<void> {
  const token = params.token.trim();
  if (!token) return;
  const endpoint = validateMailUrl(
    params.revokeEndpoint?.trim() || DEFAULT_GOOGLE_REVOKE_ENDPOINT,
    "mail.gmail.oauth.revoke",
    "Google token revoke endpoint",
  );
  const fetcher = params.fetcher ?? fetch;
  const response = await fetcher(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token }).toString(),
  });
  if (!response.ok && response.status !== 400) {
    throw new PluginKernelError({
      stage: "mail.gmail.oauth.revoke",
      code: `HTTP_${response.status}`,
      pluginId: MAIL_PLUGIN_ID,
      reason: `Failed to revoke token (HTTP ${response.status})`,
    });
  }
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function renderOAuthCallbackHtml(result: {
  readonly ok: boolean;
  readonly email?: string;
  readonly error?: string;
}): string {
  const title = result.ok ? "Gmail 授权已完成 / Gmail Authorized" : "Gmail 授权失败 / Authorization Failed";
  const detail = result.ok
    ? `账号 ${escapeHtml(result.email ?? "")} 已连接到 Super LOOI，请返回 App。`
    : `错误详情：${escapeHtml(result.error ?? "Unknown error")}`;
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#111113;color:#f4f4f5;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;}main{max-width:440px;background:#1b1b1f;border:1px solid #2c2c33;border-radius:14px;padding:24px;}h1{font-size:18px;margin:0 0 10px;}p{font-size:14px;line-height:1.5;color:#a1a1aa;margin:0;word-break:break-word;}</style>
</head>
<body><main><h1>${title}</h1><p>${detail}</p></main></body>
</html>`;
}
