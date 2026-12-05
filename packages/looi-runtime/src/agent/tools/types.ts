import type { AgentTool } from "@earendil-works/pi-agent-core";
import type {
  AgentCommandEvidence,
  AgentInteractionAnswer,
  AgentRunOptions,
  AgentScheduleExecutionPolicy,
} from "../executor.js";
import type { LangfuseTracer, TraceContext } from "../../telemetry/langfuse.js";
import type { WorkspaceArtifactTracker } from "./artifact-tracker.js";
import type { DelegateSubtaskResult } from "./delegate-subtask.js";

export interface WorkspaceArtifact {
  path: string;
  sha256: string;
  size: number;
}

export interface WorkspaceToolsHost {
  taskId: string;
  sessionId: string;
  workspaceRoot: string;
  sessionsDirectory: string;
  commandTimeoutMs: number;
  artifacts: WorkspaceArtifactTracker;
  executions: AgentCommandEvidence[];
  pendingShell: Set<string>;
  killShells: Set<() => void>;
  isStopped: () => boolean;
  onShellExit?: (command: string, exitCode: number | null, stderr: string) => void;
  onShellOutput?: AgentRunOptions["onShellOutput"];
  askUserQuestion: (
    requestId: string,
    questions: Array<{
      id: string;
      question: string;
      options?: Array<{ label: string }>;
    }>,
    signal?: AbortSignal,
  ) => Promise<AgentInteractionAnswer>;
  additionalTools?: AgentTool<any>[];
  scheduleExecutionPolicy?: AgentScheduleExecutionPolicy;
  tracer?: LangfuseTracer;
  getToolTraceContext?: (toolCallId: string) => TraceContext | undefined;
  runSubtask?: (request: {
    objective: string;
    context: string;
    allowedTools?: string[];
    signal?: AbortSignal;
  }) => Promise<DelegateSubtaskResult>;
}
