import type { AgentTool } from "@earendil-works/pi-agent-core";
import { MAC_METHOD_RISK, extractBridgeError, type MacControlMethod } from "@super-looi/orca-bridge-protocol";
import { bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { ToolCallBailResult } from "../../../runtime/plugins/shared-types.js";

const TOOL_METHOD_MAP: Readonly<Record<string, MacControlMethod>> = {
  orca_project_list: "mac.project.list",
  orca_workspace_list: "mac.workspace.list",
  orca_workspace_context: "mac.workspace.readContext",
  orca_terminal_list: "mac.terminal.list",
  orca_terminal_read: "mac.terminal.read",
  orca_agents_list: "mac.agents.list",
  orca_cli_status: "mac.cli.status",
  orca_worktree_show: "mac.cli.worktree.show",
  orca_worktree_ps: "mac.cli.worktree.ps",
  orca_ports: "mac.cli.ports",
  orca_agent_installed: "mac.cli.agent.installed",
  orca_agent_list: "mac.cli.agent.list",
  orca_workspace_open: "mac.workspace.open",
  orca_agent_launch: "mac.agent.launch",
  orca_agent_resume: "mac.agent.resume",
  orca_agent_send: "mac.cli.agent.send",
};

function okResult(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], details: value, isError: false };
}

function errResult(error: unknown, stage: string) {
  const err = extractBridgeError(error, stage, "ERR_ORCA_TOOL_FAILED");
  return { content: [{ type: "text" as const, text: JSON.stringify({ error: err }) }], details: { error: err }, isError: true };
}

