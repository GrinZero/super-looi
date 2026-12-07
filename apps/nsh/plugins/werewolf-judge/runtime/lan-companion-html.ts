import type { WerewolfLocale } from "../contracts.js";
import { DEFAULT_WEREWOLF_LOCALE, normalizeWerewolfLocale } from "../i18n.js";
import { LAN_COMPANION_I18N } from "./lan-companion-i18n.js";
import { buildCompanionClientScript } from "./lan-companion-script.js";
import { LAN_COMPANION_CSS } from "./lan-companion-styles.js";

function escHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderCompanionMobileHtml(
  initialLocale: WerewolfLocale = DEFAULT_WEREWOLF_LOCALE,
): string {
  const loc = normalizeWerewolfLocale(initialLocale);
  const initialStrings = LAN_COMPANION_I18N[loc];

  return `<!DOCTYPE html>
<html lang="${loc}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover" />
<title>${escHtml(initialStrings.htmlTitle)}</title>
<style>
${LAN_COMPANION_CSS}
</style>
</head>
<body>
<div class="wrap" id="app">
  <div class="card"><p>${escHtml(initialStrings.connectingRoom)}</p></div>
</div>
<script>
${buildCompanionClientScript(loc)}
</script>
</body>
</html>`;
}
