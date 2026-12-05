import {
  provisionHostStagedGuestCli,
  type CliDownloadProgress,
} from "../../../runtime/plugins/cli-archive.js";
import { GITHUB_PLUGIN_ID } from "../manifest.js";
import { parseGitHubInstance } from "./client.js";

export const GH_VERSION = "2.106.1";
export const GH_DOWNLOAD_URL =
  `https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_arm64.tar.gz`;
export const GH_DOWNLOAD_SHA256 =
  "b661012cb007e5bb27ddc95946c1a4280d266f93af0c99cae7623b7480b72024";

export const GITHUB_CONNECTOR_SKILL_MARKDOWN = `---
name: github-connector
description: Collaborate on GitHub webhook-triggered background tasks and repository actions using the pre-installed gh CLI.
---
This environment connects to GitHub events through the Super LOOI GitHub connector plugin and executes actions via the \`gh\` CLI in the App Linux guest.

## Context & Execution Rules
- \`gh\` is already authenticated via \`GH_CONFIG_DIR=/root/.looi-github\` when the user signed in with PAT or GitHub OAuth (supports both \`github.com\` and GitHub Enterprise Server).
- Trigger prompts provide \`repository\` (\`owner/repo\`), object label (PR, Issue, Comment, Push, Workflow Run), and URL. Always pass \`--repo <owner/repo>\` (or full URL for GHES) when running \`gh\` outside a matching local git clone.
- Keep GitHub replies concise and factual. Whenever you post an outbound comment or PR review in response to a GitHub webhook event, include the HTML marker \`<!-- looi-agent -->\` in the body so the webhook loop guard ignores your own comment.
- Respect the App's global Task Approval Mode (\`ask\` / \`local_auto\` / \`yolo\`): read-only inspection (\`gh pr view\`, \`gh pr diff\`, \`gh issue view\`, \`gh run view\`) is safe, while write operations (\`gh pr comment\`, \`gh issue comment\`, \`gh pr review\`, \`gh run rerun\`) follow global approval rules. If a command fails, report the real stage, code, and reason.
`;

export interface GitHubCliAccount {
  instanceUrl: string;
  token: string;
  login?: string;
}

export interface GitHubCliSyncResult {
  version: string;
}

export function buildGhConfigYaml(): string {
  return [
    "git_protocol: https",
    "prompt: disabled",
    'version: "1"',
    "",
  ].join("\n");
}

export function buildGhHostsYaml(account: GitHubCliAccount): string {
  const { host } = parseGitHubInstance(account.instanceUrl);
  const lines = [
    `${JSON.stringify(host)}:`,
    `    oauth_token: ${JSON.stringify(account.token)}`,
    '    git_protocol: "https"',
  ];
  if (account.login?.trim()) {
    lines.push(`    user: ${JSON.stringify(account.login.trim())}`);
  }
  return `${lines.join("\n")}\n`;
}

const provision = `set -eu
umask 077
profile=/root/.looi-github
tools=/root/.looi-github-tools
command=/usr/local/bin/gh
case "$1" in
  disable) rm -f "$command"; rm -rf "$profile" "$tools"; exit ;;
  clear) rm -rf "$profile"; exit ;;
esac
binary="$tools/gh-${GH_VERSION}"
if [ ! -x "$binary" ]; then
  if [ -z "\${2:-}" ] || [ ! -f "$2" ]; then
    printf 'Missing staged gh archive\\n' >&2
    exit 1
  fi
  mkdir -p "$tools"
  staging=$(mktemp -d "$tools/install.XXXXXX")
  trap 'rm -rf "$staging"' EXIT
  tar -xzf "$2" -C "$staging" "gh_${GH_VERSION}_linux_arm64/bin/gh"
  chmod 755 "$staging/gh_${GH_VERSION}_linux_arm64/bin/gh"
  mv -f "$staging/gh_${GH_VERSION}_linux_arm64/bin/gh" "$binary"
fi
mkdir -p /usr/local/bin
cat > "$command.next" <<'SH'
#!/bin/sh
export GH_CONFIG_DIR=/root/.looi-github
export GH_PROMPT_DISABLED=1
export GH_NO_UPDATE_NOTIFIER=1
exec /root/.looi-github-tools/gh-${GH_VERSION} "$@"
SH
chmod 755 "$command.next"
mv -f "$command.next" "$command"
if [ -n "$LOOI_GH_HOSTS" ]; then
  mkdir -p "$profile"
  chmod 700 "$profile"
  printf '%s' "$LOOI_GH_CONFIG" > "$profile/config.next"
  chmod 600 "$profile/config.next"
  mv -f "$profile/config.next" "$profile/config.yml"
  printf '%s' "$LOOI_GH_HOSTS" > "$profile/hosts.next"
  chmod 600 "$profile/hosts.next"
  mv -f "$profile/hosts.next" "$profile/hosts.yml"
else
  rm -rf "$profile"
fi
exec "$command" --version
`;

export interface GitHubCliSyncOptions {
  readonly archiveDirectory?: string;
  readonly maxAttempts?: number;
  readonly retryDelayMs?: number;
  readonly onProgress?: (progress: CliDownloadProgress) => void;
}

export async function syncGitHubCli(
  operation: "enable" | "disable" | "clear",
  account?: GitHubCliAccount,
  signal?: AbortSignal,
  options?: GitHubCliSyncOptions,
): Promise<GitHubCliSyncResult> {
  const hostsYaml = account && account.token.trim() ? buildGhHostsYaml(account) : "";
  await provisionHostStagedGuestCli({
    operation,
    binaryPath: `/root/.looi-github-tools/gh-${GH_VERSION}`,
    downloadUrl: GH_DOWNLOAD_URL,
    expectedSha256: GH_DOWNLOAD_SHA256,
    archivePrefix: "github",
    archiveDirectory: options?.archiveDirectory,
    script: provision,
    arg0: "github-cli",
    stage: `github.cli.${operation}`,
    pluginId: GITHUB_PLUGIN_ID,
    guestRequiredCode: "ERR_GITHUB_GUEST_REQUIRED",
    abortedCode: "ERR_GITHUB_CLI_ABORTED",
    spawnErrorCode: "ERR_GITHUB_CLI_SPAWN",
    timeoutCode: "ERR_GITHUB_CLI_TIMEOUT",
    exitErrorCode: "ERR_GITHUB_CLI_EXIT",
    timeoutReason: "GitHub CLI provisioning timed out in Linux guest",
    env: {
      LOOI_GH_CONFIG: hostsYaml ? buildGhConfigYaml() : "",
      LOOI_GH_HOSTS: hostsYaml,
    },
    signal,
    maxAttempts: options?.maxAttempts,
    retryDelayMs: options?.retryDelayMs,
    onProgress: options?.onProgress,
  });
  return { version: GH_VERSION };
}
