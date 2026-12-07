import {
  WEREWOLF_PHASE_LABELS,
  WEREWOLF_ROLE_LABELS,
  type WerewolfLocale,
  type WerewolfPhase,
  type WerewolfRole,
  type WerewolfWinMode,
} from "../contracts.js";
import {
  formatDeathCause,
  formatSeatTag,
  formatWinModeLabel,
} from "../i18n.js";

export function msgRulesValidationReason(
  locale: WerewolfLocale,
  kind:
    | { readonly type: "player_count_range"; readonly playerCount: number }
    | { readonly type: "role_sum_mismatch"; readonly total: number; readonly playerCount: number }
    | { readonly type: "negative_role_count"; readonly role: WerewolfRole; readonly count: unknown }
    | { readonly type: "duplicate_singleton"; readonly role: WerewolfRole }
    | { readonly type: "no_wolves" }
    | { readonly type: "wolf_majority"; readonly goodCount: number; readonly wolfCount: number }
    | { readonly type: "slaughter_side_requires_both" }
    | { readonly type: "speech_seconds_range"; readonly speechSeconds: number },
): string {
  const en = locale === "en-US";
  switch (kind.type) {
    case "player_count_range":
      return en
        ? `Player count must be between 6 and 12 (got ${kind.playerCount})`
        : `人数必须在 6–12 人之间（当前 ${kind.playerCount} 人）`;
    case "role_sum_mismatch":
      return en
        ? `Role total (${kind.total}) does not match player count (${kind.playerCount})`
        : `角色总数（${kind.total}）与房间人数（${kind.playerCount}）不一致`;
    case "negative_role_count":
      return en
        ? `Invalid count (${String(kind.count)}) for role ${WEREWOLF_ROLE_LABELS[kind.role]["en-US"]}`
        : `角色 ${kind.role} 数量非法（${String(kind.count)}）`;
    case "duplicate_singleton":
      return en
        ? `Special role ${WEREWOLF_ROLE_LABELS[kind.role]["en-US"]} allows at most 1 copy`
        : `神职或特殊狼王角色 ${kind.role} 最多配置 1 张`;
    case "no_wolves":
      return en
        ? "At least 1 werewolf-faction role is required"
        : "至少需要配置 1 名狼人阵营角色";
    case "wolf_majority":
      return en
        ? `Starting good players (${kind.goodCount}) must outnumber werewolves (${kind.wolfCount})`
        : `开局好人数量（${kind.goodCount}）必须多于狼人数量（${kind.wolfCount}）`;
    case "slaughter_side_requires_both":
      return en
        ? "Slaughter-Side requires at least 1 special role and 1 villager (otherwise switch to Slaughter-All)"
        : "屠边模式下神职阵营与平民阵营各至少需要 1 人（否则请切换为屠城模式）";
    case "speech_seconds_range":
      return en
        ? `Speech timer must be between 15 and 300 seconds (got ${kind.speechSeconds}s)`
        : `单人发言时长需在 15–300 秒之间（当前 ${kind.speechSeconds} 秒）`;
  }
}

export function msgPlayerSpeechSummary(
  locale: WerewolfLocale,
  seat: number,
  lastWords: boolean,
  text: string,
): string {
  if (locale === "en-US") {
    return `Player ${seat}${lastWords ? " (last words)" : ""}: ${text}`;
  }
  return `${seat} 号${lastWords ? "遗言" : "发言"}：${text}`;
}

