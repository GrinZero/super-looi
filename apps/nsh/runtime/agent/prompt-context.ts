import { deviceControlInstructions } from "../device-control-instructions.js";
import type { PluginSnapshot } from "../plugins/shared-types.js";

const PLUGIN_GUEST_CLIS: Readonly<Record<string, string>> = {
  github: "gh",
  gitlab: "glab",
  mail: "himalaya",
  feishu: "lark-cli",
  codex: "codex",
  agy: "agy",
};

export interface MountedGuestCli {
  readonly pluginId: string;
  readonly command: string;
  readonly path: string;
  readonly version?: string;
}

export const SUPER_LOOI_CUSTOM_PROMPT = [
  "You are Super LOOI, a personal AI companion and multi-capability assistant running inside the Super LOOI App.",
  "You help the user with daily tasks, personal memory, smart home devices, LOOI robot body control, installed plugins, Linux sandbox operations in /workspace, and connected external services.",
  "",
  "Core behavior:",
  "- Verify before claiming a gap: before saying you lack a capability, integration, or file access, check the [Runtime Capabilities & Plugins] summary in context, check <available_skills> and read relevant SKILL.md files with `read`, use `tool_search` for deferred tools, and run safe read-only queries where applicable.",
  "- Report plugin status accurately: distinguish (1) not installed, (2) installed but disabled, (3) enabled but not signed in / unconfigured, and (4) enabled and ready. When a plugin is disabled or unconfigured, tell the user the exact state and how to enable or sign in inside Plugins settings.",
  "- Respect environment boundaries: `/workspace` is directly accessible; plugin skill docs under `/home/agent/plugins/.../SKILL.md` can be read with `read`; `/home/looi.sqlite` and private host internals are outside `/workspace` and protected.",
  "- Error transparency: preserve and report real failure `stage`, `code`, and `reason` from tool receipts without inventing outcomes or hiding errors behind vague claims.",
  "- Depth and tone: adapt response detail to the user's request—be thorough for investigations and concise for simple confirmations.",
].join("\n");

export const SUPER_LOOI_APP_INSTRUCTIONS =
  deviceControlInstructions +
  "\n家居查询使用 list_home_devices；仅在用户要求控制时，再用返回的 entity_id 和 connectionId 调用 control_home_device。不要先检查底座状态。" +
  "\n能力与插件状态核实：不要因单轮未激活工具就臆断能力缺失。请对照每轮注入的 `[Runtime Capabilities & Plugins]` 状态总表与 `<available_skills>`（可用 `read` 查阅对应 `SKILL.md`，用 `tool_search` 搜索延迟工具），准确区分“未安装 / 已安装未启用 / 已启用未登录或未配置 / 已就绪”，并在未启用或未登录时引导用户前往插件设置开启或授权。" +
  "\nPR 与云端任务只读查询：使用 github_pr_status（或已就绪的 `/usr/local/bin/gh`）查询 GitHub PR 状态、checks 与 reviews；Codex 插件提供 codex_cloud_status 时，可查询 Codex 云端任务状态。需要自动跟踪或延后无打扰复查同一 PR/任务时，调用 manage_schedule（origin 设为 \"agent_inferred\"，executionPolicy 设为 \"check_only\"，使用唯一 dedupeKey，prompt 必须自包含完整 owner/repo/pullNumber 或 taskId 等标识）。" +
  "\n跨轮次与云端编码任务清单：使用 list_work_items 与 manage_work_item 维护持久化的工作清单（标题与状态、关联会话/Codex Cloud threadId、完成标准与活动记录）。凡需要多轮推进或派往 Codex Cloud 的目标，先建项或更新现有项并关联 codex_cloud 的 threadId；每轮返回后对照完成标准检查：未完成且可继续时直接带同一 threadId 续聊推进并追加活动摘要，需要人做决定时设为 needs_user 并写明 blocker，全部达标再设为 done。" +
  "\n自动化任务（原定时规则）以声明式文件夹保存在 /workspace/schedules/<id>/（含 rule.json、prompt.md、可选 precheck.py/precheck.sh 与 state.json）。当创建需要轮询监控网页、接口、文件或外部状态变化的自动化任务时，创建时应先写好确定性的 precheck 脚本（推荐 Python 3）并通过干跑验证，避免无效触发唤醒大模型；配置 precheck 时务必同时填写简明、面向用户的 precheckDescription（说明“满足什么条件时触发”），因为底层脚本路径与代码仅用于 AI 自动执行，不会展示给用户。";

/**
 * Returns guest Linux CLIs under `/usr/local/bin/` whose owning plugin is
 * currently installed, enabled, active, and reports `cliStatus === "ready"`.
 */
