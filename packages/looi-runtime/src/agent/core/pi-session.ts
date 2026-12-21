import path from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { InMemoryCredentialStore, type CredentialStore } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createReadTool, createWriteTool, createEditTool,
  createPowerShellTool, createFindTool, createLsTool, createGrepTool,
  type ExtensionAPI,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SettingsManager,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { CHECK_ONLY_ALLOWED_TOOLS } from "../../schedule/check-policy.js";
import type { AgentScheduleExecutionPolicy } from "../executor.js";
import { resolvePiModelAndStream, type ModelStreamConfig } from "./model-resolver.js";
import { NOOP_TRACER, type LangfuseTracer, type TraceContext } from "../../telemetry/langfuse.js";
import { wrapStreamFnWithLangfuse } from "../../telemetry/llm-observer.js";
import type {
  AgentModelTier,
  ModelRoutingSource,
  ResolvedModelCandidate,
  TaskModelCallRecord,
  TierExecutionPlan,
  TierModelBinding,
} from "../tiered-models.js";

export interface PiSessionConfig extends ModelStreamConfig {
  resolveTierPlan?: (
    tier: AgentModelTier,
    override?: TierModelBinding,
  ) => TierExecutionPlan;
  buildModelStreamConfig?: (candidate: ResolvedModelCandidate) => ModelStreamConfig;
  taskTools?: (context: {
    taskId: string;
    sessionId?: string;
    workspaceRoot: string;
    approvalMode: "ask" | "local_auto" | "yolo";
    commandTimeoutMs: number;
    scheduleExecutionPolicy?: AgentScheduleExecutionPolicy;
    traceContext?: TraceContext;
    getToolTraceContext?: (toolCallId: string) => TraceContext | undefined;
    onShellOutput?: (event: {
      callId: string;
      command: string;
      stream: "stdout" | "stderr" | "status";
      chunk: string;
    }) => void;
  }) => { tools: AgentTool<any>[]; skillPaths?: readonly string[]; guestClis?: readonly string[] };
  customPrompt?: string;
  onShellExit?: (command: string, exitCode: number | null, stderr: string) => void;
  beforeToolCall?: (context: {
    callId: string;
    toolName: string;
    arguments: Record<string, unknown>;
    sessionId: string;
    workspaceRoot: string;
    approvalMode: "ask" | "local_auto" | "yolo";
    scheduleExecutionPolicy?: AgentScheduleExecutionPolicy;
  }) =>
    | Promise<
        | undefined
        | { readonly decision: "allow" }
        | { readonly decision: "ask"; readonly promptPayload: Record<string, unknown> }
        | { readonly decision: "deny"; readonly stage?: string; readonly code: string; readonly reason: string }
      >
    | undefined;
  assembleTurnContext?: (input: {
    taskId: string;
    sessionId: string;
    prompt: string;
  }) =>
    | Promise<
        | {
            readonly contextText?: string;
            readonly images?: Array<{ type: "image"; data: string; mimeType: string }>;
          }
        | undefined
      >
    | {
        readonly contextText?: string;
        readonly images?: Array<{ type: "image"; data: string; mimeType: string }>;
      }
    | undefined;
  customTools?: AgentTool<any>[];
  agentDirectory?: string;
  credentialStore?: CredentialStore;
  redactSecrets?: (text: string) => string;
  settings?: Parameters<SettingsManager["applyOverrides"]>[0];
  resources?: Omit<ConstructorParameters<typeof DefaultResourceLoader>[0], "cwd" | "agentDir" | "settingsManager">;
}

import { workspaceBashDefinition } from "../tools/bash.js";
import { describeTool, type ToolDetails } from "./tool-inventory.js";
import { questionToolDefinition } from "../tools/ask-user-question.js";
import { sessionsToolDefinition } from "../tools/sessions.js";

export const DEFAULT_ACTIVE_TOOLS = [
  "read",
  "bash",
  "edit",
  "write",
  "ls",
  "find",
  "grep",
  "codemode",
  "tool_search",
] as const;
const BUILTIN_PI_TOOL_NAMES = [
  "read",
  "bash",
  "powershell",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
] as const;

export function configuredTaskTools(workspace: string): ToolDetails[] {
  const tools = [
    createReadTool(workspace), createWriteTool(workspace), createEditTool(workspace),
    workspaceBashDefinition(workspace), createPowerShellTool(workspace), createFindTool(workspace),
    createLsTool(workspace), createGrepTool(workspace), questionToolDefinition, sessionsToolDefinition,
  ].map(describeTool);
  // These SDK extensions publish their definitions synchronously through registerTool.
  const registry: Pick<ExtensionAPI, "registerTool"> = {
    registerTool: (definition) => { tools.push(describeTool(definition)); },
  };
  createCodemodeExtension()(registry as ExtensionAPI);
  createToolSearchExtension()(registry as ExtensionAPI);
  return tools;
}

