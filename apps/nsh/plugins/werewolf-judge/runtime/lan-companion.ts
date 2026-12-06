import type {
  LanHttpRequest,
  LanHttpResponse,
} from "../../../runtime/plugins/contracts.js";
import {
  WEREWOLF_PRESET_LABELS,
  WEREWOLF_ROLES,
  WEREWOLF_ROLE_LABELS,
} from "../contracts.js";
import { WerewolfRuleError, type CompanionSeatPrivateView, type WerewolfEngine } from "./engine.js";
import { randomTokenHex } from "./presets.js";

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
        `座位号 ${String(seat)} 超出有效范围 1..${maxSeat}`,
      );
    }
    const removed = this.seatTokens.delete(seat);
    if (removed) {
      this.options.onClaimsChanged();
    }
    return removed;
  }

  async handleHttpRequest(req: LanHttpRequest): Promise<LanHttpResponse> {
    try {
      if (req.method === "GET" && (req.path === "/" || req.path === "/index.html")) {
        return {
          status: 200,
          contentType: "text/html; charset=utf-8",
          cacheControl: "no-store",
          body: renderCompanionMobileHtml(),
        };
      }

      if (req.method === "GET" && req.path === "/api/lobby") {
        const claimed = new Set(this.claimedSeats());
        const count = this.options.engine.getPlayerCount();
        const rules = this.options.engine.getRules();
        const boardLabel =
          rules.presetId === "custom"
            ? `${count}人自定义局`
            : WEREWOLF_PRESET_LABELS[rules.presetId]["zh-CN"];
        const roleSummary = WEREWOLF_ROLES
          .filter((role) => (rules.roleCounts[role] ?? 0) > 0)
          .map((role) => `${WEREWOLF_ROLE_LABELS[role]["zh-CN"]}×${rules.roleCounts[role]}`)
          .join(" · ");
        const seats = [];
        for (let i = 1; i <= count; i += 1) {
          const pubView = this.options.engine.projectCompanionSeatView(i);
          seats.push({
            seat: i,
            nickname: pubView.nickname,
            claimed: claimed.has(i),
            alive: pubView.alive,
          });
        }
        return jsonResponse(200, {
          ok: true,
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
        const body = parseJsonObject(req.bodyText, "lan_claim");
        const seat = Number(body.seat);
        const count = this.options.engine.getPlayerCount();
        if (!Number.isInteger(seat) || seat < 1 || seat > count) {
          return jsonResponse(400, {
            ok: false,
            stage: "lan_claim",
            code: "ERR_LAN_INVALID_SEAT",
            reason: `座位号必须在 1..${count} 之间`,
          });
        }

        const providedToken = typeof body.token === "string" ? body.token.trim() : "";
        const existingToken = this.seatTokens.get(seat);
        if (existingToken && (!providedToken || !constantTimeEquals(existingToken, providedToken))) {
          return jsonResponse(403, {
            ok: false,
            stage: "lan_claim",
            code: "ERR_LAN_SEAT_ALREADY_CLAIMED",
            reason: `${seat} 号座位已被其他设备认领`,
          });
        }

        const token = existingToken ?? randomTokenHex(16);
        this.seatTokens.set(seat, token);

        if (typeof body.nickname === "string" && body.nickname.trim().length > 0) {
          this.options.engine.setSeatNickname(seat, body.nickname);
        }
        this.options.onClaimsChanged();

        const view: CompanionSeatPrivateView =
          this.options.engine.projectCompanionSeatView(seat);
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
        const authCheck = this.verifySeatToken(seat, token, "lan_state");
        if (authCheck) return authCheck;

        return jsonResponse(200, {
          ok: true,
          view: this.options.engine.projectCompanionSeatView(seat),
        });
      }

      if (req.method === "POST" && req.path === "/api/action") {
        const body = parseJsonObject(req.bodyText, "lan_action");
        const seat = Number(body.seat);
        const token = typeof body.token === "string" ? body.token : "";
        const authCheck = this.verifySeatToken(seat, token, "lan_action");
        if (authCheck) return authCheck;

        const payload = parseActionPayload(body);
        await this.options.onAuthenticatedAction(seat, payload);

        return jsonResponse(200, {
          ok: true,
          view: this.options.engine.projectCompanionSeatView(seat),
        });
      }

      return jsonResponse(404, {
        ok: false,
        stage: "lan_router",
        code: "ERR_LAN_NOT_FOUND",
        reason: `未知副屏接口路径: ${req.method} ${req.path}`,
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
  ): LanHttpResponse | null {
    const count = this.options.engine.getPlayerCount();
    if (!Number.isInteger(seat) || seat < 1 || seat > count) {
      return jsonResponse(400, {
        ok: false,
        stage,
        code: "ERR_LAN_INVALID_SEAT",
        reason: `无效的座位号 ${String(seat)}`,
      });
    }
    const expected = this.seatTokens.get(seat);
    if (!expected || !token || !constantTimeEquals(expected, token)) {
      return jsonResponse(401, {
        ok: false,
        stage,
        code: "ERR_LAN_UNAUTHORIZED_TOKEN",
        reason: "座位专属防窥令牌校验失败，请重新认领座位",
      });
    }
    return null;
  }
}

function parseJsonObject(
  rawText: string,
  stage: string,
): Record<string, unknown> {
  if (!rawText || rawText.trim().length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (cause) {
    throw Object.assign(new Error("请求 JSON 格式非法"), {
      stage,
      code: "ERR_LAN_INVALID_JSON",
      cause,
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw Object.assign(new Error("请求体必须为 JSON 对象"), {
      stage,
      code: "ERR_LAN_JSON_NOT_OBJECT",
    });
  }
  return parsed as Record<string, unknown>;
}

function toNullableSeat(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const num = Number(raw);
  if (!Number.isInteger(num)) {
    throw new WerewolfRuleError(
      "lan_action_parse",
      "ERR_LAN_INVALID_TARGET_SEAT",
      `目标座位参数非法: ${String(raw)}`,
    );
  }
  return num;
}

function parseActionPayload(body: Record<string, unknown>): CompanionSeatActionPayload {
  const action = typeof body.action === "string" ? body.action : "";
  switch (action) {
    case "confirm_deal":
      return { action: "confirm_deal" };
    case "guard_pick":
      return { action: "guard_pick", targetSeat: toNullableSeat(body.targetSeat) };
    case "wolf_vote":
      return {
        action: "wolf_vote",
        targetSeat: toNullableSeat(body.targetSeat),
        confirm: body.confirm !== false,
      };
    case "witch_act":
      return {
        action: "witch_act",
        save: Boolean(body.save),
        poisonTargetSeat: toNullableSeat(body.poisonTargetSeat),
      };
    case "seer_check": {
      const targetSeat = toNullableSeat(body.targetSeat);
      if (targetSeat === null) {
        throw new WerewolfRuleError(
          "lan_action_parse",
          "ERR_LAN_SEER_REQUIRES_TARGET",
          "预言家查验必须指定目标座位",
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
      return { action: "cast_vote", targetSeat: toNullableSeat(body.targetSeat) };
    case "hunter_shoot":
      return { action: "hunter_shoot", targetSeat: toNullableSeat(body.targetSeat) };
    case "sheriff_transfer":
      return { action: "sheriff_transfer", targetSeat: toNullableSeat(body.targetSeat) };
    case "white_wolf_drag":
      return { action: "white_wolf_drag", targetSeat: toNullableSeat(body.targetSeat) };
    case "wolf_self_explode":
      return {
        action: "wolf_self_explode",
        whiteWolfTargetSeat:
          body.whiteWolfTargetSeat === undefined
            ? undefined
            : toNullableSeat(body.whiteWolfTargetSeat),
      };
    default:
      throw new WerewolfRuleError(
        "lan_action_parse",
        "ERR_LAN_UNKNOWN_ACTION",
        `不支持的副屏动作类型: ${action}`,
      );
  }
}

export function renderCompanionMobileHtml(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover" />
<title>LOOI 狼人杀防窥副屏</title>
<style>
  :root {
    --bg: #08090d;
    --panel: #13151d;
    --tile: #1b1e29;
    --border: rgba(255, 248, 236, 0.11);
    --fg: #f3ede2;
    --muted: #938e86;
    --amber: #e8b05b;
    --amber-bg: rgba(232, 176, 91, 0.14);
    --amber-border: rgba(232, 176, 91, 0.44);
    --rose: #ee95a6;
    --rose-bg: rgba(219, 110, 132, 0.16);
    --rose-border: rgba(219, 110, 132, 0.44);
    --sage: #bbe6ca;
    --sage-bg: rgba(94, 196, 135, 0.14);
    --sage-border: rgba(94, 196, 135, 0.42);
    --mist: #8ac7ec;
    --mist-bg: rgba(138, 199, 236, 0.14);
    --mist-border: rgba(138, 199, 236, 0.4);
    --cta-bg: #f1e6d2;
    --cta-fg: #11100f;
  }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; -webkit-touch-callout: none; user-select: none; }
  html, body { margin: 0; padding: 0; background: var(--bg); color: var(--fg); min-height: 100vh; }
  body {
    padding: max(14px, env(safe-area-inset-top)) 14px max(24px, env(safe-area-inset-bottom));
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", sans-serif;
    background-image: radial-gradient(circle at 50% 0%, rgba(232, 176, 91, 0.08), transparent 46%);
  }
  body.night {
    background-image: radial-gradient(circle at 50% 0%, rgba(138, 199, 236, 0.11), transparent 52%);
  }
  body.wolf-night {
    background-image: radial-gradient(circle at 50% 0%, rgba(219, 110, 132, 0.15), transparent 52%);
  }
  .wrap { max-width: 440px; margin: 0 auto; display: flex; flex-direction: column; gap: 12px; }
  .card {
    background: var(--panel); border: 1px solid var(--border);
    border-radius: 18px; padding: 15px; transition: border-color 180ms ease;
  }
  .card.tone-amber { border-color: var(--amber-border); }
  .card.tone-rose { border-color: var(--rose-border); }
  .card.tone-sage { border-color: var(--sage-border); }
  .card.tone-mist { border-color: var(--mist-border); }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .row-start { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .dot { width: 8px; height: 8px; border-radius: 999px; flex-shrink: 0; background: var(--sage); }
  .dot.warn { background: var(--amber); }
  .dot.err { background: var(--rose); }
  .badge {
    font-size: 12px; padding: 4px 10px; border-radius: 999px; flex-shrink: 0;
    background: var(--amber-bg); color: var(--amber); border: 1px solid var(--amber-border); font-weight: 600;
  }
  .badge.mist { background: var(--mist-bg); color: var(--mist); border-color: var(--mist-border); }
  .badge.rose { background: var(--rose-bg); color: var(--rose); border-color: var(--rose-border); }
  .badge.sage { background: var(--sage-bg); color: var(--sage); border-color: var(--sage-border); }
  .badge.muted { background: var(--tile); color: var(--muted); border-color: var(--border); }
  .cue-bar {
    margin-top: 10px; padding: 9px 12px; border-radius: 12px;
    background: rgba(255, 248, 236, 0.04); border: 1px solid var(--border);
    font-size: 13px; color: var(--fg); line-height: 1.45;
  }
  .cue-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 4px; font-size: 11px; color: var(--muted); }
  .status-pill {
    margin-top: 8px; padding: 8px 12px; border-radius: 10px;
    background: var(--sage-bg); border: 1px solid var(--sage-border);
    color: var(--sage); font-size: 13px; font-weight: 600;
  }
  .warn-pill {
    margin-top: 8px; padding: 8px 12px; border-radius: 10px;
    background: var(--amber-bg); border: 1px solid var(--amber-border);
    color: var(--amber); font-size: 12px; font-weight: 600;
  }
  .pack-list { display: flex; flex-direction: column; gap: 6px; margin-top: 10px; }
  .pack-item {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 9px 11px; border-radius: 12px; background: var(--tile); border: 1px solid var(--border);
    font-size: 13px;
  }
  .pack-item.syncable { cursor: pointer; }
  .pack-item.syncable:active { transform: scale(0.98); }
  h1 { font-size: 17px; margin: 0; font-weight: 700; }
  h2 { font-size: 14px; margin: 0; font-weight: 700; color: var(--fg); }
  p { margin: 6px 0 0; color: var(--muted); font-size: 13px; line-height: 1.5; }
  .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-top: 12px; }
  .grid.cols-4 { grid-template-columns: repeat(4, 1fr); }
  button {
    min-height: 46px; border-radius: 12px; border: 1px solid var(--border);
    background: var(--tile); color: var(--fg); font-size: 14px; font-weight: 600;
    padding: 9px 10px; cursor: pointer; transition: transform 120ms ease, opacity 120ms ease, border-color 140ms ease;
    font-variant-numeric: tabular-nums;
  }
  button:active:not(:disabled) { transform: scale(0.97); }
  button.primary { background: var(--cta-bg); color: var(--cta-fg); border-color: transparent; width: 100%; border-radius: 999px; font-weight: 700; }
  button.danger { background: var(--rose-bg); color: var(--rose); border-color: var(--rose-border); }
  button.sage { background: var(--sage-bg); color: var(--sage); border-color: var(--sage-border); }
  button.selected { border-color: var(--amber); background: var(--amber-bg); color: var(--amber); }
  button.selected-rose { border-color: var(--rose); background: var(--rose-bg); color: var(--rose); }
  button:disabled { opacity: 0.4; cursor: not-allowed; }
  input {
    width: 100%; min-height: 46px; border-radius: 12px; border: 1px solid var(--border);
    background: #0e1017; color: var(--fg); padding: 0 12px; font-size: 15px; margin-top: 10px;
    user-select: text; -webkit-user-select: text; outline: none;
  }
  input:focus { border-color: var(--amber-border); }
  .shield {
    text-align: center; padding: 20px 14px; border-radius: 15px; margin-top: 11px;
    background: #0d0f16; border: 1.5px dashed rgba(255, 248, 236, 0.22);
    touch-action: none; cursor: pointer; transition: border-color 140ms ease, background 140ms ease, transform 120ms ease;
  }
  .shield.open { border-style: solid; transform: scale(0.99); }
  .shield.open.faction-wolf { background: var(--rose-bg); border-color: var(--rose-border); }
  .shield.open.faction-god { background: var(--amber-bg); border-color: var(--amber-border); }
  .shield.open.faction-good { background: var(--sage-bg); border-color: var(--sage-border); }
  .role-title { font-size: 24px; font-weight: 800; color: var(--amber); margin-bottom: 4px; }
  .faction-wolf .role-title { color: var(--rose); }
  .faction-good .role-title { color: var(--sage); }
  .progress-track { width: 100%; height: 7px; border-radius: 999px; background: var(--tile); overflow: hidden; margin-top: 8px; }
  .progress-fill { height: 100%; background: var(--sage); border-radius: 999px; transition: width 220ms ease; }
  .chip-row { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .seat-chip {
    display: inline-flex; align-items: center; gap: 4px; padding: 5px 9px; border-radius: 999px;
    background: var(--tile); border: 1px solid var(--border); font-size: 12px; font-variant-numeric: tabular-nums;
  }
  .seat-chip.out { opacity: 0.45; text-decoration: line-through; }
  .seat-chip.speaking { border-color: var(--amber-border); background: var(--amber-bg); color: var(--amber); font-weight: 700; }
  .note-item {
    display: flex; align-items: center; justify-content: space-between; padding: 7px 10px;
    border-radius: 10px; background: var(--tile); border: 1px solid var(--border); font-size: 13px;
  }
  .event-log { display: flex; flex-direction: column; gap: 6px; margin-top: 8px; max-height: 160px; overflow-y: auto; }
  .event-item { font-size: 12px; color: var(--muted); line-height: 1.45; padding-left: 8px; border-left: 2px solid var(--border); }
  .toast { font-size: 13px; color: var(--rose); margin-top: 8px; min-height: 18px; }
  .roster-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; margin-top: 10px; }
  .roster-item {
    padding: 8px 10px; border-radius: 12px; background: var(--tile); border: 1px solid var(--border);
    display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 12px;
  }
  .hidden { display: none !important; }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { transition: none !important; animation: none !important; }
  }
</style>
</head>
<body>
<div class="wrap" id="app">
  <div class="card"><p>正在连接 LOOI 法官局域网房间…</p></div>
</div>
<script>
(() => {
  const STORE_KEY = "looi_werewolf_seat_v1";
  let session = null;
  try { session = JSON.parse(localStorage.getItem(STORE_KEY) || "null"); } catch {}
  let lobby = null;
  let view = null;
  let rev = 0;
  let shellMode = "loading";
  let peekingRole = false;
  let sawDealRole = false;
  let draftTarget = null;
  let confirmExplodeArmed = false;
  let actionPending = false;
  let connState = "online";
  let errorMsg = "";
  let lastActionKey = "";
  let lastIntelKey = "";
  let lastExplodeKey = "";
  let lastShieldKey = "";
  let lastPhaseKey = "";
  let refreshSeq = 0;
  let intelOpen = false;

  const ROLE_ZH = {
    werewolf: "狼人",
    white_wolf_king: "白狼王",
    seer: "预言家",
    witch: "女巫",
    hunter: "猎人",
    guard: "守卫",
    idiot: "白痴",
    villager: "平民"
  };

  function esc(val) {
    return String(val == null ? "" : val)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function roleFactionClass(role) {
    if (role === "werewolf" || role === "white_wolf_king") return "faction-wolf";
    if (role && role !== "villager") return "faction-god";
    return "faction-good";
  }

  function isNightPhase(phase) {
    return phase === "night_intro" || phase === "night_guard" || phase === "night_wolf" || phase === "night_witch" || phase === "night_seer" || phase === "dawn_settle";
  }

  function formatMmSs(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    return String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0");
  }

  async function fetchWithTimeout(path, opts, timeoutMs) {
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const merged = Object.assign({}, opts || {}, ctrl ? { signal: ctrl.signal } : {});
      return await fetch(path, merged);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function api(path, opts) {
    const res = await fetchWithTimeout(path, opts, 10000);
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok || !data || !data.ok) {
      const err = new Error((data && data.reason) || ("HTTP " + res.status));
      err.status = res.status;
      err.code = data && data.code;
      throw err;
    }
    return data;
  }

  function ensureShell(nextMode) {
    if (shellMode === nextMode) return;
    shellMode = nextMode;
    lastActionKey = "";
    lastIntelKey = "";
    lastExplodeKey = "";
    lastShieldKey = "";
    const root = document.getElementById("app");
    if (nextMode === "lobby") {
      root.innerHTML =
        '<div class="card tone-amber">' +
          '<div class="row"><h1>LOOI 狼人杀副屏</h1><span class="badge" id="lobby-board">选座入场</span></div>' +
          '<p id="lobby-summary">输入你的称呼并点选座位号，绑定专属防窥令牌：</p>' +
          '<input id="nick-input" placeholder="输入昵称（可选，最多 12 字）" maxlength="12" autocomplete="off" />' +
          '<div class="grid" id="lobby-seats"></div>' +
          '<p class="toast" id="lobby-error"></p>' +
        '</div>';
      return;
    }
    if (nextMode === "seat") {
      root.innerHTML =
        '<div class="card" id="seat-card">' +
          '<div class="row">' +
            '<div class="row-start"><span class="dot" id="conn-dot"></span><h1 id="seat-title"></h1></div>' +
            '<span class="badge" id="phase-badge"></span>' +
          '</div>' +
          '<div class="cue-bar hidden" id="judge-cue">' +
            '<div class="cue-meta"><span id="cue-left"></span><span id="cue-right"></span></div>' +
            '<div id="cue-text"></div>' +
          '</div>' +
          '<div class="shield" id="role-shield"></div>' +
        '</div>' +
        '<div class="card" id="action-card">' +
          '<div class="row"><h2 id="action-heading">当前行动</h2><span class="badge muted hidden" id="action-subbadge"></span></div>' +
          '<div id="action-zone"></div>' +
          '<p class="toast" id="seat-error"></p>' +
        '</div>' +
        '<div id="explode-zone"></div>' +
        '<div class="card" id="intel-card"></div>';

      const shield = document.getElementById("role-shield");
      if (shield) {
        shield.addEventListener("contextmenu", (e) => e.preventDefault());
        shield.addEventListener("pointerdown", (e) => {
          if (!view || !view.myRoleLabel) return;
          e.preventDefault();
          peekingRole = true;
          if (view.actionPrompt && view.actionPrompt.kind === "confirm_deal" && !sawDealRole) {
            sawDealRole = true;
            lastActionKey = "";
            renderActionZone();
          }
          renderRoleShield();
        });
        const hideShield = () => {
          if (!peekingRole) return;
          peekingRole = false;
          renderRoleShield();
        };
        shield.addEventListener("pointerup", hideShield);
        shield.addEventListener("pointercancel", hideShield);
        shield.addEventListener("pointerleave", hideShield);
      }
    }
  }

  function renderRoleShield() {
    const shield = document.getElementById("role-shield");
    if (!shield || !view) return;
    const seerNotes = peekingRole && Array.isArray(view.mySeerHistory) ? view.mySeerHistory : [];
    const shieldKey = JSON.stringify({
      peekingRole,
      role: view.myRole,
      label: view.myRoleLabel,
      hint: view.myRoleHint,
      notes: seerNotes
    });
    if (shieldKey === lastShieldKey) return;
    lastShieldKey = shieldKey;

    if (peekingRole && view.myRoleLabel) {
      shield.className = "shield open " + roleFactionClass(view.myRole);
      const notesHtml = seerNotes.length > 0
        ? '<div class="pack-list" style="margin-top:10px;text-align:left">' +
            seerNotes.map(n =>
              '<div class="note-item">' +
                '<span>第' + Number(n.day) + '夜 · ' + Number(n.targetSeat) + '号</span>' +
                '<span class="badge ' + (n.isWolf ? 'rose' : 'sage') + '">' + (n.isWolf ? '查杀 · 狼人' : '金水 · 好人') + '</span>' +
              '</div>'
            ).join('') +
          '</div>'
        : '';
      shield.innerHTML =
        '<div class="role-title">' + esc(view.myRoleLabel) + '</div>' +
        '<p style="color:var(--fg)">' + esc(view.myRoleHint || "") + '</p>' +
        notesHtml;
    } else {
      shield.className = "shield";
      const hasNotes = Array.isArray(view.mySeerHistory) && view.mySeerHistory.length > 0;
      const readyText = view.myRoleLabel
        ? '<strong>按住此处防窥查看我的底牌' + (hasNotes ? '与查验笔记' : '') + '</strong><p>松手或切屏立即遮蔽，防止邻座余光窥牌</p>'
        : '<strong>等待法官洗牌发牌</strong><p>发牌开始后可按住此处查看你的专属底牌</p>';
      shield.innerHTML = readyText;
    }
  }

  function renderHeaderAndCue() {
    if (!view) return;
    const isNight = isNightPhase(view.phase);
    document.body.className = view.phase === "night_wolf" ? "night wolf-night" : (isNight ? "night" : "");

    const dot = document.getElementById("conn-dot");
    if (dot) dot.className = connState === "online" ? "dot" : (connState === "reconnecting" ? "dot warn" : "dot err");

    const title = document.getElementById("seat-title");
    if (title) {
      title.textContent = "#" + Number(view.seat) + " " + (view.nickname || "") +
        (view.isSheriff ? " ★警长" : "") + (!view.alive ? " · 已出局" : "");
    }

    const badge = document.getElementById("phase-badge");
    if (badge) {
      badge.className = isNight ? "badge mist" : (view.phase === "game_over" ? "badge sage" : "badge");
      badge.textContent = (view.day > 0 ? ("第" + Number(view.day) + (isNight ? "夜" : "天") + " · ") : "") + (view.phaseLabel || "");
    }

    const cue = document.getElementById("judge-cue");
    const cueLeft = document.getElementById("cue-left");
    const cueRight = document.getElementById("cue-right");
    const cueText = document.getElementById("cue-text");
    if (cue && cueLeft && cueRight && cueText) {
      const speech = (view.lastJudgeSpeech || "").trim();
      const hasSpeaker = view.speakingSeat != null;
      if (speech || hasSpeaker) {
        cue.classList.remove("hidden");
        cueLeft.textContent = hasSpeaker
          ? ("当前发言：" + Number(view.speakingSeat) + "号")
          : (connState === "online" ? "LOOI 法官播报" : "正在重连主持人…");
        cueRight.textContent = hasSpeaker ? ("剩余 " + formatMmSs(view.speakingRemainingSec)) : "";
        cueText.textContent = speech || (hasSpeaker ? ("请 " + Number(view.speakingSeat) + " 号玩家发言") : "");
      } else {
        cue.classList.add("hidden");
      }
    }

    const errEl = document.getElementById("seat-error");
    if (errEl) errEl.textContent = errorMsg || "";
  }

  function renderWolfPackHtml(teammates) {
    if (!Array.isArray(teammates) || teammates.length === 0) return "";
    return '<div class="pack-list">' +
      teammates.map(w => {
        const roleTag = w.role === "white_wolf_king" ? "白狼王" : "狼人";
        let targetText = "待选择";
        let syncAttr = "";
        if (!w.alive) targetText = "已出局";
        else if (w.selectedTarget === null) { targetText = "意向：空刀"; }
        else if (typeof w.selectedTarget === "number") {
          targetText = "意向：" + Number(w.selectedTarget) + "号（点此跟刀）";
          syncAttr = ' data-sync-wolf="' + Number(w.selectedTarget) + '"';
        }
        return '<div class="pack-item' + (syncAttr ? ' syncable' : '') + '"' + syncAttr + '>' +
          '<span>#' + Number(w.seat) + ' · ' + esc(roleTag) + '</span>' +
          '<span class="badge ' + (typeof w.selectedTarget === "number" ? "rose" : "muted") + '">' + esc(targetText) + '</span>' +
        '</div>';
      }).join('') +
    '</div>';
  }

  function renderSubmittedBanner(p) {
    if (!p || !p.alreadySubmitted) return "";
    const picked = p.selectedTargetSeat == null ? "弃权 / 空过" : (Number(p.selectedTargetSeat) + "号");
    const hint = p.kind === "wolf_consensus" ? "（狼队一致前可改选）" : "（结算前可改选）";
    return '<div class="status-pill">已提交选择：' + esc(picked) + hint + '</div>';
  }

  function buildActionFingerprint() {
    if (!view) return "";
    return JSON.stringify({
      phase: view.phase,
      sub: view.sheriffSubphase,
      day: view.day,
      alive: view.alive,
      p: view.actionPrompt,
      votedCount: view.votedCount,
      eligibleVoterCount: view.eligibleVoterCount,
      winner: view.winner,
      winReason: view.winReason,
      mvp: view.aiMvpReviewText,
      seats: view.phase === "game_over" ? view.seats : null,
      sawDealRole,
      draftTarget,
      actionPending
    });
  }

  function renderActionZone() {
    const zone = document.getElementById("action-zone");
    const heading = document.getElementById("action-heading");
    const subbadge = document.getElementById("action-subbadge");
    const card = document.getElementById("action-card");
    if (!zone || !view) return;

    const nextKey = buildActionFingerprint();
    if (nextKey === lastActionKey) return;
    lastActionKey = nextKey;

    const p = view.actionPrompt;
    if (card) {
      let tone = "";
      if (view.phase === "night_wolf") tone = " tone-rose";
      else if (view.phase === "night_guard") tone = " tone-mist";
      else if (view.phase === "night_seer" || view.phase === "night_witch") tone = " tone-amber";
      else if (view.phase === "game_over") tone = view.winner === "good" ? " tone-sage" : " tone-rose";
      card.className = "card" + tone;
    }

    let titleText = "当前行动";
    let subText = "";
    let actionHtml = '<p>当前无需操作，请听从桌面 LOOI 法官主持。</p>';

    if (view.phase === "game_over") {
      titleText = "终局复盘";
      subText = view.winner === "good" ? "好人胜利" : "狼人胜利";
      const rosterHtml = '<div class="roster-grid">' +
        (view.seats || []).map(s => {
          const roleName = s.revealedRole ? (ROLE_ZH[s.revealedRole] || s.revealedRole) : "未知";
          const isWolf = s.revealedRole === "werewolf" || s.revealedRole === "white_wolf_king";
          return '<div class="roster-item">' +
            '<span>#' + Number(s.seat) + ' ' + esc(s.nickname) + (s.isSheriff ? '★' : '') + '</span>' +
            '<span class="badge ' + (isWolf ? 'rose' : 'sage') + '">' + esc(roleName) + '</span>' +
          '</div>';
        }).join('') +
      '</div>';
      actionHtml =
        '<div class="shield open ' + (view.winner === "good" ? "faction-good" : "faction-wolf") + '">' +
          '<div class="role-title">' + esc(view.winner === "good" ? "好人阵营获胜" : "狼人阵营获胜") + '</div>' +
          '<p style="color:var(--fg)">' + esc(view.winReason || "") + '</p>' +
        '</div>' +
        (view.aiMvpReviewText ? '<div class="cue-bar" style="margin-top:10px">🎙️ AI 法官点评：' + esc(view.aiMvpReviewText) + '</div>' : '') +
        rosterHtml;
    } else if (p) {
      const dis = actionPending ? ' disabled' : '';
      if (p.kind === "confirm_deal") {
        titleText = "确认底牌";
        subText = sawDealRole ? "已查看" : "请先按住上方查牌";
        actionHtml =
          '<p>' + (sawDealRole ? '确认记住身份后，点击下方按钮进入发牌队列。' : '请先按住上方防窥卡片查看你的底牌，松手隐藏后再点确认。') + '</p>' +
          '<button class="primary" id="act-deal" style="margin-top:10px"' + (sawDealRole && !actionPending ? '' : ' disabled') + '>' +
          (actionPending ? '提交中…' : '我已记住底牌') + '</button>';
      } else if (p.kind === "sheriff_signup") {
        titleText = "警长竞选上警";
        subText = p.alreadySubmitted ? "已报名" : "未报名";
        actionHtml =
          '<p>警长在放逐投票中拥有 1.5 票归票权，且固定在发言队列最后总结。</p>' +
          '<button class="primary" id="act-signup" style="margin-top:10px"' + dis + '>' +
          (actionPending ? '提交中…' : (p.alreadySubmitted ? '取消上警报名' : '报名竞选警长')) + '</button>';
      } else if (p.kind === "sheriff_drop") {
        titleText = "警上退水";
        actionHtml =
          '<p>若决定退出警长竞选，可点击下方按钮立即退水。</p>' +
          '<button class="danger" id="act-drop" style="width:100%;margin-top:10px"' + dis + '>' +
          (actionPending ? '提交中…' : '退水（退出警长竞选）') + '</button>';
      } else if (p.kind === "seer_ack" && p.latestSeerResult) {
        titleText = "预言家查验结果";
        const isW = p.latestSeerResult.isWolf;
        actionHtml =
          '<div class="shield open ' + (isW ? 'faction-wolf' : 'faction-good') + '">' +
            '<div class="role-title">' + Number(p.latestSeerResult.targetSeat) + '号 · ' + (isW ? '查杀（狼人）' : '金水（好人）') + '</div>' +
            '<p style="color:var(--fg)">已自动记录至你的查验笔记，确认后请闭眼。</p>' +
          '</div>' +
          '<button class="primary" id="act-seer-done" style="margin-top:10px"' + dis + '>' +
          (actionPending ? '提交中…' : '记住了，结束查验') + '</button>';
      } else if (p.kind === "witch_act" && p.witchInfo) {
        titleText = "女巫夜间用药";
        const wi = p.witchInfo;
        const potionBadges =
          '<div class="chip-row">' +
            '<span class="badge ' + (wi.antidoteAvailable ? 'sage' : 'muted') + '">' + (wi.antidoteAvailable ? '解药 可用' : '解药 已用尽') + '</span>' +
            '<span class="badge ' + (wi.canPoison ? 'rose' : 'muted') + '">' + (wi.canPoison ? '毒药 1瓶' : '毒药 已用尽') + '</span>' +
          '</div>';
        const atk = wi.attackedSeat ? ('今晚刀口：' + Number(wi.attackedSeat) + '号玩家被袭击') : (wi.antidoteAvailable ? '今晚无人被袭击（空刀）' : '解药已用尽，无法查看刀口');
        actionHtml = potionBadges + '<div class="warn-pill">' + esc(atk) + '</div>' +
          (wi.canSave ? '<button class="primary" id="act-witch-save" style="margin-top:10px"' + dis + '>' + (actionPending ? '提交中…' : ('使用解药救 ' + Number(wi.attackedSeat) + '号')) + '</button>' : '') +
          (wi.canPoison ? '<p style="margin-top:10px">或选择一名存活玩家使用毒药：</p><div class="grid' + (p.selectableSeats.length > 9 ? ' cols-4' : '') + '">' + p.selectableSeats.map(s =>
            '<button class="' + (draftTarget === s ? 'selected-rose' : '') + '" data-pick="' + Number(s) + '"' + dis + '>毒 ' + Number(s) + '号</button>'
          ).join('') + '</div>' +
          (draftTarget ? '<button class="danger" id="act-witch-poison" style="width:100%;margin-top:10px"' + dis + '>' + (actionPending ? '提交中…' : ('确认毒杀 ' + Number(draftTarget) + '号')) + '</button>' : '') : '') +
          '<button id="act-witch-skip" style="width:100%;margin-top:8px"' + dis + '>' + (actionPending ? '提交中…' : '今晚不用药，闭眼') + '</button>';
      } else {
        const kindTitles = {
          guard_pick: "守卫选择守护目标",
          wolf_consensus: "狼人阵营落刀协商",
          seer_check: "预言家选择查验目标",
          vote_ballot: "暗票投票",
          hunter_shoot: "猎人开枪技能",
          sheriff_transfer: "警长移交警徽",
          white_wolf_drag: "白狼王自爆带人"
        };
        titleText = kindTitles[p.kind] || "当前行动";
        if (p.kind === "vote_ballot" && view.eligibleVoterCount > 0) {
          subText = "已投 " + Number(view.votedCount) + "/" + Number(view.eligibleVoterCount);
        }
        const activePick = draftTarget !== null ? draftTarget : (p.alreadySubmitted ? p.selectedTargetSeat : null);
        const isRosePick = p.kind === "wolf_consensus" || p.kind === "hunter_shoot" || p.kind === "white_wolf_drag";
        const guardWarn = p.kind === "guard_pick" && p.lastGuardedSeat
          ? '<div class="warn-pill">昨晚已守护 ' + Number(p.lastGuardedSeat) + '号，今晚不可连续守护同一人</div>'
          : '';
        const voteProg = p.kind === "vote_ballot" && view.eligibleVoterCount > 0
          ? '<div class="progress-track"><div class="progress-fill" style="width:' + Math.round((view.votedCount / view.eligibleVoterCount) * 100) + '%"></div></div>'
          : '';
        actionHtml =
          guardWarn +
          voteProg +
          (p.kind === "wolf_consensus" ? renderWolfPackHtml(p.wolfTeammates) : '') +
          renderSubmittedBanner(p) +
          '<div class="grid' + (p.selectableSeats.length > 9 ? ' cols-4' : '') + '">' +
          p.selectableSeats.map(s =>
            '<button class="' + (activePick === s ? (isRosePick ? 'selected-rose' : 'selected') : '') + '" data-pick="' + Number(s) + '"' + dis + '>' + Number(s) + '号</button>'
          ).join('') + '</div>' +
          '<div class="row" style="margin-top:10px">' +
            (p.canSkip ? '<button id="act-skip" style="flex:1"' + dis + '>弃权 / 空过</button>' : '') +
            '<button class="primary" id="act-submit" style="flex:2"' + (draftTarget === null || actionPending ? ' disabled' : '') + '>' +
            (actionPending ? '提交中…' : '确认提交') + '</button>' +
          '</div>';
      }
    } else if (view.phase === "day_voting" || view.phase === "day_pk_voting" || (view.phase === "sheriff_election" && (view.sheriffSubphase === "voting" || view.sheriffSubphase === "pk_voting"))) {
      titleText = "选票收集中";
      if (view.eligibleVoterCount > 0) {
        subText = Number(view.votedCount) + "/" + Number(view.eligibleVoterCount);
        actionHtml =
          '<p>本轮投票你当前无需投票，正在等待其余有票权玩家完成暗票。</p>' +
          '<div class="progress-track"><div class="progress-fill" style="width:' + Math.round((view.votedCount / view.eligibleVoterCount) * 100) + '%"></div></div>';
      }
    }

    if (heading) heading.textContent = titleText;
    if (subbadge) {
      if (subText) { subbadge.textContent = subText; subbadge.classList.remove("hidden"); }
      else { subbadge.classList.add("hidden"); }
    }

    zone.innerHTML = actionHtml;
    zone.querySelectorAll("[data-pick]").forEach(btn => {
      btn.onclick = () => {
        const picked = Number(btn.getAttribute("data-pick"));
        draftTarget = draftTarget === picked ? null : picked;
        lastActionKey = "";
        renderActionZone();
      };
    });
    zone.querySelectorAll("[data-sync-wolf]").forEach(row => {
      row.onclick = () => {
        if (actionPending) return;
        draftTarget = Number(row.getAttribute("data-sync-wolf"));
        lastActionKey = "";
        renderActionZone();
      };
    });
    const bind = (id, fn) => { const el = document.getElementById(id); if (el) el.onclick = fn; };
    bind("act-deal", () => sendAction({ action: "confirm_deal" }));
    bind("act-signup", () => sendAction({ action: "sheriff_toggle_signup" }));
    bind("act-drop", () => sendAction({ action: "sheriff_drop_out" }));
    bind("act-seer-done", () => sendAction({ action: "seer_finish" }));
    bind("act-witch-save", () => sendAction({ action: "witch_act", save: true, poisonTargetSeat: null }));
    bind("act-witch-poison", () => sendAction({ action: "witch_act", save: false, poisonTargetSeat: draftTarget }));
    bind("act-witch-skip", () => sendAction({ action: "witch_act", save: false, poisonTargetSeat: null }));
    bind("act-skip", () => {
      if (!p) return;
      const map = { guard_pick: "guard_pick", wolf_consensus: "wolf_vote", vote_ballot: "cast_vote", hunter_shoot: "hunter_shoot", sheriff_transfer: "sheriff_transfer", white_wolf_drag: "white_wolf_drag" };
      if (map[p.kind]) sendAction({ action: map[p.kind], targetSeat: null });
    });
    bind("act-submit", () => {
      if (!p || draftTarget === null) return;
      const map = { guard_pick: "guard_pick", wolf_consensus: "wolf_vote", seer_check: "seer_check", vote_ballot: "cast_vote", hunter_shoot: "hunter_shoot", sheriff_transfer: "sheriff_transfer", white_wolf_drag: "white_wolf_drag" };
      if (map[p.kind]) sendAction({ action: map[p.kind], targetSeat: draftTarget });
    });
  }

  function renderExplodeZone() {
    const zone = document.getElementById("explode-zone");
    if (!zone || !view) return;
    const key = String(Boolean(view.canSelfExplode)) + ":" + String(confirmExplodeArmed) + ":" + String(actionPending);
    if (key === lastExplodeKey) return;
    lastExplodeKey = key;

    if (!view.canSelfExplode) {
      zone.innerHTML = "";
      return;
    }
    const dis = actionPending ? " disabled" : "";
    zone.innerHTML =
      '<div class="card tone-rose">' +
        '<div class="row"><h2>狼人白天战术</h2><span class="badge rose">谨慎操作</span></div>' +
        (confirmExplodeArmed
          ? '<p>确认立即拍刀自爆并中断白天进入黑夜？</p>' +
            '<div class="row" style="margin-top:10px">' +
              '<button id="act-explode-cancel" style="flex:1"' + dis + '>取消</button>' +
              '<button class="danger" id="act-explode-confirm" style="flex:2"' + dis + '>' + (actionPending ? '提交中…' : '确认拍刀自爆') + '</button>' +
            '</div>'
          : '<button class="danger" id="act-explode-arm" style="width:100%;margin-top:10px"' + dis + '>狼人拍刀自爆</button>') +
      '</div>';
    const bind = (id, fn) => { const el = document.getElementById(id); if (el) el.onclick = fn; };
    bind("act-explode-arm", () => { confirmExplodeArmed = true; lastExplodeKey = ""; renderExplodeZone(); });
    bind("act-explode-cancel", () => { confirmExplodeArmed = false; lastExplodeKey = ""; renderExplodeZone(); });
    bind("act-explode-confirm", () => sendAction({ action: "wolf_self_explode" }));
  }

  function renderIntelZone() {
    const card = document.getElementById("intel-card");
    if (!card || !view) return;
    const key = JSON.stringify({
      open: intelOpen,
      seats: view.seats,
      speakingSeat: view.speakingSeat,
      events: (view.publicEvents || []).slice(-6).map(e => e.id),
      tallies: view.lastPublishedTallies || []
    });
    if (key === lastIntelKey) return;
    lastIntelKey = key;

    const aliveSeats = (view.seats || []).filter(s => s.alive).length;
    const totalSeats = (view.seats || []).length;

    const seatChips = '<div class="chip-row">' +
      (view.seats || []).map(s => {
        const cls = !s.alive ? 'seat-chip out' : (view.speakingSeat === s.seat ? 'seat-chip speaking' : 'seat-chip');
        return '<span class="' + cls + '">#' + Number(s.seat) + (s.isSheriff ? '★' : '') + (s.idiotRevealed ? ' 愚' : '') + '</span>';
      }).join('') +
    '</div>';

    const events = (view.publicEvents || []).slice(-6).reverse();
    const eventsHtml = intelOpen
      ? '<div class="event-log">' +
          (events.length > 0
            ? events.map(ev => '<div class="event-item">[第' + Number(ev.day) + '天] ' + esc(ev.text) + '</div>').join('')
            : '<p>暂无公开战报</p>') +
        '</div>'
      : '';

    card.innerHTML =
      '<div class="row">' +
        '<h2>桌面局势 · 存活 ' + aliveSeats + '/' + totalSeats + '</h2>' +
        '<button id="toggle-intel-btn" style="min-height:44px;padding:0 12px;font-size:12px;border-radius:999px">' +
          (intelOpen ? '收起战报' : ('公开战报 (' + (view.publicEvents || []).length + ')')) +
        '</button>' +
      '</div>' +
      seatChips +
      eventsHtml;

    const btn = document.getElementById("toggle-intel-btn");
    if (btn) btn.onclick = () => { intelOpen = !intelOpen; lastIntelKey = ""; renderIntelZone(); };
  }

  function renderLobby() {
    ensureShell("lobby");
    const boardEl = document.getElementById("lobby-board");
    if (boardEl) boardEl.textContent = (lobby && lobby.boardLabel) || "选座入场";
    const summaryEl = document.getElementById("lobby-summary");
    if (summaryEl) {
      summaryEl.textContent = (lobby && lobby.roleSummary)
        ? ("本局配牌：" + lobby.roleSummary + "。输入昵称并点选座位入座：")
        : "输入你的称呼并点选对应座位号绑定防窥令牌：";
    }
    const seats = (lobby && lobby.seats) || [];
    const grid = document.getElementById("lobby-seats");
    if (grid) {
      grid.className = seats.length > 9 ? "grid cols-4" : "grid";
      grid.innerHTML = seats.map(s =>
        '<button ' + (s.claimed || actionPending ? 'disabled' : '') + ' data-claim="' + Number(s.seat) + '">' +
        Number(s.seat) + '号<br/><small style="color:var(--muted);font-weight:500">' + (s.claimed ? '已认领' : esc(s.nickname)) + '</small></button>'
      ).join('');
      grid.querySelectorAll("[data-claim]").forEach(btn => {
        btn.onclick = () => claimSeat(Number(btn.getAttribute("data-claim")));
      });
    }
    const errEl = document.getElementById("lobby-error");
    if (errEl) errEl.textContent = errorMsg || "";
  }

  function render() {
    if (!view) {
      renderLobby();
      return;
    }
    const phaseKey = String(view.day) + ":" + String(view.phase) + ":" + String(view.sheriffSubphase || "");
    if (phaseKey !== lastPhaseKey) {
      lastPhaseKey = phaseKey;
      draftTarget = null;
      confirmExplodeArmed = false;
      if (!view.actionPrompt || view.actionPrompt.kind !== "confirm_deal") {
        sawDealRole = false;
      }
    }
    ensureShell("seat");
    renderHeaderAndCue();
    renderRoleShield();
    renderActionZone();
    renderExplodeZone();
    renderIntelZone();
  }

  async function refresh() {
    const seq = ++refreshSeq;
    try {
      if (session && session.seat && session.token) {
        const res = await api("/api/state?seat=" + Number(session.seat) + "&token=" + encodeURIComponent(session.token));
        if (seq !== refreshSeq || (view && res.view.revision < rev)) return;
        view = res.view;
        rev = view.revision;
        connState = "online";
        errorMsg = "";
      } else {
        const res = await api("/api/lobby");
        if (seq !== refreshSeq) return;
        lobby = res;
        rev = res.revision;
        connState = "online";
        errorMsg = "";
      }
    } catch (err) {
      if (seq !== refreshSeq) return;
      if (err && err.status === 401) {
        session = null;
        view = null;
        peekingRole = false;
        sawDealRole = false;
        try { localStorage.removeItem(STORE_KEY); } catch {}
        connState = "online";
        errorMsg = err.message || "座位凭证已失效，请重新认领";
        try { lobby = await api("/api/lobby"); rev = lobby.revision; } catch {}
      } else {
        connState = "reconnecting";
        errorMsg = "正在重连主持人设备…" + (err && err.message ? " (" + err.message + ")" : "");
      }
    }
    render();
  }

  async function claimSeat(seat) {
    if (actionPending) return;
    actionPending = true;
    const seq = ++refreshSeq;
    const nickEl = document.getElementById("nick-input");
    const nickname = nickEl ? nickEl.value.trim() : "";
    renderLobby();
    try {
      const res = await api("/api/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ seat: Number(seat), nickname })
      });
      if (seq !== refreshSeq) return;
      session = { seat: res.seat, token: res.seatToken };
      try { localStorage.setItem(STORE_KEY, JSON.stringify(session)); } catch {}
      view = res.view;
      rev = view.revision;
      connState = "online";
      errorMsg = "";
    } catch (err) {
      errorMsg = err.message;
    } finally {
      actionPending = false;
      render();
    }
  }

  async function sendAction(payload) {
    if (!session || actionPending) return;
    actionPending = true;
    const seq = ++refreshSeq;
    lastActionKey = "";
    lastExplodeKey = "";
    renderActionZone();
    renderExplodeZone();
    try {
      const res = await api("/api/action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(Object.assign({ seat: session.seat, token: session.token }, payload))
      });
      if (seq !== refreshSeq) return;
      view = res.view;
      rev = view.revision;
      draftTarget = null;
      confirmExplodeArmed = false;
      connState = "online";
      errorMsg = "";
    } catch (err) {
      errorMsg = err.message;
    } finally {
      actionPending = false;
      lastActionKey = "";
      lastExplodeKey = "";
      render();
    }
  }

  function renderConnectionError() {
    if (view) {
      renderHeaderAndCue();
    } else {
      const errEl = document.getElementById("lobby-error");
      if (errEl) errEl.textContent = errorMsg || "";
    }
  }

  async function watchLoop() {
    let backoffMs = 1000;
    while (true) {
      try {
        const res = await fetchWithTimeout("/api/wait?sinceRev=" + rev + "&timeoutMs=15000", null, 20000);
        if (res.ok) {
          const info = await res.json();
          backoffMs = 1000;
          if (connState !== "online" || (info && info.revision !== rev)) {
            connState = "online";
            await refresh();
          }
        } else {
          connState = "reconnecting";
          errorMsg = "正在重连主持人设备… (HTTP " + res.status + ")";
          renderConnectionError();
          await new Promise(r => setTimeout(r, backoffMs));
          backoffMs = Math.min(4000, backoffMs * 2);
          await refresh();
        }
      } catch (err) {
        connState = "reconnecting";
        errorMsg = "正在重连主持人设备…" + (err && err.message ? " (" + err.message + ")" : "");
        renderConnectionError();
        await new Promise(r => setTimeout(r, backoffMs));
        backoffMs = Math.min(4000, backoffMs * 2);
        await refresh();
      }
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      if (peekingRole) {
        peekingRole = false;
        renderRoleShield();
      }
    } else {
      refresh();
    }
  });
  window.addEventListener("blur", () => {
    if (peekingRole) {
      peekingRole = false;
      renderRoleShield();
    }
  });

  refresh().then(watchLoop);
})();
</script>
</body>
</html>`;
}
