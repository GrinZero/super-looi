import { Buffer } from "node:buffer";
import {
  provisionHostStagedGuestCli,
  type CliDownloadProgress,
} from "../../../runtime/plugins/cli-archive.js";
import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { ImapPresetKind, ImapSecurityMode } from "../contracts.js";
import { MAIL_PLUGIN_ID } from "../manifest.js";
export { execHimalayaJson } from "./himalaya-exec.js";

export const HIMALAYA_VERSION = "3.0.0";
export const HIMALAYA_DOWNLOAD_URL =
  `https://github.com/pimalaya/himalaya/releases/download/v${HIMALAYA_VERSION}/himalaya.aarch64-linux.tgz`;
export const HIMALAYA_DOWNLOAD_SHA256 =
  "2045bb610f8c6829866a5f89f5e0e91606c3612c66533ff93c7eebbf36c1815f";

export const MAIL_CONNECTOR_SKILL_MARKDOWN = `---
name: mail-connector
description: Search, read, and trace emails and threaded conversations across configured Google Gmail and IMAP/SMTP accounts.
---
This environment integrates Google Gmail (OAuth 2.0) and custom IMAP/SMTP mailboxes through the Super LOOI Mail Connector plugin and pre-configured \`himalaya\` v${HIMALAYA_VERSION} CLI in the App Linux guest.

## Tooling & Boundaries
- Prefer the structured read-only tools (\`mail_list_accounts\`, \`mail_search_messages\`, \`mail_search_threads\`, \`mail_get_message\`, \`mail_get_thread\`) for querying by sender (\`from\`), date bounds (\`after\` / \`before\`), unread status (\`unreadOnly\`), and reading full messages or threaded conversations.
- Distinguish **messages** (individual emails) from **threads** (chronological conversation chains). Always include the returned \`locator.webUrl\` or \`locator.rfcMessageId\` / \`mailbox\` when pointing the user back to the original email.
- When deeper mailbox operations are needed inside the Linux guest, \`himalaya\` is already pre-configured with all App-authorized accounts (both Gmail OAuth auto-refresh and custom IMAP/SMTP):
  - \`himalaya --json account check\`
  - \`himalaya --json -a <slug> envelope search --sort newest-first from:alice is:unread\`
  - \`himalaya --json -a <slug> message read <id>\`
  - \`himalaya --json -a <slug> gmail threads get <threadId> --format full\` (for Gmail OAuth accounts)
  - \`himalaya --json -a <slug> attachment download <id>\`
- Respect the App's global Task Approval Mode (\`ask\` / \`local_auto\` / \`yolo\`) for any write operations (\`himalaya message send\`, \`himalaya message reply\`, \`himalaya flag add\`, \`himalaya message delete\`). If any command fails, report the real stage, code, and reason without fabrication.
`;

export type HimalayaAccountInput =
  | {
      readonly kind: "gmail_oauth";
      readonly slug: string;
      readonly email: string;
      readonly displayName?: string;
      readonly isDefault: boolean;
      readonly clientId: string;
      readonly clientSecret?: string;
      readonly tokenEndpoint: string;
      readonly accessToken: string;
      readonly refreshToken?: string;
      readonly expiresAtMs: number;
    }
  | {
      readonly kind: "imap_smtp";
      readonly slug: string;
      readonly email: string;
      readonly displayName?: string;
      readonly isDefault: boolean;
      readonly preset: ImapPresetKind;
      readonly imapHost: string;
      readonly imapPort: number;
      readonly imapSecurity: ImapSecurityMode;
      readonly imapUsername: string;
      readonly imapPassword: string;
      readonly sendImapId: boolean;
      readonly smtpEnabled: boolean;
      readonly smtpHost?: string;
      readonly smtpPort?: number;
      readonly smtpSecurity?: ImapSecurityMode;
      readonly smtpUsername?: string;
      readonly smtpPassword?: string;
    };

