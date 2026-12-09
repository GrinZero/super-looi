import type { VoiceToolContext, VoiceToolSchema } from "./types.js";

const VALID_ACTIONS = new Set(["status", "cancel", "steer", "follow_up"]);

const MANAGE_AGENT_TASK_SCHEMA: VoiceToolSchema = {
  type: "function",
  name: "manage_agent_task",
  description:
    "管理后台 Agent 任务：查询进度（status）、中止任务（cancel，仅中止后台任务而非机器人底座 stop 或定时取消）、中途补充纠正（steer）或排队续作（follow_up）。steer/follow_up 必填非空 message；省略 task_id 默认指向最新活跃任务。",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["status", "cancel", "steer", "follow_up"],
        description: "任务操作类型：status、cancel、steer 或 follow_up。",
      },
      task_id: {
        type: "string",
        description: "可选任务 ID；针对当前或最新任务时省略，勿传 None/null。",
      },
      message: {
        type: "string",
        description: "补充或纠正指令（action 为 steer 或 follow_up 时必填）。",
      },
    },
    required: ["action"],
    additionalProperties: false,
  },
};

export function createManageAgentTask(
  context: Pick<VoiceToolContext, "taskBridge">,
) {
  return {
    schema: MANAGE_AGENT_TASK_SCHEMA,
    async execute(args: Record<string, unknown>): Promise<unknown> {
      if (!context.taskBridge)
        throw new Error("Task management is not connected");
      let output: unknown;
      const action = typeof args.action === "string" ? args.action.trim() : "";
      if (!VALID_ACTIONS.has(action)) {
        throw new Error(`不支持的任务操作：${action}`);
      }
      const rawTaskId =
        typeof args.task_id === "string" ? args.task_id.trim() : "";
      const taskId =
        rawTaskId && !/^(?:none|null|undefined)$/i.test(rawTaskId)
          ? rawTaskId
          : undefined;
      if (action === "status") {
        const snapshot = context.taskBridge.inspect(taskId);
        const recent = !taskId ? context.taskBridge.recentTasks?.() : undefined;
        output = snapshot
          ? {
              ...snapshot,
              ...(recent && recent.length > 1
                ? {
                    queuedCount: recent.filter((item) => item.state === "queued").length,
                    recentTasks: recent.slice(0, 5).map((item) => ({
                      taskId: item.taskId,
                      state: item.state,
                      prompt: item.prompt.slice(0, 80),
                      latestSummary: item.latestSummary.slice(0, 120),
                    })),
                  }
                : {}),
            }
          : {
              state: "none",
              message: "当前没有运行中或最近记录的后台任务。",
            };
      } else if (action === "cancel") {
        output = await context.taskBridge.cancel(taskId, "Cancelled by voice assistant tool");
      } else {
        if (typeof args.message !== "string" || !args.message.trim())
          throw new Error("补充任务要求需要非空 message。");
        if (!context.taskBridge.sendMessage)
          throw new Error("当前宿主未接入 Pi 消息队列。");
        output = await context.taskBridge.sendMessage(
          args.message.trim(),
          action === "steer" ? "steer" : "followUp",
          taskId,
        );
      }
      return output;
    },
  };
}
