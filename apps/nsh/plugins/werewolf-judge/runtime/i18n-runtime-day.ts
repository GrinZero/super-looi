import {
  WEREWOLF_PHASE_LABELS,
  type WerewolfLeaveReason,
  type WerewolfLocale,
  type WerewolfPhase,
  type WerewolfVoteTallyItem,
} from "../contracts.js";
import {
  formatSeatList,
  formatSeatNumberList,
  formatSeatTag,
} from "../i18n.js";

export function msgLeaveTaskPrompt(
  locale: WerewolfLocale,
  seat: number,
  reason: WerewolfLeaveReason,
): string {
  if (locale === "en-US") {
    switch (reason) {
      case "hunter_shoot":
        return `Hunter ${formatSeatTag(seat, "en-US")}, choose whether to fire your shot.`;
      case "sheriff_badge":
        return `Sheriff ${formatSeatTag(seat, "en-US")}, pass or tear the Sheriff badge.`;
      case "last_words":
        return `Player ${seat}, please give your last words.`;
      case "white_wolf_explode":
        return `White Wolf King ${formatSeatTag(seat, "en-US")}, pick a player to drag down.`;
    }
  }
  switch (reason) {
    case "hunter_shoot":
      return `请 ${seat} 号玩家确认是否发动猎人开枪技能。`;
    case "sheriff_badge":
      return `请警长 ${seat} 号选择移交警徽或撕毁警徽。`;
    case "last_words":
      return `请 ${seat} 号玩家发表遗言。`;
    case "white_wolf_explode":
      return `请白狼王 ${seat} 号指定自爆带走的目标。`;
  }
}

export function msgSheriffFlow(
  locale: WerewolfLocale,
  kind:
    | { readonly type: "signup_open" }
    | { readonly type: "no_signup" }
    | { readonly type: "no_signup_truth" }
    | { readonly type: "sole_candidate"; readonly seat: number }
    | { readonly type: "sole_candidate_truth"; readonly seat: number }
    | { readonly type: "start_speech"; readonly candidates: readonly number[]; readonly firstSeat: number }
    | { readonly type: "dropout_event"; readonly seat: number }
    | { readonly type: "dropout_truth"; readonly seat: number }
    | { readonly type: "all_dropped" }
    | { readonly type: "sole_remaining"; readonly seat: number }
    | { readonly type: "dropout_continue"; readonly droppedSeat: number; readonly nextSeat: number }
    | { readonly type: "next_candidate_speaker"; readonly seat: number }
    | { readonly type: "all_on_badge" }
    | { readonly type: "all_on_badge_truth" }
    | { readonly type: "start_voting"; readonly voters: readonly number[] }
    | { readonly type: "elected"; readonly seat: number }
    | { readonly type: "runoff"; readonly tied: readonly number[]; readonly firstSeat: number }
    | { readonly type: "tied_again_badge_lost" },
): string {
  const en = locale === "en-US";
  switch (kind.type) {
    case "signup_open":
      return en
        ? "Dawn breaks. Sheriff Election begins—tap to sign up for the Sheriff badge."
        : "天亮了，现在进行警长竞选，请想要上警的玩家报名。";
    case "no_signup":
      return en
        ? "No players signed up for Sheriff; the badge is lost for this match."
        : "无人报名上警，本局警徽流失。";
    case "no_signup_truth":
      return en ? "No Sheriff candidates; badge lost" : "无人上警，警徽流失";
    case "sole_candidate":
      return en
        ? `Only ${formatSeatTag(kind.seat, "en-US")} ran for Sheriff and is automatically elected.`
        : `仅 ${kind.seat} 号上警，自动当选警长。`;
    case "sole_candidate_truth":
      return en
        ? `${formatSeatTag(kind.seat, "en-US")} ran unopposed and became Sheriff`
        : `${kind.seat} 号单人上警自动当选警长`;
    case "start_speech":
      return en
        ? `Sheriff candidates: ${formatSeatNumberList(kind.candidates, "en-US")}. Random order starts with Player ${kind.firstSeat}.`
        : `上警玩家为 ${formatSeatNumberList(kind.candidates, "zh-CN")} 号，随机由 ${kind.firstSeat} 号开始竞选发言。`;
    case "dropout_event":
      return en
        ? `Player ${kind.seat} dropped out of the Sheriff race.`
        : `${kind.seat} 号玩家选择退水。`;
    case "dropout_truth":
      return en ? `${formatSeatTag(kind.seat, "en-US")} dropped out` : `${kind.seat} 号警上退水`;
    case "all_dropped":
      return en
        ? "All Sheriff candidates dropped out; the badge is lost."
        : "警上候选人全部退水，警徽流失。";
    case "sole_remaining":
      return en
        ? `All other candidates dropped out; ${formatSeatTag(kind.seat, "en-US")} is automatically elected Sheriff.`
        : `其余候选人退水，${kind.seat} 号自动当选警长。`;
    case "dropout_continue":
      return en
        ? `Player ${kind.droppedSeat} dropped out. Player ${kind.nextSeat}, please speak.`
        : `${kind.droppedSeat} 号退水，请 ${kind.nextSeat} 号继续发言。`;
    case "next_candidate_speaker":
      return en
        ? `Candidate ${formatSeatTag(kind.seat, "en-US")}, please speak.`
        : `请 ${kind.seat} 号候选人发言。`;
    case "all_on_badge":
      return en
        ? "All players ran for Sheriff with no off-badge voters left; the badge is lost."
        : "全员上警且警下无人可投票，本局警徽流失。";
    case "all_on_badge_truth":
      return en ? "Everyone ran for Sheriff; badge lost" : "全员上警无警下选票，警徽流失";
    case "start_voting":
      return en
        ? `Campaign speeches finished. Off-badge voters (${formatSeatList(kind.voters, "en-US")}), vote for Sheriff.`
        : `警上发言完毕，请警下玩家（${formatSeatList(kind.voters, "zh-CN")}）投票选出警长。`;
    case "elected":
      return en
        ? `Player ${kind.seat} is elected Sheriff!`
        : `${kind.seat} 号高票当选警长！`;
    case "runoff":
      return en
        ? `Sheriff vote tied (${formatSeatList(kind.tied, "en-US")}). Runoff speeches start with Player ${kind.firstSeat}.`
        : `警长投票出现平票（${formatSeatList(kind.tied, "zh-CN")}），进入 PK 发言，由 ${kind.firstSeat} 号开始。`;
    case "tied_again_badge_lost":
      return en
        ? "Sheriff runoff tied again; the Sheriff badge is lost for this match."
        : "警长 PK 再次平票，本局警徽流失。";
  }
}