const sessionsWithExplicitToolPolicy = new WeakSet<object>();

export function markSessionExplicitToolPolicy(session: object): void {
  sessionsWithExplicitToolPolicy.add(session);
}

function isDefaultActiveCustomTool(tool: {
  exposure?: string;
  defaultActive?: boolean;
}): boolean {
  if (tool.defaultActive === false) return false;
  if (
    tool.exposure === "deferred" ||
    tool.exposure === "codemode" ||
    tool.exposure === "hidden"
  ) {
    return false;
  }
  return true;
}

/**
 * Monotonically appends any missing baseline or newly enabled direct plugin tools without removing
 * currently active tools (preserving tool prefix order for prompt caching and loaded deferred tools).
 * Skips deferred/codemode/hidden tools (discovered via `tool_search`) and respects explicit
 * `defaultTools` or `codemode.mode === "only"` from either in-memory or disk settings.
 */
export function ensureBaselineActiveTools(
  session: {
    getAllTools: () => Array<{ name: string; exposure?: string }>;
    getActiveToolNames: () => string[];
    setActiveToolsByName: (names: string[]) => void;
  },
  customTools: readonly { name: string; exposure?: string; defaultActive?: boolean }[],
): void {
  if (sessionsWithExplicitToolPolicy.has(session)) return;
  const allToolsByName = new Map(session.getAllTools().map((t) => [t.name, t]));
  const currentActive = session.getActiveToolNames();
  const currentActiveSet = new Set(currentActive);
  const directCustomToolNames = customTools
    .filter((t) => {
      const registered = allToolsByName.get(t.name);
      return Boolean(registered) && isDefaultActiveCustomTool({
        exposure: registered?.exposure ?? t.exposure,
        defaultActive: t.defaultActive,
      });
    })
    .map((t) => t.name);
  const baselineTools = [
    ...DEFAULT_ACTIVE_TOOLS.filter((name) => allToolsByName.has(name)),
    ...directCustomToolNames,
  ];
  const missingBaseline = baselineTools.filter((name) => !currentActiveSet.has(name));
  if (missingBaseline.length > 0) {
    session.setActiveToolsByName([...currentActive, ...new Set(missingBaseline)]);
  }
}

