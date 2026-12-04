import { createHash, randomBytes } from "node:crypto";
import type { PluginContext } from "../../../runtime/plugins/contracts.js";
import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { LanRoomSession } from "../../../runtime/plugins/shared-types.js";

export interface OAuthCallbackPayload {
  readonly code: string;
  readonly state: string;
}

export interface PendingOAuthSession {
  readonly sessionId: string;
  readonly sourceId: string;
  readonly provider: "google" | "feishu";
  readonly state: string;
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly redirectUri: string;
  readonly authorizeUrl: string;
  readonly loopbackActive: boolean;
  waitForCallback(): Promise<OAuthCallbackPayload>;
  submitManualInput(rawInput: string): OAuthCallbackPayload;
  cancel(): Promise<void>;
}

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function parseManualOAuthInput(rawInput: string, expectedState: string): OAuthCallbackPayload {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new PluginKernelError({
      stage: "calendar.oauth.manual_callback",
      code: "ERR_CALENDAR_OAUTH_EMPTY_INPUT",
      pluginId: "calendar",
      reason: "Please paste the callback URL or authorization code",
    });
  }
  const isUrlOrQuery = /^https?:\/\//i.test(trimmed) || trimmed.includes("?") || /(?:^|&)code=/.test(trimmed);
  if (isUrlOrQuery) {
    let parsed: URL;
    try {
      parsed = /^https?:\/\//i.test(trimmed)
        ? new URL(trimmed)
        : new URL(`http://127.0.0.1/oauth/callback?${trimmed.replace(/^\?/, "")}`);
    } catch {
      throw new PluginKernelError({
        stage: "calendar.oauth.manual_callback",
        code: "ERR_CALENDAR_OAUTH_INVALID_URL",
        pluginId: "calendar",
        reason: "Invalid OAuth callback URL",
      });
    }
    const err = parsed.searchParams.get("error");
    if (err) {
      throw new PluginKernelError({
        stage: "calendar.oauth.manual_callback",
        code: err,
        pluginId: "calendar",
        reason: parsed.searchParams.get("error_description") ?? err,
      });
    }
    const code = parsed.searchParams.get("code")?.trim();
    const state = parsed.searchParams.get("state")?.trim();
    if (!code) {
      throw new PluginKernelError({
        stage: "calendar.oauth.manual_callback",
        code: "ERR_CALENDAR_OAUTH_MISSING_CODE",
        pluginId: "calendar",
        reason: "Callback URL does not contain an authorization code",
      });
    }
    if (!state || state !== expectedState) {
      throw new PluginKernelError({
        stage: "calendar.oauth.manual_callback",
        code: "ERR_CALENDAR_OAUTH_STATE_MISMATCH",
        pluginId: "calendar",
        reason: "OAuth state missing or mismatched; please restart authorization",
      });
    }
    return { code, state };
  }
  return { code: trimmed, state: expectedState };
}

function renderCallbackHtml(ok: boolean, message: string): string {
  const safeMsg = message.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
  return `<!doctype html><html><head><meta charset="utf-8"><title>Super LOOI Calendar</title><style>body{font-family:-apple-system,sans-serif;background:#111113;color:#f4f4f5;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;text-align:center}.card{max-width:420px;background:#1b1b1f;border:1px solid #2c2c33;border-radius:16px;padding:24px}h1{font-size:18px;margin:0 0 8px}p{font-size:14px;color:#9ca3af;margin:0}</style></head><body><div class="card"><h1>${ok ? "授权成功" : "授权失败"}</h1><p>${safeMsg}</p></div></body></html>`;
}

