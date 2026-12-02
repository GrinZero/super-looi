import { spawn } from "node:child_process";
import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { FeishuDomain } from "../contracts.js";

export interface FeishuCliAccount {
  appId: string;
  appSecret: string;
  brand: FeishuDomain;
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
binary="$tools/lark-cli-1.0.100"
if [ ! -x "$binary" ]; then
  mkdir -p "$tools"
  staging=$(mktemp -d "$tools/install.XXXXXX")
  trap 'rm -rf "$staging"' EXIT
  /usr/lib/apt/apt-helper -o APT::Sandbox::User=root download-file \
    'https://github.com/larksuite/cli/releases/download/v1.0.100/lark-cli-1.0.100-linux-arm64.tar.gz' "$staging/lark.tgz" 'SHA256:166e95ffaec34f82123f50316480250329884c09e71a6f92313047e2c5c3fa5d' >&2
  tar -xzf "$staging/lark.tgz" -C "$staging" lark-cli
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
exec /root/.looi-feishu-tools/lark-cli-1.0.100 "$@"
SH
chmod 755 "$command.next"
mv -f "$command.next" "$command"
`;

export async function syncFeishuCli(operation: "enable" | "disable" | "clear", account?: FeishuCliAccount): Promise<void> {
  const stage = `feishu.cli.${operation}`;
  // The NSH child_process implementation executes in the mobile Linux guest.
  if (String(process.platform) !== "nsh") {
    throw new PluginKernelError({ stage, code: "ERR_FEISHU_GUEST_REQUIRED", reason: "App Linux guest required" });
  }
  const config = account ? JSON.stringify({
    strictMode: "bot",
    apps: [{ ...account, defaultAs: "bot", users: [] }],
  }) : "";
  await new Promise<void>((resolve, reject) => {
    const child = spawn("/bin/sh", ["-c", provision, "feishu-cli", operation], {
      cwd: "/workspace",
      env: { LOOI_LARK_CONFIG: config },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 600_000,
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.once("error", (error: NodeJS.ErrnoException) =>
      reject(new PluginKernelError({ stage, code: error.code ?? "ERR_FEISHU_CLI_SPAWN", reason: error.message })));
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new PluginKernelError({ stage, code: code ?? signal ?? "ERR_FEISHU_CLI_EXIT",
        reason: stderr.trim() || `Linux guest exited with ${signal ?? code}` }));
    });
  });
}
