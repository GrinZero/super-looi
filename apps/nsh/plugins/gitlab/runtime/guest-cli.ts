import {
  provisionHostStagedGuestCli,
  type CliDownloadProgress,
} from "../../../runtime/plugins/cli-archive.js";
import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import { GITLAB_PLUGIN_ID } from "../manifest.js";

export const GLAB_VERSION = "1.135.0";
export const GLAB_DOWNLOAD_URL =
  `https://gitlab.com/gitlab-org/cli/-/releases/v${GLAB_VERSION}/downloads/glab_${GLAB_VERSION}_linux_arm64.tar.gz`;
export const GLAB_DOWNLOAD_SHA256 =
  "00420e2354523f5e587e45ee3b396a545d4cca3ab9f1c04b35b2ef5117c271e9";

export const GITLAB_CONNECTOR_SKILL_MARKDOWN = `---
name: gitlab-connector
description: Collaborate on GitLab webhook-triggered background tasks using the pre-installed glab CLI.
---
This environment connects to GitLab events through the Super LOOI GitLab connector plugin and executes actions via the \`glab\` CLI in the App Linux guest.

## Context & Execution Rules
- Before running \`glab\` commands, also follow the bundled \`glab\` skill (\`glab --help\` covers subcommands; \`glab\` is already authenticated via \`GLAB_CONFIG_DIR\` when the user configured a token).
- Trigger prompts provide the GitLab instance URL, \`project_path\`, object type/IID (MR, Issue, Note, Push, Pipeline), and URL. Always pass \`--repo <project_path>\` (or full URL) when running \`glab\` outside a matching local git clone.
- Keep GitLab writes concise and factual. Whenever you post an outbound comment, note, or review summary in response to a GitLab webhook event, include the HTML marker \`<!-- looi-agent -->\` in the body so the webhook loop guard will not re-trigger on your own comment.
- Respect the App's global Task Approval Mode (\`ask\` / \`local_auto\` / \`yolo\`): read-only inspection (\`glab mr view\`, \`glab mr diff\`, \`glab issue view\`, \`glab ci get\`) is safe, while write operations (\`glab mr note create\`, \`glab issue note\`, \`glab ci retry\`, git pushes) follow global approval rules. If a write command is rejected or fails, report the real failure stage, code, and reason without fabricated output.
`;

export interface ParsedGitLabInstance {
  baseUrl: string;
  host: string;
  apiHost: string;
  apiProtocol: "https" | "http";
  subfolder: string;
}

export interface GitLabCliAccount {
  instanceUrl: string;
  token: string;
  username?: string;
}

export interface GitLabCliSyncResult {
  version: string;
  officialSkillMarkdown?: string;
}

export function parseGitLabInstance(rawUrl: string): ParsedGitLabInstance {
  const stage = "gitlab.instance.parse";
  const candidate = rawUrl.trim() || "https://gitlab.com";
  const hasAnyScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(candidate);
  const withScheme = hasAnyScheme ? candidate : `https://${candidate}`;

  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new PluginKernelError({
      stage,
      code: "ERR_GITLAB_INVALID_URL",
      pluginId: GITLAB_PLUGIN_ID,
      reason: `Invalid GitLab instance URL: "${rawUrl}"`,
    });
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new PluginKernelError({
      stage,
      code: "ERR_GITLAB_UNSUPPORTED_PROTOCOL",
      pluginId: GITLAB_PLUGIN_ID,
      reason: `GitLab URL must use https:// or http:// (got "${parsed.protocol}")`,
    });
  }
  if (!parsed.hostname) {
    throw new PluginKernelError({
      stage,
      code: "ERR_GITLAB_MISSING_HOST",
      pluginId: GITLAB_PLUGIN_ID,
      reason: "GitLab instance URL must include a hostname",
    });
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new PluginKernelError({
      stage,
      code: "ERR_GITLAB_UNSUPPORTED_URL_PARTS",
      pluginId: GITLAB_PLUGIN_ID,
      reason: "GitLab instance URL must not contain credentials, query strings, or hash fragments",
    });
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  const subfolder = cleanPath.replace(/^\/+/, "");
  return {
    baseUrl: `${parsed.origin}${cleanPath}`,
    host: parsed.hostname,
    apiHost: parsed.host,
    apiProtocol: parsed.protocol === "http:" ? "http" : "https",
    subfolder,
  };
}

