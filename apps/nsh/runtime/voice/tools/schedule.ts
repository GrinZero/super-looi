import {
  executeManageQuietHours,
  executeManageSchedule,
  type ScheduleToolEngine,
} from "../../tools/schedule-tools.js";
import type { VoiceToolSchema } from "./types.js";

export type VoiceSchedule = ScheduleToolEngine;

const MANAGE_SCHEDULE_SCHEMA: VoiceToolSchema = {
  type: "function",
  name: "manage_schedule",
  description:
    "用于定时任务、一次性提醒与周期检查（不用于勿扰时段或待办事项管理；勿扰请用 manage_quiet_hours，待办事项管理请调 delegate_task）。create 必填 title、prompt、trigger_kind 及对应时间（once: delay_seconds 或 run_at；interval: every_seconds>=60；cron: 5段 cron_expr）和 execution_policy（check_only 仅只读检查 / authorized_action 用户授权操作）；update/cancel/run_now 必填 rule_id；list 可按 state 过滤。",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["create", "list", "update", "cancel", "run_now"],
        description: "操作类型：create、list、update、cancel 或 run_now。",
      },
      rule_id: {
        type: "string",
        description: "规则 ID（update、cancel、run_now 必填）。",
      },
      title: {
        type: "string",
        description: "规则简短标题（create 必填）。",
      },
      prompt: {
        type: "string",
        description: "触发时在隔离会话中执行的完整自包含指令（create 必填）。",
      },
      trigger_kind: {
        type: "string",
        enum: ["once", "interval", "cron"],
        description: "触发方式：once、interval 或 cron（create 必填）。",
      },
      delay_seconds: {
        type: "string",
        description: "once 相对延迟秒数，例如 '300' 表示 5 分钟后。",
      },
      run_at: {
        type: "string",
        description: "once 绝对触发时间（ISO-8601 字符串）。",
      },
      every_seconds: {
        type: "string",
        description: "interval 固定间隔秒数（整数字符串，至少 '60'）。",
      },
      cron_expr: {
        type: "string",
        description: "5 段标准 Cron 表达式（分 时 日 月 周），如 '0 9 * * *'。",
      },
      execution_policy: {
        type: "string",
        enum: ["check_only", "authorized_action"],
        description: "权限策略：只读检查传 check_only，写操作或控制设备传 authorized_action。",
      },
      dedupe_key: {
        type: "string",
        description: "可选去重键。",
      },
      enabled: {
        type: "string",
        enum: ["true", "false"],
        description: "是否启用（'true' 或 'false'）。",
      },
      state: {
        type: "string",
        enum: [
          "active",
          "running",
          "paused",
          "completed",
          "expired",
          "cancelled",
          "unconfirmed",
        ],
        description: "action=list 时的状态过滤条件。",
      },
    },
    required: ["action"],
    additionalProperties: false,
  },
};

const MANAGE_QUIET_HOURS_SCHEMA: VoiceToolSchema = {
  type: "function",
  name: "manage_quiet_hours",
  description:
    "查询、添加、修改、删除或开关勿扰时段（如「晚上十一点到早上八点别出声」）。支持跨午夜（start_time='23:00', end_time='08:00'）。add 需 start_time/end_time；update/remove 必填 window_id；set_enabled 必填 enabled。",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["list", "add", "update", "remove", "set_enabled"],
        description: "操作类型：list、add、update、remove 或 set_enabled。",
      },
      window_id: {
        type: "string",
        description: "勿扰时段 ID（update、remove 必填）。",
      },
      label: {
        type: "string",
        description: "时段名称，例如 '夜间勿扰'。",
      },
      start_time: {
        type: "string",
        description: "24 小时制本地开始时间 HH:MM，例如 '23:00'。",
      },
      end_time: {
        type: "string",
        description: "24 小时制本地结束时间 HH:MM，例如 '08:00'（早于开始时间表示跨午夜）。",
      },
      days_of_week: {
        type: "string",
        description: "可选适用星期，逗号分隔 0(周日)..6(周六)，如 '1,2,3,4,5'；省略表示每天。",
      },
      enabled: {
        type: "string",
        enum: ["true", "false"],
        description: "set_enabled 时控制总开关；add/update 时控制该时段开关（'true' 或 'false'）。",
      },
    },
    required: ["action"],
    additionalProperties: false,
  },
};

export function createVoiceScheduleTools(schedule: VoiceSchedule, sessionId: string) {
  return [
    {
      schema: MANAGE_SCHEDULE_SCHEMA,
      execute(args: Record<string, unknown>) {
        return executeManageSchedule(schedule, args, {
          sourceSessionId: sessionId || undefined,
        });
      },
    },
    {
      schema: MANAGE_QUIET_HOURS_SCHEMA,
      execute(args: Record<string, unknown>) {
        return executeManageQuietHours(schedule, args);
      },
    },
  ] as const;
}
