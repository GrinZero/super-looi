import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  WEREWOLF_PHASE_LABELS,
  WEREWOLF_PLUGIN_ID,
  WEREWOLF_PRESET_LABELS,
  WEREWOLF_ROLE_LABELS,
  type WerewolfCommand,
  type WerewolfPublicState,
  type WerewolfRole,
} from "../plugins/werewolf-judge/contracts.js";
import {
  WerewolfEngine,
  WerewolfRuleError,
} from "../plugins/werewolf-judge/runtime/engine.js";
import { werewolfJudgeDefinition } from "../plugins/werewolf-judge/runtime/index.js";
import { LanCompanionController } from "../plugins/werewolf-judge/runtime/lan-companion.js";
import {
  buildPresetRules,
  validateRulesConfig,
} from "../plugins/werewolf-judge/runtime/presets.js";
import { PluginHost } from "../runtime/plugins/host.js";
import type { LanHttpRequest } from "../runtime/plugins/contracts.js";

const CJK_RE = /[\u4e00-\u9fff]/;

function assertNoChinese(value: unknown, path = "root"): void {
  if (typeof value === "string") {
    assert.equal(
      CJK_RE.test(value),
      false,
      `Unexpected Chinese characters at ${path}: ${JSON.stringify(value)}`,
    );
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoChinese(value[i], `${path}[${i}]`);
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (k === "portraitDataUri") continue;
      assertNoChinese(v, `${path}.${k}`);
    }
  }
}

function makeReq(
  method: "GET" | "POST",
  path: string,
  options?: { query?: Record<string, string>; body?: unknown; bodyText?: string },
): LanHttpRequest {
  return {
    method,
    path,
    query: options?.query ?? {},
    headers: {},
    bodyText:
      options?.bodyText !== undefined
        ? options.bodyText
        : options?.body !== undefined
          ? JSON.stringify(options.body)
          : "",
    remoteAddr: "192.168.31.100",
  };
}

