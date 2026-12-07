import {
  WEREWOLF_PHASE_LABELS,
  WEREWOLF_ROLE_HINTS,
  WEREWOLF_ROLE_LABELS,
  type WerewolfLocale,
} from "../contracts.js";

export interface LanCompanionStrings {
  readonly htmlTitle: string;
  readonly connectingRoom: string;
  readonly headerTitle: string;
  readonly joinBadge: string;
  readonly lobbySummaryFallback: string;
  readonly lobbySummaryPrefix: string;
  readonly lobbySummarySuffix: string;
  readonly nickPlaceholder: string;
  readonly seatBtnPrefix: string;
  readonly seatBtnSuffix: string;
  readonly claimedLabel: string;
  readonly actionHeadingDefault: string;
  readonly sheriffTag: string;
  readonly eliminatedTag: string;
  readonly dayPrefix: string;
  readonly nightUnit: string;
  readonly dayUnit: string;
  readonly speakingPrefix: string;
  readonly leftTimePrefix: string;
  readonly judgeLabel: string;
  readonly reconnectingHost: string;
  readonly pleaseSpeakPrefix: string;
  readonly pleaseSpeakSuffix: string;
  readonly wolfPending: string;
  readonly wolfOut: string;
  readonly wolfEmptyTarget: string;
  readonly wolfTargetPrefix: string;
  readonly wolfFollowSuffix: string;
  readonly submittedPrefix: string;
  readonly abstainLabel: string;
  readonly wolfConsensusHint: string;
  readonly settleEditableHint: string;
  readonly seerNightPrefix: string;
  readonly seerNightSuffix: string;
  readonly seerWolfBadge: string;
  readonly seerGoodBadge: string;
  readonly shieldPromptPrefix: string;
  readonly shieldPromptNotes: string;
  readonly shieldPromptHint: string;
  readonly shieldWaitingTitle: string;
  readonly shieldWaitingHint: string;
  readonly idleActionText: string;
  readonly gameOverTitle: string;
  readonly goodWinsBadge: string;
  readonly wolfWinsBadge: string;
  readonly goodCampWon: string;
  readonly wolfCampWon: string;
  readonly aiReviewPrefix: string;
  readonly unknownRole: string;
  readonly dealConfirmTitle: string;
  readonly dealSeen: string;
  readonly dealHoldPrompt: string;
  readonly dealConfirmDescSeen: string;
  readonly dealConfirmDescPrompt: string;
  readonly submitting: string;
  readonly dealConfirmBtn: string;
  readonly sheriffSignupTitle: string;
  readonly signedUp: string;
  readonly notSignedUp: string;
  readonly sheriffSignupDesc: string;
  readonly cancelSignupBtn: string;
  readonly signupSheriffBtn: string;
  readonly sheriffDropTitle: string;
  readonly sheriffDropDesc: string;
  readonly sheriffDropBtn: string;
  readonly seerResultTitle: string;
  readonly seerResultWolf: string;
  readonly seerResultGood: string;
  readonly seerResultSavedNote: string;
  readonly seerFinishBtn: string;
  readonly witchTitle: string;
  readonly antidoteReady: string;
  readonly antidoteEmpty: string;
  readonly poisonReady: string;
  readonly poisonEmpty: string;
  readonly witchVictimPrefix: string;
  readonly witchVictimSuffix: string;
  readonly witchNoAttack: string;
  readonly witchAntidoteUsed: string;
  readonly witchSaveBtnPrefix: string;
  readonly witchSaveBtnSuffix: string;
  readonly witchPoisonPrompt: string;
  readonly witchPoisonPickPrefix: string;
  readonly witchPoisonPickSuffix: string;
  readonly witchPoisonConfirmPrefix: string;
  readonly witchPoisonConfirmSuffix: string;
  readonly witchSkipBtn: string;
  readonly guardTitle: string;
  readonly wolfTitle: string;
  readonly seerTitle: string;
  readonly voteTitle: string;
  readonly hunterTitle: string;
  readonly sheriffTransferTitle: string;
  readonly whiteWolfDragTitle: string;
  readonly votedCountPrefix: string;
  readonly guardWarnPrefix: string;
  readonly guardWarnSuffix: string;
  readonly confirmSubmitBtn: string;
  readonly collectingBallotsTitle: string;
  readonly collectingBallotsWait: string;
  readonly explodeTitle: string;
  readonly explodeCaution: string;
  readonly explodeConfirmDesc: string;
  readonly cancelBtn: string;
  readonly explodeConfirmBtn: string;
  readonly explodeArmBtn: string;
  readonly intelAlivePrefix: string;
  readonly hideLogBtn: string;
  readonly publicLogBtn: string;
  readonly noPublicEvents: string;
  readonly idiotTag: string;
  readonly logDayPrefix: string;
  readonly logDaySuffix: string;
  readonly authExpiredMsg: string;
  readonly reconnectingMsg: string;
  readonly langToggleLabel: string;
}