export function msgDayAndEndgame(
  locale: WerewolfLocale,
  kind:
    | { readonly type: "dawn_peaceful"; readonly day: number }
    | { readonly type: "dawn_deaths"; readonly day: number; readonly seats: readonly number[] }
    | { readonly type: "dawn_truth_peaceful" }
    | { readonly type: "dawn_truth_deaths"; readonly seats: readonly number[] }
    | { readonly type: "day_speaker_start"; readonly seat: number }
    | { readonly type: "day_speaker_next"; readonly seat: number }
    | { readonly type: "day_pk_speaker_next"; readonly seat: number }
    | { readonly type: "start_day_voting" }
    | { readonly type: "begin_day_pk_voting"; readonly candidates: readonly number[] }
    | { readonly type: "exile_all_abstain" }
    | { readonly type: "enter_night_prefix"; readonly prefix: string; readonly nextDay: number }
    | { readonly type: "idiot_revealed"; readonly seat: number; readonly score: number }
    | { readonly type: "exiled"; readonly seat: number; readonly score: number }
    | { readonly type: "exile_runoff"; readonly tied: readonly number[]; readonly score: number; readonly firstSeat: number }
    | { readonly type: "exile_tied_again"; readonly tied: readonly number[] }
    | { readonly type: "hunter_shot"; readonly hunterSeat: number; readonly victimSeat: number }
    | { readonly type: "hunter_hold"; readonly hunterSeat: number }
    | { readonly type: "sheriff_transfer"; readonly fromSeat: number; readonly toSeat: number }
    | { readonly type: "sheriff_tear"; readonly seat: number }
    | { readonly type: "last_words_done"; readonly seat: number }
    | { readonly type: "explode_sheriff"; readonly wolfSeat: number; readonly nightDeaths: readonly number[] }
    | { readonly type: "explode_sheriff_leave"; readonly prefix: string; readonly nextSeat: number }
    | { readonly type: "explode_sheriff_next_night"; readonly prefix: string; readonly nextDay: number }
    | { readonly type: "wwk_explode_prompt_event"; readonly wolfSeat: number }
    | { readonly type: "wwk_explode_prompt_truth"; readonly wolfSeat: number }
    | { readonly type: "wwk_explode_prompt_speech"; readonly wolfSeat: number }
    | { readonly type: "wwk_explode_skip"; readonly wolfSeat: number }
    | { readonly type: "wolf_explode"; readonly wolfSeat: number }
    | { readonly type: "wwk_skip_drag"; readonly wolfSeat: number }
    | { readonly type: "wwk_drag"; readonly wolfSeat: number; readonly victimSeat: number }
    | { readonly type: "leave_next_seat"; readonly seat: number }
    | { readonly type: "win_reason_good" }
    | { readonly type: "win_reason_slaughter_all" }
    | { readonly type: "win_reason_gods_out" }
    | { readonly type: "win_reason_villagers_out" }
    | { readonly type: "game_over_event"; readonly reason: string }
    | { readonly type: "game_over_truth"; readonly reason: string }
    | { readonly type: "game_over_speech"; readonly reason: string }
    | { readonly type: "ballot_summary"; readonly tallies: readonly WerewolfVoteTallyItem[]; readonly abstained: readonly number[] },
): string {
  const en = locale === "en-US";
  switch (kind.type) {
    case "dawn_peaceful":
      return en
        ? `Dawn of Day ${kind.day}: last night was peaceful.`
        : `第 ${kind.day} 天天亮了，昨晚是平安夜。`;
    case "dawn_deaths":
      return en
        ? `Dawn of Day ${kind.day}: eliminated last night — ${formatSeatList(kind.seats, "en-US")} (in no particular order).`
        : `第 ${kind.day} 天天亮了，昨晚倒牌的玩家是 ${formatSeatList(kind.seats, "zh-CN")}（排名不分先后）。`;
    case "dawn_truth_peaceful":
      return en ? "Dawn report: peaceful night" : "天亮公布：平安夜";
    case "dawn_truth_deaths":
      return en
        ? `Dawn report: ${formatSeatList(kind.seats, "en-US")} died`
        : `天亮公布死讯：${formatSeatList(kind.seats, "zh-CN")}`;
    case "day_speaker_start":
      return en
        ? `Player ${kind.seat}, please start the discussion.`
        : `现在按顺序由 ${kind.seat} 号玩家开始发言。`;
    case "day_speaker_next":
      return en ? `Player ${kind.seat}, please speak.` : `请 ${kind.seat} 号玩家发言。`;
    case "day_pk_speaker_next":
      return en
        ? `Runoff speaker ${formatSeatTag(kind.seat, "en-US")}, please speak.`
        : `请平票台上的 ${kind.seat} 号玩家进行 PK 发言。`;
    case "start_day_voting":
      return en
        ? "Discussion ended. Exile vote begins—pick a player to exile or abstain."
        : "发言结束，现在开始放逐公投，请选择放逐目标或弃票。";
    case "begin_day_pk_voting":
      return en
        ? `Runoff speeches ended. Vote to exile between ${formatSeatList(kind.candidates, "en-US")}.`
        : `PK 发言结束，请投票在 ${formatSeatNumberList(kind.candidates, "zh-CN")} 号之间做出放逐选择。`;
    case "exile_all_abstain":
      return en
        ? "Everyone abstained; no one is exiled. Night falls."
        : "本轮全员弃票，无人出局，直接进入黑夜。";
    case "enter_night_prefix":
      return en
        ? `${kind.prefix} Night ${kind.nextDay} falls. Everyone, close your eyes.`
        : `${kind.prefix} 第 ${kind.nextDay} 夜降临，天黑请闭眼。`;
    case "idiot_revealed":
      return en
        ? `Player ${kind.seat} received the most votes (${kind.score}) and revealed as Idiot to survive exile, losing future voting rights!`
        : `${kind.seat} 号得最高票（${kind.score}票），翻出【白痴】身份牌免于放逐，后续失去投票权！`;
    case "exiled":
      return en
        ? `Player ${kind.seat} is exiled with ${kind.score} votes.`
        : `${kind.seat} 号以 ${kind.score} 票被公投放逐出局。`;
    case "exile_runoff":
      return en
        ? `Vote tied at ${kind.score} votes (${formatSeatList(kind.tied, "en-US")}). Runoff speeches start with Player ${kind.firstSeat}.`
        : `${formatSeatNumberList(kind.tied, "zh-CN")} 号同得最高票（${kind.score}票），进入平票 PK 发言，请 ${kind.firstSeat} 号开始。`;
    case "exile_tied_again":
      return en
        ? `Runoff vote tied again (${formatSeatList(kind.tied, "en-US")}). Today is peaceful—no one is exiled.`
        : `${formatSeatNumberList(kind.tied, "zh-CN")} 号二次平票，今日平安日无人出局。`;
    case "hunter_shot":
      return en
        ? `Hunter ${formatSeatTag(kind.hunterSeat, "en-US")} fired and eliminated ${formatSeatTag(kind.victimSeat, "en-US")}!`
        : `猎人 ${kind.hunterSeat} 号翻牌开枪，带走了 ${kind.victimSeat} 号！`;
    case "hunter_hold":
      return en
        ? `Hunter ${formatSeatTag(kind.hunterSeat, "en-US")} chose not to fire.`
        : `${kind.hunterSeat} 号选择压枪不发动技能。`;
    case "sheriff_transfer":
      return en
        ? `Player ${kind.fromSeat} passed the Sheriff badge to Player ${kind.toSeat}.`
        : `${kind.fromSeat} 号将警徽移交给 ${kind.toSeat} 号。`;
    case "sheriff_tear":
      return en
        ? `Player ${kind.seat} tore the Sheriff badge; no Sheriff remains.`
        : `${kind.seat} 号选择撕毁警徽，本局无警长。`;
    case "last_words_done":
      return en
        ? `Player ${kind.seat} finished last words`
        : `${kind.seat} 号发表完毕遗言`;
    case "explode_sheriff": {
      const nightInfo =
        kind.nightDeaths.length > 0
          ? en
            ? `Last night's casualties: ${formatSeatList(kind.nightDeaths, "en-US")}.`
            : `昨晚倒牌玩家为 ${formatSeatNumberList(kind.nightDeaths, "zh-CN")} 号。`
          : en
            ? "Last night was peaceful."
            : "昨晚是平安夜。";
      return en
        ? `Werewolf ${formatSeatTag(kind.wolfSeat, "en-US")} self-exploded during the Sheriff election—the badge is lost! ${nightInfo}`
        : `${kind.wolfSeat} 号狼人警上自爆，本局警徽流失！${nightInfo}`;
    }
    case "explode_sheriff_leave":
      return en
        ? `${kind.prefix} Player ${kind.nextSeat}, resolve your leave action.`
        : `${kind.prefix} 请 ${kind.nextSeat} 号发动离场技能。`;
    case "explode_sheriff_next_night":
      return en
        ? `${kind.prefix} Moving straight to Night ${kind.nextDay}. Everyone, close your eyes.`
        : `${kind.prefix} 直接进入第 ${kind.nextDay} 夜，天黑请闭眼。`;
    case "wwk_explode_prompt_event":
      return en
        ? `White Wolf King ${formatSeatTag(kind.wolfSeat, "en-US")} self-exploded! Pick one player to drag down.`
        : `白狼王 ${kind.wolfSeat} 号自爆！请选择要带走的一名玩家。`;
    case "wwk_explode_prompt_truth":
      return en
        ? `White Wolf King ${formatSeatTag(kind.wolfSeat, "en-US")} self-exploded; awaiting drag target`
        : `白狼王 ${kind.wolfSeat} 号自爆，等待选择带人目标`;
    case "wwk_explode_prompt_speech":
      return en
        ? `White Wolf King ${formatSeatTag(kind.wolfSeat, "en-US")} self-exploded. Please select a target to drag down.`
        : `白狼王 ${kind.wolfSeat} 号自爆，请指定要带走的目标。`;
    case "wwk_explode_skip":
      return en
        ? `White Wolf King ${formatSeatTag(kind.wolfSeat, "en-US")} self-exploded and chose not to drag anyone. Day ends immediately.`
        : `白狼王 ${kind.wolfSeat} 号自爆并选择不带人！白天立即结束。`;
    case "wolf_explode":
      return en
        ? `Werewolf ${formatSeatTag(kind.wolfSeat, "en-US")} self-exploded! Day ends immediately.`
        : `${kind.wolfSeat} 号狼人拍刀自爆！白天发言与投票立即中止。`;
    case "wwk_skip_drag":
      return en
        ? `White Wolf King ${formatSeatTag(kind.wolfSeat, "en-US")} chose not to drag anyone.`
        : `白狼王 ${kind.wolfSeat} 号放弃带人。`;
    case "wwk_drag":
      return en
        ? `White Wolf King ${formatSeatTag(kind.wolfSeat, "en-US")} self-exploded and dragged down ${formatSeatTag(kind.victimSeat, "en-US")}!`
        : `白狼王 ${kind.wolfSeat} 号自爆，强行带走了 ${kind.victimSeat} 号！`;
    case "leave_next_seat":
      return en
        ? `Player ${kind.seat}, please resolve your leave action.`
        : `请 ${kind.seat} 号结算离场动作。`;
    case "win_reason_good":
      return en
        ? "All werewolves have been eliminated. Good wins!"
        : "全部狼人已出局，好人阵营获胜！";
    case "win_reason_slaughter_all":
      return en
        ? "All good players have been eliminated (Slaughter-All). Werewolves win!"
        : "好人全员出局（屠城达成），狼人阵营获胜！";
    case "win_reason_gods_out":
      return en
        ? "All special roles have been eliminated. Werewolves win!"
        : "神职阵营全员出局（屠神达成），狼人阵营获胜！";
    case "win_reason_villagers_out":
      return en
        ? "All villagers have been eliminated. Werewolves win!"
        : "平民阵营全员出局（屠民达成），狼人阵营获胜！";
    case "game_over_event":
      return en ? `Game over: ${kind.reason}` : `游戏结束：${kind.reason}`;
    case "game_over_truth":
      return en ? `Final verdict: ${kind.reason}` : `终局判定：${kind.reason}`;
    case "game_over_speech":
      return en ? `Game over! ${kind.reason}` : `游戏结束！${kind.reason}`;
    case "ballot_summary": {
      if (en) {
        const parts = kind.tallies.map(
          (t) => `#${t.targetSeat} (${t.weightedVotes} votes: ${t.voterSeats.map((s) => `#${s}`).join("/")})`,
        );
        const head =
          parts.length > 0 ? `Vote tally: ${parts.join("; ")}` : "Vote tally: no votes cast";
        const tail =
          kind.abstained.length > 0
            ? `Abstained: ${kind.abstained.map((s) => `#${s}`).join(", ")}`
            : "";
        return [head, tail].filter(Boolean).join(", ");
      }
      const summaryParts = kind.tallies.map(
        (t) => `${t.targetSeat}号(${t.weightedVotes}票: ${t.voterSeats.join("/")}号)`,
      );
      return [
        summaryParts.length > 0 ? `票型公布：${summaryParts.join("；")}` : "票型公布：无人得票",
        kind.abstained.length > 0 ? `弃票：${kind.abstained.join("/")}号` : "",
      ]
        .filter(Boolean)
        .join("，");
    }
  }
}