export async function startOAuthLoopbackSession(
  ctx: PluginContext<any>,
  options: {
    readonly sessionId: string;
    readonly sourceId: string;
    readonly provider: "google" | "feishu";
    readonly buildAuthorizeUrl: (params: {
      redirectUri: string;
      state: string;
      codeChallenge: string;
    }) => string;
    readonly defaultRedirectUri?: string;
    readonly timeoutMs?: number;
  },
): Promise<PendingOAuthSession> {
  const state = toBase64Url(randomBytes(24));
  const codeVerifier = toBase64Url(randomBytes(32));
  const codeChallenge = toBase64Url(createHash("sha256").update(codeVerifier).digest());

  let settled = false;
  let room: LanRoomSession | undefined;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveWait!: (payload: OAuthCallbackPayload) => void;
  let rejectWait!: (err: unknown) => void;

  const scheduleOrCloseRoom = (deferMs: number) => {
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = undefined;
    }
    if (!room) return;
    if (deferMs <= 0) {
      void room.close().catch(() => {});
      return;
    }
    const targetRoom = room;
    closeTimer = setTimeout(() => {
      closeTimer = undefined;
      void targetRoom.close().catch(() => {});
    }, deferMs);
  };

  const waitPromise = new Promise<OAuthCallbackPayload>((resolve, reject) => {
    resolveWait = resolve;
    rejectWait = reject;
  });

  const timeoutMs = options.timeoutMs ?? 300_000;
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    scheduleOrCloseRoom(0);
    rejectWait(
      new PluginKernelError({
        stage: "calendar.oauth.timeout",
        code: "ERR_CALENDAR_OAUTH_TIMEOUT",
        pluginId: "calendar",
        reason: "OAuth authorization timed out",
      }),
    );
  }, timeoutMs);

  const finishResolve = (payload: OAuthCallbackPayload, deferCloseMs = 0) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    scheduleOrCloseRoom(deferCloseMs);
    resolveWait(payload);
  };

  const finishReject = (err: unknown, deferCloseMs = 0) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    scheduleOrCloseRoom(deferCloseMs);
    rejectWait(err);
  };

  let redirectUri = options.defaultRedirectUri ?? "http://127.0.0.1:49152/oauth/callback";
  let loopbackActive = false;

  if (ctx.lan) {
    try {
      room = await ctx.lan.openRoom({
        scope: ctx.scope,
        onRequest: (req) => {
          if (req.path !== "/oauth/callback") {
            return { status: 404, contentType: "text/plain; charset=utf-8", body: "Not found" };
          }
          const q = req.query ?? {};
          if (q.error) {
            const err = new PluginKernelError({
              stage: "calendar.oauth.callback",
              code: q.error,
              pluginId: "calendar",
              reason: q.error_description || q.error,
            });
            finishReject(err, 300);
            return {
              status: 400,
              contentType: "text/html; charset=utf-8",
              body: renderCallbackHtml(false, err.message),
            };
          }
          if (!q.code || !q.state || q.state !== state) {
            return {
              status: 400,
              contentType: "text/html; charset=utf-8",
              body: renderCallbackHtml(false, "Missing or invalid authorization state."),
            };
          }
          finishResolve({ code: q.code, state }, 300);
          return {
            status: 200,
            contentType: "text/html; charset=utf-8",
            body: renderCallbackHtml(true, "已收到授权凭证，你可以返回 Super LOOI 继续使用。"),
          };
        },
      });
      redirectUri = `http://127.0.0.1:${room.port}/oauth/callback`;
      loopbackActive = true;
    } catch {
      loopbackActive = false;
    }
  }

  const authorizeUrl = options.buildAuthorizeUrl({ redirectUri, state, codeChallenge });

  return {
    sessionId: options.sessionId,
    sourceId: options.sourceId,
    provider: options.provider,
    state,
    codeVerifier,
    codeChallenge,
    redirectUri,
    authorizeUrl,
    loopbackActive,
    waitForCallback: () => waitPromise,
    submitManualInput: (rawInput: string) => {
      const parsed = parseManualOAuthInput(rawInput, state);
      finishResolve(parsed);
      return parsed;
    },
    cancel: async () => {
      scheduleOrCloseRoom(0);
      finishReject(
        new PluginKernelError({
          stage: "calendar.oauth.cancel",
          code: "ERR_CALENDAR_OAUTH_CANCELLED",
          pluginId: "calendar",
          reason: "OAuth authorization cancelled",
        }),
      );
    },
  };
}