/** Bind the official SDK to App-owned credentials, resources, and model observations. */
export async function createPiSession(input: {
  config: PiSessionConfig;
  workspaceRoot: string;
  stateDirectory: string;
  sessionManager: import("@earendil-works/pi-coding-agent").SessionManager;
  extension: ExtensionFactory;
  tools: AgentTool<any>[];
  isolatedToolSet?: boolean;
  /** Optional strict allowlist of tool names (built-in, extension, and custom tools). */
  allowedTools?: readonly string[];
  scheduleExecutionPolicy?: AgentScheduleExecutionPolicy;
  tracer?: LangfuseTracer;
  getTraceContext: () => TraceContext | undefined;
  getStep: () => number;
  onGeneration: (context: TraceContext) => void;
}) {
  const { config } = input;
  const isCheckOnly = input.scheduleExecutionPolicy === "check_only";
  const isolated = Boolean(input.isolatedToolSet || config.customTools);
  const agentDir = path.resolve(config.agentDirectory ?? input.stateDirectory);
  const settingsManager = config.settings
    ? SettingsManager.inMemory(config.settings, { projectTrusted: true })
    : SettingsManager.create(input.workspaceRoot, agentDir, { projectTrusted: true });
  if (typeof WebAssembly === "undefined" && config.settings?.images?.autoResize === undefined) {
    // QuickJS mobile runtimes do not expose WebAssembly for Photon image resizing;
    // native camera frames are already downscaled by DeviceCameraHost.
    settingsManager.applyOverrides({ images: { autoResize: false } });
  }
  const { model, streamFn, models } = resolvePiModelAndStream(config);
  const modelRuntime = await ModelRuntime.create({
    credentials: config.credentialStore ?? new InMemoryCredentialStore(),
    modelsPath: path.join(agentDir, "models.json"),
    refreshOnCreate: false,
  });
  for (const provider of models?.getProviders() ?? []) modelRuntime.registerNativeProvider(provider);
  if (config.apiKey || config.streamFn) {
    await modelRuntime.setRuntimeApiKey(
      model.provider,
      config.apiKey ?? "injected-stream-key",
    );
  }
  const stream = config.streamFn ? streamFn : modelRuntime.streamSimple.bind(modelRuntime);
  // Keep the SDK's stream function intact: it owns routing, provider hooks and summary auth.
  modelRuntime.streamSimple = wrapStreamFnWithLangfuse(stream, {
    tracer: input.tracer ?? NOOP_TRACER,
    getTraceContext: input.getTraceContext,
    getStep: input.getStep,
    onGeneration: input.onGeneration,
    modelTier: config.modelTier,
    providerId: config.providerId ?? model.provider,
    routingSource: config.routingSource,
    callLabel: config.callLabel,
    onCallRecorded: config.onCallRecorded,
  });

  const hasAllowedTools = !isCheckOnly && !isolated && input.allowedTools !== undefined;
  const allowedToolSet = hasAllowedTools ? new Set(input.allowedTools) : undefined;
  const extensionFactories = isCheckOnly || isolated
    ? [...(config.resources?.extensionFactories ?? []), input.extension]
    : hasAllowedTools
      ? [
          ...(allowedToolSet!.has("codemode") ? [createCodemodeExtension()] : []),
          ...(allowedToolSet!.has("tool_search") ? [createToolSearchExtension()] : []),
          ...(config.resources?.extensionFactories ?? []),
          input.extension,
        ]
      : [
          createCodemodeExtension(),
          createToolSearchExtension(),
          createMcpExtension({ logPath: path.join(agentDir, "mcp.log") }),
          ...(config.resources?.extensionFactories ?? []),
          input.extension,
        ];

  const resources = new DefaultResourceLoader({
    ...config.resources,
    cwd: input.workspaceRoot,
    agentDir,
    settingsManager,
    noThemes: true,
    ...(isolated
      ? {
          noSkills: true,
          noPromptTemplates: true,
          noContextFiles: true,
          noExtensions: true,
          additionalSkillPaths: undefined,
          additionalExtensionPaths: undefined,
          additionalPromptTemplatePaths: undefined,
        }
      : {}),
    extensionFactories,
  });
  await resources.reload();
  const settingsErrors = settingsManager.drainErrors();
  if (settingsErrors.length) {
    throw new Error(`Pi settings load failed: ${settingsErrors.map(item => `${item.scope} ${item.path ?? ""}: ${item.error.message}`).join("; ")}`);
  }
  const hasExplicitToolPolicy =
    settingsManager.getDefaultTools() !== undefined ||
    (config.settings?.codemode?.mode ??
      settingsManager.getProjectSettings().codemode?.mode ??
      settingsManager.getGlobalSettings().codemode?.mode) === "only";
  if (isCheckOnly) {
    settingsManager.applyOverrides({ defaultTools: ["read", "ls", "find", "grep"] });
  } else if (isolated) {
    settingsManager.applyOverrides({ defaultTools: [] });
  } else if (hasAllowedTools) {
    settingsManager.applyOverrides({ defaultTools: [...input.allowedTools!] });
  } else if (settingsManager.getDefaultTools() === undefined) {
    settingsManager.applyOverrides({ defaultTools: [...DEFAULT_ACTIVE_TOOLS] });
  }
  const failures = resources.getExtensions().errors;
  if (failures.length) {
    throw new Error(`Pi resource loading failed: ${failures.map(item => `${item.path}: ${item.error}`).join("; ")}`);
  }

  let sessionToolOptions: Partial<Parameters<typeof createAgentSession>[0]> = {};
  if (isCheckOnly) {
    if (config.customTools || isolated) {
      const customNames = new Set(input.tools.map((tool) => tool.name));
      const builtinToExclude = BUILTIN_PI_TOOL_NAMES.filter((name) => !customNames.has(name));
      sessionToolOptions = {
        noTools: "builtin" as const,
        tools: [...CHECK_ONLY_ALLOWED_TOOLS],
        excludeTools: builtinToExclude,
      };
    } else {
      sessionToolOptions = {
        tools: [...CHECK_ONLY_ALLOWED_TOOLS],
      };
    }
  } else if (isolated) {
    sessionToolOptions = { noTools: "builtin" as const };
  } else if (hasAllowedTools) {
    sessionToolOptions =
      input.allowedTools!.length === 0
        ? { noTools: "all" as const }
        : { tools: [...input.allowedTools!] };
  }

  const { session } = await createAgentSession({
    cwd: input.workspaceRoot,
    agentDir,
    model,
    modelRuntime,
    settingsManager,
    resourceLoader: resources,
    sessionManager: input.sessionManager,
    customTools: input.tools,
    ...sessionToolOptions,
  });
  if (hasExplicitToolPolicy) {
    sessionsWithExplicitToolPolicy.add(session);
  }
  // The App owns one native interaction surface and serial device command receipts.
  session.agent.toolExecution = "sequential";
  return session;
}
