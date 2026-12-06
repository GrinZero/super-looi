import type { VoiceToolContext, VoiceToolSchema } from "./types.js";

const VALID_ACTIONS = new Set(["status", "cancel", "steer", "follow_up"]);

export function createManageAgentTask(
  context: Pick<VoiceToolContext, "taskBridge">,
) {
  const schema: VoiceToolSchema = {
    type: "function",
    name: "manage_agent_task",
    description:
      "查询任务进度（status）、中止任务（cancel）、向执行中的任务补充或纠正要求（steer），或安排当前执行结束后继续处理的消息（follow_up）。补充消息使用 message 字段。",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "cancel", "steer", "follow_up"],
        },
        task_id: {
          type: "string",
        },
        message: { type: "string" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  };

  return {
    schema,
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
        output = await context.taskBridge.cancel(taskId);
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
