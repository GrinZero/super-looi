import type { WerewolfLocale } from "../contracts.js";
import { buildCompanionLocalizedMaps, LAN_COMPANION_I18N } from "./lan-companion-i18n.js";
import { buildCompanionViewFunctions } from "./lan-companion-script-views.js";

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

export function buildCompanionClientScript(initialLocale: WerewolfLocale): string {
  const maps = buildCompanionLocalizedMaps();
  return `(() => {
  const STORE_KEY = "looi_werewolf_seat_v1";
  const LANG_KEY = "looi_werewolf_lang_v1";
  const I18N = ${safeInlineJson(LAN_COMPANION_I18N)};
  const ROLES = ${safeInlineJson(maps.roles)};
  const ROLE_HINTS = ${safeInlineJson(maps.roleHints)};
  const PHASES = ${safeInlineJson(maps.phases)};
  let hostLocale = ${safeInlineJson(initialLocale)};
  let userLocaleOverride = null;
  try {
    const savedLang = localStorage.getItem(LANG_KEY);
    if (savedLang === "zh-CN" || savedLang === "en-US") userLocaleOverride = savedLang;
  } catch {}
  function activeLocale() { return userLocaleOverride || hostLocale || "zh-CN"; }
  function S() { return I18N[activeLocale()] || I18N["zh-CN"]; }
  function roleLabel(role) { const l = activeLocale(); return (ROLES[l] && ROLES[l][role]) || role; }
  function roleHint(role) { const l = activeLocale(); return (ROLE_HINTS[l] && ROLE_HINTS[l][role]) || ""; }
  function phaseLabel(phase, fallback) { const l = activeLocale(); return (PHASES[l] && PHASES[l][phase]) || fallback || phase || ""; }
  function seatTag(n) { const s = S(); return s.seatBtnPrefix + Number(n) + s.seatBtnSuffix; }

  let session = null;
  try { session = JSON.parse(localStorage.getItem(STORE_KEY) || "null"); } catch {}
  let lobby = null;
  let view = null;
  let rev = 0;
  let shellMode = "loading";
  let peekingRole = false;
  let activeShieldPointers = new Set();
  let pendingExplodeTap = null;
  let suppressExplodeClickUntil = 0;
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

  function esc(val) {
    return String(val == null ? "" : val)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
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
  function toggleLanguage() {
    const next = activeLocale() === "en-US" ? "zh-CN" : "en-US";
    userLocaleOverride = next;
    try { localStorage.setItem(LANG_KEY, next); } catch {}
    document.documentElement.lang = next;
    document.title = S().htmlTitle;
    shellMode = "reset";
    lastActionKey = "";
    lastIntelKey = "";
    lastExplodeKey = "";
    lastShieldKey = "";
    render();
    refresh();
  }
  async function fetchWithTimeout(path, opts, timeoutMs) {
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      return await fetch(path, Object.assign({}, opts || {}, ctrl ? { signal: ctrl.signal } : {}));
    } finally { if (timer) clearTimeout(timer); }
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

  function pointerKey(e) {
    return e && e.pointerId != null ? e.pointerId : "__default__";
  }
  function isInsideExplodeZone(target) {
    return Boolean(target && typeof target.closest === "function" && target.closest("#explode-zone"));
  }
  function hideShieldNow() {
    activeShieldPointers.clear();
    pendingExplodeTap = null;
    if (!peekingRole) {
      if (confirmExplodeArmed) {
        confirmExplodeArmed = false;
        renderExplodeZone();
      }
      return;
    }
    peekingRole = false;
    confirmExplodeArmed = false;
    renderRoleShield();
    renderExplodeZone();
  }
  function ensureShell(nextMode) {
    if (shellMode === nextMode) return;
    shellMode = nextMode;
    lastActionKey = "";
    lastIntelKey = "";
    lastExplodeKey = "";
    lastShieldKey = "";
    const s = S();
    const root = document.getElementById("app");
    if (nextMode === "lobby") {
      root.innerHTML =
        '<div class="card tone-amber">' +
          '<div class="row"><h1>' + esc(s.headerTitle) + '</h1>' +
            '<div class="row-start"><button class="lang-btn" id="lang-toggle">' + esc(s.langToggleLabel) + '</button>' +
            '<span class="badge" id="lobby-board">' + esc(s.joinBadge) + '</span></div>' +
          '</div>' +
          '<p id="lobby-summary">' + esc(s.lobbySummaryFallback) + '</p>' +
          '<input id="nick-input" placeholder="' + esc(s.nickPlaceholder) + '" maxlength="12" autocomplete="off" />' +
          '<div class="grid" id="lobby-seats"></div>' +
          '<p class="toast" id="lobby-error"></p>' +
        '</div>';
      const lt = document.getElementById("lang-toggle");
      if (lt) lt.onclick = toggleLanguage;
      return;
    }
    if (nextMode === "seat") {
      root.innerHTML =
        '<div class="card" id="seat-card">' +
          '<div class="row">' +
            '<div class="row-start"><span class="dot" id="conn-dot"></span><h1 id="seat-title"></h1></div>' +
            '<div class="row-start"><button class="lang-btn" id="lang-toggle">' + esc(s.langToggleLabel) + '</button>' +
            '<span class="badge" id="phase-badge"></span></div>' +
          '</div>' +
          '<div class="cue-bar hidden" id="judge-cue">' +
            '<div class="cue-meta"><span id="cue-left"></span><span id="cue-right"></span></div>' +
            '<div id="cue-text"></div>' +
          '</div>' +
          '<div class="shield" id="role-shield">' +
            '<div id="role-shield-body"></div>' +
            '<div id="explode-zone" class="hidden"></div>' +
          '</div>' +
        '</div>' +
        '<div class="card" id="action-card">' +
          '<div class="row"><h2 id="action-heading">' + esc(s.actionHeadingDefault) + '</h2><span class="badge muted hidden" id="action-subbadge"></span></div>' +
          '<div id="action-zone"></div>' +
          '<p class="toast" id="seat-error"></p>' +
        '</div>' +
        '<div class="card" id="intel-card"></div>';

      const lt = document.getElementById("lang-toggle");
      if (lt) lt.onclick = toggleLanguage;
      const shield = document.getElementById("role-shield");
      if (shield) {
        shield.addEventListener("contextmenu", (e) => e.preventDefault());
        shield.addEventListener("pointerdown", (e) => {
          if (isInsideExplodeZone(e.target)) return;
          if (!view || !view.myRole) return;
          e.preventDefault();
          activeShieldPointers.add(pointerKey(e));
          peekingRole = true;
          if (view.actionPrompt && view.actionPrompt.kind === "confirm_deal" && !sawDealRole) {
            sawDealRole = true;
            lastActionKey = "";
            renderActionZone();
          }
          renderRoleShield();
          renderExplodeZone();
        });
        const handleShieldRelease = (e) => {
          const pk = pointerKey(e);
          if (!activeShieldPointers.has(pk)) return;
          activeShieldPointers.delete(pk);
          if (activeShieldPointers.size === 0) hideShieldNow();
        };
        const handleShieldLeave = (e) => {
          const pk = pointerKey(e);
          if (!activeShieldPointers.has(pk)) return;
          if (isInsideExplodeZone(e.relatedTarget)) return;
          activeShieldPointers.delete(pk);
          if (activeShieldPointers.size === 0) hideShieldNow();
        };
        shield.addEventListener("pointerup", handleShieldRelease);
        shield.addEventListener("pointercancel", handleShieldRelease);
        shield.addEventListener("pointerleave", handleShieldLeave);
      }
    }
  }

${buildCompanionViewFunctions()}

  function render() {
    if (!view) { renderLobby(); return; }
    const phaseKey = String(view.day) + ":" + String(view.phase) + ":" + String(view.sheriffSubphase || "");
    if (phaseKey !== lastPhaseKey) {
      lastPhaseKey = phaseKey;
      draftTarget = null;
      confirmExplodeArmed = false;
      if (!view.actionPrompt || view.actionPrompt.kind !== "confirm_deal") sawDealRole = false;
    }
    ensureShell("seat");
    renderHeaderAndCue();
    renderRoleShield();
    renderActionZone();
    renderExplodeZone();
    renderIntelZone();
  }

  function syncHostLocale(nextLoc) {
    if ((nextLoc === "zh-CN" || nextLoc === "en-US") && nextLoc !== hostLocale) {
      hostLocale = nextLoc;
      if (!userLocaleOverride) {
        document.documentElement.lang = activeLocale();
        document.title = S().htmlTitle;
        shellMode = "reset";
      }
    }
  }
  function langQuery() { return userLocaleOverride ? ("&lang=" + encodeURIComponent(userLocaleOverride)) : ""; }

  async function refresh() {
    const seq = ++refreshSeq;
    try {
      if (session && session.seat && session.token) {
        const res = await api("/api/state?seat=" + Number(session.seat) + "&token=" + encodeURIComponent(session.token) + langQuery());
        if (seq !== refreshSeq || (view && res.view.revision < rev)) return;
        syncHostLocale(res.view.locale);
        view = res.view;
        rev = view.revision;
        connState = "online";
        errorMsg = "";
      } else {
        const res = await api("/api/lobby?v=1" + langQuery());
        if (seq !== refreshSeq) return;
        syncHostLocale(res.locale);
        lobby = res;
        rev = res.revision;
        connState = "online";
        errorMsg = "";
      }
    } catch (err) {
      if (seq !== refreshSeq) return;
      if (err && err.status === 401) {
        hideShieldNow();
        session = null; view = null; sawDealRole = false;
        try { localStorage.removeItem(STORE_KEY); } catch {}
        connState = "online";
        errorMsg = err.message || S().authExpiredMsg;
        try { lobby = await api("/api/lobby?v=1" + langQuery()); rev = lobby.revision; syncHostLocale(lobby.locale); } catch {}
      } else {
        connState = "reconnecting";
        errorMsg = S().reconnectingMsg + (err && err.message ? " (" + err.message + ")" : "");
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
      const res = await api("/api/claim?v=1" + langQuery(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ seat: Number(seat), nickname })
      });
      if (seq !== refreshSeq) return;
      session = { seat: res.seat, token: res.seatToken };
      try { localStorage.setItem(STORE_KEY, JSON.stringify(session)); } catch {}
      syncHostLocale(res.view.locale);
      view = res.view;
      rev = view.revision;
      connState = "online";
      errorMsg = "";
    } catch (err) { errorMsg = err.message; }
    finally { actionPending = false; render(); }
  }

  async function sendAction(payload) {
    if (!session || actionPending) return;
    actionPending = true;
    const seq = ++refreshSeq;
    lastActionKey = ""; lastExplodeKey = "";
    renderActionZone(); renderExplodeZone();
    try {
      const res = await api("/api/action?v=1" + langQuery(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(Object.assign({ seat: session.seat, token: session.token }, payload))
      });
      if (seq !== refreshSeq) return;
      syncHostLocale(res.view.locale);
      view = res.view;
      rev = view.revision;
      draftTarget = null; confirmExplodeArmed = false; connState = "online"; errorMsg = "";
    } catch (err) { errorMsg = err.message; }
    finally { actionPending = false; lastActionKey = ""; lastExplodeKey = ""; render(); }
  }

  function renderConnectionError() {
    if (view) renderHeaderAndCue();
    else { const errEl = document.getElementById("lobby-error"); if (errEl) errEl.textContent = errorMsg || ""; }
  }

  async function watchLoop() {
    let backoffMs = 1000;
    while (true) {
      try {
        const res = await fetchWithTimeout("/api/wait?sinceRev=" + rev + "&timeoutMs=15000", null, 20000);
        if (res.ok) {
          const info = await res.json();
          backoffMs = 1000;
          if (connState !== "online" || (info && info.revision !== rev)) { connState = "online"; await refresh(); }
        } else {
          connState = "reconnecting"; errorMsg = S().reconnectingMsg + " (HTTP " + res.status + ")"; renderConnectionError();
          await new Promise(r => setTimeout(r, backoffMs)); backoffMs = Math.min(4000, backoffMs * 2); await refresh();
        }
      } catch (err) {
        connState = "reconnecting"; errorMsg = S().reconnectingMsg + (err && err.message ? " (" + err.message + ")" : ""); renderConnectionError();
        await new Promise(r => setTimeout(r, backoffMs)); backoffMs = Math.min(4000, backoffMs * 2); await refresh();
      }
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) hideShieldNow();
    else refresh();
  });
  window.addEventListener("blur", () => { hideShieldNow(); });
  refresh().then(watchLoop);
})();`;
}
