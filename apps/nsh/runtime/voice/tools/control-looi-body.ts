import type {
  VoiceBodyControlOptions,
  VoiceToolContext,
  VoiceToolSchema,
} from "./types.js";

const VALID_BODY_ACTIONS = new Set([
  "head_up",
  "head_center",
  "head_down",
  "head_set",
  "forward",
  "backward",
  "turn_left",
  "turn_right",
  "move",
  "light_on",
  "light_off",
  "light_set",
  "read_power",
  "stop",
]);

function parseOptionalNumber(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

const CONTROL_LOOI_BODY_SCHEMA: VoiceToolSchema = {
  type: "function",
  name: "control_looi_body",
  description:
    "仅控制 LOOI 机器人蓝牙底座本身：头部俯仰（head_up/head_center/head_down/head_set）、底盘移动或停下（forward/backward/turn_left/turn_right/move/stop，stop 仅停底座运动，取消后台任务用 manage_agent_task）、底座自带补光灯（light_on/light_off/light_set，不控家居灯具）及读取电量（read_power）。",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: [...VALID_BODY_ACTIONS],
        description: "底座动作枚举值，如 head_up、head_set、move、light_set、read_power 或 stop。",
      },
      duration_ms: {
        type: "string",
        description: "移动脉冲时长（50..1200 毫秒整数字符串）",
      },
      head_degrees: {
        type: "string",
        description: "头部俯仰角度（25=低头..55=平视..85=抬头，配合 head_set）",
      },
      brightness: {
        type: "string",
        description: "底座补光灯亮度（0..255，配合 light_set 或 light_on）",
      },
      speed: {
        type: "string",
        description: "直行速度（-127..127，正数前进负数后退，配合 move）",
      },
      turn: {
        type: "string",
        description: "转向角速度（-127..127，正数左转负数右转，配合 move）",
      },
    },
    required: ["action"],
    additionalProperties: false,
  },
};

export function createControlLooiBody(
  context: Pick<VoiceToolContext, "controlBody">,
) {
  return {
    schema: CONTROL_LOOI_BODY_SCHEMA,
    async execute(args: Record<string, unknown>): Promise<unknown> {
      if (!context.controlBody)
        throw new Error("Body control is not connected");
      let output: unknown;
      const action = typeof args.action === "string" ? args.action.trim() : "";
      if (!VALID_BODY_ACTIONS.has(action)) {
        throw Object.assign(new Error(`Unsupported body action: ${action}`), {
          code: "INVALID_ARGUMENT",
        });
      }
      const durationMs = parseOptionalNumber(args.duration_ms);
      const headDegrees = parseOptionalNumber(args.head_degrees);
      const brightness = parseOptionalNumber(args.brightness);
      const speed = parseOptionalNumber(args.speed);
      const turn = parseOptionalNumber(args.turn);
      const extra: VoiceBodyControlOptions = {
        ...(headDegrees !== undefined ? { headDegrees } : {}),
        ...(brightness !== undefined ? { brightness } : {}),
        ...(speed !== undefined ? { speed } : {}),
        ...(turn !== undefined ? { turn } : {}),
      };
      output =
        Object.keys(extra).length > 0
          ? await context.controlBody(action, durationMs, extra)
          : await context.controlBody(action, durationMs);
      return output;
    },
  };
}
