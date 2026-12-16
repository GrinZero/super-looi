import { randomBytes } from "node:crypto";
import type {
  EffectScope,
  LanRoomSession,
  PluginLanRoomCapability,
  PluginSecretCapability,
} from "../../../runtime/plugins/contracts.js";
import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { DynamicOAuthAuthSpec } from "../../../runtime/plugins/model-provider-contracts.js";
import { generatePkcePair } from "../../../runtime/plugins/model-provider-helpers.js";

const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
const AGENT_NAME_HINT = "SuperLOOI";
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLIENT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,200}$/;
const OAUTH_IDENTIFIER_PATTERN = /^[a-z0-9_.-]{1,64}$/i;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const AUTHORIZE_URL = "https://auth.openai.com/api/accounts/authorize";
const TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
const RESOURCE = "https://api.openai.com/v1";
const REDIRECT_URI = "http://127.0.0.1:1455/auth/callback";
const CALLBACK_PATH = new URL(REDIRECT_URI).pathname;
const CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;
const DIRECT_TOKEN_SCOPE = "chatgpt.tokens.use.direct";
const SCOPE = `openid profile email offline_access resource.invoke ${DIRECT_TOKEN_SCOPE}`;
const EXPIRY_MARGIN_MS = 3 * 60 * 1000;
export const ISSUED_CLIENT_ID_KEY = "openai.oauth.issued_client_id";
export const ISSUED_HOST_ID_KEY = "openai.oauth.issued_host_id";

function randomValue(): string {
  return randomBytes(32).toString("base64url");
}

function isValidIssuedClientId(value: string | null | undefined): value is string {
  const trimmed = value?.trim();
  return Boolean(
    trimmed &&
      trimmed !== DYNAMIC_CLIENT_ID &&
      CLIENT_ID_PATTERN.test(trimmed),
  );
}

function readSavedIssuedClientId(
  secrets: PluginSecretCapability | undefined,
  hostId: string,
): string | undefined {
  if (!secrets) return undefined;
  try {
    const savedClientId = secrets.get(ISSUED_CLIENT_ID_KEY)?.trim();
    const savedHostId = secrets.get(ISSUED_HOST_ID_KEY)?.trim();
    if (!isValidIssuedClientId(savedClientId)) return undefined;
    if (savedHostId && savedHostId !== hostId) {
      clearSavedIssuedClientId(secrets);
      return undefined;
    }
    return savedClientId;
  } catch {
    return undefined;
  }
}

function saveIssuedClientId(
  secrets: PluginSecretCapability | undefined,
  clientId: string,
  hostId: string,
): void {
  if (!secrets || !isValidIssuedClientId(clientId)) return;
  try {
    secrets.set(ISSUED_CLIENT_ID_KEY, clientId.trim());
    secrets.set(ISSUED_HOST_ID_KEY, hostId);
  } catch {
    // Best-effort persistence: never block token exchange if secret storage is read-only.
  }
}

function clearSavedIssuedClientId(
  secrets: PluginSecretCapability | undefined,
): void {
  if (!secrets) return;
  try {
    secrets.delete(ISSUED_CLIENT_ID_KEY);
    secrets.delete(ISSUED_HOST_ID_KEY);
  } catch {
    // Ignore cleanup errors.
  }
}

function scrubSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

function parseOptionalIdentifier(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return OAUTH_IDENTIFIER_PATTERN.test(trimmed) ? trimmed : undefined;
}

function parseOptionalText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 500) : undefined;
}