export function msgRuntimeText(
  locale: WerewolfLocale,
  key:
    | "judge_context_note"
    | "no_judge_speech"
    | "judge_voice_muted"
    | "return_to_stage"
    | "match_not_over_mvp"
    | "night_silence_reply"
    | "day_persona_instructions"
    | "vision_unavailable"
    | "lan_capability_missing"
    | "ai_unavailable"
    | "ai_empty_review"
    | "match_not_settled"
    | "history_not_found"
    | "resumable_title"
    | "resumable_badge_replay"
    | "resumable_badge_resume"
    | "lan_invalid_json"
    | "lan_json_not_object"
    | "lan_seer_requires_target"
    | "lan_token_invalid"
    | "resumed_active_match",
): string {
  const en = locale === "en-US";
  switch (key) {
    case "judge_context_note":
      return en ? "[werewolf-judge] Judge announcement" : "[werewolf-judge] 法官台词播报";
    case "no_judge_speech":
      return en ? "No judge announcement available to replay" : "当前暂无可重播的法官台词";
    case "judge_voice_muted":
      return en
        ? "Judge voice is muted. Unmute or check on-screen subtitles."
        : "法官语音当前处于静音状态，请先取消静音或查看屏幕字幕";
    case "return_to_stage":
      return en ? "Please return to the Werewolf stage first" : "请先回到狼人杀舞台";
    case "match_not_over_mvp":
      return en
        ? "AI MVP review can only be generated after the match ends"
        : "仅终局阶段可生成 AI 复盘点评";
    case "night_silence_reply":
      return en ? "It's nighttime—please stay quiet." : "天黑请保持安静";
    case "day_persona_instructions":
      return en
        ? "You are the AI Judge hosting an offline Werewolf game. Answer briefly using only the public tabletop state (living seats, vote tallies, or phase rules). Never invent or reveal hidden roles."
        : "你正在担任线下聚会狼人杀的 AI 法官主持。仅根据公开台面状态简要回答存活座位、公投票型或阶段规则，严禁编造任何未公开身份。";
    case "vision_unavailable":
      return en
        ? "Vision person-tracker plugin is disabled or unavailable"
        : "视觉座位追踪插件未启用或不可用";
    case "lan_capability_missing":
      return en
        ? "Host did not provide LAN room capability (network.lan_room)"
        : "当前宿主未注入局域网房间能力（network.lan_room）";
    case "ai_unavailable":
      return en ? "AI background review service is not enabled" : "AI 后台复盘服务未启用";
    case "ai_empty_review":
      return en ? "Background model returned an empty review" : "后台模型返回空复盘文本";
    case "match_not_settled":
      return en ? "Current match has not finished yet" : "当前对局尚未结算";
    case "history_not_found":
      return en ? "Match history record not found" : "找不到该局历史记录";
    case "resumable_title":
      return en ? "Werewolf" : "狼人杀";
    case "resumable_badge_replay":
      return en ? "Replay" : "查看复盘";
    case "resumable_badge_resume":
      return en ? "Resume" : "继续主持";
    case "lan_invalid_json":
      return en ? "Invalid JSON request body" : "请求 JSON 格式非法";
    case "lan_json_not_object":
      return en ? "Request body must be a JSON object" : "请求体必须为 JSON 对象";
    case "lan_seer_requires_target":
      return en ? "Seer inspection requires a target seat" : "预言家查验必须指定目标座位";
    case "lan_token_invalid":
      return en
        ? "Seat token verification failed; please claim your seat again"
        : "座位专属防窥令牌校验失败，请重新认领座位";
    case "resumed_active_match":
      return en
        ? "Resumed your in-progress Werewolf match."
        : "已为你回到进行中的狼人杀对局。";
  }
}