export interface MailCliSyncPayload {
  readonly accounts: readonly HimalayaAccountInput[];
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function formatServerUri(schemeTls: string, schemePlain: string, host: string, port: number, security: ImapSecurityMode): string {
  const cleanHost = host.trim();
  const scheme = security === "tls" ? schemeTls : schemePlain;
  return `${scheme}://${cleanHost}:${port}`;
}

export function buildHimalayaConfigToml(accounts: readonly HimalayaAccountInput[]): string {
  if (accounts.length === 0) {
    return "# No mail accounts configured yet.\n";
  }

  const blocks: string[] = [];
  for (const acc of accounts) {
    const lines: string[] = [`[accounts.${acc.slug}]`];
    if (acc.isDefault) {
      lines.push("default = true");
    }
    lines.push(`email = ${tomlString(acc.email)}`);
    if (acc.displayName?.trim()) {
      lines.push(`display-name = ${tomlString(acc.displayName.trim())}`);
    }

    if (acc.kind === "gmail_oauth") {
      lines.push('gmail.user-id = "me"');
      lines.push(
        `gmail.auth.token.command = ["/root/.looi-mail/gmail-token.sh", ${tomlString(acc.slug)}]`,
      );
      lines.push('mailbox.alias.sent = "SENT"');
      lines.push('mailbox.alias.drafts = "DRAFT"');
      lines.push('mailbox.alias.trash = "TRASH"');
    } else {
      lines.push(
        `imap.server = ${tomlString(formatServerUri("imaps", "imap", acc.imapHost, acc.imapPort, acc.imapSecurity))}`,
      );
      if (acc.imapSecurity === "starttls") {
        lines.push("imap.starttls = true");
      }
      if (acc.sendImapId) {
        lines.push("imap.id.auto = true");
      }
      lines.push(`imap.sasl.plain.username = ${tomlString(acc.imapUsername)}`);
      lines.push(`imap.sasl.plain.password.raw = ${tomlString(acc.imapPassword)}`);

      if (acc.smtpEnabled && acc.smtpHost?.trim() && acc.smtpPassword !== undefined) {
        const smtpPort = acc.smtpPort ?? 465;
        const smtpSec = acc.smtpSecurity ?? "tls";
        lines.push(
          `smtp.server = ${tomlString(formatServerUri("smtps", "smtp", acc.smtpHost, smtpPort, smtpSec))}`,
        );
        if (smtpSec === "starttls") {
          lines.push("smtp.starttls = true");
        }
        lines.push(`smtp.sasl.plain.username = ${tomlString(acc.smtpUsername?.trim() || acc.imapUsername)}`);
        lines.push(`smtp.sasl.plain.password.raw = ${tomlString(acc.smtpPassword)}`);
      }

      if (acc.preset === "gmail_app_password") {
        lines.push('mailbox.alias.sent = "[Gmail]/Sent Mail"');
        lines.push('mailbox.alias.drafts = "[Gmail]/Drafts"');
        lines.push('mailbox.alias.trash = "[Gmail]/Trash"');
        lines.push('mailbox.alias.archive = "[Gmail]/All Mail"');
      }
    }

    blocks.push(lines.join("\n"));
  }
  return `${blocks.join("\n\n")}\n`;
}

export function buildGmailTokenHelperScript(): string {
  return `#!/bin/sh
set -eu
if [ "$#" -lt 1 ]; then
  printf 'Usage: gmail-token.sh <account-slug>\\n' >&2
  exit 2
fi
slug=$(printf '%s' "$1" | tr -d ' \\t\\r\\n')
case "$slug" in
  ''|*[!a-z0-9_-]*) printf 'Invalid account slug: %s\\n' "$slug" >&2; exit 2 ;;
esac
profile_dir="\${LOOI_MAIL_PROFILE_DIR:-/root/.looi-mail}"
token_path="$profile_dir/oauth-$slug.json"
if [ ! -f "$token_path" ]; then
  printf 'Failed to read %s: file not found\\n' "$token_path" >&2
  exit 1
fi
if command -v python3 >/dev/null 2>&1; then
  exec python3 - "$token_path" <<'PY'
import json, os, sys, time, urllib.error, urllib.parse, urllib.request
token_path = sys.argv[1]
try:
    with open(token_path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
except Exception as exc:
    sys.stderr.write(f"Failed to read {token_path}: {exc}\\n")
    raise SystemExit(1)
now_ms = int(time.time() * 1000)
access_token = (data.get("access_token") or "").strip()
expires_at_ms = int(data.get("expires_at_ms") or 0)
if access_token and now_ms + 60_000 < expires_at_ms:
    sys.stdout.write(access_token)
    raise SystemExit(0)
refresh_token = (data.get("refresh_token") or "").strip()
client_id = (data.get("client_id") or "").strip()
token_endpoint = (data.get("token_endpoint") or "https://oauth2.googleapis.com/token").strip()
if not refresh_token or not client_id:
    sys.stderr.write("Missing refresh_token or client_id for Gmail token refresh\\n")
    raise SystemExit(1)
form = {"grant_type": "refresh_token", "refresh_token": refresh_token, "client_id": client_id}
client_secret = (data.get("client_secret") or "").strip()
if client_secret:
    form["client_secret"] = client_secret
req = urllib.request.Request(
    token_endpoint,
    data=urllib.parse.urlencode(form).encode("utf-8"),
    headers={"Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"},
    method="POST",
)
try:
    with urllib.request.urlopen(req, timeout=20) as resp:
        payload = json.loads(resp.read().decode("utf-8"))
except urllib.error.HTTPError as err:
    sys.stderr.write(f"Gmail refresh HTTP {err.code}: {err.read().decode('utf-8', errors='replace')}\\n")
    raise SystemExit(1)
except Exception as exc:
    sys.stderr.write(f"Gmail refresh failed: {exc}\\n")
    raise SystemExit(1)
new_token = (payload.get("access_token") or "").strip()
if not new_token:
    sys.stderr.write(f"Gmail refresh response missing access_token: {payload}\\n")
    raise SystemExit(1)
data["access_token"] = new_token
data["expires_at_ms"] = int(time.time() * 1000) + int(payload.get("expires_in") or 3600) * 1000
tmp_path = f"{token_path}.next"
with open(tmp_path, "w", encoding="utf-8") as fh:
    json.dump(data, fh)
os.chmod(tmp_path, 0o600)
os.replace(tmp_path, token_path)
sys.stdout.write(new_token)
PY
fi
now_ms=$(( $(date +%s) * 1000 ))
if command -v curl >/dev/null 2>&1 && command -v jq >/dev/null 2>&1; then
  access_token=$(jq -r '.access_token // ""' "$token_path")
  expires_at_ms=$(jq -r '.expires_at_ms // 0' "$token_path")
  case "$expires_at_ms" in ''|*[!0-9]*) expires_at_ms=0 ;; esac
  if [ -n "$access_token" ] && [ $((now_ms + 60000)) -lt "$expires_at_ms" ]; then
    printf '%s' "$access_token"
    exit 0
  fi
  refresh_token=$(jq -r '.refresh_token // ""' "$token_path")
  client_id=$(jq -r '.client_id // ""' "$token_path")
  client_secret=$(jq -r '.client_secret // ""' "$token_path")
  token_endpoint=$(jq -r '.token_endpoint // "https://oauth2.googleapis.com/token"' "$token_path")
  if [ -z "$refresh_token" ] || [ -z "$client_id" ]; then
    printf 'Missing refresh_token or client_id for Gmail token refresh\\n' >&2
    exit 1
  fi
  set -- -sS --max-time 20 -H "Accept: application/json" \
    --data-urlencode "grant_type=refresh_token" \
    --data-urlencode "refresh_token=$refresh_token" \
    --data-urlencode "client_id=$client_id"
  if [ -n "$client_secret" ]; then
    set -- "$@" --data-urlencode "client_secret=$client_secret"
  fi
  resp=$(curl "$@" -w '\\n%{http_code}' "$token_endpoint") || { printf 'Gmail refresh failed\\n' >&2; exit 1; }
  code=$(printf '%s\\n' "$resp" | sed -n '$p')
  body=$(printf '%s\\n' "$resp" | sed '$d')
  case "$code" in
    2??) ;;
    *) printf 'Gmail refresh HTTP %s: %s\\n' "$code" "$body" >&2; exit 1 ;;
  esac
  new_token=$(printf '%s' "$body" | jq -r '.access_token // ""')
  if [ -z "$new_token" ]; then
    printf 'Gmail refresh response missing access_token: %s\\n' "$body" >&2
    exit 1
  fi
  expires_in=$(printf '%s' "$body" | jq -r '.expires_in // 3600')
  case "$expires_in" in ''|*[!0-9]*) expires_in=3600 ;; esac
  new_exp_ms=$(( $(date +%s) * 1000 + expires_in * 1000 ))
  jq --arg tok "$new_token" --argjson exp "$new_exp_ms" \
    '.access_token = $tok | .expires_at_ms = $exp' "$token_path" > "$token_path.next"
  chmod 600 "$token_path.next"
  mv -f "$token_path.next" "$token_path"
  printf '%s' "$new_token"
  exit 0
fi
flat=$(tr -d '\\r\\n' < "$token_path")
access_token=$(printf '%s' "$flat" | sed -n 's/.*"access_token"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p')
expires_at_ms=$(printf '%s' "$flat" | sed -n 's/.*"expires_at_ms"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p')
case "$expires_at_ms" in ''|*[!0-9]*) expires_at_ms=0 ;; esac
if [ -n "$access_token" ] && [ $((now_ms + 60000)) -lt "$expires_at_ms" ]; then
  printf '%s' "$access_token"
  exit 0
fi
printf 'Gmail token refresh requires python3 or curl+jq in Linux guest\\n' >&2
exit 1
`;
}

export function encodeOAuthBundlesForShell(accounts: readonly HimalayaAccountInput[]): string {
  const lines: string[] = [];
  for (const acc of accounts) {
    if (acc.kind !== "gmail_oauth") continue;
    if (!/^[a-z0-9_-]+$/.test(acc.slug)) {
      throw new PluginKernelError({
        stage: "mail.cli.enable",
        code: "ERR_MAIL_INVALID_SLUG",
        pluginId: MAIL_PLUGIN_ID,
        reason: `Invalid mail account slug: "${acc.slug}"`,
      });
    }
    const json = JSON.stringify({
      client_id: acc.clientId,
      ...(acc.clientSecret ? { client_secret: acc.clientSecret } : {}),
      token_endpoint: acc.tokenEndpoint,
      access_token: acc.accessToken,
      ...(acc.refreshToken ? { refresh_token: acc.refreshToken } : {}),
      expires_at_ms: acc.expiresAtMs,
    });
    lines.push(`${acc.slug} ${Buffer.from(json, "utf8").toString("base64")}`);
  }
  return lines.join("\n");
}

export const MAIL_OAUTH_BUNDLE_WRITER_SHELL = `rm -f "$profile"/oauth-*.json
if [ -n "\${LOOI_MAIL_OAUTH_BUNDLES:-}" ]; then
  printf '%s\\n' "$LOOI_MAIL_OAUTH_BUNDLES" | while IFS=' ' read -r slug b64; do
    [ -n "$slug" ] || continue
    case "$slug" in
      *[!a-z0-9_-]*) printf 'Invalid account slug: %s\\n' "$slug" >&2; exit 2 ;;
    esac
    printf '%s' "$b64" | base64 -d > "$profile/oauth-$slug.json.next"
    chmod 600 "$profile/oauth-$slug.json.next"
    mv -f "$profile/oauth-$slug.json.next" "$profile/oauth-$slug.json"
  done
fi`;

const provision = `set -eu
umask 077
profile=/root/.looi-mail
tools=/root/.looi-mail-tools
command=/usr/local/bin/himalaya
guest_skill=/root/.agents/skills/mail
case "$1" in
  disable) rm -f "$command"; rm -rf "$profile" "$tools" "$guest_skill"; exit ;;
  clear) rm -rf "$profile"; exit ;;
esac
binary="$tools/himalaya-${HIMALAYA_VERSION}"
if [ ! -x "$binary" ]; then
  if [ -z "\${2:-}" ] || [ ! -f "$2" ]; then
    printf 'Missing staged himalaya archive\\n' >&2
    exit 1
  fi
  mkdir -p "$tools"
  staging=$(mktemp -d "$tools/install.XXXXXX")
  trap 'rm -rf "$staging"' EXIT
  tar -xzf "$2" -C "$staging" himalaya
  chmod 755 "$staging/himalaya"
  mv -f "$staging/himalaya" "$binary"
fi
mkdir -p /usr/local/bin "$profile" "$guest_skill"
chmod 700 "$profile"
cat > "$command.next" <<'SH'
#!/bin/sh
exec /root/.looi-mail-tools/himalaya-${HIMALAYA_VERSION} -c /root/.looi-mail/config.toml "$@"
SH
chmod 755 "$command.next"
mv -f "$command.next" "$command"
printf '%s' "$LOOI_MAIL_CONFIG" > "$profile/config.toml.next"
chmod 600 "$profile/config.toml.next"
mv -f "$profile/config.toml.next" "$profile/config.toml"
printf '%s' "$LOOI_MAIL_TOKEN_SCRIPT" > "$profile/gmail-token.sh.next"
chmod 700 "$profile/gmail-token.sh.next"
mv -f "$profile/gmail-token.sh.next" "$profile/gmail-token.sh"
printf '%s' "$LOOI_MAIL_SKILL" > "$guest_skill/SKILL.md.next"
chmod 644 "$guest_skill/SKILL.md.next"
mv -f "$guest_skill/SKILL.md.next" "$guest_skill/SKILL.md"
${MAIL_OAUTH_BUNDLE_WRITER_SHELL}
`;

export interface MailCliSyncOptions {
  readonly signal?: AbortSignal;
  readonly archiveDirectory?: string;
  readonly maxAttempts?: number;
  readonly retryDelayMs?: number;
  readonly onProgress?: (progress: CliDownloadProgress) => void;
}

export async function syncMailCli(
  operation: "enable" | "disable" | "clear",
  payload?: MailCliSyncPayload,
  options?: MailCliSyncOptions,
): Promise<{ readonly version: string }> {
  const accounts = payload?.accounts ?? [];
  const configToml = buildHimalayaConfigToml(accounts);
  const tokenScript = buildGmailTokenHelperScript();
  const oauthBundles = encodeOAuthBundlesForShell(accounts);

  await provisionHostStagedGuestCli({
    operation,
    binaryPath: `/root/.looi-mail-tools/himalaya-${HIMALAYA_VERSION}`,
    downloadUrl: HIMALAYA_DOWNLOAD_URL,
    expectedSha256: HIMALAYA_DOWNLOAD_SHA256,
    archivePrefix: "mail",
    archiveDirectory: options?.archiveDirectory,
    script: provision,
    arg0: "mail-cli",
    stage: `mail.cli.${operation}`,
    pluginId: MAIL_PLUGIN_ID,
    guestRequiredCode: "ERR_MAIL_GUEST_REQUIRED",
    abortedCode: "ERR_MAIL_CLI_ABORTED",
    spawnErrorCode: "ERR_MAIL_CLI_SPAWN",
    timeoutCode: "ERR_MAIL_CLI_TIMEOUT",
    exitErrorCode: "ERR_MAIL_CLI_EXIT",
    timeoutReason: "Mail CLI provisioning timed out in Linux guest",
    env: {
      LOOI_MAIL_CONFIG: configToml,
      LOOI_MAIL_TOKEN_SCRIPT: tokenScript,
      LOOI_MAIL_OAUTH_BUNDLES: oauthBundles,
      LOOI_MAIL_SKILL: MAIL_CONNECTOR_SKILL_MARKDOWN,
    },
    signal: options?.signal,
    maxAttempts: options?.maxAttempts,
    retryDelayMs: options?.retryDelayMs,
    onProgress: options?.onProgress,
  });
  return { version: HIMALAYA_VERSION };
}