function parseRequestId(headers: Headers | undefined): string | undefined {
  if (!headers || typeof headers.get !== "function") return undefined;
  const raw = headers.get("x-request-id") ?? headers.get("cf-ray");
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return REQUEST_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

function parseTokenErrorPayload(
  rawBody: string,
  secrets: readonly string[],
): {
  oauthError?: string;
  oauthReason?: string;
  description?: string;
} {
  const trimmed = rawBody.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      const nested =
        obj.error && typeof obj.error === "object" && !Array.isArray(obj.error)
          ? (obj.error as Record<string, unknown>)
          : obj.detail && typeof obj.detail === "object" && !Array.isArray(obj.detail)
            ? (obj.detail as Record<string, unknown>)
            : undefined;
      const oauthError =
        parseOptionalIdentifier(obj.error) ??
        parseOptionalIdentifier(nested?.code) ??
        parseOptionalIdentifier(obj.error_code);
      const oauthReason =
        parseOptionalIdentifier(obj.error_reason) ??
        parseOptionalIdentifier(nested?.type) ??
        parseOptionalIdentifier(obj.subcode);
      const rawDesc =
        parseOptionalText(obj.error_description) ??
        parseOptionalText(nested?.message) ??
        parseOptionalText(obj.detail) ??
        parseOptionalText(obj.message);
      return {
        oauthError,
        oauthReason,
        description: rawDesc ? scrubSecrets(rawDesc, secrets) : undefined,
      };
    }
  } catch {
    // Non-JSON response body; fall back to scrubbed raw text snippet below.
  }
  return {
    description: scrubSecrets(trimmed, secrets).slice(0, 300),
  };
}

class OpenAiOAuthTokenError extends PluginKernelError {
  readonly statusCode: number;
  readonly oauthError?: string;
  readonly oauthReason?: string;
  readonly requestId?: string;

  constructor(input: {
    stage: string;
    statusCode: number;
    oauthError?: string;
    oauthReason?: string;
    description?: string;
    requestId?: string;
    statusText?: string;
  }) {
    const detailParts: string[] = [];
    if (input.oauthError) detailParts.push(input.oauthError);
    if (input.oauthReason && input.oauthReason !== input.oauthError) {
      detailParts.push(input.oauthReason);
    }
    const headline = detailParts.join(" / ");
    const baseDetail =
      headline && input.description
        ? `${headline}: ${input.description}`
        : headline || input.description || input.statusText || "token request rejected";
    const suffix = input.requestId ? ` (request_id=${input.requestId})` : "";
    const reason = `OpenAI OAuth token request failed (${input.statusCode}): ${baseDetail}${suffix}`;
    super({
      stage: input.stage,
      code: input.oauthError ?? `HTTP_${input.statusCode}`,
      reason,
    });
    this.name = "OpenAiOAuthTokenError";
    this.statusCode = input.statusCode;
    this.oauthError = input.oauthError;
    this.oauthReason = input.oauthReason;
    this.requestId = input.requestId;
  }
}

function isInvalidClientError(code: string | number | undefined): boolean {
  return code === "invalid_client" || code === "unauthorized_client";
}

function parseCallbackUrl(
  rawInput: string,
  expectedState: string | undefined,
  redirectUri: string,
  expectedClientId?: string,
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
  const states = query.getAll("state");
  const state = states.length === 1 ? states[0] : null;
  if (!state) {
    throw new Error("@looi:runtimePasteFullChatgptCallbackUrl");
  }
  if (expectedState && state !== expectedState) {
    throw new Error("@looi:runtimeChatgptCallbackDoesNotMatchSignin");
  }
  if (query.get("error")) {
    return url;
  }
  const codes = query.getAll("code");
  const code = codes.length === 1 ? codes[0]?.trim() : "";
  if (!code) {
    throw new Error("@looi:runtimePasteFullChatgptCallbackUrl");
  }
  const clientIds = query.getAll("client_id");
  if (clientIds.length > 1) {
    throw new Error("@looi:runtimePasteFullChatgptCallbackUrl");
  }
  const returnedClientId = clientIds[0]?.trim();
  if (returnedClientId !== undefined && !isValidIssuedClientId(returnedClientId)) {
    throw new Error("@looi:runtimePasteFullChatgptCallbackUrl");
  }
  if (expectedClientId === DYNAMIC_CLIENT_ID) {
    if (!returnedClientId) {
      throw new Error("@looi:runtimePasteFullChatgptCallbackUrl");
    }
  } else if (expectedClientId !== undefined) {
    if (returnedClientId && returnedClientId !== expectedClientId) {
      throw new PluginKernelError({
        stage: "openai.oauth.callback",
        code: "ERR_OPENAI_OAUTH_CLIENT_MISMATCH",
        reason: "ChatGPT returned a different client ID than the pending authorization attempt",
      });
    }
  }
  return url;
}