export function msgResumableSubtitle(
  locale: WerewolfLocale,
  phase: WerewolfPhase,
  day: number,
  isNight: boolean,
): string {
  const phaseLabel = WEREWOLF_PHASE_LABELS[phase][locale];
  if (phase === "game_over") return phaseLabel;
  if (locale === "en-US") {
    return `${isNight ? "Night" : "Day"} ${Math.max(1, day)} · ${phaseLabel}`;
  }
  return `第 ${Math.max(1, day)} 天 · ${phaseLabel}`;
}

export function msgEndgameMvpPrompt(locale: WerewolfLocale, battleReport: string): string {
  if (locale === "en-US") {
    return [
      "You are the witty, sharp-tongued AI Judge of an offline party Werewolf game. Based strictly on the real match report below, name the Match MVP and deliver a punchy, entertaining recap in under 75 words (no Markdown headings—write plain spoken text ready to read aloud in English):",
      "",
      battleReport,
    ].join("\n");
  }
  return [
    "你是线下聚会狼人杀的毒舌幽默 AI 法官。请严格根据下方真实战报，在 110 字以内颁出本局【全场 MVP】与一针见血的名场面复盘颁奖词（不要使用 Markdown 标题，直接给出适合语音朗读的精彩中文点评）：",
    "",
    battleReport,
  ].join("\n");
}
