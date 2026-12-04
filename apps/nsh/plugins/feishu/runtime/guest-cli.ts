import {
  provisionHostStagedGuestCli,
  type CliDownloadProgress,
} from "../../../runtime/plugins/cli-archive.js";
import type { FeishuDomain } from "../contracts.js";
import { FEISHU_PLUGIN_ID } from "../manifest.js";

export const LARK_CLI_VERSION = "1.0.100";
export const LARK_CLI_DOWNLOAD_URL =
  `https://github.com/larksuite/cli/releases/download/v${LARK_CLI_VERSION}/lark-cli-${LARK_CLI_VERSION}-linux-arm64.tar.gz`;
export const LARK_CLI_DOWNLOAD_SHA256 =
  "166e95ffaec34f82123f50316480250329884c09e71a6f92313047e2c5c3fa5d";

export interface FeishuCliAccount {
  appId: string;
  appSecret: string;
  brand: FeishuDomain;
}

export interface FeishuCliSyncOptions {
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: CliDownloadProgress) => void;
  readonly archiveDirectory?: string;
  readonly maxAttempts?: number;
  readonly retryDelayMs?: number;
}

// Keep the plugin's CLI profile separate from any profiles created manually in Debian.
const provision = `set -eu
umask 077
profile=/root/.looi-feishu
tools=/root/.looi-feishu-tools
command=/usr/local/bin/lark-cli
case "$1" in
  disable) rm -f "$command"; rm -rf "$profile" "$tools"; exit ;;
  clear) rm -rf "$profile"; exit ;;
esac
binary="$tools/lark-cli-${LARK_CLI_VERSION}"
if [ ! -x "$binary" ]; then
  if [ -z "\${2:-}" ] || [ ! -f "$2" ]; then
    printf 'Missing staged lark-cli archive\\n' >&2
    exit 1
  fi
  mkdir -p "$tools"
  staging=$(mktemp -d "$tools/install.XXXXXX")
  trap 'rm -rf "$staging"' EXIT
  tar -xzf "$2" -C "$staging" lark-cli
  chmod 755 "$staging/lark-cli"
  mv -f "$staging/lark-cli" "$binary"
fi
mkdir -p "$profile" /usr/local/bin
if [ -n "$LOOI_LARK_CONFIG" ]; then
  printf '%s' "$LOOI_LARK_CONFIG" > "$profile/config.next"
  mv -f "$profile/config.next" "$profile/config.json"
else
  rm -rf "$profile"
fi
cat > "$command.next" <<'SH'
#!/bin/sh
export LARKSUITE_CLI_CONFIG_DIR=/root/.looi-feishu
exec /root/.looi-feishu-tools/lark-cli-${LARK_CLI_VERSION} "$@"
SH
chmod 755 "$command.next"
mv -f "$command.next" "$command"
`;

export async function syncFeishuCli(
  operation: "enable" | "disable" | "clear",
  account?: FeishuCliAccount,
  options?: FeishuCliSyncOptions,
): Promise<{ readonly version: string }> {
  const config = account ? JSON.stringify({
    strictMode: "bot",
    apps: [{ ...account, defaultAs: "bot", users: [] }],
  }) : "";
  await provisionHostStagedGuestCli({
    operation,
    binaryPath: `/root/.looi-feishu-tools/lark-cli-${LARK_CLI_VERSION}`,
    downloadUrl: LARK_CLI_DOWNLOAD_URL,
    expectedSha256: LARK_CLI_DOWNLOAD_SHA256,
    archivePrefix: "feishu",
    archiveDirectory: options?.archiveDirectory,
    script: provision,
    arg0: "feishu-cli",
    stage: `feishu.cli.${operation}`,
    pluginId: FEISHU_PLUGIN_ID,
    guestRequiredCode: "ERR_FEISHU_GUEST_REQUIRED",
    abortedCode: "ERR_FEISHU_CLI_ABORTED",
    spawnErrorCode: "ERR_FEISHU_CLI_SPAWN",
    timeoutCode: "ERR_FEISHU_CLI_TIMEOUT",
    exitErrorCode: "ERR_FEISHU_CLI_EXIT",
    timeoutReason: "Feishu CLI provisioning timed out in Linux guest",
    env: { LOOI_LARK_CONFIG: config },
    signal: options?.signal,
    maxAttempts: options?.maxAttempts,
    retryDelayMs: options?.retryDelayMs,
    onProgress: options?.onProgress,
  });
  return { version: LARK_CLI_VERSION };
}
