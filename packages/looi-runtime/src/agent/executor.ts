import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { UserActionRef } from "@super-looi/contracts";
import type {
  AgentModelTier,
  TaskModelUsageSummary,
  TierModelBinding,
} from "./tiered-models.js";

export type AgentExecutionLane = "foreground" | "voice" | "plugin" | "schedule";
export type AgentScheduleExecutionPolicy = "check_only" | "authorized_action";

export interface AgentFailureInfo {
  stage: string;
  code?: string | number;
  reason: string;
}

export interface AgentToolFailureEvidence {
  callId: string;
  toolName: string;
  stage: string;
  code?: string | number;
  reason: string;
  recovered?: boolean;
}

export type AgentTaskState =
  | "queued"
  | "running"
  | "awaiting_approval"
  | "awaiting_input"
  | "cancelling"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "unknown";

export interface AgentStepEvent {
  step: number;
  phase:
    | "thinking"
    | "tool_start"
    | "tool_end"
    | "awaiting_approval"
    | "awaiting_input"
    | "done"
    | "error";
  toolName?: string;
  summary: string;
  taskId?: string;
  sessionId?: string;
  interaction?: AgentInteraction;
}

export interface AgentRunResult {
  taskId: string;
  sessionId: string;
  answer: string;
  steps: AgentStepEvent[];
  toolCallsCount: number;
  durationMs: number;
  finishReason: string;
  runtimeExited: boolean;
  executions?: AgentCommandEvidence[];
  artifacts?: Array<{ path: string; sha256: string; size: number }>;
  failure?: AgentFailureInfo;
  toolFailures?: AgentToolFailureEvidence[];
  modelUsage?: TaskModelUsageSummary;
}

export interface AgentCommandEvidence {
  callId: string;
  command: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  aborted: boolean;
  stdout?: string;
  stderr?: string;
}

export interface AgentInteraction {
  id: string;
  kind: "approval" | "question";
  details: Record<string, unknown>;
  expiresAt: string;
}

export interface AgentTask {
  id: string;
  sessionId: string;
  workspaceRoot: string;
  prompt: string;
  lane?: AgentExecutionLane;
  state: AgentTaskState;
  createdAt: string;
  updatedAt: string;
  steps: AgentStepEvent[];
  trace?: { traceId: string; spanId: string };
  interaction?: AgentInteraction;
  result?: AgentRunResult;
  error?: string;
  failure?: AgentFailureInfo;
  toolFailures?: AgentToolFailureEvidence[];
  modelUsage?: TaskModelUsageSummary;
  runtimeExited?: boolean;
}

export interface AgentShellOutput {
  taskId: string;
  callId: string;
  command: string;
  stream: "stdout" | "stderr" | "status";
  chunk: string;
}

export interface AgentRunOptions {
  traceContext?: import("../telemetry/langfuse.js").TraceContext;
  taskId?: string;
  /** Share persisted dialogue history while retaining a distinct task per turn. */
  sessionId?: string;
  workspaceRoot?: string;
  mode?: "voice" | "text";
  /** Approval choice is fixed when this task starts. */
  approvalMode?: "ask" | "local_auto" | "yolo";
  defaultLanguage?: "zh-CN" | "en-US";
  lane?: AgentExecutionLane;
  modelTier?: AgentModelTier;
  modelOverride?: TierModelBinding;
  /** Restrict this task to only these tools, skipping builtin workspace tools, plugin tools, and extensions. */
  customTools?: AgentTool<any>[];
  extraTools?: AgentTool<any>[];
  /** Tools appended strictly to the final root tool list (never inherited by subtasks, isolated, or schedule tasks). */
  rootTools?: AgentTool<any>[];
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
  /** Optional override for the `app_instructions` system prompt section on this task. */
  systemPrompt?: string;
  systemPromptOverrideSuffix?: string;
  scheduleExecutionPolicy?: AgentScheduleExecutionPolicy;
  onSideEffectBeforeExecute?: () => void;
  onStep?: (event: AgentStepEvent) => void;
  onShellOutput?: (event: AgentShellOutput) => void;
  signal?: AbortSignal;
  resume?: boolean;
}

export type AgentInteractionAnswer =
  | {
      outcome: "allowed-once" | "rejected" | "cancelled";
      userAction?: UserActionRef;
    }
  | { answers: Array<{ id: string; selected: string[]; custom?: string }> }
  | { cancelled: true };

export interface AgentStopResult {
  state: AgentTaskState;
  runtimeExited: boolean;
  confirmed: boolean;
}

export interface AgentExecutor {
  run(prompt: string, options?: AgentRunOptions): Promise<AgentRunResult>;
  sendMessage(taskId: string, message: string, behavior?: "steer" | "followUp"): Promise<"queued" | "handled">;
  getTask(id: string): AgentTask | undefined;
  listTasks(): AgentTask[];
  respond(
    taskId: string,
    requestId: string,
    answer: AgentInteractionAnswer,
  ): void;
  cancel(taskId: string, reason?: string): Promise<AgentStopResult>;
  close(reason?: string): Promise<void>;
}

export class AgentExecutionError extends Error {
  readonly stage?: string;
  readonly code?: string | number;
  override readonly cause?: unknown;
  readonly failure?: AgentFailureInfo;
  readonly toolFailures?: AgentToolFailureEvidence[];

  constructor(
    message: string,
    public readonly taskId?: string,
    details?: {
      stage?: string;
      code?: string | number;
      cause?: unknown;
      failure?: AgentFailureInfo;
      toolFailures?: AgentToolFailureEvidence[];
    },
  ) {
    super(message);
    this.name = "AgentExecutionError";
    this.stage = details?.stage ?? details?.failure?.stage;
    this.code = details?.code ?? details?.failure?.code;
    if (details?.cause !== undefined) {
      this.cause = details.cause;
    }
    this.failure =
      details?.failure ??
      (this.stage !== undefined
        ? {
            stage: this.stage,
            ...(this.code !== undefined ? { code: this.code } : {}),
            reason: message,
          }
        : undefined);
    this.toolFailures = details?.toolFailures;
  }
}