export function validateOpenAiManualCallback(
  raw: string,
  expectedState?: string,
  redirectUri?: string,
  expectedClientId?: string,
): boolean {
  parseCallbackUrl(raw, expectedState, redirectUri ?? REDIRECT_URI, expectedClientId);
  return true;
}

async function requestToken(
  body: URLSearchParams,
  signal: AbortSignal,
  stage: "openai.oauth.token" | "openai.oauth.refresh",
): Promise<Record<string, unknown>> {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
    signal,
  });
  if (!response.ok) {
    const responseBody = await response.text().catch(() => "");
    const secrets = [
      body.get("code") ?? "",
      body.get("code_verifier") ?? "",
      body.get("refresh_token") ?? "",
    ].filter(Boolean);
    const parsed = parseTokenErrorPayload(responseBody, secrets);
    const requestId = parseRequestId(response.headers);
    throw new OpenAiOAuthTokenError({
      stage,
      statusCode: response.status,
      oauthError: parsed.oauthError,
      oauthReason: parsed.oauthReason,
      description: parsed.description,
      requestId,
      statusText: response.statusText,
    });
  }
  const data = (await response.json()) as unknown;
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new PluginKernelError({
      stage,
      code: "ERR_OPENAI_OAUTH_INVALID_RESPONSE",
      reason: "OpenAI OAuth token response must be an object",
    });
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

interface ActiveLoopbackAttempt {
  readonly state: string;
  readonly expectedClientId: string;
  waiting: boolean;
  accept: (url: string) => void;
  stop: (error: Error) => void;
}

