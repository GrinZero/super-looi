import { randomBytes } from "node:crypto";
import type { DynamicOAuthAuthSpec } from "../../../runtime/plugins/model-provider-contracts.js";
import { generatePkcePair } from "../../../runtime/plugins/model-provider-helpers.js";

const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
const AGENT_NAME_HINT = "SuperLOOI";
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AUTHORIZE_URL = "https://auth.openai.com/api/accounts/authorize";
const TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
const RESOURCE = "https://api.openai.com/v1";
const REDIRECT_URI = "http://127.0.0.1:1455/auth/callback";
const DIRECT_TOKEN_SCOPE = "chatgpt.tokens.use.direct";
const SCOPE = `openid profile email offline_access resource.invoke ${DIRECT_TOKEN_SCOPE}`;
const EXPIRY_MARGIN_MS = 3 * 60 * 1000;

function randomValue(): string {
  return randomBytes(32).toString("base64url");
}

function parseCallbackUrl(
  rawInput: string,
  expectedState?: string,
): { code: string; clientId: string } {
  let url: URL;
  try {
    url = new URL(rawInput.trim());
  } catch {
    throw new Error("Paste the full callback URL from the browser");
  }
  const expected = new URL(REDIRECT_URI);
  if (url.origin !== expected.origin || url.pathname !== expected.pathname) {
    throw new Error(`The pasted callback URL must start with ${REDIRECT_URI}`);
  }
  const oauthError = url.searchParams.get("error");
  if (oauthError) {
    throw new Error(`ChatGPT authorization failed: ${oauthError}`);
  }
  const code = url.searchParams.get("code");
  if (!code) throw new Error("Missing authorization code");
  const state = url.searchParams.get("state");
  if (!state) throw new Error("Missing OAuth state");
  if (expectedState && state !== expectedState) {
    throw new Error("OAuth state mismatch");
  }
  const clientId = url.searchParams.get("client_id")?.trim();
  if (!clientId) {
    throw new Error(
      "OpenAI OAuth callback did not contain an issued client ID",
    );
  }
  return { code, clientId };
}

export function validateOpenAiManualCallback(
  raw: string,
  expectedState?: string,
): boolean {
  try {
    parseCallbackUrl(raw, expectedState);
    return true;
  } catch {
    return false;
  }
}

async function requestToken(
  body: URLSearchParams,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body,
    signal,
  });
  if (!response.ok) {
    const responseBody = await response.text().catch(() => "");
    throw new Error(
      `OpenAI OAuth token request failed (${response.status}): ${responseBody || response.statusText}`,
    );
  }
  const data = (await response.json()) as unknown;
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error("OpenAI OAuth token response must be an object");
  }
  return data as Record<string, unknown>;
}

function credentialFromTokenResponse(
  token: Record<string, unknown>,
  clientId: string,
) {
  const access = typeof token.access_token === "string" ? token.access_token.trim() : "";
  const refresh = typeof token.refresh_token === "string" ? token.refresh_token.trim() : "";
  const scopeRaw = typeof token.scope === "string" ? token.scope.trim() : "";
  const expiresIn = token.expires_in;
  if (!access || !refresh || !scopeRaw) {
    throw new Error("OpenAI OAuth token response is missing required token fields");
  }
  if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new Error("OpenAI OAuth token response has invalid expires_in");
  }
  const scopes = scopeRaw.split(/\s+/).filter(Boolean);
  if (!scopes.includes(DIRECT_TOKEN_SCOPE)) {
    throw new Error(`OpenAI OAuth grant did not include ${DIRECT_TOKEN_SCOPE}`);
  }
  return {
    type: "oauth" as const,
    access,
    refresh,
    expires: Date.now() + expiresIn * 1000 - EXPIRY_MARGIN_MS,
    clientId,
    scopes,
  };
}

export function createOpenAiChatGptOAuth(): DynamicOAuthAuthSpec {
  return {
    name: "OpenAI (ChatGPT subscription)",
    isSubscription: true,
    loginLabel: "Sign in with ChatGPT",
    validateManualCallback: validateOpenAiManualCallback,
    async login(interaction, options) {
      const deviceId = options?.getDeviceId?.();
      if (!deviceId || !UUID_PATTERN.test(deviceId)) {
        throw new Error(
          "Sign in with ChatGPT requires a device ID (UUID) for this installation",
        );
      }
      const hostId = `urn:uuid:${deviceId.toLowerCase()}`;
      const { verifier, challenge } = generatePkcePair();
      const state = randomValue();
      const nonce = randomValue();

      const authorizationUrl = new URL(AUTHORIZE_URL);
      authorizationUrl.search = new URLSearchParams({
        client_id: DYNAMIC_CLIENT_ID,
        agent_name_hint: options?.agentName ?? AGENT_NAME_HINT,
        ext_agent_host_id: hostId,
        response_type: "code",
        redirect_uri: REDIRECT_URI,
        resource: RESOURCE,
        scope: SCOPE,
        state,
        code_challenge: challenge,
        code_challenge_method: "S256",
        nonce,
      }).toString();

      interaction.notify({
        type: "auth_url",
        url: authorizationUrl.toString(),
        instructions:
          "Complete sign-in in your browser, then paste the final redirect URL here.",
      });

      const rawCallback = await interaction.prompt({
        type: "manual_code",
        message: "Complete login in your browser, then paste the redirect URL:",
        placeholder: REDIRECT_URI,
        signal: interaction.signal,
      });

      const parsed = parseCallbackUrl(rawCallback, state);
      interaction.notify({
        type: "progress",
        message: "Exchanging authorization code for tokens...",
      });

      const token = await requestToken(
        new URLSearchParams({
          grant_type: "authorization_code",
          client_id: parsed.clientId,
          code: parsed.code,
          code_verifier: verifier,
          redirect_uri: REDIRECT_URI,
          resource: RESOURCE,
        }),
        interaction.signal,
      );
      if (typeof token.id_token !== "string" || !token.id_token.trim()) {
        throw new Error("OpenAI OAuth token response did not contain an ID token");
      }
      return credentialFromTokenResponse(token, parsed.clientId);
    },
    async refresh(credential, signal) {
      const clientId =
        typeof credential.clientId === "string" ? credential.clientId.trim() : "";
      if (!clientId) {
        throw new Error(
          "Stored OpenAI OAuth credential does not contain an issued client ID; reconnect ChatGPT",
        );
      }
      const token = await requestToken(
        new URLSearchParams({
          grant_type: "refresh_token",
          client_id: clientId,
          refresh_token: credential.refresh,
          resource: RESOURCE,
        }),
        signal,
      );
      return credentialFromTokenResponse(token, clientId);
    },
    async toAuth(credential) {
      return { apiKey: credential.access };
    },
  };
}
