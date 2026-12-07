import type {
  LanHttpRequest,
  LanHttpResponse,
} from "../../../runtime/plugins/contracts.js";
import type { WerewolfLocale } from "../contracts.js";
import {
  DEFAULT_WEREWOLF_LOCALE,
  defaultSeatNickname,
  formatBoardLabelText,
  formatRoleSummaryText,
  isDefaultSeatNickname,
  normalizeWerewolfLocale,
} from "../i18n.js";
import {
  WerewolfRuleError,
  type CompanionSeatPrivateView,
  type WerewolfEngine,
} from "./engine.js";
import { msgEngineError } from "./i18n-engine-errors.js";
import { msgRuntimeText } from "./i18n-runtime.js";
import { renderCompanionMobileHtml } from "./lan-companion-html.js";
import { randomTokenHex } from "./presets.js";

export { renderCompanionMobileHtml };

export type CompanionSeatActionPayload =
  | { readonly action: "confirm_deal" }
  | { readonly action: "guard_pick"; readonly targetSeat: number | null }
  | {
      readonly action: "wolf_vote";
      readonly targetSeat: number | null;
      readonly confirm?: boolean;
    }
  | {
      readonly action: "witch_act";
      readonly save: boolean;
      readonly poisonTargetSeat: number | null;
    }
  | { readonly action: "seer_check"; readonly targetSeat: number }
  | { readonly action: "seer_finish" }
  | { readonly action: "sheriff_toggle_signup" }
  | { readonly action: "sheriff_drop_out" }
  | { readonly action: "cast_vote"; readonly targetSeat: number | null }
  | { readonly action: "hunter_shoot"; readonly targetSeat: number | null }
  | { readonly action: "sheriff_transfer"; readonly targetSeat: number | null }
  | { readonly action: "white_wolf_drag"; readonly targetSeat: number | null }
  | {
      readonly action: "wolf_self_explode";
      readonly whiteWolfTargetSeat?: number | null;
    };

export interface LanCompanionOptions {
  readonly engine: WerewolfEngine;
  readonly getLocale?: () => WerewolfLocale;
  readonly onClaimsChanged: () => void;
  readonly onAuthenticatedAction: (
    seat: number,
    payload: CompanionSeatActionPayload,
  ) => Promise<void> | void;
}

function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function jsonResponse(status: number, payload: unknown): LanHttpResponse {
  return {
    status,
    contentType: "application/json; charset=utf-8",
    cacheControl: "no-store",
    body: JSON.stringify(payload),
  };
}

export class LanCompanionController {
  private readonly seatTokens = new Map<number, string>();

  constructor(private readonly options: LanCompanionOptions) {}

  private resolveLocale(req?: LanHttpRequest, explicitLang?: unknown): WerewolfLocale {
    if (explicitLang === "zh-CN" || explicitLang === "en-US") {
      return explicitLang;
    }
    const queryLang = req?.query?.lang;
    if (queryLang === "zh-CN" || queryLang === "en-US") {
      return queryLang;
    }
    return normalizeWerewolfLocale(
      this.options.getLocale?.() ?? this.options.engine.getLocale() ?? DEFAULT_WEREWOLF_LOCALE,
    );
  }

  claimedSeats(): number[] {
    const maxSeat = this.options.engine.getPlayerCount();
    return Array.from(this.seatTokens.keys())
      .filter((s) => s >= 1 && s <= maxSeat)
      .sort((a, b) => a - b);
  }

  pruneOutOfRangeClaims(maxSeat: number): void {
    let changed = false;
    for (const seat of Array.from(this.seatTokens.keys())) {
      if (seat < 1 || seat > maxSeat) {
        this.seatTokens.delete(seat);
        changed = true;
      }
    }
    if (changed) {
      this.options.onClaimsChanged();
    }
  }

  clearAllClaims(): void {
    if (this.seatTokens.size === 0) return;
    this.seatTokens.clear();
    this.options.onClaimsChanged();
  }

  exportSeatTokens(): ReadonlyArray<readonly [number, string]> {
    return Array.from(this.seatTokens.entries()).sort(([a], [b]) => a - b);
  }

  restoreSeatTokens(entries: ReadonlyArray<readonly [number, string]>): void {
    this.seatTokens.clear();
    const maxSeat = this.options.engine.getPlayerCount();
    for (const [seat, token] of entries) {
      if (
        Number.isInteger(seat) &&
        seat >= 1 &&
        seat <= maxSeat &&
        typeof token === "string" &&
        token.trim().length > 0
      ) {
        this.seatTokens.set(seat, token);
      }
    }
    this.options.onClaimsChanged();
  }

