export const LAN_COMPANION_CSS = `  :root {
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
  .row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
  .row-start { display: flex; align-items: center; gap: 8px; min-width: 0; max-width: 100%; flex-wrap: wrap; }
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
  .lang-btn {
    min-height: 28px; padding: 3px 9px; border-radius: 999px; font-size: 11px; font-weight: 600;
    background: var(--tile); color: var(--muted); border: 1px solid var(--border); flex-shrink: 0;
  }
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
  h1 { font-size: 17px; margin: 0; font-weight: 700; min-width: 0; }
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
  .explode-panel {
    margin-top: 12px; padding-top: 12px; text-align: left;
    border-top: 1px solid var(--rose-border);
  }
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
  }`;
