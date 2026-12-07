import {
  WEREWOLF_PRESET_LABELS,
  WEREWOLF_ROLE_LABELS,
  WEREWOLF_ROLES,
  type WerewolfDeathCause,
  type WerewolfLocale,
  type WerewolfPresetId,
  type WerewolfRole,
  type WerewolfWinMode,
} from "./contracts.js";

export const DEFAULT_WEREWOLF_LOCALE: WerewolfLocale = "zh-CN";

export function normalizeWerewolfLocale(raw: unknown): WerewolfLocale {
  return raw === "en-US" ? "en-US" : "zh-CN";
}

export function defaultSeatNickname(seat: number, locale: WerewolfLocale): string {
  return locale === "en-US" ? `Player ${seat}` : `${seat}号玩家`;
}

export function isDefaultSeatNickname(seat: number, nickname: string): boolean {
  return nickname === `${seat}号玩家` || nickname === `Player ${seat}`;
}

export function formatSeatTag(seat: number, locale: WerewolfLocale): string {
  return locale === "en-US" ? `#${seat}` : `${seat}号`;
}

export function formatListSeparator(locale: WerewolfLocale): string {
  return locale === "en-US" ? ", " : "、";
}

export function formatSeatList(seats: readonly number[], locale: WerewolfLocale): string {
  return seats.map((seat) => formatSeatTag(seat, locale)).join(formatListSeparator(locale));
}

export function formatSeatNumberList(seats: readonly number[], locale: WerewolfLocale): string {
  if (locale === "en-US") {
    return seats.map((seat) => `#${seat}`).join(", ");
  }
  return seats.join("、");
}

export function formatBoardLabelText(
  presetId: WerewolfPresetId,
  playerCount: number,
  locale: WerewolfLocale,
): string {
  if (presetId !== "custom") {
    return WEREWOLF_PRESET_LABELS[presetId][locale];
  }
  return locale === "en-US" ? `${playerCount}-Player Custom` : `${playerCount}人自定义局`;
}

export function formatRoleSummaryText(
  roleCounts: Readonly<Record<WerewolfRole, number>>,
  locale: WerewolfLocale,
): string {
  return WEREWOLF_ROLES
    .filter((role) => (roleCounts[role] ?? 0) > 0)
    .map((role) => `${WEREWOLF_ROLE_LABELS[role][locale]}×${roleCounts[role]}`)
    .join(" · ");
}

export function formatDeathCause(
  cause: WerewolfDeathCause | null,
  locale: WerewolfLocale,
  short = false,
): string {
  if (locale === "en-US") {
    switch (cause) {
      case "night":
        return short ? "Night" : "Killed at night";
      case "vote":
        return short ? "Exiled" : "Exiled by vote";
      case "hunter_shot":
        return short ? "Shot" : "Shot by Hunter";
      case "wolf_explode":
        return short ? "Exploded" : "Wolf self-explosion";
      default:
        return short ? "Out" : "Eliminated";
    }
  }
  switch (cause) {
    case "night":
      return short ? "夜倒" : "夜间倒牌";
    case "vote":
      return short ? "公投" : "公投出局";
    case "hunter_shot":
      return short ? "猎枪" : "猎人开枪带走";
    case "wolf_explode":
      return short ? "自爆" : "狼人自爆";
    default:
      return short ? "出局" : "出局";
  }
}

export function formatWinModeLabel(winMode: WerewolfWinMode, locale: WerewolfLocale): string {
  if (locale === "en-US") {
    return winMode === "slaughter_all" ? "Slaughter All" : "Slaughter Side";
  }
  return winMode === "slaughter_all" ? "屠城" : "屠边";
}
