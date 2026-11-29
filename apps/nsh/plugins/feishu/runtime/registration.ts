import type { EffectScope, PluginFailure } from "../../../runtime/plugins/contracts.js";
import { extractPluginFailure, PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { FeishuDomain, FeishuRegistrationState } from "../contracts.js";
import { FEISHU_PLUGIN_ID } from "../manifest.js";

export const REGISTRATION_ENDPOINT = "/oauth/v1/app/registration";
export const DEFAULT_POLL_INTERVAL_SEC = 5;
export const DEFAULT_EXPIRE_IN_SEC = 600;
export const MAX_CONSECUTIVE_NETWORK_ERRORS = 5;

export {
  buildFeishuAppLinkUrl,
  resolveFeishuAppLinkDomain,
} from "../contracts.js";

export function resolveFeishuAccountsDomain(domain: FeishuDomain): string {
  return domain === "lark" ? "https://accounts.larksuite.com" : "https://accounts.feishu.cn";
}

function redactRegistrationSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join("[redacted]");
    }
  }
  return out;
}

function makeRegistrationError(
  stage: string,
  code: string | number,
  reason: string,
  cause?: unknown,
  secrets: readonly (string | undefined)[] = [],
): PluginKernelError {
  const sanitizedCause =
    cause !== undefined
      ? new Error(redactRegistrationSecrets(cause instanceof Error ? cause.message : String(cause), secrets))
      : undefined;
  return new PluginKernelError({
    stage,
    code,
    pluginId: FEISHU_PLUGIN_ID,
    reason: redactRegistrationSecrets(reason, secrets),
    cause: sanitizedCause,
  });
}