export function buildGlabConfigYaml(account: GitLabCliAccount): string {
  const instance = parseGitLabInstance(account.instanceUrl);
  // glab keys hosts entries by u.Host (including non-default ports such as host:8080).
  const configHost = instance.apiHost;
  const lines = [
    "git_protocol: https",
    "check_update: false",
    `host: ${JSON.stringify(configHost)}`,
    "hosts:",
    `  ${JSON.stringify(configHost)}:`,
    `    token: ${JSON.stringify(account.token)}`,
    `    api_host: ${JSON.stringify(instance.apiHost)}`,
    `    api_protocol: ${JSON.stringify(instance.apiProtocol)}`,
    '    git_protocol: "https"',
    "    use_keyring: false",
  ];
  if (account.username?.trim()) {
    lines.push(`    user: ${JSON.stringify(account.username.trim())}`);
  }
  if (instance.subfolder) {
    lines.push(`    subfolder: ${JSON.stringify(instance.subfolder)}`);
  }
  return `${lines.join("\n")}\n`;
}

// Keep the plugin's CLI profile isolated from manual user configs and install glab's bundled agent skill.
const provision = `set -eu
umask 077
profile=/root/.looi-gitlab
tools=/root/.looi-gitlab-tools
command=/usr/local/bin/glab
guest_skill=/root/.agents/skills/glab
case "$1" in
  disable) rm -f "$command"; rm -rf "$profile" "$tools" "$guest_skill" /root/.agents/skills/glab-*; exit ;;
  clear) rm -rf "$profile"; exit ;;
esac
binary="$tools/glab-${GLAB_VERSION}"
if [ ! -x "$binary" ]; then
  if [ -z "\${2:-}" ] || [ ! -f "$2" ]; then
    printf 'Missing staged glab archive\\n' >&2
    exit 1
  fi
  mkdir -p "$tools"
  staging=$(mktemp -d "$tools/install.XXXXXX")
  trap 'rm -rf "$staging"' EXIT
  tar -xzf "$2" -C "$staging" bin/glab
  chmod 755 "$staging/bin/glab"
  mv -f "$staging/bin/glab" "$binary"
fi
mkdir -p /usr/local/bin
cat > "$command.next" <<'SH'
#!/bin/sh
export GLAB_CONFIG_DIR=/root/.looi-gitlab
export GLAB_CHECK_UPDATE=false
exec /root/.looi-gitlab-tools/glab-${GLAB_VERSION} "$@"
SH
chmod 755 "$command.next"
mv -f "$command.next" "$command"
if [ -n "$LOOI_GLAB_CONFIG" ]; then
  mkdir -p "$profile"
  chmod 700 "$profile"
  printf '%s' "$LOOI_GLAB_CONFIG" > "$profile/config.next"
  chmod 600 "$profile/config.next"
  mv -f "$profile/config.next" "$profile/config.yml"
else
  rm -rf "$profile"
fi
"$command" skills install --global --force >&2
exec "$command" skills get glab
`;

export interface GitLabCliSyncOptions {
  readonly archiveDirectory?: string;
  readonly maxAttempts?: number;
  readonly retryDelayMs?: number;
  readonly onProgress?: (progress: CliDownloadProgress) => void;
}

export async function syncGitLabCli(
  operation: "enable" | "disable" | "clear",
  account?: GitLabCliAccount,
  signal?: AbortSignal,
  options?: GitLabCliSyncOptions,
): Promise<GitLabCliSyncResult> {
  const configYaml = account && account.token.trim() ? buildGlabConfigYaml(account) : "";
  const { stdout } = await provisionHostStagedGuestCli({
    operation,
    binaryPath: `/root/.looi-gitlab-tools/glab-${GLAB_VERSION}`,
    downloadUrl: GLAB_DOWNLOAD_URL,
    expectedSha256: GLAB_DOWNLOAD_SHA256,
    archivePrefix: "gitlab",
    archiveDirectory: options?.archiveDirectory,
    script: provision,
    arg0: "gitlab-cli",
    stage: `gitlab.cli.${operation}`,
    pluginId: GITLAB_PLUGIN_ID,
    guestRequiredCode: "ERR_GITLAB_GUEST_REQUIRED",
    abortedCode: "ERR_GITLAB_CLI_ABORTED",
    spawnErrorCode: "ERR_GITLAB_CLI_SPAWN",
    timeoutCode: "ERR_GITLAB_CLI_TIMEOUT",
    exitErrorCode: "ERR_GITLAB_CLI_EXIT",
    timeoutReason: "GitLab CLI provisioning timed out in Linux guest",
    env: { LOOI_GLAB_CONFIG: configYaml },
    signal,
    maxAttempts: options?.maxAttempts,
    retryDelayMs: options?.retryDelayMs,
    onProgress: options?.onProgress,
  });
  const trimmed = stdout.trim();
  return {
    version: GLAB_VERSION,
    ...(trimmed ? { officialSkillMarkdown: `${trimmed}\n` } : {}),
  };
}
