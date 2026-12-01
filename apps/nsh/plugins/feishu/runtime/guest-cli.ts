import { spawn } from "node:child_process";
import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { FeishuDomain } from "../contracts.js";

export interface FeishuCliAccount {
  appId: string;
  appSecret: string;
  brand: FeishuDomain;
}

// Keep the plugin's CLI profile separate from any profiles created manually in Alpine.
const provision = `set -eu
umask 077
profile=/root/.looi-feishu
command=/usr/local/bin/lark-cli
case "$1" in
  disable) rm -f "$command"; rm -rf "$profile"; exit ;;
  clear) rm -rf "$profile"; exit ;;
esac
test -x /opt/looi/lark-cli || { echo 'Missing executable /opt/looi/lark-cli' >&2; exit 127; }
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
exec /opt/looi/lark-cli "$@"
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
    const child = spawn("/bin/busybox", ["sh", "-c", provision, "feishu-cli", operation], {
      cwd: "/workspace",
      env: { LOOI_LARK_CONFIG: config },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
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