test("en-US WerewolfEngine full 12P Guard match flow, sheriff runoff, hunter shot, and replay emit zero Chinese", () => {
  for (const role of Object.keys(WEREWOLF_ROLE_LABELS) as WerewolfRole[]) {
    assertNoChinese(WEREWOLF_ROLE_LABELS[role]["en-US"], `role.${role}`);
  }
  for (const [id, labels] of Object.entries(WEREWOLF_PRESET_LABELS)) {
    assertNoChinese(labels["en-US"], `preset.${id}`);
  }
  for (const [phase, labels] of Object.entries(WEREWOLF_PHASE_LABELS)) {
    assertNoChinese(labels["en-US"], `phase.${phase}`);
  }

  const badRules = {
    ...buildPresetRules("9p_standard"),
    presetId: "custom" as const,
    roleCounts: {
      werewolf: 3,
      white_wolf_king: 0,
      seer: 0,
      witch: 0,
      hunter: 0,
      guard: 0,
      idiot: 0,
      villager: 6,
    },
  };
  const invalid = validateRulesConfig(badRules, "en-US");
  assert.equal(invalid.valid, false);
  assert.match(invalid.reason ?? "", /Special Roles|Villagers|Slaughter-All/i);
  assertNoChinese(invalid.reason, "validateRulesConfig.reason");

  const fixedRoles: Readonly<Record<number, WerewolfRole>> = {
    1: "white_wolf_king",
    2: "werewolf",
    3: "werewolf",
    4: "werewolf",
    5: "seer",
    6: "witch",
    7: "hunter",
    8: "guard",
    9: "villager",
    10: "villager",
    11: "villager",
    12: "villager",
  };

  const engine = new WerewolfEngine({
    locale: "en-US",
    initialRules: buildPresetRules("12p_guard"),
  });

  const lobbySpeech = engine.openLobby("12p_guard");
  assertNoChinese(lobbySpeech, "lobbySpeech");
  const initPublic = engine.projectPublicState({
    dealingFaceAligned: false,
    previewSessionId: null,
    visionAvailable: false,
    lan: {
      active: false,
      baseUrl: null,
      lanIpv4: null,
      port: null,
      claimedSeats: [],
      error: null,
    },
    hostPaused: false,
  });
  assert.equal(initPublic.seats[0]!.nickname, "Player 1");
  engine.setSeatNickname(5, "Alice");

  engine.startDealing({ fixedRolesBySeat: fixedRoles });
  for (let seat = 1; seat <= 12; seat += 1) {
    engine.confirmSeatDealt(seat);
  }
  const night1Start = engine.beginFirstNight();
  assertNoChinese(night1Start, "night1Start");
  const night1Turn = engine.advanceFromNightIntro();
  assertNoChinese(night1Turn, "night1Turn");

  // Guard protects Seat 5; Wolves bite Seat 5 (saved by Guard -> peaceful); Witch skips; Seer checks Seat 1
  engine.submitGuardAction(5, 8);
  engine.submitWolfAction(5);
  engine.submitWitchAction({ save: false, poisonTargetSeat: null });
  const seerCheck = engine.submitSeerCheck(1);
  assert.equal(seerCheck.isWolf, true);
  const dawn1 = engine.finishSeerTurn();
  assert.equal(engine.getPhase(), "sheriff_election");
  assertNoChinese(dawn1, "dawn1");

  // Sheriff election: Seats 5 & 7 sign up -> tie -> runoff -> elect Seat 5
  engine.toggleSheriffCandidate(5);
  engine.toggleSheriffCandidate(7);
  engine.lockSheriffCandidates();
  engine.advanceSpeaker();
  engine.advanceSpeaker(); // enters voting among 1..4, 6, 8..12 (10 voters)
  for (const v of [1, 2, 3, 4, 6]) engine.castVote(v, 5);
  for (const v of [8, 9, 10, 11, 12]) engine.castVote(v, 7);
  const tieRes = engine.finalizeVotes();
  assert.equal(engine.getPhase(), "sheriff_election");
  assertNoChinese(tieRes, "sheriffTie");
  engine.advanceSpeaker();
  engine.advanceSpeaker();
  for (const v of [1, 2, 3, 4, 6, 8]) engine.castVote(v, 5);
  for (const v of [9, 10, 11, 12]) engine.castVote(v, 7);
  const elected = engine.finalizeVotes();
  assert.equal(engine.getPhase(), "day_discussion");
  assertNoChinese(elected, "sheriffElected");

  // Day discussion -> Exile Wolf 2 -> Night 2 -> test consecutive guard error in English
  engine.startVoting();
  for (let v = 1; v <= 12; v += 1) {
    engine.castVote(v, 2);
  }
  const exile2 = engine.finalizeVotes();
  assertNoChinese(exile2, "exileWolf2");
  if (engine.getPhase() === "leave_resolution") {
    engine.finishLastWords();
  }
  assert.equal(engine.getPhase(), "night_intro");
  engine.advanceFromNightIntro();
  assert.equal(engine.getPhase(), "night_guard");

  assert.throws(
    () => engine.submitGuardAction(5, 8),
    (err: unknown) =>
      err instanceof WerewolfRuleError &&
      err.code === "ERR_WEREWOLF_CONSECUTIVE_GUARD" &&
      !CJK_RE.test(err.reason),
  );

  // Night 2: Guard 9; Wolves bite Hunter 7 -> Dawn -> Hunter shoots Wolf 3!
  engine.submitGuardAction(9, 8);
  engine.submitWolfAction(7);
  engine.submitWitchAction({ save: false, poisonTargetSeat: null });
  engine.submitSeerCheck(3);
  engine.finishSeerTurn();
  if (engine.getPhase() === "dawn_announce") {
    engine.acknowledgeDawn();
  }
  assert.equal(engine.getPhase(), "leave_resolution");
  const shot = engine.resolveHunterShot(3, 7);
  assertNoChinese(shot, "hunterShot");
  if (engine.getPhase() === "leave_resolution") {
    engine.finishLastWords();
  }

  // Day 2: Exile Wolf 4 then Night 3 Witch poisons White Wolf King 1 -> Good wins!
  if (engine.getPhase() === "day_discussion") {
    engine.startVoting();
    const pubDay2 = engine.projectPublicState({
      dealingFaceAligned: false,
      previewSessionId: null,
      visionAvailable: false,
      lan: {
        active: false,
        baseUrl: null,
        lanIpv4: null,
        port: null,
        claimedSeats: [],
        error: null,
      },
      hostPaused: false,
    });
    for (const s of pubDay2.seats.filter((x) => x.alive).map((x) => x.seat)) {
      engine.castVote(s, 4);
    }
    engine.finalizeVotes();
    if (engine.getPhase() === "leave_resolution") {
      engine.finishLastWords();
    }
  }
  // Night 3: Poison White Wolf King 1!
  if (engine.getPhase() === "night_intro") {
    engine.advanceFromNightIntro();
  }
  engine.submitGuardAction(null, 8);
  engine.submitWolfAction(null);
  engine.submitWitchAction({ save: false, poisonTargetSeat: 1 });
  engine.submitSeerCheck(9);
  engine.finishSeerTurn();

  assert.equal(engine.getPhase(), "game_over");
  const finalState = engine.projectPublicState({
    dealingFaceAligned: false,
    previewSessionId: null,
    visionAvailable: false,
    lan: {
      active: false,
      baseUrl: null,
      lanIpv4: null,
      port: null,
      claimedSeats: [],
      error: null,
    },
    hostPaused: false,
  });
  assert.equal(finalState.winner, "good");
  assertNoChinese(finalState, "finalPublicState");
  assertNoChinese(engine.exportMatchBattleReportForAi(), "aiBattleReport");
  assertNoChinese(engine.exportCompletedMatch(), "completedMatchRecord");
});

