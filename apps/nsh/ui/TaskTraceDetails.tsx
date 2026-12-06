import { computed, signal, Text, View } from "nsh";
import { Tab, Tabs } from "nsh/base";
import type { NativeObservation } from "../generated/looi-runtime.js";
import { t, type MessageKey } from "../i18n";
import { readVoiceToolCall } from "../runtime/voice-tool-history";
import { contextMessages, firstOutputTime, traceError, traceInput, traceOutput, traceText, traceTitle } from "./task-trace-model";
import { TraceButton, elapsed } from "./TaskTraceTimeline";

function TraceData(props: { label: string; value: unknown; json?: boolean }) {
  return (
    <If when={props.value !== undefined}>
      <View class="gap-1.5 min-w-0">
        <Text class="text-muted-foreground text-xs font-medium">{props.label}</Text>
        <View class="bg-muted rounded-lg p-3 min-w-0" selectable={true}>
          <Text class={props.json ? "text-foreground text-xs font-mono" : "text-foreground text-sm"}>
            {props.json ? JSON.stringify(props.value, null, 2) : traceText(props.value)}
          </Text>
        </View>
      </View>
    </If>
  );
}

type DetailTab = "input" | "output" | "schema" | "time" | "raw";
const tabLabels: Record<DetailTab, MessageKey> = {
  input: "traceArgsTab", output: "traceOutputTab", schema: "traceSchemaTab", time: "traceTiming", raw: "traceRawTab",
};

export function TaskTraceDetails(props: { node: NativeObservation; parent?: NativeObservation }) {
  const chosen = signal<DetailTab | undefined>(undefined);
  const count = signal(10);
  const input = computed(() => props.node.name === "realtime.tool_call" ? readVoiceToolCall(props.node).input : traceInput(props.node));
  const messages = computed(() => contextMessages(input()));
  const inputObject = () => input() as Record<string, unknown> | undefined;
  const output = computed(() => traceOutput(props.node));
  const error = computed(() => traceError(props.node));
  const first = () => firstOutputTime(props.node);
  const hosted = () => props.node.name === "agent.tool.web_search";
  const schema = computed(() => {
    if (props.node.type === "generation") return inputObject()?.tools;
    if (props.node.type !== "tool" || props.parent?.type !== "generation") return;
    const tools = (traceInput(props.parent) as { tools?: Array<{ name?: string }> } | undefined)?.tools;
    return Array.isArray(tools) ? tools.find(tool => tool.name === traceTitle(props.node)) : undefined;
  });
  const tabs = computed(() => {
    const result: DetailTab[] = [];
    if (input() !== undefined) result.push("input");
    if (output() !== undefined || error()) result.push("output");
    if (schema() !== undefined) result.push("schema");
    return result.concat("time", "raw");
  });
  const tab = computed(() => {
    if (chosen()) return chosen();
    if (error() || (output() !== undefined && props.node.name !== "agent.context")) return "output";
    return tabs()[0];
  });
  return <View class="gap-3 pb-3 min-w-0">
    <Tabs class="flex-row border-b border-border min-w-0" indicatorClass="bottom-0 h-0.5 bg-primary rounded-full">
      <Each of={tabs()} key={key => key}>
        {key => <Tab selected={tab() === key()} onPress={() => chosen.set(key())} testID={`detail-${props.node.spanId}-${key()}`}
          class="group min-h-11 flex-1 min-w-0 items-center justify-center rounded-md hover:bg-muted active:bg-accent focus-visible:ring-2 focus-visible:ring-ring">
          <Text class="text-xs text-muted-foreground group-selected:text-foreground">{t(tabLabels[key()])}</Text>
        </Tab>}
      </Each>
    </Tabs>
    <If when={tab() === "input"}>
      <If when={props.node.type === "generation"}>
        <TraceData
          label={t("traceOptions")}
          value={{
            tier: props.node.attributes["langfuse.observation.metadata.model_tier"],
            provider: props.node.attributes["langfuse.observation.metadata.provider"],
            model: props.node.attributes["langfuse.observation.model.name"],
            routingSource: props.node.attributes["langfuse.observation.metadata.routing_source"],
            parameters: props.node.attributes["langfuse.observation.model.parameters"],
          }}
          json={true}
        />
      </If>
      <TraceData label={t("traceSystemPrompt")} value={inputObject()?.systemPrompt} />
      <TraceData label={t("traceCurrentPrompt")} value={inputObject()?.userPrompt} />
      <If when={props.node.type !== "generation"}>
        <TraceData label={t("traceOptions")} value={props.node.attributes["langfuse.observation.model.parameters"]} />
      </If>
      <If when={messages().length > 0} else={<TraceData label={t("traceInput")} value={input()} />}>
        <Text class="text-muted-foreground text-xs">{t(props.node.attributes["langfuse.observation.metadata.inputKind"] === "observed_transcripts" ? "traceObservedMessages" : "traceInputMessages", { count: messages().length })}</Text>
        <If when={messages().length > count()}>
          <TraceButton label={t("traceEarlierMessages", { n: messages().length - count() })} onPress={() => count.update(n => n + 20)} />
        </If>
        <Each of={messages().map((message, index) => ({ ...message, id: String(index) })).slice(-count())} key={message => message.id}>
          {message => <TraceData label={message().role} value={message().content} />}
        </Each>
      </If>
    </If>
    <If when={tab() === "output"}>
      <TraceData label={t("traceError")} value={error()} />
      <If when={hosted()}><Text class="text-muted-foreground text-xs">{t("traceHostedSearchDetail")}</Text></If>
      <TraceData label={t(hosted() ? "traceSearchAction" : props.node.type === "generation" ? "traceModelOutput" : "traceOutput")} value={output()} />
      <If when={props.node.type === "generation"}>
        <TraceData
          label={t("traceStopReason")}
          value={props.node.attributes["langfuse.observation.metadata.stopReason"]}
        />
      </If>
      <TraceData
        label={t("traceUsage")}
        value={
          props.node.type === "generation" &&
          props.node.attributes["langfuse.observation.metadata.usage_reported"] === false
            ? t("taskUsageNotReported")
            : props.node.attributes["langfuse.observation.usage_details"]
        }
      />
    </If>
    <If when={tab() === "schema"}><TraceData label={t("traceSchema")} value={schema()} json={true} /></If>
    <If when={tab() === "time"}>
      <TraceData label={t("traceStartTime")} value={new Date(props.node.startedAt).toISOString()} />
      <If when={props.node.endedAt !== undefined}>
        <TraceData label={t("traceEndTime")} value={new Date(props.node.endedAt!).toISOString() + " · " + elapsed(props.node.endedAt! - props.node.startedAt)} />
      </If>
      <If when={first() !== undefined}>
        <TraceData label={t(props.node.name === "realtime.response" ? "traceFirstAudio" : "traceFirstToken")} value={elapsed(first()! - props.node.startedAt)} />
        <If when={props.node.endedAt !== undefined}>
          <TraceData label={t("traceAfterFirst")} value={elapsed(props.node.endedAt! - first()!)} />
        </If>
      </If>
      <TraceData label={t("traceSourceCalls")} value={props.node.attributes["langfuse.observation.metadata.sourceCallIds"]} />
      <If when={props.node.parentSpanId !== undefined}>
        <TraceData label={t("traceParent")} value={props.parent ? traceTitle(props.parent) + " · " + props.node.parentSpanId : props.node.parentSpanId} />
      </If>
    </If>
    <If when={tab() === "raw"}><TraceData label={t("traceRaw")} value={props.node} json={true} /></If>
  </View>;
}
