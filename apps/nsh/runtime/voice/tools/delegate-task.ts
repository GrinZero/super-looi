import type { VoiceToolContext, VoiceToolSchema } from "./types.js";

const MAX_INLINE_ANSWER_CHARS = 12_000;

function capInlineAnswer(raw: string): string {
  return raw.length > MAX_INLINE_ANSWER_CHARS
    ? `${raw.slice(0, MAX_INLINE_ANSWER_CHARS)}…`
    : raw;
}

export function createDelegateTask(
  context: Pick<
    VoiceToolContext,
    "requestTask" | "taskBridge" | "toolTraceContext"
  >,
) {
  const schema: VoiceToolSchema = {
    type: "function",
    name: "delegate_task",
    description:
      "当前无法完成用户请求时，可以调用此工具，将目标、对象和已知上下文交给后台 Agent。可能直接返回完成结果，也可能先返回受理并稍后将结果带回对话；用户可以继续交流。工具审批方式由用户设置。",
    parameters: {
      type: "object",
      properties: { prompt: { type: "string" } },
      required: ["prompt"],
      additionalProperties: false,
    },
  };

  return {
    schema,
    async execute(
      args: Record<string, unknown>,
      callId: string,
    ): Promise<unknown> {
      if (
        typeof args.prompt !== "string" ||
        !args.prompt.trim() ||
        args.prompt.length > 4000
      ) {
        throw Object.assign(
          new Error("prompt must be nonempty text of at most 4000 characters"),
          { code: "INVALID_ARGUMENT", stage: "tool.delegate_task.arguments" },
        );
      }
      let output: unknown;
      const traceContext = context.toolTraceContext?.(callId);
      if (context.taskBridge) {
        const outcome = await context.taskBridge.submit(
          args.prompt,
          traceContext,
        );
        if (outcome.status === "completed") {
          output = {
            status: "completed",
            taskId: outcome.taskId,
            answer: capInlineAnswer(outcome.answer),
          };
        } else if (outcome.status === "running_in_background") {
          output = {
            status: "running_in_background",
            taskId: outcome.taskId,
            latestSummary: outcome.latestSummary,
            instruction:
              "已接下这件事。简短自然地承接用户，让对话继续；无需播报任务编号或强调后台执行，结果稍后交回来。",
          };
        } else if (outcome.status === "queued") {
          output = {
            status: "queued",
            taskId: outcome.taskId,
            position: outcome.position,
            latestSummary: outcome.latestSummary,
            instruction:
              "已记下并排在当前手头任务之后顺序处理。简短自然地应一声，让对话继续；无需播报任务编号。",
          };
        } else if (outcome.status === "waiting_user_confirmation") {
          output = {
            status: "waiting_user_confirmation",
            taskId: outcome.taskId,
            interactionKind: outcome.interactionKind,
            latestSummary: outcome.latestSummary,
            instruction:
              "任务需要用户在屏幕上确认授权或回答问题后才能继续，请简短提醒用户看一眼屏幕。",
          };
        } else if (outcome.status === "busy") {
          output = {
            status: "busy",
            taskId: outcome.taskId,
            latestSummary: outcome.latestSummary,
            instruction:
              "已有后台任务正在执行，请告知当前进度，或按用户意愿调用 manage_agent_task 取消原任务。",
          };
        } else {
          output = { error: outcome.error };
        }
      } else if (context.requestTask) {
        output = {
          answer: capInlineAnswer(
            await context.requestTask(args.prompt, traceContext),
          ),
        };
      } else {
        throw new Error("Task execution is not connected");
      }
      return output;
    },
  };
}
