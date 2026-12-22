export function buildCompanionViewFunctions(): string {
  return `  function renderRoleShield() {
    const shield = document.getElementById("role-shield");
    const body = document.getElementById("role-shield-body");
    if (!shield || !body || !view) return;
    const s = S();
    const myLabel = view.myRole ? roleLabel(view.myRole) : view.myRoleLabel;
    const myHint = view.myRole ? roleHint(view.myRole) : view.myRoleHint;
    const seerNotes = peekingRole && Array.isArray(view.mySeerHistory) ? view.mySeerHistory : [];
    const shieldKey = JSON.stringify({ peekingRole, loc: activeLocale(), role: view.myRole, label: myLabel, notes: seerNotes });
    if (shieldKey === lastShieldKey) return;
    lastShieldKey = shieldKey;

    if (peekingRole && myLabel) {
      shield.className = "shield open " + roleFactionClass(view.myRole);
      const notesHtml = seerNotes.length > 0
        ? '<div class="pack-list" style="margin-top:10px;text-align:left">' +
            seerNotes.map(n =>
              '<div class="note-item">' +
                '<span>' + esc(s.seerNightPrefix) + Number(n.day) + esc(s.seerNightSuffix) + Number(n.targetSeat) + esc(s.seatBtnSuffix) + '</span>' +
                '<span class="badge ' + (n.isWolf ? 'rose' : 'sage') + '">' + esc(n.isWolf ? s.seerWolfBadge : s.seerGoodBadge) + '</span>' +
              '</div>'
            ).join('') +
          '</div>'
        : '';
      body.innerHTML = '<div class="role-title">' + esc(myLabel) + '</div><p style="color:var(--fg)">' + esc(myHint || "") + '</p>' + notesHtml;
    } else {
      shield.className = "shield";
      body.innerHTML = myLabel
        ? '<strong>' + esc(s.shieldPromptPrefix) + '</strong><p>' + esc(s.shieldPromptHint) + '</p>'
        : '<strong>' + esc(s.shieldWaitingTitle) + '</strong><p>' + esc(s.shieldWaitingHint) + '</p>';
    }
  }

  function renderHeaderAndCue() {
    if (!view) return;
    const s = S();
    const isNight = isNightPhase(view.phase);
    document.body.className = view.phase === "night_wolf" ? "night wolf-night" : (isNight ? "night" : "");
    const dot = document.getElementById("conn-dot");
    if (dot) dot.className = connState === "online" ? "dot" : (connState === "reconnecting" ? "dot warn" : "dot err");
    const lt = document.getElementById("lang-toggle");
    if (lt) lt.textContent = s.langToggleLabel;
    const title = document.getElementById("seat-title");
    if (title) {
      title.textContent = "#" + Number(view.seat) + " " + (view.nickname || "") +
        (view.isSheriff ? s.sheriffTag : "") + (!view.alive ? s.eliminatedTag : "");
    }
    const badge = document.getElementById("phase-badge");
    if (badge) {
      badge.className = isNight ? "badge mist" : (view.phase === "game_over" ? "badge sage" : "badge");
      const unit = isNight ? s.nightUnit : s.dayUnit;
      const dayLabel = s.dayPrefix ? (s.dayPrefix + Number(view.day) + unit) : (unit + Number(view.day));
      const dayPart = view.day > 0 ? (dayLabel + " · ") : "";
      badge.textContent = dayPart + phaseLabel(view.phase, view.phaseLabel);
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
          ? (s.speakingPrefix + Number(view.speakingSeat) + s.seatBtnSuffix)
          : (connState === "online" ? s.judgeLabel : s.reconnectingHost);
        cueRight.textContent = hasSpeaker ? (s.leftTimePrefix + formatMmSs(view.speakingRemainingSec)) : "";
        cueText.textContent = speech || (hasSpeaker ? (s.pleaseSpeakPrefix + Number(view.speakingSeat) + s.pleaseSpeakSuffix) : "");
      } else { cue.classList.add("hidden"); }
    }
    const errEl = document.getElementById("seat-error");
    if (errEl) errEl.textContent = errorMsg || "";
  }

  function renderWolfPackHtml(teammates) {
    if (!Array.isArray(teammates) || teammates.length === 0) return "";
    const s = S();
    return '<div class="pack-list">' +
      teammates.map(w => {
        const roleTag = roleLabel(w.role);
        let targetText = s.wolfPending;
        let syncAttr = "";
        if (!w.alive) targetText = s.wolfOut;
        else if (w.selectedTarget === null) { targetText = s.wolfEmptyTarget; }
        else if (typeof w.selectedTarget === "number") {
          targetText = s.wolfTargetPrefix + Number(w.selectedTarget) + s.wolfFollowSuffix;
          syncAttr = ' data-sync-wolf="' + Number(w.selectedTarget) + '"';
        }
        return '<div class="pack-item' + (syncAttr ? ' syncable' : '') + '"' + syncAttr + '>' +
          '<span>#' + Number(w.seat) + ' · ' + esc(roleTag) + '</span>' +
          '<span class="badge ' + (typeof w.selectedTarget === "number" ? "rose" : "muted") + '">' + esc(targetText) + '</span></div>';
      }).join('') + '</div>';
  }

  function renderSubmittedBanner(p) {
    if (!p || !p.alreadySubmitted) return "";
    const s = S();
    const picked = p.selectedTargetSeat == null ? s.abstainLabel : seatTag(p.selectedTargetSeat);
    const hint = p.kind === "wolf_consensus" ? s.wolfConsensusHint : s.settleEditableHint;
    return '<div class="status-pill">' + esc(s.submittedPrefix + picked + hint) + '</div>';
  }

  function renderActionZone() {
    const zone = document.getElementById("action-zone");
    const heading = document.getElementById("action-heading");
    const subbadge = document.getElementById("action-subbadge");
    const card = document.getElementById("action-card");
    if (!zone || !view) return;
    const s = S();
    const nextKey = JSON.stringify({ loc: activeLocale(), phase: view.phase, sub: view.sheriffSubphase, day: view.day, alive: view.alive, p: view.actionPrompt, vc: view.votedCount, evc: view.eligibleVoterCount, w: view.winner, wr: view.winReason, mvp: view.aiMvpReviewText, seats: view.phase === "game_over" ? view.seats : null, sawDealRole, draftTarget, actionPending });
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

    let titleText = s.actionHeadingDefault;
    let subText = "";
    let actionHtml = '<p>' + esc(s.idleActionText) + '</p>';

    if (view.phase === "game_over") {
      titleText = s.gameOverTitle;
      subText = view.winner === "good" ? s.goodWinsBadge : s.wolfWinsBadge;
      const rosterHtml = '<div class="roster-grid">' + (view.seats || []).map(st => {
        const rn = st.revealedRole ? roleLabel(st.revealedRole) : s.unknownRole;
        const isW = st.revealedRole === "werewolf" || st.revealedRole === "white_wolf_king";
        return '<div class="roster-item"><span>#' + Number(st.seat) + ' ' + esc(st.nickname) + (st.isSheriff ? '★' : '') + '</span>' +
          '<span class="badge ' + (isW ? 'rose' : 'sage') + '">' + esc(rn) + '</span></div>';
      }).join('') + '</div>';
      actionHtml = '<div class="shield open ' + (view.winner === "good" ? "faction-good" : "faction-wolf") + '">' +
        '<div class="role-title">' + esc(view.winner === "good" ? s.goodCampWon : s.wolfCampWon) + '</div>' +
        '<p style="color:var(--fg)">' + esc(view.winReason || "") + '</p></div>' +
        (view.aiMvpReviewText ? '<div class="cue-bar" style="margin-top:10px">' + esc(s.aiReviewPrefix + view.aiMvpReviewText) + '</div>' : '') + rosterHtml;
    } else if (p) {
      const dis = actionPending ? ' disabled' : '';
      if (p.kind === "confirm_deal") {
        titleText = s.dealConfirmTitle;
        subText = sawDealRole ? s.dealSeen : s.dealHoldPrompt;
        actionHtml = '<p>' + esc(sawDealRole ? s.dealConfirmDescSeen : s.dealConfirmDescPrompt) + '</p>' +
          '<button class="primary" id="act-deal" style="margin-top:10px"' + (sawDealRole && !actionPending ? '' : ' disabled') + '>' + esc(actionPending ? s.submitting : s.dealConfirmBtn) + '</button>';
      } else if (p.kind === "sheriff_signup") {
        titleText = s.sheriffSignupTitle;
        subText = p.alreadySubmitted ? s.signedUp : s.notSignedUp;
        actionHtml = '<p>' + esc(s.sheriffSignupDesc) + '</p>' +
          '<button class="primary" id="act-signup" style="margin-top:10px"' + dis + '>' + esc(actionPending ? s.submitting : (p.alreadySubmitted ? s.cancelSignupBtn : s.signupSheriffBtn)) + '</button>';
      } else if (p.kind === "sheriff_drop") {
        titleText = s.sheriffDropTitle;
        actionHtml = '<p>' + esc(s.sheriffDropDesc) + '</p><button class="danger" id="act-drop" style="width:100%;margin-top:10px"' + dis + '>' + esc(actionPending ? s.submitting : s.sheriffDropBtn) + '</button>';
      } else if (p.kind === "seer_ack" && p.latestSeerResult) {
        titleText = s.seerResultTitle;
        const isW = p.latestSeerResult.isWolf;
        actionHtml = '<div class="shield open ' + (isW ? 'faction-wolf' : 'faction-good') + '">' +
          '<div class="role-title">' + esc(seatTag(p.latestSeerResult.targetSeat).replace(s.seatBtnSuffix, "") + (isW ? s.seerResultWolf : s.seerResultGood)) + '</div>' +
          '<p style="color:var(--fg)">' + esc(s.seerResultSavedNote) + '</p></div>' +
          '<button class="primary" id="act-seer-done" style="margin-top:10px"' + dis + '>' + esc(actionPending ? s.submitting : s.seerFinishBtn) + '</button>';
      } else if (p.kind === "witch_act" && p.witchInfo) {
        titleText = s.witchTitle;
        const wi = p.witchInfo;
        const potionBadges = '<div class="chip-row"><span class="badge ' + (wi.antidoteAvailable ? 'sage' : 'muted') + '">' + esc(wi.antidoteAvailable ? s.antidoteReady : s.antidoteEmpty) + '</span>' +
          '<span class="badge ' + (wi.canPoison ? 'rose' : 'muted') + '">' + esc(wi.canPoison ? s.poisonReady : s.poisonEmpty) + '</span></div>';
        const atk = wi.attackedSeat ? (s.witchVictimPrefix + Number(wi.attackedSeat) + s.witchVictimSuffix) : (wi.antidoteAvailable ? s.witchNoAttack : s.witchAntidoteUsed);
        actionHtml = potionBadges + '<div class="warn-pill">' + esc(atk) + '</div>' +
          (wi.canSave ? '<button class="primary" id="act-witch-save" style="margin-top:10px"' + dis + '>' + esc(actionPending ? s.submitting : (s.witchSaveBtnPrefix + Number(wi.attackedSeat) + s.witchSaveBtnSuffix)) + '</button>' : '') +
          (wi.canPoison ? '<p style="margin-top:10px">' + esc(s.witchPoisonPrompt) + '</p><div class="grid' + (p.selectableSeats.length > 9 ? ' cols-4' : '') + '">' + p.selectableSeats.map(st =>
            '<button class="' + (draftTarget === st ? 'selected-rose' : '') + '" data-pick="' + Number(st) + '"' + dis + '>' + esc(s.witchPoisonPickPrefix + Number(st) + s.witchPoisonPickSuffix) + '</button>'
          ).join('') + '</div>' +
          (draftTarget ? '<button class="danger" id="act-witch-poison" style="width:100%;margin-top:10px"' + dis + '>' + esc(actionPending ? s.submitting : (s.witchPoisonConfirmPrefix + Number(draftTarget) + s.witchPoisonConfirmSuffix)) + '</button>' : '') : '') +
          '<button id="act-witch-skip" style="width:100%;margin-top:8px"' + dis + '>' + esc(actionPending ? s.submitting : s.witchSkipBtn) + '</button>';
      } else {
        const kindTitles = { guard_pick: s.guardTitle, wolf_consensus: s.wolfTitle, seer_check: s.seerTitle, vote_ballot: s.voteTitle, hunter_shoot: s.hunterTitle, sheriff_transfer: s.sheriffTransferTitle, white_wolf_drag: s.whiteWolfDragTitle };
        titleText = kindTitles[p.kind] || s.actionHeadingDefault;
        if (p.kind === "vote_ballot" && view.eligibleVoterCount > 0) subText = s.votedCountPrefix + Number(view.votedCount) + "/" + Number(view.eligibleVoterCount);
        const activePick = draftTarget !== null ? draftTarget : (p.alreadySubmitted ? p.selectedTargetSeat : null);
        const isRosePick = p.kind === "wolf_consensus" || p.kind === "hunter_shoot" || p.kind === "white_wolf_drag";
        const guardWarn = p.kind === "guard_pick" && p.lastGuardedSeat ? '<div class="warn-pill">' + esc(s.guardWarnPrefix + Number(p.lastGuardedSeat) + s.guardWarnSuffix) + '</div>' : '';
        const voteProg = p.kind === "vote_ballot" && view.eligibleVoterCount > 0 ? '<div class="progress-track"><div class="progress-fill" style="width:' + Math.round((view.votedCount / view.eligibleVoterCount) * 100) + '%"></div></div>' : '';
        actionHtml = guardWarn + voteProg + (p.kind === "wolf_consensus" ? renderWolfPackHtml(p.wolfTeammates) : '') + renderSubmittedBanner(p) +
          '<div class="grid' + (p.selectableSeats.length > 9 ? ' cols-4' : '') + '">' + p.selectableSeats.map(st =>
            '<button class="' + (activePick === st ? (isRosePick ? 'selected-rose' : 'selected') : '') + '" data-pick="' + Number(st) + '"' + dis + '>' + esc(seatTag(st)) + '</button>'
          ).join('') + '</div><div class="row" style="margin-top:10px">' +
          (p.canSkip ? '<button id="act-skip" style="flex:1"' + dis + '>' + esc(s.abstainLabel) + '</button>' : '') +
          '<button class="primary" id="act-submit" style="flex:2"' + (draftTarget === null || actionPending ? ' disabled' : '') + '>' + esc(actionPending ? s.submitting : s.confirmSubmitBtn) + '</button></div>';
      }
    } else if (view.phase === "day_voting" || view.phase === "day_pk_voting" || (view.phase === "sheriff_election" && (view.sheriffSubphase === "voting" || view.sheriffSubphase === "pk_voting"))) {
      titleText = s.collectingBallotsTitle;
      if (view.eligibleVoterCount > 0) {
        subText = Number(view.votedCount) + "/" + Number(view.eligibleVoterCount);
        actionHtml = '<p>' + esc(s.collectingBallotsWait) + '</p><div class="progress-track"><div class="progress-fill" style="width:' + Math.round((view.votedCount / view.eligibleVoterCount) * 100) + '%"></div></div>';
      }
    }
    if (heading) heading.textContent = titleText;
    if (subbadge) { if (subText) { subbadge.textContent = subText; subbadge.classList.remove("hidden"); } else { subbadge.classList.add("hidden"); } }
    zone.innerHTML = actionHtml;
    zone.querySelectorAll("[data-pick]").forEach(btn => { btn.onclick = () => { const picked = Number(btn.getAttribute("data-pick")); draftTarget = draftTarget === picked ? null : picked; lastActionKey = ""; renderActionZone(); }; });
    zone.querySelectorAll("[data-sync-wolf]").forEach(row => { row.onclick = () => { if (actionPending) return; draftTarget = Number(row.getAttribute("data-sync-wolf")); lastActionKey = ""; renderActionZone(); }; });
    const bind = (id, fn) => { const el = document.getElementById(id); if (el) el.onclick = fn; };
    bind("act-deal", () => sendAction({ action: "confirm_deal" }));
    bind("act-signup", () => sendAction({ action: "sheriff_toggle_signup" }));
    bind("act-drop", () => sendAction({ action: "sheriff_drop_out" }));
    bind("act-seer-done", () => sendAction({ action: "seer_finish" }));
    bind("act-witch-save", () => sendAction({ action: "witch_act", save: true, poisonTargetSeat: null }));
    bind("act-witch-poison", () => sendAction({ action: "witch_act", save: false, poisonTargetSeat: draftTarget }));
    bind("act-witch-skip", () => sendAction({ action: "witch_act", save: false, poisonTargetSeat: null }));
    bind("act-skip", () => { if (!p) return; const map = { guard_pick: "guard_pick", wolf_consensus: "wolf_vote", vote_ballot: "cast_vote", hunter_shoot: "hunter_shoot", sheriff_transfer: "sheriff_transfer", white_wolf_drag: "white_wolf_drag" }; if (map[p.kind]) sendAction({ action: map[p.kind], targetSeat: null }); });
    bind("act-submit", () => { if (!p || draftTarget === null) return; const map = { guard_pick: "guard_pick", wolf_consensus: "wolf_vote", seer_check: "seer_check", vote_ballot: "cast_vote", hunter_shoot: "hunter_shoot", sheriff_transfer: "sheriff_transfer", white_wolf_drag: "white_wolf_drag" }; if (map[p.kind]) sendAction({ action: map[p.kind], targetSeat: draftTarget }); });
  }

  function renderExplodeZone() {
    const zone = document.getElementById("explode-zone");
    if (!zone || !view) return;
    const s = S();
    const visible = Boolean(peekingRole && view.canSelfExplode);
    if (!visible) confirmExplodeArmed = false;
    const key = activeLocale() + ":" + String(visible) + ":" + String(confirmExplodeArmed) + ":" + String(actionPending);
    if (key === lastExplodeKey) return;
    lastExplodeKey = key;
    if (!visible) {
      zone.className = "hidden";
      zone.innerHTML = "";
      return;
    }
    const dis = actionPending ? " disabled" : "";
    zone.className = "explode-panel";
    zone.innerHTML = '<div class="row"><h2>' + esc(s.explodeTitle) + '</h2><span class="badge rose">' + esc(s.explodeCaution) + '</span></div>' +
      (confirmExplodeArmed
        ? '<p>' + esc(s.explodeConfirmDesc) + '</p><div class="row" style="margin-top:10px"><button id="act-explode-cancel" style="flex:1"' + dis + '>' + esc(s.cancelBtn) + '</button><button class="danger" id="act-explode-confirm" style="flex:2"' + dis + '>' + esc(actionPending ? s.submitting : s.explodeConfirmBtn) + '</button></div>'
        : '<button class="danger" id="act-explode-arm" style="width:100%;margin-top:10px"' + dis + '>' + esc(s.explodeArmBtn) + '</button>');
    const bind = (id, fn) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener("pointerdown", (e) => {
        if (actionPending || el.disabled) return;
        const pk = pointerKey(e);
        if (activeShieldPointers.has(pk)) return;
        e.stopPropagation();
        pendingExplodeTap = { id, pointerKey: pk };
      });
      el.addEventListener("pointercancel", (e) => {
        const pk = pointerKey(e);
        if (pendingExplodeTap && pendingExplodeTap.pointerKey === pk) pendingExplodeTap = null;
      });
      el.addEventListener("pointerup", (e) => {
        const pk = pointerKey(e);
        const match = pendingExplodeTap && pendingExplodeTap.id === id && pendingExplodeTap.pointerKey === pk;
        if (match) pendingExplodeTap = null;
        if (!match || actionPending || el.disabled || activeShieldPointers.has(pk)) return;
        e.preventDefault();
        e.stopPropagation();
        suppressExplodeClickUntil = Date.now() + 700;
        fn();
      });
      el.onclick = () => {
        if (Date.now() < suppressExplodeClickUntil || actionPending || el.disabled) return;
        fn();
      };
    };
    bind("act-explode-arm", () => { confirmExplodeArmed = true; lastExplodeKey = ""; renderExplodeZone(); });
    bind("act-explode-cancel", () => { confirmExplodeArmed = false; lastExplodeKey = ""; renderExplodeZone(); });
    bind("act-explode-confirm", () => sendAction({ action: "wolf_self_explode" }));
  }

  function renderIntelZone() {
    const card = document.getElementById("intel-card");
    if (!card || !view) return;
    const s = S();
    const key = JSON.stringify({ loc: activeLocale(), open: intelOpen, seats: view.seats, spk: view.speakingSeat, ev: (view.publicEvents || []).slice(-6).map(e => e.id) });
    if (key === lastIntelKey) return;
    lastIntelKey = key;
    const aliveSeats = (view.seats || []).filter(st => st.alive).length;
    const totalSeats = (view.seats || []).length;
    const seatChips = '<div class="chip-row">' + (view.seats || []).map(st => {
      const cls = !st.alive ? 'seat-chip out' : (view.speakingSeat === st.seat ? 'seat-chip speaking' : 'seat-chip');
      return '<span class="' + cls + '">#' + Number(st.seat) + (st.isSheriff ? '★' : '') + (st.idiotRevealed ? esc(s.idiotTag) : '') + '</span>';
    }).join('') + '</div>';
    const events = (view.publicEvents || []).slice(-6).reverse();
    const eventsHtml = intelOpen ? '<div class="event-log">' + (events.length > 0 ? events.map(ev => '<div class="event-item">' + esc(s.logDayPrefix + Number(ev.day) + s.logDaySuffix + ev.text) + '</div>').join('') : '<p>' + esc(s.noPublicEvents) + '</p>') + '</div>' : '';
    card.innerHTML = '<div class="row"><h2>' + esc(s.intelAlivePrefix) + aliveSeats + '/' + totalSeats + '</h2>' +
      '<button id="toggle-intel-btn" style="min-height:44px;padding:0 12px;font-size:12px;border-radius:999px">' + esc(intelOpen ? s.hideLogBtn : (s.publicLogBtn + ' (' + (view.publicEvents || []).length + ')')) + '</button></div>' + seatChips + eventsHtml;
    const btn = document.getElementById("toggle-intel-btn");
    if (btn) btn.onclick = () => { intelOpen = !intelOpen; lastIntelKey = ""; renderIntelZone(); };
  }

  function renderLobby() {
    ensureShell("lobby");
    const s = S();
    const lt = document.getElementById("lang-toggle");
    if (lt) lt.textContent = s.langToggleLabel;
    const boardEl = document.getElementById("lobby-board");
    if (boardEl) boardEl.textContent = (lobby && lobby.boardLabel) || s.joinBadge;
    const summaryEl = document.getElementById("lobby-summary");
    if (summaryEl) summaryEl.textContent = (lobby && lobby.roleSummary) ? (s.lobbySummaryPrefix + lobby.roleSummary + s.lobbySummarySuffix) : s.lobbySummaryFallback;
    const seats = (lobby && lobby.seats) || [];
    const grid = document.getElementById("lobby-seats");
    if (grid) {
      grid.className = seats.length > 9 ? "grid cols-4" : "grid";
      grid.innerHTML = seats.map(st =>
        '<button ' + (st.claimed || actionPending ? 'disabled' : '') + ' data-claim="' + Number(st.seat) + '">' +
        esc(seatTag(st.seat)) + '<br/><small style="color:var(--muted);font-weight:500">' + (st.claimed ? esc(s.claimedLabel) : esc(st.nickname)) + '</small></button>'
      ).join('');
      grid.querySelectorAll("[data-claim]").forEach(btn => { btn.onclick = () => claimSeat(Number(btn.getAttribute("data-claim"))); });
    }
    const errEl = document.getElementById("lobby-error");
    if (errEl) errEl.textContent = errorMsg || "";
  }`;
}
