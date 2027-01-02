import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { DatabaseSync } from "node:sqlite";
import type {
  AgentRunOptions,
  AgentRunResult,
  AgentScheduleExecutionPolicy,
  AgentTask,
  PiExecutorConfig,
} from "@super-looi/runtime/agent";
import type {
  AgentModelTier,
  ResolvedTierSlot,
  TieredModelBindings,
  TierModelBinding,
} from "@super-looi/runtime/agent/tiered-models";
import type {
  CompatibleApiProtocol,
  CustomEndpointConfig,
  LlmBrandId,
  ModelProviderCatalogRegistry,
} from "@super-looi/runtime/agent/llm-providers";
import type { SqliteRuntimeStore } from "@super-looi/runtime/storage";
import type { LangfuseTracer, TraceContext, TraceContextLike } from "@super-looi/runtime/telemetry";
import type { UiActionGuard, Vault } from "../vault.js";

export interface LlmModelItem {
  id: string;
  name: string;
  reasoning: boolean;
  contextWindow: number;
  isCustom: boolean;
}

export interface LlmChannelStatus {
  providerId: string;
  label: string;
  baseUrl: string;
  protocolLabel: string;
  authTypes: Array<"api_key" | "oauth">;
  defaultModelId: string;
  recommendedModels?: Partial<Record<AgentModelTier, string[]>>;
  onlineModelListOnly?: boolean;
  hasApiKey: boolean;
  hasOAuth: boolean;
  oauthExpiresAt: number | null;
  oauthAutoRefresh?: boolean;
  models: LlmModelItem[];
  modelsFetched?: boolean;
  modelsError?: string;
  pluginId?: string;
}

export interface LlmBrandStatus {
  brandId: LlmBrandId;
  label: string;
  shortLabel: string;
  configured: boolean;
  channels: LlmChannelStatus[];
  pluginId?: string;
}

export interface LlmCatalogSnapshot {
  brands: LlmBrandStatus[];
  active: {
    brandId: LlmBrandId;
    providerId: string;
    modelId: string;
    authType: "api_key" | "oauth";
  } | null;
  tiers: TieredModelBindings;
  resolvedTiers: Record<AgentModelTier, ResolvedTierSlot>;
  custom: CustomEndpointConfig;
}

export type LlmOAuthUiEvent =
  | {
      kind: "device_code";
      userCode: string;
      verificationUri: string;
      expiresInSeconds?: number;
    }
  | { kind: "auth_url"; url: string; instructions?: string }
  | { kind: "awaiting_callback"; message: string; placeholder: string }
  | { kind: "progress"; message: string };

export interface LlmConnectionTestInput {
  providerId: string;
  apiKey?: string;
  modelId?: string;
  custom?: CustomEndpointConfig;
}

export type LlmConnectionTestResult =
  | {
      readonly ok: true;
      readonly providerId: string;
      readonly models: ReadonlyArray<{ readonly id: string; readonly name: string }>;
    }
  | {
      readonly ok: false;
      readonly providerId: string;
      readonly stage: string;
      readonly code: string | number;
      readonly reason: string;
    };

export interface LlmModelStreamConfig {
  modelsRegistry: NonNullable<PiExecutorConfig["modelsRegistry"]>;
  providerId: string;
  model: string;
  apiKey?: string;
  baseUrl?: string;
}

export interface AgentTaskToolContext {
  taskId: string;
  sessionId?: string;
  workspaceRoot: string;
  approvalMode: "ask" | "local_auto" | "yolo";
  commandTimeoutMs: number;
  scheduleExecutionPolicy?: AgentScheduleExecutionPolicy;
  isForegroundTask: boolean;
  traceContext?: TraceContext;
  getToolTraceContext?: (toolCallId: string) => TraceContext | undefined;
  onShellOutput?: (event: {
    callId: string;
    command: string;
    stream: "stdout" | "stderr" | "status";
    chunk: string;
  }) => void;
}

