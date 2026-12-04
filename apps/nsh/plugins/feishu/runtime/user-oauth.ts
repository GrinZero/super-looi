import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { FeishuDomain, FeishuUserOAuthTokenResult } from "../contracts.js";
import { resolveFeishuBaseUrl } from "./client.js";

export interface FeishuUserOAuthAppCredentials {
  readonly domain: FeishuDomain;
  readonly appId: string;
  readonly appSecret: string;
  readonly fetcher?: typeof fetch;
  readonly now?: () => number;
}

function redactSecret(text: string, secret: string): string {
  return secret ? text.split(secret).join("[REDACTED]") : text;
}

function makeOAuthError(
  stage: string,
  code: string | number,
  reason: string,
  appSecret: string,
  cause?: unknown,
): PluginKernelError {
  return new PluginKernelError({
    stage,
    code,
    pluginId: "feishu",
    reason: redactSecret(reason, appSecret),
    ...(cause !== undefined ? { cause } : {}),
  });
}

async function fetchJsonEnvelope(
  stage: string,
  url: string,
  init: RequestInit,
  creds: FeishuUserOAuthAppCredentials,
): Promise<{ status: number; ok: boolean; body: Record<string, unknown> }> {
  const fetcher = creds.fetcher ?? fetch;
  let response: Response;
  try {
    response = await fetcher(url, init);
  } catch (error) {
    throw makeOAuthError(
      stage,
      "ERR_FEISHU_NETWORK",
      `Feishu OAuth request failed: ${error instanceof Error ? error.message : String(error)}`,
      creds.appSecret,
      error,
    );
  }
  const text = await response.text().catch(() => "");
  let parsed: Record<string, unknown> = {};
  if (text) {
    try {
      const obj = JSON.parse(text);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        parsed = obj as Record<string, unknown>;
      }
    } catch {
      throw makeOAuthError(
        stage,
        response.ok ? "ERR_FEISHU_INVALID_JSON" : (response.status || "ERR_FEISHU_INVALID_JSON"),
        `HTTP ${response.status}: ${text.slice(0, 200)}`,
        creds.appSecret,
      );
    }
  }
  return { status: response.status, ok: response.ok, body: parsed };
}

function parseTokenEnvelope(
  stage: string,
  status: number,
  ok: boolean,
  body: Record<string, unknown>,
  nowMs: number,
  appSecret: string,
): FeishuUserOAuthTokenResult {
  const apiCode = typeof body.code === "number" ? body.code : undefined;
  const errorStr = typeof body.error === "string" ? body.error : undefined;
  const desc =
    (typeof body.error_description === "string" && body.error_description) ||
    (typeof body.msg === "string" && body.msg) ||
    undefined;

  const accessToken =
    typeof body.access_token === "string"
      ? body.access_token
      : typeof (body.data as Record<string, unknown> | undefined)?.access_token === "string"
        ? ((body.data as Record<string, unknown>).access_token as string)
        : undefined;
  const refreshToken =
    typeof body.refresh_token === "string"
      ? body.refresh_token
      : typeof (body.data as Record<string, unknown> | undefined)?.refresh_token === "string"
        ? ((body.data as Record<string, unknown>).refresh_token as string)
        : undefined;
  const expiresInRaw =
    typeof body.expires_in === "number"
      ? body.expires_in
      : typeof (body.data as Record<string, unknown> | undefined)?.expires_in === "number"
        ? ((body.data as Record<string, unknown>).expires_in as number)
        : 7200;
  const refreshExpiresInRaw =
    typeof body.refresh_token_expires_in === "number"
      ? body.refresh_token_expires_in
      : typeof (body.data as Record<string, unknown> | undefined)?.refresh_token_expires_in === "number"
        ? ((body.data as Record<string, unknown>).refresh_token_expires_in as number)
        : undefined;
  const scope =
    typeof body.scope === "string"
      ? body.scope
      : typeof (body.data as Record<string, unknown> | undefined)?.scope === "string"
        ? ((body.data as Record<string, unknown>).scope as string)
        : undefined;

  if (!ok || (apiCode !== undefined && apiCode !== 0) || errorStr || !accessToken) {
    throw makeOAuthError(
      stage,
      apiCode ?? errorStr ?? (status || "ERR_FEISHU_USER_OAUTH_FAILED"),
      desc || `Feishu user OAuth failed (${status})`,
      appSecret,
    );
  }

  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    expiresAtMs: nowMs + Math.max(60, expiresInRaw) * 1000,
    ...(refreshExpiresInRaw ? { refreshExpiresAtMs: nowMs + refreshExpiresInRaw * 1000 } : {}),
    ...(scope ? { scope } : {}),
  };
}

async function fetchUserProfile(
  baseUrl: string,
  accessToken: string,
  creds: FeishuUserOAuthAppCredentials,
): Promise<{ accountName?: string; openId?: string }> {
  try {
    const res = await fetchJsonEnvelope(
      "feishu.oauth.user_info",
      `${baseUrl}/open-apis/authen/v1/user_info`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${accessToken}` },
      },
      creds,
    );
    if (!res.ok || (typeof res.body.code === "number" && res.body.code !== 0)) {
      return {};
    }
    const data = res.body.data as Record<string, unknown> | undefined;
    const accountName = typeof data?.name === "string" && data.name.trim() ? data.name.trim() : undefined;
    const openId = typeof data?.open_id === "string" && data.open_id.trim() ? data.open_id.trim() : undefined;
    return {
      ...(accountName ? { accountName } : {}),
      ...(openId ? { openId } : {}),
    };
  } catch {
    return {};
  }
}

export async function exchangeFeishuUserOAuthCode(
  creds: FeishuUserOAuthAppCredentials,
  input: { code: string; redirectUri: string; codeVerifier?: string },
): Promise<FeishuUserOAuthTokenResult> {
  const stage = "feishu.oauth.exchange_code";
  const baseUrl = resolveFeishuBaseUrl(creds.domain);
  const nowMs = (creds.now ?? Date.now)();
  const payload: Record<string, unknown> = {
    grant_type: "authorization_code",
    client_id: creds.appId,
    client_secret: creds.appSecret,
    code: input.code.trim(),
    redirect_uri: input.redirectUri.trim(),
  };
  if (input.codeVerifier?.trim()) {
    payload.code_verifier = input.codeVerifier.trim();
  }
  const res = await fetchJsonEnvelope(
    stage,
    `${baseUrl}/open-apis/authen/v2/oauth/token`,
    {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload),
    },
    creds,
  );
  const token = parseTokenEnvelope(stage, res.status, res.ok, res.body, nowMs, creds.appSecret);
  const profile = await fetchUserProfile(baseUrl, token.accessToken, creds);
  return { ...token, ...profile };
}

export async function refreshFeishuUserOAuthToken(
  creds: FeishuUserOAuthAppCredentials,
  refreshToken: string,
): Promise<FeishuUserOAuthTokenResult> {
  const stage = "feishu.oauth.refresh_token";
  const baseUrl = resolveFeishuBaseUrl(creds.domain);
  const nowMs = (creds.now ?? Date.now)();
  const res = await fetchJsonEnvelope(
    stage,
    `${baseUrl}/open-apis/authen/v2/oauth/token`,
    {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        client_id: creds.appId,
        client_secret: creds.appSecret,
        refresh_token: refreshToken.trim(),
      }),
    },
    creds,
  );
  return parseTokenEnvelope(stage, res.status, res.ok, res.body, nowMs, creds.appSecret);
}