export function decorateFeishuQrUrl(
  rawUrl: string,
  options?: { source?: string; namePreset?: string },
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw makeRegistrationError(
      "feishu.registration.begin",
      "ERR_FEISHU_INVALID_QR_URL",
      "Feishu registration returned an empty verification_uri_complete",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (error) {
    throw makeRegistrationError(
      "feishu.registration.begin",
      "ERR_FEISHU_INVALID_QR_URL",
      `Invalid Feishu verification_uri_complete URL: ${trimmed}`,
      error,
    );
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw makeRegistrationError(
      "feishu.registration.begin",
      "ERR_FEISHU_INVALID_QR_URL",
      `Unsupported verification_uri_complete protocol: ${parsed.protocol}`,
    );
  }
  parsed.searchParams.set("from", "sdk");
  parsed.searchParams.set("tp", "sdk");
  parsed.searchParams.set("source", options?.source?.trim() || "super-looi");
  const namePreset = options?.namePreset?.trim();
  if (namePreset) {
    parsed.searchParams.set("name", namePreset);
  }
  return parsed.toString();
}

export interface FeishuRegistrationBeginResult {
  domain: FeishuDomain;
  deviceCode: string;
  qrCodeUrl: string;
  userCode?: string;
  intervalSec: number;
  expiresInSec: number;
}

export type FeishuRegistrationPollOutcome =
  | { kind: "pending" }
  | { kind: "slow_down" }
  | { kind: "switch_domain"; domain: FeishuDomain }
  | {
      kind: "authorized";
      domain: FeishuDomain;
      appId: string;
      appSecret: string;
      installerOpenId?: string;
    }
  | {
      kind: "failed";
      status: "expired" | "denied" | "error";
      failure: PluginFailure;
    };

async function fetchRegistrationJson(
  stage: string,
  domain: FeishuDomain,
  params: Record<string, string>,
  fetcher: typeof fetch,
  signal?: AbortSignal,
  secrets: readonly (string | undefined)[] = [],
): Promise<
  | { ok: true; status: number; httpOk: boolean; payload: Record<string, unknown> }
  | { ok: false; failure: PluginFailure }
> {
  const endpoint = `${resolveFeishuAccountsDomain(domain)}${REGISTRATION_ENDPOINT}`;
  let response: Response;
  try {
    response = await fetcher(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(params).toString(),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    const msg = error instanceof Error ? error.message : String(error);
    throw makeRegistrationError(
      stage,
      "ERR_FEISHU_NETWORK",
      `Feishu registration request failed: ${msg}`,
      error,
      secrets,
    );
  }

  let rawText = "";
  try {
    rawText = await response.text();
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    const msg = error instanceof Error ? error.message : String(error);
    throw makeRegistrationError(
      stage,
      "ERR_FEISHU_NETWORK",
      `Failed to read Feishu registration response: ${msg}`,
      error,
      secrets,
    );
  }

  const trimmed = rawText.trim();
  if (!trimmed) {
    return {
      ok: false,
      failure: {
        stage,
        code: response.status || "ERR_FEISHU_INVALID_RESPONSE",
        reason: `Empty response from Feishu registration endpoint (HTTP ${response.status})`,
      },
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      failure: {
        stage,
        code: response.ok ? "ERR_FEISHU_INVALID_JSON" : response.status || "ERR_FEISHU_INVALID_JSON",
        reason: redactRegistrationSecrets(
          response.ok
            ? `Invalid JSON response from Feishu registration endpoint (HTTP ${response.status})`
            : `HTTP ${response.status}: ${trimmed.slice(0, 240)}`,
          secrets,
        ),
      },
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      failure: {
        stage,
        code: response.status || "ERR_FEISHU_INVALID_RESPONSE",
        reason: "Unexpected non-object response from Feishu registration endpoint",
      },
    };
  }

  return {
    ok: true,
    status: response.status,
    httpOk: response.ok,
    payload: parsed as Record<string, unknown>,
  };
}

export async function beginFeishuRegistration(options: {
  domain: FeishuDomain;
  fetcher?: typeof fetch;
  namePreset?: string;
  source?: string;
  signal?: AbortSignal;
}): Promise<FeishuRegistrationBeginResult> {
  const stage = "feishu.registration.begin";
  const fetcher = options.fetcher ?? fetch;
  const result = await fetchRegistrationJson(
    stage,
    options.domain,
    {
      action: "begin",
      archetype: "PersonalAgent",
      auth_method: "client_secret",
      request_user_info: "open_id",
    },
    fetcher,
    options.signal,
  );

  if (!result.ok) {
    throw makeRegistrationError(stage, result.failure.code ?? "ERR_FEISHU_INVALID_RESPONSE", result.failure.reason);
  }

  const payload = result.payload;
  const errorCode = typeof payload.error === "string" ? payload.error.trim() : "";
  const errorDesc = typeof payload.error_description === "string" ? payload.error_description.trim() : "";
  if (errorCode) {
    throw makeRegistrationError(
      stage,
      errorCode,
      errorDesc || `Feishu registration begin failed (${errorCode})`,
    );
  }

  const deviceCode = typeof payload.device_code === "string" ? payload.device_code.trim() : "";
  if (!deviceCode) {
    const gatewayCode =
      typeof payload.code === "number" || (typeof payload.code === "string" && payload.code.trim())
        ? payload.code
        : undefined;
    const gatewayMsg = typeof payload.msg === "string" ? payload.msg.trim() : "";
    if (!result.httpOk || (gatewayCode !== undefined && gatewayCode !== 0)) {
      throw makeRegistrationError(
        stage,
        gatewayCode ?? (result.status || "ERR_FEISHU_BEGIN_FAILED"),
        gatewayMsg || `Feishu registration begin failed (HTTP ${result.status})`,
      );
    }
    throw makeRegistrationError(
      stage,
      "ERR_FEISHU_INVALID_RESPONSE",
      gatewayMsg || "Feishu registration begin response missing device_code",
    );
  }

  const rawUri =
    typeof payload.verification_uri_complete === "string" ? payload.verification_uri_complete.trim() : "";
  if (!rawUri) {
    throw makeRegistrationError(
      stage,
      "ERR_FEISHU_INVALID_RESPONSE",
      "Feishu registration begin response missing verification_uri_complete",
      undefined,
      [deviceCode],
    );
  }

  const qrCodeUrl = decorateFeishuQrUrl(rawUri, {
    source: options.source,
    namePreset: options.namePreset,
  });

  let userCode = typeof payload.user_code === "string" ? payload.user_code.trim() : "";
  if (!userCode) {
    try {
      userCode = new URL(qrCodeUrl).searchParams.get("user_code")?.trim() ?? "";
    } catch {
      userCode = "";
    }
  }

  const rawInterval = typeof payload.interval === "number" ? payload.interval : 0;
  const rawExpire =
    typeof payload.expires_in === "number"
      ? payload.expires_in
      : typeof payload.expire_in === "number"
        ? payload.expire_in
        : 0;

  return {
    domain: options.domain,
    deviceCode,
    qrCodeUrl,
    ...(userCode ? { userCode } : {}),
    intervalSec: rawInterval > 0 ? rawInterval : DEFAULT_POLL_INTERVAL_SEC,
    expiresInSec: rawExpire > 0 ? rawExpire : DEFAULT_EXPIRE_IN_SEC,
  };
}

export async function pollFeishuRegistration(options: {
  domain: FeishuDomain;
  deviceCode: string;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
}): Promise<FeishuRegistrationPollOutcome> {
  const stage = "feishu.registration.poll";
  const deviceCode = options.deviceCode.trim();
  if (!deviceCode) {
    return {
      kind: "failed",
      status: "error",
      failure: {
        stage,
        code: "ERR_FEISHU_INVALID_ARGUMENT",
        reason: "device_code is required to poll Feishu registration",
      },
    };
  }

  const fetcher = options.fetcher ?? fetch;
  const result = await fetchRegistrationJson(
    stage,
    options.domain,
    {
      action: "poll",
      device_code: deviceCode,
    },
    fetcher,
    options.signal,
    [deviceCode],
  );

  if (!result.ok) {
    return {
      kind: "failed",
      status: "error",
      failure: result.failure,
    };
  }

  const payload = result.payload;
  const userInfo =
    payload.user_info && typeof payload.user_info === "object" && !Array.isArray(payload.user_info)
      ? (payload.user_info as Record<string, unknown>)
      : undefined;

  const tenantBrand = typeof userInfo?.tenant_brand === "string" ? userInfo.tenant_brand.trim() : "";
  const clientId = typeof payload.client_id === "string" ? payload.client_id.trim() : "";
  const clientSecret = typeof payload.client_secret === "string" ? payload.client_secret.trim() : "";
  if (clientId && clientSecret) {
    const openId = typeof userInfo?.open_id === "string" ? userInfo.open_id.trim() : "";
    const effectiveDomain: FeishuDomain =
      tenantBrand === "lark" ? "lark" : tenantBrand === "feishu" ? "feishu" : options.domain;
    return {
      kind: "authorized",
      domain: effectiveDomain,
      appId: clientId,
      appSecret: clientSecret,
      ...(openId ? { installerOpenId: openId } : {}),
    };
  }

  if (tenantBrand === "lark" && options.domain !== "lark") {
    return { kind: "switch_domain", domain: "lark" };
  }
  if (tenantBrand === "feishu" && options.domain !== "feishu") {
    return { kind: "switch_domain", domain: "feishu" };
  }

  if ((clientId && !clientSecret) || (!clientId && clientSecret)) {
    return {
      kind: "failed",
      status: "error",
      failure: {
        stage,
        code: "ERR_FEISHU_INVALID_RESPONSE",
        reason: "Feishu registration returned partial app credentials",
      },
    };
  }

  const errorCode = typeof payload.error === "string" ? payload.error.trim() : "";
  const rawDesc = typeof payload.error_description === "string" ? payload.error_description.trim() : "";
  const errorDesc = redactRegistrationSecrets(rawDesc, [deviceCode, clientSecret]);

  switch (errorCode) {
    case "authorization_pending":
      return { kind: "pending" };
    case "slow_down":
      return { kind: "slow_down" };
    case "access_denied":
      return {
        kind: "failed",
        status: "denied",
        failure: {
          stage,
          code: "access_denied",
          reason: errorDesc || "Authorization was cancelled in Feishu",
        },
      };
    case "expired_token":
      return {
        kind: "failed",
        status: "expired",
        failure: {
          stage,
          code: "expired_token",
          reason: errorDesc || "Registration QR code expired",
        },
      };
    case "":
      if (!result.httpOk) {
        const fallbackMsg =
          typeof payload.msg === "string" && payload.msg.trim()
            ? redactRegistrationSecrets(payload.msg.trim(), [deviceCode])
            : `Feishu registration poll failed (HTTP ${result.status})`;
        return {
          kind: "failed",
          status: "error",
          failure: {
            stage,
            code: result.status || "ERR_FEISHU_POLL_FAILED",
            reason: fallbackMsg,
          },
        };
      }
      return { kind: "pending" };
    default:
      return {
        kind: "failed",
        status: "error",
        failure: {
          stage,
          code: errorCode,
          reason: errorDesc || `Feishu registration failed (${errorCode})`,
        },
      };
  }
}

export class FeishuRegistrationRunner {
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly pollDelayMsOverride?: (intervalSec: number) => number;

  private epoch = 0;
  private activeController?: AbortController;
  private sleepTimer?: ReturnType<typeof setTimeout>;
  private wakeSleep?: () => void;

  constructor(
    private readonly options: {
      scope: EffectScope;
      fetcher?: typeof fetch;
      now?: () => number;
      pollDelayMsOverride?: (intervalSec: number) => number;
      onStateChange: (state: FeishuRegistrationState | undefined) => void;
      onAuthorized: (
        credentials: {
          domain: FeishuDomain;
          appId: string;
          appSecret: string;
          installerOpenId?: string;
        },
        isCurrent: () => boolean,
      ) => Promise<void>;
    },
  ) {
    this.fetcher = options.fetcher ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.pollDelayMsOverride = options.pollDelayMsOverride;
    options.scope.onDispose(() => {
      this.cancel(false);
    });
  }

  notifyForegroundActive(active: boolean): void {
    if (!active) return;
    if (this.wakeSleep) {
      this.wakeSleep();
    }
  }

  cancel(emitClear = false): void {
    this.epoch += 1;
    this.clearSleep();
    if (this.activeController) {
      this.activeController.abort();
      this.activeController = undefined;
    }
    if (emitClear) {
      this.options.onStateChange(undefined);
    }
  }

  private clearSleep(): void {
    if (this.sleepTimer !== undefined) {
      clearTimeout(this.sleepTimer);
      this.sleepTimer = undefined;
    }
    const wake = this.wakeSleep;
    this.wakeSleep = undefined;
    wake?.();
  }

  private waitPollInterval(intervalSec: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted || !this.options.scope.active) {
      return Promise.resolve();
    }
    const rawDelayMs = this.pollDelayMsOverride
      ? this.pollDelayMsOverride(intervalSec)
      : intervalSec * 1000;
    const delayMs = Math.max(0, rawDelayMs);
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", finish);
        if (this.sleepTimer !== undefined) {
          clearTimeout(this.sleepTimer);
          this.sleepTimer = undefined;
        }
        if (this.wakeSleep === finish) {
          this.wakeSleep = undefined;
        }
        resolve();
      };
      this.wakeSleep = finish;
      signal.addEventListener("abort", finish, { once: true });
      this.sleepTimer = setTimeout(finish, delayMs);
    });
  }

  async start(
    domain: FeishuDomain,
    opts?: { namePreset?: string; source?: string },
  ): Promise<FeishuRegistrationState> {
    this.cancel(false);
    if (!this.options.scope.active) {
      throw makeRegistrationError(
        "feishu.registration.begin",
        "ERR_PLUGIN_SCOPE_DISPOSED",
        "Plugin scope is disposed",
      );
    }

    const epoch = this.epoch;
    const controller = new AbortController();
    this.activeController = controller;

    this.options.onStateChange({
      status: "starting",
      domain,
    });

    let beginRes: FeishuRegistrationBeginResult;
    try {
      beginRes = await beginFeishuRegistration({
        domain,
        fetcher: this.fetcher,
        namePreset: opts?.namePreset,
        source: opts?.source,
        signal: controller.signal,
      });
    } catch (error) {
      const failure = extractPluginFailure(
        error,
        "feishu.registration.begin",
        "ERR_FEISHU_REGISTRATION_BEGIN",
      );
      if (epoch === this.epoch && this.options.scope.active && !controller.signal.aborted) {
        if (this.activeController === controller) {
          this.activeController = undefined;
        }
        this.options.onStateChange({
          status: "error",
          domain,
          error: failure,
        });
      }
      throw error;
    }

    if (epoch !== this.epoch || !this.options.scope.active || controller.signal.aborted) {
      return {
        status: "idle",
        domain,
      };
    }

    const expiresAtMs = this.now() + beginRes.expiresInSec * 1000;
    const expiresAt = new Date(expiresAtMs).toISOString();
    const pendingState: FeishuRegistrationState = {
      status: "pending",
      domain: beginRes.domain,
      qrCodeUrl: beginRes.qrCodeUrl,
      ...(beginRes.userCode ? { userCode: beginRes.userCode } : {}),
      expiresAt,
      pollIntervalSec: beginRes.intervalSec,
    };
    this.options.onStateChange(pendingState);

    void this.pollLoop({
      epoch,
      controller,
      initialDomain: beginRes.domain,
      deviceCode: beginRes.deviceCode,
      qrCodeUrl: beginRes.qrCodeUrl,
      userCode: beginRes.userCode,
      expiresAt,
      expiresAtMs,
      intervalSec: beginRes.intervalSec,
    });

    return pendingState;
  }

  private async pollLoop(params: {
    epoch: number;
    controller: AbortController;
    initialDomain: FeishuDomain;
    deviceCode: string;
    qrCodeUrl: string;
    userCode?: string;
    expiresAt: string;
    expiresAtMs: number;
    intervalSec: number;
  }): Promise<void> {
    let currentDomain = params.initialDomain;
    let intervalSec = params.intervalSec;
    let switchedDomain = false;
    let skipNextSleep = false;
    let consecutiveNetworkErrors = 0;

    while (
      params.epoch === this.epoch &&
      this.options.scope.active &&
      !params.controller.signal.aborted
    ) {
      if (!skipNextSleep) {
        await this.waitPollInterval(intervalSec, params.controller.signal);
        if (
          params.epoch !== this.epoch ||
          !this.options.scope.active ||
          params.controller.signal.aborted
        ) {
          return;
        }
      }
      skipNextSleep = false;

      if (this.now() >= params.expiresAtMs) {
        if (this.activeController === params.controller) {
          this.activeController = undefined;
        }
        this.options.onStateChange({
          status: "expired",
          domain: currentDomain,
          qrCodeUrl: params.qrCodeUrl,
          ...(params.userCode ? { userCode: params.userCode } : {}),
          ...(switchedDomain ? { switchedDomain: true } : {}),
          error: {
            stage: "feishu.registration.poll",
            code: "expired_token",
            reason: "Registration QR code expired",
          },
        });
        return;
      }

      let mintedSecret: string | undefined;
      try {
        const outcome = await pollFeishuRegistration({
          domain: currentDomain,
          deviceCode: params.deviceCode,
          fetcher: this.fetcher,
          signal: params.controller.signal,
        });

        if (
          params.epoch !== this.epoch ||
          !this.options.scope.active ||
          params.controller.signal.aborted
        ) {
          return;
        }

        switch (outcome.kind) {
          case "switch_domain": {
            currentDomain = outcome.domain;
            switchedDomain = true;
            consecutiveNetworkErrors = 0;
            skipNextSleep = true;
            this.options.onStateChange({
              status: "pending",
              domain: currentDomain,
              qrCodeUrl: params.qrCodeUrl,
              ...(params.userCode ? { userCode: params.userCode } : {}),
              expiresAt: params.expiresAt,
              pollIntervalSec: intervalSec,
              switchedDomain: true,
            });
            continue;
          }
          case "pending": {
            consecutiveNetworkErrors = 0;
            continue;
          }
          case "slow_down": {
            consecutiveNetworkErrors = 0;
            intervalSec += 5;
            this.options.onStateChange({
              status: "pending",
              domain: currentDomain,
              qrCodeUrl: params.qrCodeUrl,
              ...(params.userCode ? { userCode: params.userCode } : {}),
              expiresAt: params.expiresAt,
              pollIntervalSec: intervalSec,
              ...(switchedDomain ? { switchedDomain: true } : {}),
            });
            continue;
          }
          case "authorized": {
            mintedSecret = outcome.appSecret;
            if (this.activeController === params.controller) {
              this.activeController = undefined;
            }
            await this.options.onAuthorized(
              {
                domain: outcome.domain,
                appId: outcome.appId,
                appSecret: outcome.appSecret,
                ...(outcome.installerOpenId ? { installerOpenId: outcome.installerOpenId } : {}),
              },
              () => params.epoch === this.epoch && this.options.scope.active && !params.controller.signal.aborted,
            );
            return;
          }
          case "failed": {
            if (this.activeController === params.controller) {
              this.activeController = undefined;
            }
            this.options.onStateChange({
              status: outcome.status,
              domain: currentDomain,
              qrCodeUrl: params.qrCodeUrl,
              ...(params.userCode ? { userCode: params.userCode } : {}),
              ...(switchedDomain ? { switchedDomain: true } : {}),
              error: outcome.failure,
            });
            return;
          }
        }
      } catch (error) {
        if (
          params.epoch !== this.epoch ||
          !this.options.scope.active ||
          params.controller.signal.aborted
        ) {
          return;
        }
        const rawFailure = extractPluginFailure(
          error,
          "feishu.registration.poll",
          "ERR_FEISHU_POLL_FAILED",
        );
        const failure: PluginFailure = {
          ...rawFailure,
          reason: redactRegistrationSecrets(rawFailure.reason, [params.deviceCode, mintedSecret]),
        };
        if (failure.code === "ERR_FEISHU_NETWORK") {
          consecutiveNetworkErrors += 1;
          if (
            consecutiveNetworkErrors < MAX_CONSECUTIVE_NETWORK_ERRORS &&
            this.now() < params.expiresAtMs
          ) {
            continue;
          }
        }
        if (this.activeController === params.controller) {
          this.activeController = undefined;
        }
        this.options.onStateChange({
          status: "error",
          domain: currentDomain,
          qrCodeUrl: params.qrCodeUrl,
          ...(params.userCode ? { userCode: params.userCode } : {}),
          ...(switchedDomain ? { switchedDomain: true } : {}),
          error: failure,
        });
        return;
      }
    }
    if (this.activeController === params.controller) {
      this.activeController = undefined;
    }
  }
}