export function msgPublicDayContextSummary(
  locale: WerewolfLocale,
  input: {
    readonly day: number;
    readonly phase: WerewolfPhase;
    readonly living: ReadonlyArray<{ readonly seat: number; readonly nickname: string }>;
    readonly eliminated: ReadonlyArray<{
      readonly seat: number;
      readonly deathDay: number | null;
      readonly deathPhase: Parameters<typeof formatDeathCause>[0];
    }>;
    readonly sheriffSeat: number | null;
    readonly speakingSeat: number | null;
    readonly speakingRemainingSec: number;
    readonly recentEvents: ReadonlyArray<{ readonly day: number; readonly text: string }>;
  },
): string {
  const en = locale === "en-US";
  if (en) {
    const livingText =
      input.living.map((s) => `#${s.seat} (${s.nickname})`).join(", ") || "None";
    const outText =
      input.eliminated
        .map(
          (s) =>
            `#${s.seat} (Day ${s.deathDay ?? "?"}, ${formatDeathCause(s.deathPhase, "en-US", true)})`,
        )
        .join(", ") || "None";
    const logs = input.recentEvents.map((ev) => `- [Day ${ev.day}] ${ev.text}`).join("\n");
    return [
      `[Werewolf Public State] Day ${input.day} · ${WEREWOLF_PHASE_LABELS[input.phase]["en-US"]}`,
      `Living (${input.living.length}): ${livingText}`,
      `Eliminated (${input.eliminated.length}): ${outText}`,
      `Sheriff: ${input.sheriffSeat ? `#${input.sheriffSeat}` : "None / Badge lost"}`,
      `Current speaker: ${input.speakingSeat ? `#${input.speakingSeat} (${input.speakingRemainingSec}s left)` : "None"}`,
      logs ? `Recent public events:\n${logs}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  const living = input.living.map((s) => `${s.seat}号(${s.nickname})`).join("、") || "无";
  const out =
    input.eliminated
      .map((s) => `${s.seat}号(第${s.deathDay ?? "?"}天${s.deathPhase ?? "出局"})`)
      .join("、") || "无";
  const recentLogs = input.recentEvents.map((ev) => `- [第${ev.day}天] ${ev.text}`).join("\n");
  return [
    `[狼人杀公开台面状态] 第 ${input.day} 天 · ${WEREWOLF_PHASE_LABELS[input.phase]["zh-CN"]}`,
    `存活座位(${input.living.length}人): ${living}`,
    `已出局座位(${input.eliminated.length}人): ${out}`,
    `当前警长: ${input.sheriffSeat ? `${input.sheriffSeat}号` : "无/已流失"}`,
    `当前发言位: ${input.speakingSeat ? `${input.speakingSeat}号（剩余 ${input.speakingRemainingSec}s）` : "非发言环节"}`,
    recentLogs ? `近期公开战报:\n${recentLogs}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function msgBattleReportForAi(
  locale: WerewolfLocale,
  input: {
    readonly winner: "good" | "werewolf" | null;
    readonly winReason: string | null;
    readonly playerCount: number;
    readonly winMode: WerewolfWinMode;
    readonly seats: ReadonlyArray<{
      readonly seat: number;
      readonly nickname: string;
      readonly role: WerewolfRole | null;
      readonly alive: boolean;
      readonly deathDay: number | null;
      readonly deathPhase: Parameters<typeof formatDeathCause>[0];
      readonly isSheriff: boolean;
    }>;
    readonly truthTimeline: ReadonlyArray<{ readonly day: number; readonly summary: string }>;
  },
): string {
  if (locale === "en-US") {
    const roster = input.seats
      .map((s) => {
        const roleName = s.role ? WEREWOLF_ROLE_LABELS[s.role]["en-US"] : "Unknown";
        const status = s.alive
          ? "Survived to endgame"
          : `Out on Day ${s.deathDay ?? "?"} (${formatDeathCause(s.deathPhase, "en-US")})`;
        return `#${s.seat} ${s.nickname}: Role [${roleName}], ${status}${s.isSheriff ? ", Final Sheriff" : ""}`;
      })
      .join("\n");
    const truth = input.truthTimeline.map((t) => `[Day ${t.day}] ${t.summary}`).join("\n");
    return [
      `Outcome: ${input.winner === "good" ? "Good wins" : "Werewolves win"} (${input.winReason ?? ""})`,
      `Setup: ${input.playerCount}-player game (${formatWinModeLabel(input.winMode, "en-US")})`,
      `All Roles:\n${roster}`,
      `Full Timeline:\n${truth}`,
    ].join("\n\n");
  }

  const roster = input.seats
    .map((s) => {
      const roleName = s.role ? WEREWOLF_ROLE_LABELS[s.role]["zh-CN"] : "未知";
      const status = s.alive ? "存活到终局" : `第${s.deathDay}天(${s.deathPhase})出局`;
      return `${s.seat}号 ${s.nickname}：底牌【${roleName}】，${status}${s.isSheriff ? "，终局警长" : ""}`;
    })
    .join("\n");
  const truth = input.truthTimeline.map((t) => `[第${t.day}天] ${t.summary}`).join("\n");
  return [
    `胜负结果：${input.winner === "good" ? "好人阵营获胜" : "狼人阵营获胜"}（${input.winReason ?? ""}）`,
    `板子配置：${input.playerCount}人局（${input.winMode === "slaughter_all" ? "屠城" : "屠边"}）`,
    `全员底牌：\n${roster}`,
    `真实全量时间轴：\n${truth}`,
  ].join("\n\n");
}

export function msgLobbyGreeting(locale: WerewolfLocale, playerCount: number): string {
  return locale === "en-US"
    ? `Welcome to Werewolf! This is a ${playerCount}-player game. Please take your seats.`
    : `欢迎来到狼人杀房间，当前为 ${playerCount} 人局，请入座准备。`;
}

export function msgDealingStart(locale: WerewolfLocale, lanMode: boolean): string {
  if (locale === "en-US") {
    return lanMode
      ? "Roles have been sent to your companion phones. I'll scan each seat—please confirm your role."
      : "Starting clockwise dealing. Player 1, face the screen and hold the shield to view your role.";
  }
  return lanMode
    ? "底牌已下发至各位手机副屏，我将依次环视认座，请确认各自身份。"
    : "开始顺时针发牌，请 1 号玩家正对屏幕，按住防窥盾查看底牌。";
}

export function msgDealingTruth(
  locale: WerewolfLocale,
  seats: ReadonlyArray<{ readonly seat: number; readonly role: WerewolfRole }>,
): string {
  if (locale === "en-US") {
    const list = seats
      .map((s) => `#${s.seat}=${WEREWOLF_ROLE_LABELS[s.role]["en-US"]}`)
      .join(", ");
    return `Shuffled and dealt roles: ${list}`;
  }
  const list = seats
    .map((s) => `${s.seat}号=${WEREWOLF_ROLE_LABELS[s.role]["zh-CN"]}`)
    .join("，");
  return `完成洗牌发牌：${list}`;
}

export function msgAllDealtCloseEyes(locale: WerewolfLocale): string {
  return locale === "en-US"
    ? "All players have received their roles. Please close your eyes."
    : "全员领牌完毕，请闭眼。";
}

export function msgConfirmNextSeat(locale: WerewolfLocale, seat: number): string {
  return locale === "en-US"
    ? `Player ${seat}, please confirm your role.`
    : `请 ${seat} 号玩家确认底牌。`;
}

export function msgStepBackDeal(locale: WerewolfLocale, seat: number): string {
  return locale === "en-US"
    ? `Stepped back to Player ${seat}. Please view and confirm your role again.`
    : `已退回至 ${seat} 号玩家，请重新查看并确认底牌。`;
}

export function msgNightIntro(locale: WerewolfLocale, day: number): {
  readonly speech: string;
  readonly event: string;
} {
  if (locale === "en-US") {
    return {
      speech: `Night ${day} falls. Everyone, close your eyes.`,
      event: `Night ${day} begins. Everyone, close your eyes.`,
    };
  }
  return {
    speech: `第 ${day} 夜降临，天黑请闭眼。`,
    event: `第 ${day} 夜开始，天黑请闭眼。`,
  };
}

export function msgNightRoleWake(
  locale: WerewolfLocale,
  role: "guard" | "werewolf" | "witch" | "seer",
): string {
  if (locale === "en-US") {
    switch (role) {
      case "guard":
        return "Guard, open your eyes and choose a player to protect tonight.";
      case "werewolf":
        return "Werewolves, open your eyes and choose your target tonight.";
      case "witch":
        return "Witch, open your eyes and choose whether to use your antidote or poison.";
      case "seer":
        return "Seer, open your eyes and choose a player to inspect.";
    }
  }
  switch (role) {
    case "guard":
      return "守卫请睁眼，请选择今晚要守护的目标。";
    case "werewolf":
      return "狼人请睁眼，请确认今晚袭击的目标。";
    case "witch":
      return "女巫请睁眼，请确认是否使用解药或毒药。";
    case "seer":
      return "预言家请睁眼，请选择要查验身份的座位。";
  }
}

export function msgNightRoleClose(
  locale: WerewolfLocale,
  role: "guard" | "werewolf" | "witch" | "seer",
): string {
  if (locale === "en-US") {
    switch (role) {
      case "guard":
        return "Guard, close your eyes.";
      case "werewolf":
        return "Werewolves, close your eyes.";
      case "witch":
        return "Witch, close your eyes.";
      case "seer":
        return "Seer, close your eyes.";
    }
  }
  switch (role) {
    case "guard":
      return "守卫请闭眼。";
    case "werewolf":
      return "狼人请闭眼。";
    case "witch":
      return "女巫请闭眼。";
    case "seer":
      return "预言家请闭眼。";
  }
}

export function msgNightActionTruth(
  locale: WerewolfLocale,
  kind:
    | { readonly type: "guard"; readonly targetSeat: number | null }
    | { readonly type: "wolf"; readonly targetSeat: number | null }
    | { readonly type: "witch_save"; readonly targetSeat: number }
    | { readonly type: "witch_poison"; readonly targetSeat: number }
    | { readonly type: "witch_pass" }
    | { readonly type: "seer"; readonly targetSeat: number; readonly isWolf: boolean }
    | { readonly type: "clash_dies"; readonly targetSeat: number }
    | { readonly type: "clash_lives"; readonly targetSeat: number },
): string {
  const en = locale === "en-US";
  switch (kind.type) {
    case "guard":
      return kind.targetSeat !== null
        ? en ? `Guard protected ${formatSeatTag(kind.targetSeat, "en-US")}` : `守卫守护了 ${kind.targetSeat} 号`
        : en ? "Guard chose not to protect anyone" : "守卫选择空守";
    case "wolf":
      return kind.targetSeat !== null
        ? en ? `Werewolves attacked ${formatSeatTag(kind.targetSeat, "en-US")}` : `狼人阵营袭击了 ${kind.targetSeat} 号`
        : en ? "Werewolves chose not to attack" : "狼人阵营选择空刀";
    case "witch_save":
      return en
        ? `Witch used the antidote on ${formatSeatTag(kind.targetSeat, "en-US")}`
        : `女巫对 ${kind.targetSeat} 号使用了解药`;
    case "witch_poison":
      return en
        ? `Witch used poison on ${formatSeatTag(kind.targetSeat, "en-US")}`
        : `女巫对 ${kind.targetSeat} 号使用了毒药`;
    case "witch_pass":
      return en ? "Witch used no potion" : "女巫选择不用药";
    case "seer":
      return en
        ? `Seer inspected ${formatSeatTag(kind.targetSeat, "en-US")}: ${kind.isWolf ? "Werewolf" : "Good"}`
        : `预言家查验了 ${kind.targetSeat} 号，结果为【${kind.isWolf ? "狼人查杀" : "好人金水"}】`;
    case "clash_dies":
      return en
        ? `${formatSeatTag(kind.targetSeat, "en-US")} was both guarded and saved (overdose clash) and died at night`
        : `${kind.targetSeat} 号遭遇同守同救（奶穿），判定夜间倒牌`;
    case "clash_lives":
      return en
        ? `${formatSeatTag(kind.targetSeat, "en-US")} was both guarded and saved and survived`
        : `${kind.targetSeat} 号同守同救存活`;
  }
}

export {
  msgDayAndEndgame,
  msgEndgameMvpPrompt,
  msgLeaveTaskPrompt,
  msgResumableSubtitle,
  msgRuntimeText,
  msgSheriffFlow,
} from "./i18n-runtime-day.js";