  releaseSeatToken(seat: number): boolean {
    const maxSeat = this.options.engine.getPlayerCount();
    if (!Number.isInteger(seat) || seat < 1 || seat > maxSeat) {
      throw new WerewolfRuleError(
        "release_lan_seat",
        "ERR_WEREWOLF_INVALID_SEAT",
        msgEngineError(this.resolveLocale(), {
          type: "lan_invalid_seat_range",
          seat,
          max: maxSeat,
        }),
      );
    }
    const removed = this.seatTokens.delete(seat);
    if (removed) {
      this.options.onClaimsChanged();
    }
    return removed;
  }

  async handleHttpRequest(req: LanHttpRequest): Promise<LanHttpResponse> {
    const reqLocale = this.resolveLocale(req);
    try {
      if (req.method === "GET" && (req.path === "/" || req.path === "/index.html")) {
        return {
          status: 200,
          contentType: "text/html; charset=utf-8",
          cacheControl: "no-store",
          body: renderCompanionMobileHtml(reqLocale),
        };
      }

      if (req.method === "GET" && req.path === "/api/lobby") {
        const claimed = new Set(this.claimedSeats());
        const count = this.options.engine.getPlayerCount();
        const rules = this.options.engine.getRules();
        const boardLabel = formatBoardLabelText(rules.presetId, count, reqLocale);
        const roleSummary = formatRoleSummaryText(rules.roleCounts, reqLocale);
        const seats = [];
        for (let i = 1; i <= count; i += 1) {
          const pubView = this.options.engine.projectCompanionSeatView(i, reqLocale);
          const nickname = isDefaultSeatNickname(i, pubView.nickname)
            ? defaultSeatNickname(i, reqLocale)
            : pubView.nickname;
          seats.push({
            seat: i,
            nickname,
            claimed: claimed.has(i),
            alive: pubView.alive,
          });
        }
        return jsonResponse(200, {
          ok: true,
          locale: reqLocale,
          revision: this.options.engine.getRevision(),
          phase: this.options.engine.getPhase(),
          day: this.options.engine.getDay(),
          playerCount: count,
          boardLabel,
          roleSummary,
          seats,
        });
      }

      if (req.method === "POST" && req.path === "/api/claim") {
        const body = parseJsonObject(req.bodyText, "lan_claim", reqLocale);
        const locale = this.resolveLocale(req, body.lang);
        const seat = Number(body.seat);
        const count = this.options.engine.getPlayerCount();
        if (!Number.isInteger(seat) || seat < 1 || seat > count) {
          return jsonResponse(400, {
            ok: false,
            stage: "lan_claim",
            code: "ERR_LAN_INVALID_SEAT",
            reason: msgEngineError(locale, { type: "lan_claim_seat_range", max: count }),
          });
        }

        const providedToken = typeof body.token === "string" ? body.token.trim() : "";
        const existingToken = this.seatTokens.get(seat);
        if (existingToken && (!providedToken || !constantTimeEquals(existingToken, providedToken))) {
          return jsonResponse(403, {
            ok: false,
            stage: "lan_claim",
            code: "ERR_LAN_SEAT_ALREADY_CLAIMED",
            reason: msgEngineError(locale, { type: "lan_seat_claimed", seat }),
          });
        }

        const token = existingToken ?? randomTokenHex(16);
        this.seatTokens.set(seat, token);

        if (typeof body.nickname === "string" && body.nickname.trim().length > 0) {
          this.options.engine.setSeatNickname(seat, body.nickname);
        }
        this.options.onClaimsChanged();

        const view: CompanionSeatPrivateView =
          this.options.engine.projectCompanionSeatView(seat, locale);
        return jsonResponse(200, {
          ok: true,
          seat,
          seatToken: token,
          view,
        });
      }

      if (req.method === "GET" && req.path === "/api/state") {
        const seat = Number(req.query.seat);
        const token = typeof req.query.token === "string" ? req.query.token : "";
        const authCheck = this.verifySeatToken(seat, token, "lan_state", reqLocale);
        if (authCheck) return authCheck;

        return jsonResponse(200, {
          ok: true,
          view: this.options.engine.projectCompanionSeatView(seat, reqLocale),
        });
      }

      if (req.method === "POST" && req.path === "/api/action") {
        const body = parseJsonObject(req.bodyText, "lan_action", reqLocale);
        const locale = this.resolveLocale(req, body.lang);
        const seat = Number(body.seat);
        const token = typeof body.token === "string" ? body.token : "";
        const authCheck = this.verifySeatToken(seat, token, "lan_action", locale);
        if (authCheck) return authCheck;

        const payload = parseActionPayload(body, locale);
        await this.options.onAuthenticatedAction(seat, payload);

        return jsonResponse(200, {
          ok: true,
          view: this.options.engine.projectCompanionSeatView(seat, locale),
        });
      }

      return jsonResponse(404, {
        ok: false,
        stage: "lan_router",
        code: "ERR_LAN_NOT_FOUND",
        reason: msgEngineError(reqLocale, {
          type: "lan_unknown_path",
          method: req.method,
          path: req.path,
        }),
      });
    } catch (error) {
      if (error instanceof WerewolfRuleError) {
        return jsonResponse(400, {
          ok: false,
          stage: error.stage,
          code: error.code,
          reason: error.reason,
        });
      }
      const stage =
        error && typeof error === "object" && "stage" in error
          ? String((error as { stage?: unknown }).stage)
          : "lan_companion";
      const code =
        error && typeof error === "object" && "code" in error
          ? String((error as { code?: unknown }).code)
          : "ERR_LAN_INTERNAL";
      const reason = error instanceof Error ? error.message : String(error);
      return jsonResponse(400, {
        ok: false,
        stage,
        code,
        reason,
      });
    }
  }

