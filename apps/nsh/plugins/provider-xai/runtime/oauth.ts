import type { DynamicOAuthAuthSpec } from "../../../runtime/plugins/model-provider-contracts.js";
import { pollOAuthDeviceCodeFlow } from "../../../runtime/plugins/model-provider-helpers.js";

const XAI_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
const XAI_SCOPE = "openid profile email offline_access grok-cli:access api:access";
const XAI_DEVICE_CODE_URL = "https://auth.x.ai/oauth2/device/code";
const XAI_TOKEN_URL = "https://auth.x.ai/oauth2/token";
const REFRESH_SKEW_MS = 5 * 60 * 1000;
const DEFAULT_TOKEN_LIFETIME_SECONDS = 3600;
const DEFAULT_POLL_INTERVAL_SECONDS = 5;
const REQUEST_TIMEOUT_MS = 30 * 1000;

function requestSignal(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), signal]);
}

function requiredString(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Invalid xAI OAuth response field: ${field}`);
  }
  return value;
}

function positiveNumber(body: Record<string, unknown>, field: string): number {
  const value = body[field];
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid xAI OAuth response field: ${field}`);
  }
  return value;
}

function validateVerificationUri(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Untrusted verification URI in xAI OAuth response");
  }
  if (url.protocol !== "https:") {
    throw new Error("Untrusted verification URI in xAI OAuth response");
  }
  return url.href;
}

async function postForm(
  url: string,
  fields: Record<string, string>,
  signal: AbortSignal,
): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields).toString(),
      signal: requestSignal(signal),
    });
  } catch (error) {
    if (signal.aborted) {
      throw new Error("Login cancelled");
    }
    throw error;
  }

  let body: Record<string, unknown>;
  try {
    const parsed = (await response.json()) as unknown;
    body =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
  } catch {
    if (signal.aborted) {
      throw new Error("Login cancelled");
    }
    throw new Error(`xAI OAuth returned invalid JSON (HTTP ${response.status})`);
  }

  return {
    ok: response.ok,
    status: response.status,
    body,
  };
}

function requestFailure(
  action: string,
  response: { status: number; body: Record<string, unknown> },
): Error {
  const error = typeof response.body.error === "string" ? response.body.error : undefined;
  const description =
    typeof response.body.error_description === "string"
      ? response.body.error_description
      : undefined;
  const detail = [error, description].filter(Boolean).join(": ");
  return new Error(
    `xAI OAuth ${action} failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`,
  );
}

function credentialsFromTokenResponse(
  body: Record<string, unknown>,
  previousRefreshToken?: string,
) {
  const access = requiredString(body, "access_token");
  const refresh =
    body.refresh_token === undefined && previousRefreshToken
      ? previousRefreshToken
      : requiredString(body, "refresh_token");
  const expiresInSeconds =
    body.expires_in === undefined
      ? DEFAULT_TOKEN_LIFETIME_SECONDS
      : positiveNumber(body, "expires_in");
  return {
    type: "oauth" as const,
    access,
    refresh,
    expires: Date.now() + expiresInSeconds * 1000 - REFRESH_SKEW_MS,
  };
}

export function createXaiSubscriptionOAuth(): DynamicOAuthAuthSpec {
  return {
    name: "xAI (Grok/X subscription)",
    isSubscription: true,
    loginLabel: "Sign in with SuperGrok or X Premium",
    async login(interaction) {
      const deviceRes = await postForm(
        XAI_DEVICE_CODE_URL,
        {
          client_id: XAI_CLIENT_ID,
          scope: XAI_SCOPE,
          referrer: "pi",
        },
        interaction.signal,
      );
      if (!deviceRes.ok) {
        throw requestFailure("device authorization", deviceRes);
      }

      const body = deviceRes.body;
      const interval = body.interval;
      const intervalSeconds =
        typeof interval === "number" && Number.isFinite(interval) && interval > 0
          ? interval
          : DEFAULT_POLL_INTERVAL_SECONDS;
      const verificationUriComplete =
        typeof body.verification_uri_complete === "string" &&
        body.verification_uri_complete.length > 0
          ? validateVerificationUri(body.verification_uri_complete)
          : undefined;
      const verificationUri = validateVerificationUri(
        requiredString(body, "verification_uri"),
      );
      const deviceCode = requiredString(body, "device_code");
      const userCode = requiredString(body, "user_code");
      const expiresInSeconds = positiveNumber(body, "expires_in");

      interaction.notify({
        type: "device_code",
        userCode,
        verificationUri: verificationUriComplete ?? verificationUri,
        intervalSeconds,
        expiresInSeconds,
      });

      return pollOAuthDeviceCodeFlow<ReturnType<typeof credentialsFromTokenResponse>>({
        intervalSeconds,
        expiresInSeconds,
        waitBeforeFirstPoll: true,
        signal: interaction.signal,
        poll: async () => {
          const response = await postForm(
            XAI_TOKEN_URL,
            {
              grant_type: "urn:ietf:params:oauth:grant-type:device_code",
              client_id: XAI_CLIENT_ID,
              device_code: deviceCode,
            },
            interaction.signal,
          );
          if (response.ok) {
            return {
              status: "completed",
              value: credentialsFromTokenResponse(response.body),
            };
          }
          const error = response.body.error;
          if (error === "authorization_pending") {
            return { status: "pending" };
          }
          if (error === "slow_down") {
            return { status: "pending", slowDown: true };
          }
          if (error === "access_denied" || error === "authorization_denied") {
            return { status: "failed", message: "xAI device authorization was denied" };
          }
          if (error === "expired_token") {
            return { status: "failed", message: "xAI device code expired" };
          }
          return {
            status: "failed",
            message: requestFailure("device token polling", response).message,
          };
        },
      });
    },
    async refresh(credential, signal) {
      const response = await postForm(
        XAI_TOKEN_URL,
        {
          grant_type: "refresh_token",
          client_id: XAI_CLIENT_ID,
          refresh_token: credential.refresh,
        },
        signal,
      );
      if (!response.ok) {
        throw requestFailure("token refresh", response);
      }
      return credentialsFromTokenResponse(response.body, credential.refresh);
    },
    async toAuth(credential) {
      return { apiKey: credential.access };
    },
  };
}