export const LAN_COMPANION_I18N: Record<WerewolfLocale, LanCompanionStrings> = {
  "zh-CN": {
    htmlTitle: "LOOI 狼人杀防窥副屏",
    connectingRoom: "正在连接 LOOI 法官局域网房间…",
    headerTitle: "LOOI 狼人杀副屏",
    joinBadge: "选座入场",
    lobbySummaryFallback: "输入你的称呼并点选座位号，绑定专属防窥令牌：",
    lobbySummaryPrefix: "本局配牌：",
    lobbySummarySuffix: "。输入昵称并点选座位入座：",
    nickPlaceholder: "输入昵称（可选，最多 12 字）",
    seatBtnPrefix: "",
    seatBtnSuffix: "号",
    claimedLabel: "已认领",
    actionHeadingDefault: "当前行动",
    sheriffTag: " ★警长",
    eliminatedTag: " · 已出局",
    dayPrefix: "第",
    nightUnit: "夜",
    dayUnit: "天",
    speakingPrefix: "当前发言：",
    leftTimePrefix: "剩余 ",
    judgeLabel: "LOOI 法官播报",
    reconnectingHost: "正在重连主持人…",
    pleaseSpeakPrefix: "请 ",
    pleaseSpeakSuffix: " 号玩家发言",
    wolfPending: "待选择",
    wolfOut: "已出局",
    wolfEmptyTarget: "意向：空刀",
    wolfTargetPrefix: "意向：",
    wolfFollowSuffix: "号（点此跟刀）",
    submittedPrefix: "已提交选择：",
    abstainLabel: "弃权 / 空过",
    wolfConsensusHint: "（狼队一致前可改选）",
    settleEditableHint: "（结算前可改选）",
    seerNightPrefix: "第",
    seerNightSuffix: "夜 · ",
    seerWolfBadge: "查杀 · 狼人",
    seerGoodBadge: "金水 · 好人",
    shieldPromptPrefix: "按住此处防窥查看我的底牌",
    shieldPromptNotes: "与查验笔记",
    shieldPromptHint: "松手或切屏立即遮蔽，防止邻座余光窥牌",
    shieldWaitingTitle: "等待法官洗牌发牌",
    shieldWaitingHint: "发牌开始后可按住此处查看你的专属底牌",
    idleActionText: "当前无需操作，请听从桌面 LOOI 法官主持。",
    gameOverTitle: "终局复盘",
    goodWinsBadge: "好人胜利",
    wolfWinsBadge: "狼人胜利",
    goodCampWon: "好人阵营获胜",
    wolfCampWon: "狼人阵营获胜",
    aiReviewPrefix: "🎙️ AI 法官点评：",
    unknownRole: "未知",
    dealConfirmTitle: "确认底牌",
    dealSeen: "已查看",
    dealHoldPrompt: "请先按住上方查牌",
    dealConfirmDescSeen: "确认记住身份后，点击下方按钮进入发牌队列。",
    dealConfirmDescPrompt: "请先按住上方防窥卡片查看你的底牌，松手隐藏后再点确认。",
    submitting: "提交中…",
    dealConfirmBtn: "我已记住底牌",
    sheriffSignupTitle: "警长竞选上警",
    signedUp: "已报名",
    notSignedUp: "未报名",
    sheriffSignupDesc: "警长在放逐投票中拥有 1.5 票归票权，且固定在发言队列最后总结。",
    cancelSignupBtn: "取消上警报名",
    signupSheriffBtn: "报名竞选警长",
    sheriffDropTitle: "警上退水",
    sheriffDropDesc: "若决定退出警长竞选，可点击下方按钮立即退水。",
    sheriffDropBtn: "退水（退出警长竞选）",
    seerResultTitle: "预言家查验结果",
    seerResultWolf: "号 · 查杀（狼人）",
    seerResultGood: "号 · 金水（好人）",
    seerResultSavedNote: "已自动记录至你的查验笔记，确认后请闭眼。",
    seerFinishBtn: "记住了，结束查验",
    witchTitle: "女巫夜间用药",
    antidoteReady: "解药 可用",
    antidoteEmpty: "解药 已用尽",
    poisonReady: "毒药 1瓶",
    poisonEmpty: "毒药 已用尽",
    witchVictimPrefix: "今晚刀口：",
    witchVictimSuffix: "号玩家被袭击",
    witchNoAttack: "今晚无人被袭击（空刀）",
    witchAntidoteUsed: "解药已用尽，无法查看刀口",
    witchSaveBtnPrefix: "使用解药救 ",
    witchSaveBtnSuffix: "号",
    witchPoisonPrompt: "或选择一名存活玩家使用毒药：",
    witchPoisonPickPrefix: "毒 ",
    witchPoisonPickSuffix: "号",
    witchPoisonConfirmPrefix: "确认毒杀 ",
    witchPoisonConfirmSuffix: "号",
    witchSkipBtn: "今晚不用药，闭眼",
    guardTitle: "守卫选择守护目标",
    wolfTitle: "狼人阵营落刀协商",
    seerTitle: "预言家选择查验目标",
    voteTitle: "暗票投票",
    hunterTitle: "猎人开枪技能",
    sheriffTransferTitle: "警长移交警徽",
    whiteWolfDragTitle: "白狼王自爆带人",
    votedCountPrefix: "已投 ",
    guardWarnPrefix: "昨晚已守护 ",
    guardWarnSuffix: "号，今晚不可连续守护同一人",
    confirmSubmitBtn: "确认提交",
    collectingBallotsTitle: "选票收集中",
    collectingBallotsWait: "本轮投票你当前无需投票，正在等待其余有票权玩家完成暗票。",
    explodeTitle: "狼人白天战术",
    explodeCaution: "谨慎操作",
    explodeConfirmDesc: "确认立即拍刀自爆并中断白天进入黑夜？",
    cancelBtn: "取消",
    explodeConfirmBtn: "确认拍刀自爆",
    explodeArmBtn: "狼人拍刀自爆",
    intelAlivePrefix: "桌面局势 · 存活 ",
    hideLogBtn: "收起战报",
    publicLogBtn: "公开战报",
    noPublicEvents: "暂无公开战报",
    idiotTag: " 愚",
    logDayPrefix: "[第",
    logDaySuffix: "天] ",
    authExpiredMsg: "座位凭证已失效，请重新认领",
    reconnectingMsg: "正在重连主持人设备…",
    langToggleLabel: "EN",
  },
  "en-US": {
    htmlTitle: "LOOI Werewolf Companion",
    connectingRoom: "Connecting to LOOI Judge LAN room…",
    headerTitle: "LOOI Werewolf Companion",
    joinBadge: "Claim Seat",
    lobbySummaryFallback: "Enter a nickname and tap your seat number to join privately:",
    lobbySummaryPrefix: "Deck: ",
    lobbySummarySuffix: ". Enter a nickname (optional) and tap your seat:",
    nickPlaceholder: "Nickname (optional, max 12 chars)",
    seatBtnPrefix: "#",
    seatBtnSuffix: "",
    claimedLabel: "Claimed",
    actionHeadingDefault: "Current Action",
    sheriffTag: " ★Sheriff",
    eliminatedTag: " · Eliminated",
    dayPrefix: "",
    nightUnit: "Night ",
    dayUnit: "Day ",
    speakingPrefix: "Speaking: #",
    leftTimePrefix: "Left ",
    judgeLabel: "LOOI Judge",
    reconnectingHost: "Reconnecting to host…",
    pleaseSpeakPrefix: "Player #",
    pleaseSpeakSuffix: ", please speak",
    wolfPending: "Pending",
    wolfOut: "Eliminated",
    wolfEmptyTarget: "Target: Empty",
    wolfTargetPrefix: "Target: #",
    wolfFollowSuffix: " (Tap to follow)",
    submittedPrefix: "Submitted: ",
    abstainLabel: "Abstain / Skip",
    wolfConsensusHint: " (Editable until unanimous)",
    settleEditableHint: " (Editable until tally)",
    seerNightPrefix: "Night ",
    seerNightSuffix: " · #",
    seerWolfBadge: "Werewolf",
    seerGoodBadge: "Good",
    shieldPromptPrefix: "Hold here to peek at your role card",
    shieldPromptNotes: " & Seer notes",
    shieldPromptHint: "Masks immediately when released or unfocused",
    shieldWaitingTitle: "Waiting for host to deal roles",
    shieldWaitingHint: "Hold here once dealing starts to view your secret role",
    idleActionText: "No action needed right now. Follow the host tabletop cues.",
    gameOverTitle: "Match Results",
    goodWinsBadge: "Good Wins",
    wolfWinsBadge: "Wolves Win",
    goodCampWon: "Good Team Wins",
    wolfCampWon: "Werewolves Win",
    aiReviewPrefix: "AI Judge Review: ",
    unknownRole: "Unknown",
    dealConfirmTitle: "Confirm Role",
    dealSeen: "Viewed",
    dealHoldPrompt: "Peek above first",
    dealConfirmDescSeen: "Once you've memorized your role, confirm below.",
    dealConfirmDescPrompt: "Hold the privacy card above to view your role, then confirm here.",
    submitting: "Submitting…",
    dealConfirmBtn: "I Memorized My Role",
    sheriffSignupTitle: "Sheriff Election",
    signedUp: "Running",
    notSignedUp: "Not Running",
    sheriffSignupDesc: "The Sheriff holds a 1.5x vote weight and speaks last during the day.",
    cancelSignupBtn: "Withdraw Candidacy",
    signupSheriffBtn: "Run for Sheriff",
    sheriffDropTitle: "Drop Out of Sheriff Race",
    sheriffDropDesc: "Withdraw from the Sheriff race immediately.",
    sheriffDropBtn: "Drop Out",
    seerResultTitle: "Inspection Result",
    seerResultWolf: " · Werewolf",
    seerResultGood: " · Good (Cleared)",
    seerResultSavedNote: "Saved to your Seer notes. Close your eyes after confirming.",
    seerFinishBtn: "Got It · Close Eyes",
    witchTitle: "Witch's Potions",
    antidoteReady: "Antidote Ready",
    antidoteEmpty: "Antidote Used",
    poisonReady: "Poison ×1",
    poisonEmpty: "Poison Used",
    witchVictimPrefix: "Attacked tonight: #",
    witchVictimSuffix: "",
    witchNoAttack: "No one was attacked tonight",
    witchAntidoteUsed: "Antidote already used; victim hidden",
    witchSaveBtnPrefix: "Use Antidote on #",
    witchSaveBtnSuffix: "",
    witchPoisonPrompt: "Or select a living player to poison:",
    witchPoisonPickPrefix: "Poison #",
    witchPoisonPickSuffix: "",
    witchPoisonConfirmPrefix: "Confirm Poison on #",
    witchPoisonConfirmSuffix: "",
    witchSkipBtn: "Use Nothing & Close Eyes",
    guardTitle: "Guard: Choose Target",
    wolfTitle: "Werewolves: Pick Target",
    seerTitle: "Seer: Inspect Player",
    voteTitle: "Secret Ballot",
    hunterTitle: "Hunter's Last Shot",
    sheriffTransferTitle: "Pass Sheriff Badge",
    whiteWolfDragTitle: "White Wolf King Drag",
    votedCountPrefix: "Voted ",
    guardWarnPrefix: "Protected #",
    guardWarnSuffix: " last night (cannot repeat consecutively)",
    confirmSubmitBtn: "Confirm",
    collectingBallotsTitle: "Collecting Ballots",
    collectingBallotsWait: "You do not vote in this round. Waiting for eligible voters.",
    explodeTitle: "Werewolf Day Tactic",
    explodeCaution: "Caution",
    explodeConfirmDesc: "Self-explode now to end the day and enter night immediately?",
    cancelBtn: "Cancel",
    explodeConfirmBtn: "Confirm Self-Explode",
    explodeArmBtn: "Self-Explode",
    intelAlivePrefix: "Tabletop · Alive ",
    hideLogBtn: "Hide Log",
    publicLogBtn: "Public Log",
    noPublicEvents: "No public events yet.",
    idiotTag: " Id",
    logDayPrefix: "[Day ",
    logDaySuffix: "] ",
    authExpiredMsg: "Seat session expired. Please claim your seat again.",
    reconnectingMsg: "Reconnecting to host…",
    langToggleLabel: "中文",
  },
};

export function buildCompanionLocalizedMaps() {
  const roles = { "zh-CN": {} as Record<string, string>, "en-US": {} as Record<string, string> };
  const roleHints = { "zh-CN": {} as Record<string, string>, "en-US": {} as Record<string, string> };
  const phases = { "zh-CN": {} as Record<string, string>, "en-US": {} as Record<string, string> };
  for (const [key, val] of Object.entries(WEREWOLF_ROLE_LABELS)) {
    roles["zh-CN"][key] = val["zh-CN"];
    roles["en-US"][key] = val["en-US"];
  }
  for (const [key, val] of Object.entries(WEREWOLF_ROLE_HINTS)) {
    roleHints["zh-CN"][key] = val["zh-CN"];
    roleHints["en-US"][key] = val["en-US"];
  }
  for (const [key, val] of Object.entries(WEREWOLF_PHASE_LABELS)) {
    phases["zh-CN"][key] = val["zh-CN"];
    phases["en-US"][key] = val["en-US"];
  }
  return { roles, roleHints, phases };
}