  private verifySeatToken(
    seat: number,
    token: string,
    stage: string,
    locale: WerewolfLocale,
  ): LanHttpResponse | null {
    const count = this.options.engine.getPlayerCount();
    if (!Number.isInteger(seat) || seat < 1 || seat > count) {
      return jsonResponse(400, {
        ok: false,
        stage,
        code: "ERR_LAN_INVALID_SEAT",
        reason: msgEngineError(locale, { type: "lan_invalid_seat", seat }),
      });
    }
    const expected = this.seatTokens.get(seat);
    if (!expected || !token || !constantTimeEquals(expected, token)) {
      return jsonResponse(401, {
        ok: false,
        stage,
        code: "ERR_LAN_UNAUTHORIZED_TOKEN",
        reason: msgRuntimeText(locale, "lan_token_invalid"),
      });
    }
    return null;
  }
}

function parseJsonObject(
  rawText: string,
  stage: string,
  locale: WerewolfLocale,
): Record<string, unknown> {
  if (!rawText || rawText.trim().length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (cause) {
    throw Object.assign(new Error(msgRuntimeText(locale, "lan_invalid_json")), {
      stage,
      code: "ERR_LAN_INVALID_JSON",
      cause,
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw Object.assign(new Error(msgRuntimeText(locale, "lan_json_not_object")), {
      stage,
      code: "ERR_LAN_JSON_NOT_OBJECT",
    });
  }
  return parsed as Record<string, unknown>;
}

function toNullableSeat(raw: unknown, locale: WerewolfLocale): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const num = Number(raw);
  if (!Number.isInteger(num)) {
    throw new WerewolfRuleError(
      "lan_action_parse",
      "ERR_LAN_INVALID_TARGET_SEAT",
      msgEngineError(locale, { type: "lan_invalid_target", raw }),
    );
  }
  return num;
}

function parseActionPayload(
  body: Record<string, unknown>,
  locale: WerewolfLocale,
): CompanionSeatActionPayload {
  const action = typeof body.action === "string" ? body.action : "";
  switch (action) {
    case "confirm_deal":
      return { action: "confirm_deal" };
    case "guard_pick":
      return { action: "guard_pick", targetSeat: toNullableSeat(body.targetSeat, locale) };
    case "wolf_vote":
      return {
        action: "wolf_vote",
        targetSeat: toNullableSeat(body.targetSeat, locale),
        confirm: body.confirm !== false,
      };
    case "witch_act":
      return {
        action: "witch_act",
        save: Boolean(body.save),
        poisonTargetSeat: toNullableSeat(body.poisonTargetSeat, locale),
      };
    case "seer_check": {
      const targetSeat = toNullableSeat(body.targetSeat, locale);
      if (targetSeat === null) {
        throw new WerewolfRuleError(
          "lan_action_parse",
          "ERR_LAN_SEER_REQUIRES_TARGET",
          msgRuntimeText(locale, "lan_seer_requires_target"),
        );
      }
      return { action: "seer_check", targetSeat };
    }
    case "seer_finish":
      return { action: "seer_finish" };
    case "sheriff_toggle_signup":
      return { action: "sheriff_toggle_signup" };
    case "sheriff_drop_out":
      return { action: "sheriff_drop_out" };
    case "cast_vote":
      return { action: "cast_vote", targetSeat: toNullableSeat(body.targetSeat, locale) };
    case "hunter_shoot":
      return { action: "hunter_shoot", targetSeat: toNullableSeat(body.targetSeat, locale) };
    case "sheriff_transfer":
      return { action: "sheriff_transfer", targetSeat: toNullableSeat(body.targetSeat, locale) };
    case "white_wolf_drag":
      return { action: "white_wolf_drag", targetSeat: toNullableSeat(body.targetSeat, locale) };
    case "wolf_self_explode":
      return {
        action: "wolf_self_explode",
        whiteWolfTargetSeat:
          body.whiteWolfTargetSeat === undefined
            ? undefined
            : toNullableSeat(body.whiteWolfTargetSeat, locale),
      };
    default:
      throw new WerewolfRuleError(
        "lan_action_parse",
        "ERR_LAN_UNKNOWN_ACTION",
        msgEngineError(locale, { type: "lan_unknown_action", action }),
      );
  }
}