test("werewolfJudgeDefinition supports live en-US <-> zh-CN switching, persistence, English voice tools, night silence, and MVP prompt", async () => {
  const fixedRoles: Readonly<Record<number, WerewolfRole>> = {
    1: "werewolf",
    2: "werewolf",
    3: "seer",
    4: "witch",
    5: "villager",
    6: "villager",
  };
  const db = new DatabaseSync(":memory:");
  const prompts: string[] = [];

  const createHost = () =>
    new PluginHost(
      db,
      [
        werewolfJudgeDefinition({
          sleep: async () => {},
          nightIntroDelayMs: 0,
          speakerTickMs: 250,
          fixedRolesBySeat: fixedRoles,
        }),
      ],
      {
        aiBridge: {
          speak: async () => ({ completed: true }),
          runBackgroundTask: async ({ prompt }) => {
            prompts.push(prompt);
            return {
              taskId: "en-mvp-1",
              answer: "MVP: Alice (Player 2) couldn't survive Seer Player 3's sharp read!",
            };
          },
        },
      },
    );

  let host = createHost();
  await host.startAll();
  try {
    const send = (cmd: WerewolfCommand) =>
      host.sendCommand<WerewolfCommand, unknown>(WEREWOLF_PLUGIN_ID, cmd);
    const read = () => host.snapshot(WEREWOLF_PLUGIN_ID).state as WerewolfPublicState;

    await send({ type: "open_lobby", presetId: "6p_joy" });
    assert.equal(read().locale, "zh-CN");
    assert.equal(read().seats[0]!.nickname, "1号玩家");

    await send({ type: "set_seat_nickname", seat: 2, nickname: "Alice" });
    await send({ type: "set_locale", locale: "en-US" });
    assert.equal(read().locale, "en-US");
    assert.equal(read().seats[0]!.nickname, "Player 1");
    assert.equal(read().seats[1]!.nickname, "Alice");
    assertNoChinese(read(), "switchedToEnglishLobby");

    // Advance to night_wolf before restarting to verify persisted locale & resumable summary
    await send({ type: "start_dealing" });
    for (let s = 1; s <= 6; s += 1) {
      await send({ type: "confirm_seat_dealt", seat: s });
    }
    await send({ type: "begin_first_night" });
    const nightDeadline = Date.now() + 200;
    while (read().phase === "night_intro" && Date.now() < nightDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(read().phase, "night_wolf");

    const nightGuard = await host.ai.evaluateUserTurn({
      channel: "voice",
      text: "Hey judge, who are the werewolves?",
    });
    assert.equal(nightGuard?.decision, "block");
    assert.equal(nightGuard?.spokenReply, "It's nighttime—please stay quiet.");
  } finally {
    await host.close();
  }

  // Reboot PluginHost on same DB -> must restore locale_v1 === "en-US" & English resumable metadata
  host = createHost();
  await host.startAll();
  try {
    const send = (cmd: WerewolfCommand) =>
      host.sendCommand<WerewolfCommand, unknown>(WEREWOLF_PLUGIN_ID, cmd);
    const read = () => host.snapshot(WEREWOLF_PLUGIN_ID).state as WerewolfPublicState;

    assert.equal(read().locale, "en-US");
    assert.equal(read().hostPaused, true);
    assert.equal(read().seats[0]!.nickname, "Player 1");
    assert.equal(read().seats[1]!.nickname, "Alice");
    const resumable = host.stage.activeResumable();
    assert.equal(resumable?.title, "Werewolf");
    assert.equal(resumable?.badgeText, "Resume");
    assertNoChinese(resumable, "resumableEnglish");
    assertNoChinese(read(), "restoredEnglishState");

    await send({ type: "resume_stage", locale: "en-US" });
    await send({ type: "submit_wolf_action", targetSeat: null });
    await send({ type: "submit_witch_action", save: false, poisonTargetSeat: 1 });
    await send({ type: "submit_seer_check", targetSeat: 2 });
    await send({ type: "finish_seer_turn" });
    if (read().phase === "leave_resolution") {
      await send({ type: "finish_last_words" });
    }
    assert.equal(read().phase, "day_discussion");

    const ctxTurn = await host.ai.assembleTurn({
      channel: "task",
      userText: "Summarize the public board",
    });
    const combinedCtx = ctxTurn.contextBlocks.map((b) => b.text).join("\n");
    assert.match(combinedCtx, /\[Werewolf Public State\]/);
    assertNoChinese(combinedCtx, "dayPublicContext");

    await send({ type: "start_voting" });
    for (const voter of [3, 4, 5, 6]) {
      await send({ type: "cast_on_device_vote", voterSeat: voter, targetSeat: 2 });
    }
    await send({ type: "finalize_votes" });

    const mvpWait = Date.now() + 300;
    while (read().aiMvpReview.status !== "ready" && Date.now() < mvpWait) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(read().phase, "game_over");
    assert.equal(prompts.length, 1);
    assertNoChinese(prompts[0], "aiMvpPrompt");

    // Voice tool werewolf_open_lobby can open cleanly in zh-CN when language parameter is provided
    await send({ type: "exit_to_idle" });
    const openTool = host.ai.voiceTools().find((t) => t.name === "werewolf_open_lobby");
    assert.ok(openTool);
    await openTool.execute(
      { presetId: "9p_standard", language: "zh-CN" },
      { sessionId: "s-voice-zh", signal: new AbortController().signal },
    );
    assert.equal(read().locale, "zh-CN");
    assert.equal(read().seats[0]!.nickname, "1号玩家");
  } finally {
    await host.close();
  }
});

test("LanCompanionController serves English HTML/API/errors in en-US and supports query lang override", async () => {
  const fixedRoles: Readonly<Record<number, WerewolfRole>> = {
    1: "werewolf",
    2: "werewolf",
    3: "seer",
    4: "witch",
    5: "villager",
    6: "villager",
  };
  const engine = new WerewolfEngine({
    locale: "en-US",
    initialRules: buildPresetRules("6p_joy", { surfaceMode: "lan_companion" }),
    fixedRolesBySeat: fixedRoles,
  });
  engine.openLobby("6p_joy");
  engine.setSeatNickname(2, "Bob");

  const controller = new LanCompanionController({
    engine,
    getLocale: () => engine.getLocale(),
    onClaimsChanged: () => {},
    onAuthenticatedAction: () => {},
  });

  const htmlRes = await controller.handleHttpRequest(makeReq("GET", "/"));
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.body, /<html lang="en-US">/);
  assert.match(htmlRes.body, /<title>LOOI Werewolf Companion<\/title>/);
  assert.match(htmlRes.body, /Connecting to LOOI Judge LAN room/);
  assert.match(htmlRes.body, /"zh-CN":/);
  assert.match(htmlRes.body, /"en-US":/);

  const lobbyEn = await controller.handleHttpRequest(makeReq("GET", "/api/lobby"));
  assert.equal(lobbyEn.status, 200);
  const lobbyJson = JSON.parse(lobbyEn.body) as Record<string, unknown>;
  assert.equal(lobbyJson.locale, "en-US");
  assert.equal(lobbyJson.boardLabel, "6-Player Classic");
  assert.match(String(lobbyJson.roleSummary), /Werewolf×2/);
  assert.match(String(lobbyJson.roleSummary), /Seer×1/);
  assert.equal((lobbyJson.seats as Array<{ nickname: string }>)[0]!.nickname, "Player 1");
  assert.equal((lobbyJson.seats as Array<{ nickname: string }>)[1]!.nickname, "Bob");
  assertNoChinese(lobbyJson, "lanLobbyEn");

  // Query override (?lang=zh-CN) allows instant toggle to Chinese on companion page while keeping custom names
  const lobbyZh = await controller.handleHttpRequest(
    makeReq("GET", "/api/lobby", { query: { lang: "zh-CN" } }),
  );
  const lobbyZhJson = JSON.parse(lobbyZh.body) as {
    locale: string;
    boardLabel: string;
    seats: Array<{ nickname: string }>;
  };
  assert.equal(lobbyZhJson.locale, "zh-CN");
  assert.equal(lobbyZhJson.boardLabel, "6人欢乐屠城");
  assert.equal(lobbyZhJson.seats[0]!.nickname, "1号玩家");
  assert.equal(lobbyZhJson.seats[1]!.nickname, "Bob");

  // Claim + private state in en-US
  const claimRes = await controller.handleHttpRequest(
    makeReq("POST", "/api/claim", { body: { seat: 3 } }),
  );
  assert.equal(claimRes.status, 200);
  const claimJson = JSON.parse(claimRes.body) as {
    seatToken: string;
    view: Record<string, unknown>;
  };
  assertNoChinese(claimJson.view, "lanClaimViewEn");

  const dupClaim = await controller.handleHttpRequest(
    makeReq("POST", "/api/claim", { body: { seat: 3 } }),
  );
  assert.equal(dupClaim.status, 403);
  const dupJson = JSON.parse(dupClaim.body) as { code: string; reason: string };
  assert.equal(dupJson.code, "ERR_LAN_SEAT_ALREADY_CLAIMED");
  assertNoChinese(dupJson.reason, "lanDupClaimReason");

  const badAuth = await controller.handleHttpRequest(
    makeReq("GET", "/api/state", { query: { seat: "3", token: "wrong" } }),
  );
  assert.equal(badAuth.status, 401);
  assertNoChinese(JSON.parse(badAuth.body), "lanUnauthorized");

  const badJson = await controller.handleHttpRequest(
    makeReq("POST", "/api/action", { bodyText: "{not-json" }),
  );
  assert.equal(badJson.status, 400);
  const badJsonBody = JSON.parse(badJson.body) as { code: string; reason: string };
  assert.equal(badJsonBody.code, "ERR_LAN_INVALID_JSON");
  assertNoChinese(badJsonBody.reason, "lanBadJson");

  const notFound = await controller.handleHttpRequest(makeReq("GET", "/api/unknown"));
  assert.equal(notFound.status, 404);
  assertNoChinese(JSON.parse(notFound.body), "lan404");

  const stateRes = await controller.handleHttpRequest(
    makeReq("GET", "/api/state", { query: { seat: "3", token: claimJson.seatToken } }),
  );
  assert.equal(stateRes.status, 200);
  assertNoChinese(JSON.parse(stateRes.body), "lanStateEn");
});
