import type { WerewolfLeaveReason, WerewolfLocale, WerewolfPhase, WerewolfRole } from "../contracts.js";

export function msgEngineError(
  locale: WerewolfLocale,
  kind:
    | { readonly type: "match_not_over_report" }
    | { readonly type: "rules_locked_in_match"; readonly illegal: readonly string[] }
    | { readonly type: "cannot_redeal_phase"; readonly phase: WerewolfPhase }
    | { readonly type: "incomplete_fixed_deck"; readonly seat: number }
    | { readonly type: "deal_reveal_phase" }
    | { readonly type: "deal_reveal_wrong_seat"; readonly expected: number | null; readonly actual: number }
    | { readonly type: "not_in_dealing" }
    | { readonly type: "confirm_deal_wrong_seat"; readonly expected: number | null }
    | { readonly type: "step_back_phase" }
    | { readonly type: "step_back_first_seat" }
    | { readonly type: "begin_night_phase" }
    | { readonly type: "dealing_incomplete" }
    | { readonly type: "not_night_phase" }
    | { readonly type: "not_night_intro" }
    | { readonly type: "decoy_unsupported_phase"; readonly phase: WerewolfPhase }
    | { readonly type: "not_decoy_step" }
    | { readonly type: "consecutive_guard"; readonly lastSeat: number }
    | { readonly type: "not_a_wolf_vote"; readonly seat: number }
    | { readonly type: "witch_dual_potion" }
    | { readonly type: "witch_no_antidote" }
    | { readonly type: "witch_no_victim" }
    | { readonly type: "witch_self_save_forbidden" }
    | { readonly type: "witch_no_poison" }
    | { readonly type: "seer_dead" }
    | { readonly type: "not_seer"; readonly seat: number }
    | { readonly type: "seer_self_check" }
    | { readonly type: "not_sheriff_signup" }
    | { readonly type: "sheriff_drop_phase" }
    | { readonly type: "not_sheriff_candidate"; readonly seat: number }
    | { readonly type: "not_sheriff_speech" }
    | { readonly type: "no_speech_queue_phase"; readonly phase: WerewolfPhase }
    | { readonly type: "no_active_speaker" }
    | { readonly type: "cannot_start_voting"; readonly phase: WerewolfPhase }
    | { readonly type: "not_voting_phase"; readonly phase: WerewolfPhase }
    | { readonly type: "ineligible_voter"; readonly seat: number }
    | { readonly type: "invalid_vote_target"; readonly seat: number; readonly valid: readonly number[] }
    | { readonly type: "cannot_finalize_phase"; readonly phase: WerewolfPhase }
    | { readonly type: "wrong_hunter"; readonly seat: number }
    | { readonly type: "hunter_self_shot" }
    | { readonly type: "wrong_sheriff"; readonly seat: number }
    | { readonly type: "idiot_cannot_be_sheriff" }
    | { readonly type: "explode_phase_forbidden"; readonly phase: WerewolfPhase }
    | { readonly type: "not_wolf_explode"; readonly seat: number }
    | { readonly type: "wwk_self_drag" }
    | { readonly type: "wrong_white_wolf"; readonly seat: number }
    | { readonly type: "match_in_progress_preset" }
    | { readonly type: "phase_mismatch"; readonly expected: WerewolfPhase; readonly actual: WerewolfPhase }
    | { readonly type: "wrong_role"; readonly seat: number; readonly expected: WerewolfRole }
    | { readonly type: "invalid_seat"; readonly seat: unknown; readonly max: number }
    | { readonly type: "seat_already_out"; readonly seat: number }
    | { readonly type: "no_pending_leave" }
    | { readonly type: "leave_mismatch"; readonly actual: WerewolfLeaveReason; readonly seat: number; readonly expected: WerewolfLeaveReason }
    | { readonly type: "lan_invalid_seat_range"; readonly seat: unknown; readonly max: number }
    | { readonly type: "lan_claim_seat_range"; readonly max: number }
    | { readonly type: "lan_seat_claimed"; readonly seat: number }
    | { readonly type: "lan_unknown_path"; readonly method: string; readonly path: string }
    | { readonly type: "lan_invalid_seat"; readonly seat: unknown }
    | { readonly type: "lan_invalid_target"; readonly raw: unknown }
    | { readonly type: "lan_unknown_action"; readonly action: string },
): string {
  const en = locale === "en-US";
  switch (kind.type) {
    case "match_not_over_report":
      return en ? "Cannot export full role report before game over" : "对局尚未结束，禁止导出全量底牌战报";
    case "rules_locked_in_match":
      return en
        ? `Cannot change rules during a match: ${kind.illegal.join(", ")}`
        : `对局进行中不可修改板子规则字段: ${kind.illegal.join(", ")}`;
    case "cannot_redeal_phase":
      return en ? `Cannot re-deal during phase ${kind.phase}` : `当前阶段 ${kind.phase} 无法重新发牌`;
    case "incomplete_fixed_deck":
      return en
        ? `Fixed test deck is missing role for seat ${kind.seat}`
        : `测试固定牌组缺少 ${kind.seat} 号座位身份`;
    case "deal_reveal_phase":
      return en ? "Cards can only be peeked during dealing" : "仅发牌阶段可按住查看底牌";
    case "deal_reveal_wrong_seat":
      return en
        ? `Seat ${String(kind.expected)} is currently dealing; seat ${kind.actual} cannot peek out of order`
        : `当前轮到 ${kind.expected} 号领牌，${kind.actual} 号不可越序查看`;
    case "not_in_dealing":
      return en ? "Not currently in dealing phase" : "当前不在发牌阶段";
    case "confirm_deal_wrong_seat":
      return en
        ? `Seat ${String(kind.expected)} must confirm their role first`
        : `请先由 ${kind.expected} 号确认领牌`;
    case "step_back_phase":
      return en ? "Stepping back is only supported during dealing" : "仅发牌阶段支持退回上一位";
    case "step_back_first_seat":
      return en ? "Already at the first seat; cannot step back further" : "当前已经是第一位玩家，无法继续回退";
    case "begin_night_phase":
      return en ? "First night can only start after dealing completes" : "仅发牌阶段完成后可进入首夜";
    case "dealing_incomplete":
      return en ? "Waiting for all players to confirm their roles" : "请等待全员确认领牌";
    case "not_night_phase":
      return en ? "Not currently in a night phase" : "当前不在夜晚阶段";
    case "not_night_intro":
      return en ? "Not currently in nightfall intro phase" : "当前不在入夜引导阶段";
    case "decoy_unsupported_phase":
      return en ? `Phase ${kind.phase} does not support decoy timing mask` : `阶段 ${kind.phase} 不支持伪装空窗推进`;
    case "not_decoy_step":
      return en ? "Current night role is still alive and must act" : "当前夜晚角色仍存活，必须由玩家提交动作";
    case "consecutive_guard":
      return en
        ? `Guard cannot protect the same player two nights in a row (protected #${kind.lastSeat} last night)`
        : `守卫不能连续两晚守护同一名玩家（昨晚已守护 ${kind.lastSeat} 号）`;
    case "not_a_wolf_vote":
      return en
        ? `Seat #${kind.seat} is not a werewolf and cannot vote on wolf attacks`
        : `${kind.seat} 号不是狼人，无权参与狼队袭击决策`;
    case "witch_dual_potion":
      return en
        ? "Witch may use at most one potion per night"
        : "女巫同一晚最多只能使用一瓶药水（解药与毒药互斥）";
    case "witch_no_antidote":
      return en ? "Witch's antidote has already been used" : "女巫解药已用尽";
    case "witch_no_victim":
      return en
        ? "No one was attacked tonight; antidote cannot be used"
        : "今晚无人被狼人袭击，无法使用解药";
    case "witch_self_save_forbidden":
      return en
        ? "Current rules forbid the Witch from saving herself this night"
        : "当前板子规则禁止女巫在此回合自救";
    case "witch_no_poison":
      return en ? "Witch's poison has already been used" : "女巫毒药已用尽";
    case "seer_dead":
      return en ? "The Seer has already been eliminated" : "当前预言家已出局";
    case "not_seer":
      return en ? `Seat #${kind.seat} is not the Seer` : `${kind.seat} 号不是预言家`;
    case "seer_self_check":
      return en
        ? "Seer cannot inspect themselves; choose another living player"
        : "预言家不能查验自己，请选择其他存活座位";
    case "not_sheriff_signup":
      return en ? "Not currently in Sheriff sign-up" : "当前不在上警报名环节";
    case "sheriff_drop_phase":
      return en
        ? "Can only drop out during Sheriff sign-up or campaign speeches"
        : "仅上警报名或竞选发言阶段可退水";
    case "not_sheriff_candidate":
      return en ? `Seat #${kind.seat} is not a Sheriff candidate` : `${kind.seat} 号并非警上候选人`;
    case "not_sheriff_speech":
      return en ? "Not currently in Sheriff campaign speeches" : "当前不在警上发言阶段";
    case "no_speech_queue_phase":
      return en ? `Phase ${kind.phase} has no speaking queue` : `当前阶段 ${kind.phase} 没有发言队列`;
    case "no_active_speaker":
      return en ? "No active speaker to extend time for" : "当前不在玩家发言阶段，无法延长时间";
    case "cannot_start_voting":
      return en ? `Cannot start exile vote from phase ${kind.phase}` : `当前阶段 ${kind.phase} 无法直接发起放逐投票`;
    case "not_voting_phase":
      return en ? `Phase ${kind.phase} is not a voting phase` : `当前阶段 ${kind.phase} 不在投票环节`;
    case "ineligible_voter":
      return en ? `Seat #${kind.seat} is not eligible to vote this round` : `${kind.seat} 号在当前投票轮次无投票权`;
    case "invalid_vote_target":
      return en
        ? `Seat #${kind.seat} is not a valid target [${kind.valid.join(", ")}]`
        : `${kind.seat} 号不在有效候选目标列表 [${kind.valid.join(", ")}] 中`;
    case "cannot_finalize_phase":
      return en ? `Cannot finalize votes during phase ${kind.phase}` : `当前阶段 ${kind.phase} 无法结算选票`;
    case "wrong_hunter":
      return en ? `Waiting for Hunter #${kind.seat} to act` : `当前待发动技能的猎人是 ${kind.seat} 号`;
    case "hunter_self_shot":
      return en ? "Hunter cannot shoot themselves" : "猎人不能开枪带走自己";
    case "wrong_sheriff":
      return en ? `Waiting for Sheriff #${kind.seat} to transfer the badge` : `当前待移交警徽的警长是 ${kind.seat} 号`;
    case "idiot_cannot_be_sheriff":
      return en ? "A revealed Idiot cannot receive the Sheriff badge" : "已翻牌的白痴无法接任警徽";
    case "explode_phase_forbidden":
      return en ? `Self-explosion is not allowed during phase ${kind.phase}` : `当前阶段 ${kind.phase} 不可自爆`;
    case "not_wolf_explode":
      return en
        ? `Seat #${kind.seat} is not on the werewolf team and cannot self-explode`
        : `法官校验未通过：${kind.seat} 号并非狼人阵营，无法自爆`;
    case "wwk_self_drag":
      return en ? "White Wolf King cannot drag themselves" : "白狼王自爆带人目标不能是自己";
    case "wrong_white_wolf":
      return en ? `Waiting for White Wolf King #${kind.seat} to pick a target` : `当前待选择带人目标的白狼王是 ${kind.seat} 号`;
    case "match_in_progress_preset":
      return en ? "Finish the current match before changing board presets" : "对局进行中，请先结束当前牌局再调整板子预设";
    case "phase_mismatch":
      return en ? `Expected phase ${kind.expected}, got ${kind.actual}` : `期望阶段为 ${kind.expected}，当前实际阶段为 ${kind.actual}`;
    case "wrong_role":
      return en ? `Seat #${kind.seat} is not a living ${kind.expected}` : `${kind.seat} 号并非存活的 ${kind.expected}`;
    case "invalid_seat":
      return en ? `Seat ${String(kind.seat)} is outside valid range 1..${kind.max}` : `座位号 ${String(kind.seat)} 超出有效范围 1..${kind.max}`;
    case "seat_already_out":
      return en ? `Player #${kind.seat} is already eliminated` : `${kind.seat} 号玩家已出局，不可作为操作对象`;
    case "no_pending_leave":
      return en ? "No pending leave action or last words" : "当前没有待结算的离场技能或遗言";
    case "leave_mismatch":
      return en
        ? `Pending leave task is ${kind.actual} (#${kind.seat}), not ${kind.expected}`
        : `当前待处理事项为 ${kind.actual}（${kind.seat}号），而非 ${kind.expected}`;
    case "lan_invalid_seat_range":
      return en ? `Seat ${String(kind.seat)} is outside valid range 1..${kind.max}` : `座位号 ${String(kind.seat)} 超出有效范围 1..${kind.max}`;
    case "lan_claim_seat_range":
      return en ? `Seat must be between 1 and ${kind.max}` : `座位号必须在 1..${kind.max} 之间`;
    case "lan_seat_claimed":
      return en ? `Seat #${kind.seat} is already claimed by another device` : `${kind.seat} 号座位已被其他设备认领`;
    case "lan_unknown_path":
      return en ? `Unknown companion endpoint: ${kind.method} ${kind.path}` : `未知副屏接口路径: ${kind.method} ${kind.path}`;
    case "lan_invalid_seat":
      return en ? `Invalid seat number ${String(kind.seat)}` : `无效的座位号 ${String(kind.seat)}`;
    case "lan_invalid_target":
      return en ? `Invalid target seat: ${String(kind.raw)}` : `目标座位参数非法: ${String(kind.raw)}`;
    case "lan_unknown_action":
      return en ? `Unsupported companion action: ${kind.action}` : `不支持的副屏动作类型: ${kind.action}`;
  }
}