export function createOrcaTaskTools(
  callMac: (method: MacControlMethod, params: Record<string, unknown>) => Promise<unknown>,
): AgentTool<any>[] {
  const exec = (toolName: string, method: MacControlMethod) => async (_id: string, input: Record<string, unknown>) => {
    try {
      return okResult(await callMac(method, input ?? {}));
    } catch (error) {
      return errResult(error, `orca_bridge.tool.${toolName}`);
    }
  };
  return [
    { name: "orca_project_list", label: "Orca 项目列表", description: "列出 Mac 上 Orca 管理的项目仓库与目录（L1 只读）。", parameters: obj({}), execute: exec("orca_project_list", "mac.project.list") },
    { name: "orca_workspace_list", label: "Orca 工作区列表", description: "列出 Mac 上 Orca 的工作区、分支与 Agent 状态（L1 只读）。", parameters: obj({ includeStatus: opt(bool()) }), execute: exec("orca_workspace_list", "mac.workspace.list") },
    { name: "orca_workspace_context", label: "Orca 当前工作区", description: "读取 Mac 上 Orca 当前聚焦的工作区与终端列表（L1 只读）。", parameters: obj({}), execute: exec("orca_workspace_context", "mac.workspace.readContext") },
    { name: "orca_terminal_list", label: "Orca 终端列表", description: "列出指定 Orca 工作区内的终端窗格（L1 只读）。", parameters: obj({ workspaceId: str() }), execute: exec("orca_terminal_list", "mac.terminal.list") },
    { name: "orca_terminal_read", label: "Orca 读取终端输出", description: "读取指定 Orca 终端最近输出，最多 200 行（L1 只读）。", parameters: obj({ terminalId: str(), maxLines: opt(int({ minimum: 1, maximum: 200 })) }), execute: exec("orca_terminal_read", "mac.terminal.read") },
    { name: "orca_agents_list", label: "Orca Agent 列表", description: "查询当前或指定工作区的运行中 Agent 状态（L1 只读）。", parameters: obj({ workspaceId: opt(str()) }), execute: exec("orca_agents_list", "mac.agents.list") },
    { name: "orca_cli_status", label: "Orca 宿主状态", description: "通过白名单 orca status --json 查看 Mac 宿主状态（L1 只读）。", parameters: obj({}), execute: exec("orca_cli_status", "mac.cli.status") },
    { name: "orca_worktree_show", label: "Orca 工作树详情", description: "通过 orca worktree show --json 查看单个工作树详情（L1 只读）。", parameters: obj({ worktree: str() }), execute: exec("orca_worktree_show", "mac.cli.worktree.show") },
    { name: "orca_worktree_ps", label: "Orca 工作树总览", description: "通过 orca worktree ps --json 查看活跃工作树概览（L1 只读）。", parameters: obj({ since: opt(str()), limit: opt(int({ minimum: 1, maximum: 50 })) }), execute: exec("orca_worktree_ps", "mac.cli.worktree.ps") },
    { name: "orca_ports", label: "Orca 端口监听", description: "通过 orca ports --json 查看工作区或全局监听端口（L1 只读）。", parameters: obj({ worktree: opt(str()), all: opt(bool()) }), execute: exec("orca_ports", "mac.cli.ports") },
    { name: "orca_agent_installed", label: "Orca 已安装 Agent", description: "通过 orca agent installed --json 查看 Mac 可用 Agent CLI（L1 只读）。", parameters: obj({}), execute: exec("orca_agent_installed", "mac.cli.agent.installed") },
    { name: "orca_agent_list", label: "Orca 会话与终端列表", description: "通过 orca agent list --json 列出聊天与终端 Agent（L1 只读）。", parameters: obj({ worktree: opt(str()), state: opt(oneOf(["working", "blocked", "waiting", "done"])) }), execute: exec("orca_agent_list", "mac.cli.agent.list") },
    { name: "orca_workspace_open", label: "Orca 打开工作区", description: "在 Mac Orca 窗口中切换聚焦到指定工作区（L2 受控）。", parameters: obj({ workspaceId: str() }), execute: exec("orca_workspace_open", "mac.workspace.open") },
    { name: "orca_agent_launch", label: "Orca 启动 Agent", description: "在 Mac Orca 指定工作区启动新 Agent（L2 受控）。", parameters: obj({ workspaceId: str(), agent: str(), prompt: opt(str()) }), execute: exec("orca_agent_launch", "mac.agent.launch") },
    { name: "orca_agent_resume", label: "Orca 恢复 Agent 会话", description: "在 Mac Orca 工作区恢复历史 Agent 会话（L2 受控）。", parameters: obj({ workspaceId: str(), agent: str(), sessionId: str() }), execute: exec("orca_agent_resume", "mac.agent.resume") },
    { name: "orca_agent_send", label: "Orca 发送对话消息", description: "向 Mac 上指定 Orca 会话发送消息（L2 受控）。", parameters: obj({ sessionId: str(), text: str(), now: opt(bool()) }), execute: exec("orca_agent_send", "mac.cli.agent.send") },
  ];
}

export function createOrcaToolCallGuard(isTrustedL2: () => boolean) {
  return (call: {
    channel: "voice" | "task";
    toolName: string;
    approvalMode: string;
    arguments: Record<string, unknown>;
    scheduleExecutionPolicy?: "check_only" | "authorized_action";
  }): ToolCallBailResult => {
    if (!call.toolName.startsWith("orca_")) return undefined;
    const method = TOOL_METHOD_MAP[call.toolName];
    if (!method) {
      return {
        decision: "deny",
        stage: "orca_bridge.policy",
        code: "ERR_RISK_TIER_DENIED",
        reason: `Tool "${call.toolName}" is not in the P0 Orca whitelist`,
      };
    }
    const risk = MAC_METHOD_RISK[method];
    if (risk === "L1") {
      return { decision: "allow" };
    }
    if (call.scheduleExecutionPolicy === "check_only") {
      return {
        decision: "deny",
        stage: "orca_bridge.policy",
        code: "ERR_ORCA_CHECK_ONLY_DENIED",
        reason: `L2 tool "${call.toolName}" is denied under check_only schedule policy`,
      };
    }
    if (call.approvalMode === "local_auto" && isTrustedL2()) {
      return { decision: "allow" };
    }
    return {
      decision: "ask",
      promptPayload: {
        operation: call.toolName,
        riskTier: "L2",
        macMethod: method,
        ...call.arguments,
      },
    };
  };
}