export interface ActiveTaskSummary {
  readonly id: string;
  readonly sessionId: string;
  readonly lane: "foreground" | "voice" | "plugin" | "schedule";
  readonly state:
    | "queued"
    | "running"
    | "awaiting_approval"
    | "awaiting_input"
    | "cancelling";
  readonly prompt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly stepCount: number;
  readonly latestStep?: {
    readonly step: number;
    readonly phase:
      | "thinking"
      | "tool_start"
      | "tool_end"
      | "awaiting_approval"
      | "awaiting_input"
      | "done"
      | "error";
    readonly toolName?: string;
    readonly summary: string;
  };
}

export interface AgentRunInputOptions {
  onShellOutput?: AgentRunOptions["onShellOutput"];
  agentOnly?: boolean;
  defaultLanguage?: "zh-CN" | "en-US";
  mode?: "text" | "voice";
  approvalMode?: "ask" | "local_auto" | "yolo";
  traceContext?: TraceContext;
  modelTier?: AgentModelTier;
  modelOverride?: TierModelBinding;
  /** Disable root Intelligent UI presentation tools for this turn (e.g. submit continuation). */
  disableIntelligentUi?: boolean;
}

export type AgentUserTurnGuardResult =
  | {
      readonly decision: "block";
      readonly pluginId?: string;
      readonly stage?: string;
      readonly code?: string;
      readonly reason: string;
      readonly spokenReply?: string;
      readonly cause?: unknown;
    }
  | {
      readonly decision: "handled";
      readonly pluginId?: string;
      readonly spokenReply?: string;
      readonly answer?: string;
    };

export interface PluginBackgroundTaskOptions {
  readonly sessionId?: string;
  readonly approvalMode?: "ask" | "local_auto" | "yolo";
  readonly defaultLanguage?: "zh-CN" | "en-US";
  readonly images?: ReadonlyArray<{
    readonly type: "image";
    readonly data: string;
    readonly mimeType: string;
  }>;
  readonly signal?: AbortSignal;
  readonly traceContext?: TraceContextLike;
}

export interface PluginBackgroundTaskResult {
  readonly taskId: string;
  readonly sessionId: string;
  readonly answer: string;
  readonly blockedApprovals?: ReadonlyArray<{
    readonly toolName?: string;
    readonly operation?: string;
  }>;
}

export interface PluginLlmCompleteRequest {
  readonly systemPrompt?: string;
  readonly prompt: string;
  readonly images?: ReadonlyArray<{
    readonly data: string;
    readonly mimeType: string;
  }>;
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
  readonly traceName?: string;
  readonly traceContext?: TraceContextLike;
}

export interface AgentRuntimeOptions {
  phone?: import("../phone/controller.js").PhoneController;
  vault: Vault;
  catalog?: ModelProviderCatalogRegistry;
  onCatalogChanged?: (snapshot: LlmCatalogSnapshot) => void;
  database: DatabaseSync;
  storage: SqliteRuntimeStore;
  tracer: LangfuseTracer;
  uiSessionId: string;
  assertUiAction: UiActionGuard;
  redactSecrets: (text: string) => string;
  isClosed?: () => boolean;
  now?: () => Date;
  stateDirectory?: string;
  workspaceRoot?: string;
  customPrompt?: string;
  systemPrompt?: string;
  additionalTools?: AgentTool<any>[];
  resolveTaskTools?: (context: AgentTaskToolContext) => {
    tools: AgentTool<any>[];
    skillPaths?: readonly string[];
    guestClis?: readonly string[];
  };
  approvalRequiredTools?: readonly string[];
  evaluateUserTurn?: (text: string) => Promise<AgentUserTurnGuardResult | undefined>;
  onShellExit?: PiExecutorConfig["onShellExit"];
  beforeToolCall?: PiExecutorConfig["beforeToolCall"];
  assembleTurnContext?: PiExecutorConfig["assembleTurnContext"];
  beforeExecutorClose?: () => Promise<void>;
  onExecutorReady?: () => void;
  onTaskPersisted?: (task: AgentTask) => void;
  onForegroundTurnSucceeded?: (input: {
    task: AgentTask;
    result: AgentRunResult;
    userPrompt: string;
  }) => void;
  onForegroundTurnFinished?: (taskId: string) => void;
  onActiveTasksChanged?: () => void;
}

export type { CompatibleApiProtocol, CustomEndpointConfig, LlmBrandId };
