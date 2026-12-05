import type { DynamicOAuthAuthSpec } from "../../../runtime/plugins/model-provider-contracts.js";
import { pollOAuthDeviceCodeFlow } from "../../../runtime/plugins/model-provider-helpers.js";

const CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098";
const DEFAULT_OAUTH_HOST = "https://auth.kimi.com";
const DEVICE_CODE_TIMEOUT_SECONDS = 15 * 60;
const DEFAULT_POLL_INTERVAL_SECONDS = 5;
const REQUEST_TIMEOUT_MS = 30 * 1000;

function requestSignal(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), signal]);
}

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const json = (await response.json()) as unknown;
    return json && typeof json === "object" && !Array.isArray(json)
      ? (json as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseTokenResponse(json: Record<string, unknown> | null, operation: string) {
  const accessToken = json?.access_token;
  const refreshToken = json?.refresh_token;
  const expiresIn = json?.expires_in;
  if (
    typeof accessToken !== "string" ||
    !accessToken ||
    typeof refreshToken !== "string" ||
    !refreshToken ||
    typeof expiresIn !== "number" ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0
  ) {
    throw new Error(`Kimi Code token ${operation} response missing fields`);
  }
  return {
    type: "oauth" as const,
    access: accessToken,
    refresh: refreshToken,
    expires: Date.now() + expiresIn * 1000,
  };
}

export function createKimiCodeOAuth(): DynamicOAuthAuthSpec {
  const oauthHost = DEFAULT_OAUTH_HOST;

  return {
    name: "Kimi Code (subscription)",
    isSubscription: true,
    loginLabel: "Sign in with Kimi Code",
    async login(interaction) {
      const deviceRes = await fetch(`${oauthHost}/api/oauth/device_authorization`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams({ client_id: CLIENT_ID }).toString(),
        signal: requestSignal(interaction.signal),
      });
      if (!deviceRes.ok) {
        const text = await deviceRes.text().catch(() => "");
        throw new Error(
          `Kimi Code device authorization failed (${deviceRes.status})${text ? `: ${text}` : ""}`,
        );
      }
      const json = await readJson(deviceRes);
      const deviceCode = json?.device_code;
      const userCode = json?.user_code;
      const verificationUriComplete = json?.verification_uri_complete;
      const verificationUri =
        typeof verificationUriComplete === "string"
          ? verificationUriComplete
          : typeof json?.verification_uri === "string"
            ? json.verification_uri
            : "";
      if (
        typeof deviceCode !== "string" ||
        typeof userCode !== "string" ||
        !verificationUri.startsWith("https://")
      ) {
        throw new Error("Invalid Kimi Code device authorization response");
      }
      const intervalSeconds =
        typeof json?.interval === "number" && json.interval > 0
          ? json.interval
          : DEFAULT_POLL_INTERVAL_SECONDS;
      const expiresInSeconds =
        typeof json?.expires_in === "number" && json.expires_in > 0
          ? json.expires_in
          : DEVICE_CODE_TIMEOUT_SECONDS;

      interaction.notify({
        type: "device_code",
        userCode,
        verificationUri,
        intervalSeconds,
        expiresInSeconds,
      });

      return await pollOAuthDeviceCodeFlow<ReturnType<typeof parseTokenResponse>>({
        intervalSeconds,
        expiresInSeconds,
        waitBeforeFirstPoll: true,
        signal: interaction.signal,
        poll: async () => {
          const response = await fetch(`${oauthHost}/api/oauth/token`, {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              Accept: "application/json",
            },
            body: new URLSearchParams({
              client_id: CLIENT_ID,
              device_code: deviceCode,
              grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            }).toString(),
            signal: requestSignal(interaction.signal),
          });
          if (response.status >= 500) {
            return {
              status: "failed",
              message: `Kimi Code token request failed (${response.status})`,
            };
          }
          const body = await readJson(response);
          if (response.ok && typeof body?.access_token === "string") {
            try {
              return { status: "completed", value: parseTokenResponse(body, "poll") };
            } catch (error) {
              return {
                status: "failed",
                message: error instanceof Error ? error.message : String(error),
              };
            }
          }
          const err = body?.error;
          if (err === "authorization_pending") return { status: "pending" };
          if (err === "slow_down") return { status: "pending", slowDown: true };
          if (err === "expired_token") {
            return { status: "failed", message: "Kimi Code device authorization expired" };
          }
          if (err === "access_denied") {
            return { status: "failed", message: "Kimi Code login was denied" };
          }
          return {
            status: "failed",
            message: `Kimi Code device token failed (${response.status})${typeof err === "string" ? `: ${err}` : ""}`,
          };
        },
      });
    },
    async refresh(credential, signal) {
      const response = await fetch(`${oauthHost}/api/oauth/token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams({
          client_id: CLIENT_ID,
          grant_type: "refresh_token",
          refresh_token: credential.refresh,
        }).toString(),
        signal: requestSignal(signal),
      });
      const json = await readJson(response);
      if (!response.ok) {
        throw new Error(`Kimi Code token refresh failed (${response.status})`);
      }
      return parseTokenResponse(json, "refresh");
    },
    async toAuth(credential) {
      return { headers: { Authorization: `Bearer ${credential.access}` } };
    },
  };
}
