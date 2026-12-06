import { randomUUID } from "node:crypto";
import { createAssistantMessageEventStream, getCurrentSystemMessage, getSystemMessageText, type AssistantMessage, type Model, type Api, type Usage } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { LangfuseTracer, TraceContext } from "./langfuse.js";
import type {
  AgentModelTier,
  ModelRoutingSource,
  TaskModelCallRecord,
} from "../agent/tiered-models.js";

function extractReportedUsage(usage?: Usage): {
  usageReported: boolean;
  mapped?: TaskModelCallRecord["usage"];
} {
  if (!usage) return { usageReported: false };
  const input = usage.input ?? 0;
  const output = usage.output ?? 0;
  const cacheRead = usage.cacheRead ?? 0;
  const cacheWrite = usage.cacheWrite ?? 0;
  const total = usage.totalTokens ?? 0;
  const hasAny =
    input > 0 || output > 0 || cacheRead > 0 || cacheWrite > 0 || total > 0;
  if (!hasAny) return { usageReported: false };
  return {
    usageReported: true,
    mapped: {
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      totalTokens: total || input + output,
    },
  };
}

export function wrapStreamFnWithLangfuse(baseStreamFn: StreamFn, options: {
  tracer: LangfuseTracer;
  getTraceContext: () => TraceContext | undefined;
  getStep?: () => number;
  onGeneration?: (context: TraceContext) => void;
  modelTier?: AgentModelTier;
  providerId?: string;
  routingSource?: ModelRoutingSource;
  callLabel?: string;
  onCallRecorded?: (record: TaskModelCallRecord) => void;
}): (...args: Parameters<StreamFn>) => ReturnType<typeof createAssistantMessageEventStream> {
  const tier = options.modelTier ?? "main";
  const routingSource = options.routingSource ?? "auto-tier";
  return (model, context, streamOptions) => {
    const providerId = options.providerId ?? model.provider;
    const system = getCurrentSystemMessage(context.messages);
    const systemPrompt = system ? getSystemMessageText(system) : undefined;
    const step = options.getStep?.();
    const observation = options.tracer.start("llm.chat", "generation", options.getTraceContext(), {
      ...(step ? { "langfuse.observation.metadata.step": step } : {}),
      "langfuse.observation.metadata.model_tier": tier,
      "langfuse.observation.metadata.provider": providerId,
      "langfuse.observation.metadata.routing_source": routingSource,
      ...(options.callLabel ? { "langfuse.observation.metadata.call_label": options.callLabel } : {}),
      "langfuse.observation.model.name": model.id,
      "langfuse.observation.model.parameters": { samplingParams: model.samplingParams, thinkingLevel: streamOptions?.reasoning },
      "langfuse.observation.input": { systemPrompt, messages: context.messages, tools: system?.toolsAdded },
    });
    if (options.tracer.enabled) options.onGeneration?.(observation.context);
    let requestPayload: unknown;
    const observedOptions = { ...streamOptions, onPayload: async (payload: unknown, requestModel: Model<Api>) => {
      const replacement = await streamOptions?.onPayload?.(payload, requestModel);
      requestPayload = structuredClone(replacement ?? payload);
      return replacement;
    } };
    const requestAttributes = () => requestPayload === undefined ? {} : { "langfuse.observation.metadata.request": requestPayload };
    const target = createAssistantMessageEventStream();
    let callRecorded = false;
    const emitCallRecord = (usage?: Usage) => {
      if (callRecorded || !options.onCallRecorded) return;
      callRecorded = true;
      const reported = extractReportedUsage(usage);
      options.onCallRecorded({
        id: randomUUID(),
        tier,
        providerId,
        modelId: model.id,
        routingSource,
        usageReported: reported.usageReported,
        ...(reported.mapped ? { usage: reported.mapped } : {}),
        timestamp: new Date().toISOString(),
        ...(options.callLabel ? { label: options.callLabel } : {}),
      });
    };
    void (async () => {
      let firstDelta: number | undefined;
      let observationEnded = false;
      try {
        const source = await baseStreamFn(model, context, observedOptions);
        for await (const event of source) {
          if (!firstDelta && ["text_delta", "thinking_delta", "toolcall_delta"].includes(event.type)) firstDelta = Date.now();
          if (event.type === "done" || event.type === "error") {
            const message = event.type === "done" ? event.message : event.error;
            emitCallRecord(message.usage);
            observationEnded = true;
            observation.end({ ...requestAttributes(), ...observationResult(model, message, firstDelta) });
          }
          target.push(event);
        }
        const finalMessage = await source.result();
        emitCallRecord(finalMessage.usage);
        if (!observationEnded) {
          observationEnded = true;
          observation.end({ ...requestAttributes(), ...observationResult(model, finalMessage, firstDelta) });
        }
        target.end(finalMessage);
      } catch (error) {
        emitCallRecord(undefined);
        if (!observationEnded) {
          observationEnded = true;
          observation.end({
            ...requestAttributes(),
            "langfuse.observation.metadata.stopReason": "error",
            "langfuse.observation.level": "ERROR",
            "langfuse.observation.status_message": String(error),
          });
        }
        const failed = {
          role: "assistant", content: [], api: model.api, provider: model.provider,
          model: model.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "error", errorMessage: String(error), timestamp: Date.now(),
        } as AssistantMessage;
        target.push({ type: "error", reason: "error", error: failed });
        target.end(failed);
      }
    })();
    return target;
  };
}

function observationResult(model: Model<Api>, message: AssistantMessage, firstDelta?: number) {
  const usage = message.usage;
  const reported = extractReportedUsage(usage).usageReported;
  const toolCallsCount = Array.isArray(message.content)
    ? message.content.filter((block) => block?.type === "toolCall").length
    : 0;
  const priced = usage.cost.totalFromProvider === true || [model.cost.input, model.cost.output, model.cost.cacheRead, model.cost.cacheWrite].some((value) => value > 0);
  return {
    "langfuse.observation.output": message.content,
    ...(message.stopReason ? { "langfuse.observation.metadata.stopReason": message.stopReason } : {}),
    "langfuse.observation.metadata.toolCallsCount": toolCallsCount,
    "langfuse.observation.metadata.usage_reported": reported,
    ...(message.stopReason === "aborted" ? { "langfuse.observation.metadata.cancelled": true } : {}),
    ...(firstDelta ? { "langfuse.observation.completion_start_time": firstDelta } : {}),
    ...(reported
      ? {
          "langfuse.observation.usage_details": {
            input: usage.input, output: usage.output, cacheRead: usage.cacheRead,
            cacheWrite: usage.cacheWrite, total: usage.totalTokens,
            ...(usage.reasoning !== undefined ? { reasoning: usage.reasoning } : {}),
          },
        }
      : {}),
    ...(priced ? { "langfuse.observation.cost_details": {
      input: usage.cost.input, output: usage.cost.output, cacheRead: usage.cost.cacheRead,
      cacheWrite: usage.cost.cacheWrite, total: usage.cost.total,
    } } : {}),
    ...(message.stopReason === "error" ? {
      "langfuse.observation.level": "ERROR",
      "langfuse.observation.status_message": message.errorMessage || "LLM request failed",
    } : {}),
  };
}