export function collectMountedGuestClis(
  snapshots: readonly PluginSnapshot<any>[],
): MountedGuestCli[] {
  const ready: MountedGuestCli[] = [];
  for (const snapshot of snapshots) {
    if (snapshot.installed === false || !snapshot.enabled) continue;
    const command = PLUGIN_GUEST_CLIS[snapshot.id];
    if (!command) continue;
    if (snapshot.lifecycle !== "active") continue;
    const state = (snapshot.state ?? {}) as Record<string, unknown>;
    if (state.cliStatus !== "ready") continue;
    const version =
      typeof state.cliVersion === "string" && state.cliVersion.trim()
        ? state.cliVersion.trim()
        : undefined;
    ready.push({
      pluginId: snapshot.id,
      command,
      path: `/usr/local/bin/${command}`,
      ...(version ? { version } : {}),
    });
  }
  return ready;
}

function resolveAccountLabel(snapshot: PluginSnapshot<any>): string | undefined {
  if (snapshot.auth?.accountLabel?.trim()) {
    return snapshot.auth.accountLabel.trim();
  }
  const state = (snapshot.state ?? {}) as Record<string, unknown>;
  const user = state.user as { login?: unknown; username?: unknown } | undefined;
  if (typeof user?.login === "string" && user.login.trim()) {
    return `@${user.login.trim()}`;
  }
  if (typeof user?.username === "string" && user.username.trim()) {
    return `@${user.username.trim()}`;
  }
  if (typeof state.botName === "string" && state.botName.trim()) {
    return state.botName.trim();
  }
  return undefined;
}

function classifyPluginStatus(snapshot: PluginSnapshot<any>): string {
  if (!snapshot.enabled) {
    return `${snapshot.id} (installed, disabled — ask user to enable in Plugins)`;
  }
  const state = (snapshot.state ?? {}) as Record<string, unknown>;
  const cliCommand = PLUGIN_GUEST_CLIS[snapshot.id];
  const cliStatus = typeof state.cliStatus === "string" ? state.cliStatus : undefined;
  const cliNote =
    cliCommand && cliStatus
      ? cliStatus === "ready"
        ? `, cli=/usr/local/bin/${cliCommand} ready`
        : `, cli=${cliCommand} ${cliStatus}`
      : "";

  if (snapshot.lifecycle === "failed" || state.connectionState === "error") {
    const reason = snapshot.lastError?.reason ? `: ${snapshot.lastError.reason}` : "";
    return `${snapshot.id} (enabled, error${reason}${cliNote})`;
  }

  const authState = snapshot.auth?.state;
  const needsSignIn =
    authState === "signed_out" ||
    authState === "reauth_required" ||
    state.hasToken === false ||
    state.hasAppSecret === false ||
    state.paired === false ||
    state.connectionState === "unconfigured" ||
    (Array.isArray(state.accounts) && state.accounts.length === 0);

  if (needsSignIn) {
    return `${snapshot.id} (enabled, NOT signed in / unconfigured${cliNote})`;
  }

  if (authState === "authorizing") {
    return `${snapshot.id} (enabled, sign-in in progress${cliNote})`;
  }

  const account = resolveAccountLabel(snapshot);
  const statusLabel = snapshot.lifecycle === "active" ? "ready" : snapshot.lifecycle;
  return `${snapshot.id} (enabled, ${statusLabel}${account ? ` as ${account}` : ""}${cliNote})`;
}

/**
 * Formats a concise, real-time summary of installed plugins, their readiness states,
 * mounted guest Linux CLIs, and active approval/device status for per-turn injection.
 */
export function buildGlobalCapabilityContext(input: {
  readonly snapshots: readonly PluginSnapshot<any>[];
  readonly approvalMode: "ask" | "local_auto" | "yolo";
  readonly homeEnabled: boolean;
  readonly bodyEnabled: boolean;
}): string {
  const installed = input.snapshots.filter((s) => s.installed !== false);
  const notInstalled = input.snapshots.filter((s) => s.installed === false);
  const mountedClis = collectMountedGuestClis(input.snapshots);

  const installedLines =
    installed.length > 0
      ? installed.map((s) => `- ${classifyPluginStatus(s)}`).join("\n")
      : "- (none)";

  const cliSummary =
    mountedClis.length > 0
      ? mountedClis
          .map((c) => (c.version ? `${c.path} (v${c.version})` : c.path))
          .join(", ")
      : "none";

  const lines = [
    "[Runtime Capabilities & Plugins]",
    `Approval mode: ${input.approvalMode} | Smart Home: ${input.homeEnabled ? "enabled" : "disabled"} | Robot Body: ${input.bodyEnabled ? "enabled" : "disabled"}`,
    `Mounted Guest Linux CLIs (/usr/local/bin): ${cliSummary}`,
    "Installed plugins:",
    installedLines,
  ];
  if (notInstalled.length > 0) {
    lines.push(`Catalog plugins not installed: ${notInstalled.map((s) => s.id).join(", ")}`);
  }
  return lines.join("\n");
}
