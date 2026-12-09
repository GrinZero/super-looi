import { randomBytes } from "node:crypto";
import type { EffectScope, LanRoomSession, PluginLanRoomCapability } from "../../../runtime/plugins/contracts.js";
import { PluginKernelError } from "../../../runtime/plugins/errors.js";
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
const CALLBACK_PATH = new URL(REDIRECT_URI).pathname;
const CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;
const DIRECT_TOKEN_SCOPE = "chatgpt.tokens.use.direct";
const SCOPE = `openid profile email offline_access resource.invoke ${DIRECT_TOKEN_SCOPE}`;
const EXPIRY_MARGIN_MS = 3 * 60 * 1000;

function randomValue(): string {
  return randomBytes(32).toString("base64url");
}

function parseCallbackUrl(
  rawInput: string,
  expectedState: string | undefined,
  redirectUri: string,
): URL {
  let url: URL;
  try {
    url = new URL(rawInput.trim());
  } catch {
    throw new Error("@looi:runtimePasteFullChatgptCallbackUrl");
  }
  if (url.origin !== new URL(redirectUri).origin || url.pathname !== CALLBACK_PATH) {
    throw new Error("@looi:runtimePasteFullChatgptCallbackUrl");
  }
  const query = url.searchParams;
  const state = query.get("state");
  if (!state || (!query.get("error") && (!query.get("code") || !query.get("client_id")?.trim()))) {
    throw new Error("@looi:runtimePasteFullChatgptCallbackUrl");
  }
  if (expectedState && state !== expectedState) {
    throw new Error("@looi:runtimeChatgptCallbackDoesNotMatchSignin");
  }
  return url;
}

export function validateOpenAiManualCallback(
  raw: string,
  expectedState?: string,
  redirectUri?: string,
): boolean {
  parseCallbackUrl(raw, expectedState, redirectUri ?? REDIRECT_URI);
  return true;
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

export function createOpenAiChatGptOAuth(
  lan?: PluginLanRoomCapability,
  scope?: EffectScope,
): DynamicOAuthAuthSpec {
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

      let room: LanRoomSession | undefined;
      let redirectUri = REDIRECT_URI;
      let browserReceived = false;
      let waitingForCallback = true;
      let acceptCallback!: (url: string) => void;
      let stopWaiting!: (error: Error) => void;
      const callback = new Promise<string>((resolve, reject) => {
        acceptCallback = resolve;
        stopWaiting = reject;
      });
      let callbackTimer: ReturnType<typeof setTimeout> | undefined;
      const pluginAbort = new AbortController();
      const signal = AbortSignal.any([interaction.signal, pluginAbort.signal]);
      const detachScope = scope?.onDispose(() => {
        const error = new PluginKernelError({
          stage: "openai.oauth.callback",
          code: "ERR_PLUGIN_SCOPE_DISPOSED",
          reason: "The OpenAI plugin was stopped while waiting for authorization",
        });
        pluginAbort.abort(error);
        stopWaiting(error);
      });
      void callback.catch(() => {});
      let credential: ReturnType<typeof credentialFromTokenResponse>;
      try {
        if (lan?.openLoopbackRoom) {
          room = await lan.openLoopbackRoom((request) => {
            const contentType = "text/plain; charset=utf-8";
            if (request.method !== "GET" || request.path !== CALLBACK_PATH) {
              return { status: 404, contentType, body: "Not found" };
            }
            const raw = `${redirectUri}?${new URLSearchParams(request.query)}`;
            let parsed: URL;
            try {
              parsed = parseCallbackUrl(raw, state, redirectUri);
            } catch {
              return { status: 400, contentType, body: "Invalid ChatGPT authorization callback." };
            }
            if (!waitingForCallback || signal.aborted) {
              return { status: 409, contentType, body: "This authorization attempt has finished." };
            }
            waitingForCallback = false;
            browserReceived = true;
            acceptCallback(raw);
            return parsed.searchParams.has("error")
              ? { status: 400, contentType, body: "ChatGPT authorization was declined. Return to Super LOOI." }
              : { status: 200, contentType, body: "Authorization response received. Return to Super LOOI." };
          });
          redirectUri = `${room.baseUrl}${CALLBACK_PATH}`;
          callbackTimer = setTimeout(() => {
            waitingForCallback = false;
            stopWaiting(new PluginKernelError({
              stage: "openai.oauth.callback",
              code: "ERR_OPENAI_OAUTH_CALLBACK_TIMEOUT",
              reason: "ChatGPT did not return an authorization response within 5 minutes",
            }));
          }, CALLBACK_TIMEOUT_MS);
        }
        signal.throwIfAborted();

        const authorizationUrl = new URL(AUTHORIZE_URL);
        authorizationUrl.search = new URLSearchParams({
          client_id: DYNAMIC_CLIENT_ID,
          agent_name_hint: options?.agentName ?? AGENT_NAME_HINT,
          ext_agent_host_id: hostId,
          response_type: "code",
          redirect_uri: redirectUri,
          resource: RESOURCE,
          scope: SCOPE,
          state,
          code_challenge: challenge,
          code_challenge_method: "S256",
          nonce,
        }).toString();
        interaction.notify({ type: "auth_url", url: authorizationUrl.toString() });

        const rawCallback = await Promise.race([
          callback,
          interaction.prompt({
            type: "manual_code",
            message: room
              ? "Waiting for ChatGPT to return the authorization response..."
              : "Complete login in your browser, then paste the redirect URL:",
            placeholder: redirectUri,
            signal: interaction.signal,
          }),
        ]);
        waitingForCallback = false;
        if (callbackTimer !== undefined) clearTimeout(callbackTimer);
        const fields = parseCallbackUrl(rawCallback, state, redirectUri).searchParams;
        const oauthError = fields.get("error");
        if (oauthError) {
          throw new PluginKernelError({
            stage: "openai.oauth.callback",
            code: oauthError,
            reason: fields.get("error_description") || "ChatGPT authorization was declined",
          });
        }
        interaction.notify({
          type: "progress",
          message: "Exchanging authorization code for tokens...",
        });
        const clientId = fields.get("client_id")!.trim();
        const token = await requestToken(new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          code: fields.get("code")!,
          code_verifier: verifier,
          redirect_uri: redirectUri,
          resource: RESOURCE,
        }), signal);
        if (typeof token.id_token !== "string" || !token.id_token.trim()) {
          throw new Error("OpenAI OAuth token response did not contain an ID token");
        }
        credential = credentialFromTokenResponse(token, clientId);
      } finally {
        waitingForCallback = false;
        if (callbackTimer !== undefined) clearTimeout(callbackTimer);
        // The native room aborts active TCP connections on close. Let the browser receive its reply.
        try {
          if (browserReceived) await new Promise((resolve) => setTimeout(resolve, 300));
          await room?.close();
        } finally {
          detachScope?.();
        }
      }
      signal.throwIfAborted();
      return credential;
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