export function createOpenAiChatGptOAuth(
  lan?: PluginLanRoomCapability,
  scope?: EffectScope,
  secrets?: PluginSecretCapability,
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

      let room: LanRoomSession | undefined;
      let redirectUri = REDIRECT_URI;
      let browserReceived = false;
      let activeAttempt: ActiveLoopbackAttempt | undefined;
      let lastIssuedClientId: string | undefined;

      const pluginAbort = new AbortController();
      const signal = AbortSignal.any([interaction.signal, pluginAbort.signal]);
      const detachScope = scope?.onDispose(() => {
        const error = new PluginKernelError({
          stage: "openai.oauth.callback",
          code: "ERR_PLUGIN_SCOPE_DISPOSED",
          reason: "The OpenAI plugin was stopped while waiting for authorization",
        });
        pluginAbort.abort(error);
        if (activeAttempt?.waiting) {
          activeAttempt.waiting = false;
          activeAttempt.stop(error);
        }
      });

      const runAuthorizationAttempt = async (
        attemptClientId: string | undefined,
      ): Promise<{
        token: Record<string, unknown>;
        clientId: string;
      }> => {
        signal.throwIfAborted();
        const isDynamicRegistration = !attemptClientId;
        const expectedClientId = attemptClientId ?? DYNAMIC_CLIENT_ID;
        const { verifier, challenge } = generatePkcePair();
        const state = randomValue();
        const nonce = randomValue();

        let acceptCallback!: (url: string) => void;
        let stopWaiting!: (error: Error) => void;
        const callback = new Promise<string>((resolve, reject) => {
          acceptCallback = resolve;
          stopWaiting = reject;
        });
        void callback.catch(() => {});

        const attemptState: ActiveLoopbackAttempt = {
          state,
          expectedClientId,
          waiting: true,
          accept: acceptCallback,
          stop: stopWaiting,
        };
        activeAttempt = attemptState;

        let callbackTimer: ReturnType<typeof setTimeout> | undefined;
        if (room) {
          callbackTimer = setTimeout(() => {
            if (!attemptState.waiting) return;
            attemptState.waiting = false;
            attemptState.stop(
              new PluginKernelError({
                stage: "openai.oauth.callback",
                code: "ERR_OPENAI_OAUTH_CALLBACK_TIMEOUT",
                reason: "ChatGPT did not return an authorization response within 5 minutes",
              }),
            );
          }, CALLBACK_TIMEOUT_MS);
        }

        const promptAbort = new AbortController();
        const promptSignal = AbortSignal.any([promptAbort.signal, signal]);

        try {
          const authorizationUrl = new URL(AUTHORIZE_URL);
          const authorizeParams: Record<string, string> = {
            client_id: expectedClientId,
            ...(isDynamicRegistration
              ? { agent_name_hint: options?.agentName ?? AGENT_NAME_HINT }
              : {}),
            ext_agent_host_id: hostId,
            response_type: "code",
            redirect_uri: redirectUri,
            resource: RESOURCE,
            scope: SCOPE,
            state,
            code_challenge: challenge,
            code_challenge_method: "S256",
            nonce,
          };
          authorizationUrl.search = new URLSearchParams(authorizeParams).toString();
          interaction.notify({ type: "auth_url", url: authorizationUrl.toString() });

          const manualPrompt = interaction.prompt({
            type: "manual_code",
            message: room
              ? "Waiting for ChatGPT to return the authorization response..."
              : "Complete login in your browser, then paste the redirect URL:",
            placeholder: redirectUri,
            signal: promptSignal,
          });
          void manualPrompt.catch(() => {});

          const rawCallback = await Promise.race([callback, manualPrompt]);
          attemptState.waiting = false;
          promptAbort.abort();
          if (callbackTimer !== undefined) {
            clearTimeout(callbackTimer);
            callbackTimer = undefined;
          }

          const fields = parseCallbackUrl(
            rawCallback,
            state,
            redirectUri,
            expectedClientId,
          ).searchParams;
          const oauthError = fields.get("error");
          if (oauthError) {
            const errorCode = parseOptionalIdentifier(oauthError) ?? oauthError;
            if (!isDynamicRegistration && isInvalidClientError(errorCode)) {
              clearSavedIssuedClientId(secrets);
            }
            throw new PluginKernelError({
              stage: "openai.oauth.callback",
              code: errorCode,
              reason:
                fields.get("error_description") ||
                (errorCode === "access_denied"
                  ? "ChatGPT authorization was declined"
                  : `ChatGPT authorization failed (${errorCode})`),
            });
          }

          const returnedClientId = fields.get("client_id")?.trim();
          const resolvedClientId = isDynamicRegistration
            ? returnedClientId
            : attemptClientId;
          if (!isValidIssuedClientId(resolvedClientId)) {
            throw new PluginKernelError({
              stage: "openai.oauth.callback",
              code: "ERR_OPENAI_OAUTH_MISSING_CLIENT_ID",
              reason: "ChatGPT sign-in did not return a valid issued client ID",
            });
          }

          // Retain the issued client ID before the one-time code exchange so an
          // invalid_grant refusal can recover with the registered client instead
          // of re-registering duplicate dynamic clients on every retry.
          if (isDynamicRegistration) {
            lastIssuedClientId = resolvedClientId;
            saveIssuedClientId(secrets, resolvedClientId, hostId);
          }

          interaction.notify({
            type: "progress",
            message: "Exchanging authorization code for tokens...",
          });

          const token = await requestToken(
            new URLSearchParams({
              grant_type: "authorization_code",
              client_id: resolvedClientId,
              code: fields.get("code")!.trim(),
              code_verifier: verifier,
              redirect_uri: redirectUri,
              resource: RESOURCE,
            }),
            signal,
            "openai.oauth.token",
          );
          if (typeof token.id_token !== "string" || !token.id_token.trim()) {
            throw new PluginKernelError({
              stage: "openai.oauth.token",
              code: "ERR_OPENAI_OAUTH_MISSING_ID_TOKEN",
              reason: "OpenAI OAuth token response did not contain an ID token",
            });
          }
          return { token, clientId: resolvedClientId };
        } finally {
          attemptState.waiting = false;
          promptAbort.abort();
          if (callbackTimer !== undefined) clearTimeout(callbackTimer);
        }
      };

      let credential: ReturnType<typeof credentialFromTokenResponse>;
      try {
        if (lan?.openLoopbackRoom) {
          room = await lan.openLoopbackRoom((request) => {
            const contentType = "text/plain; charset=utf-8";
            if (request.method !== "GET" || request.path !== CALLBACK_PATH) {
              return { status: 404, contentType, body: "Not found" };
            }
            const current = activeAttempt;
            if (!current || !current.waiting || signal.aborted) {
              return {
                status: 409,
                contentType,
                body: "This authorization attempt has finished.",
              };
            }
            const raw = `${redirectUri}?${new URLSearchParams(request.query)}`;
            let parsed: URL;
            try {
              parsed = parseCallbackUrl(
                raw,
                current.state,
                redirectUri,
                current.expectedClientId,
              );
            } catch {
              return {
                status: 400,
                contentType,
                body: "Invalid ChatGPT authorization callback.",
              };
            }
            current.waiting = false;
            browserReceived = true;
            current.accept(raw);
            return parsed.searchParams.has("error")
              ? {
                  status: 400,
                  contentType,
                  body: "ChatGPT authorization was declined. Return to Super LOOI.",
                }
              : {
                  status: 200,
                  contentType,
                  body: "Authorization response received. Return to Super LOOI.",
                };
          });
          redirectUri = `${room.baseUrl}${CALLBACK_PATH}`;
        }
        signal.throwIfAborted();

        const initialSavedClientId = readSavedIssuedClientId(secrets, hostId);
        let result: { token: Record<string, unknown>; clientId: string };
        try {
          result = await runAuthorizationAttempt(initialSavedClientId);
        } catch (error) {
          if (signal.aborted) throw error;
          const isTokenInvalidGrant =
            error instanceof OpenAiOAuthTokenError &&
            error.statusCode === 400 &&
            error.oauthError === "invalid_grant";
          const isClientRejected =
            (error instanceof OpenAiOAuthTokenError &&
              isInvalidClientError(error.oauthError)) ||
            (error instanceof PluginKernelError &&
              error.stage === "openai.oauth.callback" &&
              isInvalidClientError(error.code));

          if (!initialSavedClientId && isTokenInvalidGrant) {
            const issuedClientId =
              lastIssuedClientId ?? readSavedIssuedClientId(secrets, hostId);
            if (issuedClientId) {
              // Follow OpenAI SIWC recovery: discard the spent code and start one
              // bounded fresh authorization with the issued client ID retained.
              interaction.notify({
                type: "progress",
                message: "Retrying ChatGPT authorization with issued client ID...",
              });
              try {
                result = await runAuthorizationAttempt(issuedClientId);
              } catch (retryError) {
                if (
                  retryError instanceof OpenAiOAuthTokenError &&
                  (retryError.oauthError === "invalid_grant" ||
                    isInvalidClientError(retryError.oauthError))
                ) {
                  clearSavedIssuedClientId(secrets);
                }
                throw retryError;
              }
            } else {
              throw error;
            }
          } else if (initialSavedClientId && isClientRejected) {
            // The persisted client registration was revoked or removed; clear it and
            // perform one bounded fallback to fresh dynamic client registration.
            clearSavedIssuedClientId(secrets);
            interaction.notify({
              type: "progress",
              message: "Re-registering Super LOOI with ChatGPT...",
            });
            result = await runAuthorizationAttempt(undefined);
          } else {
            if (initialSavedClientId && isTokenInvalidGrant) {
              // Do not leave a potentially stale issued client ID behind after an
              // invalid_grant failure on a returning-client attempt.
              clearSavedIssuedClientId(secrets);
            }
            throw error;
          }
        }

        saveIssuedClientId(secrets, result.clientId, hostId);
        credential = credentialFromTokenResponse(result.token, result.clientId);
      } finally {
        if (activeAttempt) {
          activeAttempt.waiting = false;
          activeAttempt = undefined;
        }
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
      try {
        const token = await requestToken(
          new URLSearchParams({
            grant_type: "refresh_token",
            client_id: clientId,
            refresh_token: credential.refresh,
            resource: RESOURCE,
          }),
          signal,
          "openai.oauth.refresh",
        );
        return credentialFromTokenResponse(token, clientId);
      } catch (error) {
        if (
          error instanceof OpenAiOAuthTokenError &&
          isInvalidClientError(error.oauthError)
        ) {
          clearSavedIssuedClientId(secrets);
        }
        throw error;
      }
    },
    async toAuth(credential) {
      return { apiKey: credential.access };
    },
  };
}
