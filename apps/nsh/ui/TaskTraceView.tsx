import { computed, effect, signal, Text, View } from "nsh";
import { Accordion, AccordionHeader, AccordionItem, AccordionPanel, AccordionTrigger } from "nsh/base";
import type { NativeObservation, NativeTask } from "../generated/looi-runtime.js";
import { t, formatDate, translateMessage } from "../i18n";
import type { TraceExportUiFeedback } from "../store";
import { TaskTraceDetails } from "./TaskTraceDetails";
import { ActionButton, TextField } from "./Controls";
import { TaskTraceTimeline, TraceButton, elapsed, traceStyles } from "./TaskTraceTimeline";
import { filterTrace, traceDomain, traceRole, traceScope, traceState, traceSummary, traceTitle, type TimeWindow } from "./task-trace-model";

function generationTierTag(node: NativeObservation): string | undefined {
  if (node.type !== "generation") return undefined;
  const tier = node.attributes["langfuse.observation.metadata.model_tier"];
  if (tier === "main") return t("tierMainTag");
  if (tier === "subagent") return t("tierSubagentTag");
  if (tier === "small") return t("tierSmallTag");
  return undefined;
}

function generationRoutingTag(node: NativeObservation): string | undefined {
  if (node.type !== "generation") return undefined;
  const source = node.attributes["langfuse.observation.metadata.routing_source"];
  if (source === "provider-recommended") return t("routingSourceRecommended");
  if (source === "manual-override") return t("routingSourceManualOverride");
  if (source === "explicit-fallback") return t("routingSourceExplicitFallback");
  if (source === "explicit-escalation") return t("routingSourceEscalateToMain");
  if (source === "auto-fallback") return t("routingSourceAutoFallback");
  return undefined;
}

export function TaskTraceView(props: {
  task: NativeTask;
  onCopyTrace?: (taskId: string) => Promise<TraceExportUiFeedback>;
  onExportTraceFile?: (taskId: string) => Promise<TraceExportUiFeedback>;
}) {
  const session = signal(false);
  const searching = signal(false);
  const query = signal("");
  const window = signal<TimeWindow | undefined>(undefined);
  const collapsed = signal(new Set<string>());
  const expanded = signal<string[]>([]);
  const pageSize = 50;
  const anchor = signal<string | undefined>(undefined);
  const busyAction = signal<"copy" | "file" | null>(null);
  const exportFeedback = signal<TraceExportUiFeedback | null>(null);
  effect(() => {
    void props.task.id;
    busyAction.set(null);
    exportFeedback.set(null);
  });
  async function runExport(kind: "copy" | "file") {
    const actionFn = kind === "copy" ? props.onCopyTrace : props.onExportTraceFile;
    if (!actionFn || busyAction() !== null) return;
    busyAction.set(kind);
    try {
      exportFeedback.set(await actionFn(props.task.id));
    } catch (error) {
      exportFeedback.set({
        kind: "error",
        title: t("traceExportFailedTitle"),
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      busyAction.set(null);
    }
  }
  const scope = computed(() => traceScope(props.task.observations ?? [], props.task.trace?.spanId, session()));
  const byId = computed(() => new Map((props.task.observations ?? []).map(node => [node.spanId, node])));
  const domain = computed(() => traceDomain(scope().rows));
  const filtered = computed(() => filterTrace(scope().rows, collapsed(), query(), window()));
  const start = computed(() => {
    const rows = filtered();
    const fixed = anchor();
    if (fixed) {
      const index = rows.findIndex(row => row.node.spanId === fixed);
      if (index >= 0) return index;
    }
    return query().trim() ? 0 : Math.max(0, rows.length - pageSize);
  });
  const visible = computed(() => filtered().slice(start(), start() + pageSize));
  function changePage(direction: number) {
    const next = Math.max(0, Math.min(filtered().length - pageSize, start() + direction * pageSize));
    anchor.set(filtered()[next]?.node.spanId);
  }
  function setWindow(range?: TimeWindow) {
    window.set(range);
    anchor.set(undefined);
  }
  function switchScope() {
    session.set(!session());
    setWindow();
    collapsed.set(new Set<string>());
  }
  function toggleChildren(id: string) {
    const next = new Set(collapsed());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    collapsed.set(next);
  }

  return <View class="gap-2 min-w-0" testID="task-trace">
    <View class="flex-row items-center gap-1">
      <Text class="flex-1 text-foreground text-sm font-semibold" role="header">{t("traceChain")}</Text>
      <If when={scope().hasSession}>
        <TraceButton label={t(session() ? "traceScopeTask" : "traceScopeAll")} testID="trace-change-scope" onPress={switchScope} />
      </If>
      <If when={scope().rows.length > 0}>
        <TraceButton label={t(searching() ? "traceCloseSearch" : "traceSearch")} testID="trace-toggle-search"
          onPress={() => { searching.set(!searching()); query.set(""); anchor.set(undefined); }} />
      </If>
    </View>
    <If when={Boolean(props.onCopyTrace || props.onExportTraceFile)}>
      <View class="gap-1.5 min-w-0" testID="trace-export-bar">
        <View class="flex-row flex-wrap items-center gap-2 min-w-0">
          <If when={Boolean(props.onCopyTrace)}>
            <ActionButton
              testID="trace-copy-json"
              kind="quiet"
              compact={true}
              disabled={busyAction() !== null}
              label={t(busyAction() === "copy" ? "traceCopying" : "traceCopyJson")}
              onPress={() => void runExport("copy")}
            />
          </If>
          <If when={Boolean(props.onExportTraceFile)}>
            <ActionButton
              testID="trace-export-workspace"
              kind="quiet"
              compact={true}
              disabled={busyAction() !== null}
              label={t(busyAction() === "file" ? "traceExporting" : "traceExportWorkspace")}
              onPress={() => void runExport("file")}
            />
          </If>
        </View>
        <If when={Boolean(exportFeedback())}>
          <View
            testID="trace-export-status"
            selectable={true}
            class={
              exportFeedback()?.kind === "error"
                ? "rounded-xl border border-destructive bg-muted px-3 py-2 gap-0.5 min-w-0"
                : exportFeedback()?.kind === "warning"
                  ? "rounded-xl border border-warning bg-muted px-3 py-2 gap-0.5 min-w-0"
                  : "rounded-xl border border-border bg-muted px-3 py-2 gap-0.5 min-w-0"
            }
          >
            <Text
              class={
                exportFeedback()?.kind === "error"
                  ? "text-destructive text-xs font-semibold"
                  : exportFeedback()?.kind === "warning"
                    ? "text-warning text-xs font-semibold"
                    : "text-verified text-xs font-semibold"
              }
            >
              {exportFeedback()!.title}
            </Text>
            <If when={Boolean(exportFeedback()?.detail)}>
              <Text class="text-foreground text-xs font-mono">{exportFeedback()!.detail!}</Text>
            </If>
          </View>
        </If>
      </View>
    </If>
    <If when={scope().path.length > 0}>
      <Text class="text-muted-foreground text-xs">{scope().path.map(traceTitle).join("  ›  ")}  ›  {t("traceCurrentTask")}</Text>
    </If>
    <If when={searching()}>
      <TextField compact={true} label={t("traceSearch")} placeholder={t("traceSearchHint")} value={query()} testID="trace-search-input"
        onChange={value => { query.set(value); anchor.set(undefined); }} />
    </If>
    <If when={scope().rows.length > 0} else={
      <View class="rounded-xl border border-border bg-muted p-3 gap-2 min-w-0">
        <Text class="text-muted-foreground text-xs">{t("traceMissing")}</Text>
        <Each of={props.task.steps.map((step, index) => ({ ...step, id: String(index) }))} key={step => step.id}>
          {step => <Text class="text-foreground text-xs font-mono">{translateMessage(step().summary)}</Text>}
        </Each>
      </View>
    }>
      <If when={scope().rows.length > 1}><TaskTraceTimeline rows={scope().rows} domain={domain()} window={window()} onWindow={setWindow} /></If>
      <If when={filtered().length === 0}>
        <View class="flex-row items-center justify-between gap-2 rounded-xl border border-border bg-muted px-3 py-2">
          <Text class="text-muted-foreground text-sm flex-1">{t("traceNoMatch")}</Text>
          <ActionButton
            compact
            kind="quiet"
            testID="trace-reset-filter-btn"
            label={t("taskTraceResetFilter")}
            onPress={() => {
              query.set("");
              setWindow(undefined);
              anchor.set(undefined);
            }}
          />
        </View>
      </If>
      <Accordion multiple={true} value={expanded()} onChange={event => {
        if (event.value.length && filtered().length > pageSize) anchor.set(visible()[0]?.node.spanId);
        expanded.set(event.value);
      }} class="min-w-0">
        <Each of={visible()} key={row => row.node.spanId}>
          {row => {
            const node = () => row().node;
            const id = () => node().spanId;
            const summary = computed(() => traceSummary(node()));
            const style = computed(() => traceStyles[traceRole(node())]);
            const state = computed(() => traceState(node()));
            const genTier = () => generationTierTag(node());
            const genRoute = () => generationRoutingTag(node());
            const usageMissing = () =>
              node().type === "generation" &&
              node().attributes["langfuse.observation.metadata.usage_reported"] === false;
            const title = () => {
              const step = node().attributes["langfuse.observation.metadata.step"];
              if (typeof step === "number") return t("traceStep", { n: step }) + " · " + traceTitle(node());
              return row().requestNumber ? traceTitle(node()) + " #" + row().requestNumber : traceTitle(node());
            };
            return <AccordionItem value={id()} class="border-b border-border min-w-0">
              <View class="flex-row items-start min-w-0" style={{ paddingLeft: Math.min(4, row().depth) * 9 }}>
                <AccordionHeader class="flex-1 min-w-0">
                  <AccordionTrigger testID={`trace-${id()}`} class="min-h-12 gap-1 rounded-md py-2 px-1.5 hover:bg-muted active:bg-accent focus-visible:ring-2 focus-visible:ring-ring">
                    <View class="flex-row items-center gap-1.5 min-w-0">
                      <View class={`rounded-md px-1.5 py-0.5 shrink-0 ${style().wash}`}>
                        <Text class={`text-xs font-semibold ${style().ink}`}>{t(style().label)}</Text>
                      </View>
                      <If when={Boolean(genTier())}>
                        <View class="rounded-md px-1.5 py-0.5 bg-muted border border-border shrink-0">
                          <Text class="text-foreground text-xs font-semibold">{genTier()!}</Text>
                        </View>
                      </If>
                      <Text class="flex-1 min-w-0 text-foreground text-sm font-semibold" style={{ numberOfLines: 1 }}>{title()}</Text>
                      <If when={Boolean(genRoute())}>
                        <Text class="text-muted-foreground text-xs shrink-0">{genRoute()!}</Text>
                      </If>
                      <If when={usageMissing()}>
                        <Text class="text-muted-foreground text-xs shrink-0">{t("taskUsageNotReported")}</Text>
                      </If>
                      <Text class={state() === "traceFailed" ? "text-destructive text-xs" : state() === "traceVerified" ? "text-trace-context text-xs" : "text-muted-foreground text-xs"}>{t(state())}</Text>
                    </View>
                    <If when={Boolean(summary().request || summary().result)}>
                      <Text class="text-foreground text-xs" style={{ numberOfLines: 2 }}>{[summary().request, summary().result].filter(Boolean).join(" → ")}</Text>
                    </If>
                    <View class="flex-row items-center gap-2">
                      <Text class="text-muted-foreground text-xs font-mono">{formatDate(node().startedAt, { hour: "2-digit", minute: "2-digit", second: "2-digit" })}{node().endedAt === undefined ? "" : " · " + elapsed(node().endedAt! - node().startedAt)}</Text>
                      <If when={session() && id() === props.task.trace?.spanId}><Text class="text-foreground text-xs">{t("traceCurrentTask")}</Text></If>
                    </View>
                  </AccordionTrigger>
                </AccordionHeader>
                <If when={row().children > 0 && !query().trim() && !window()}>
                  <TraceButton label={t(collapsed().has(id()) ? "traceExpand" : "traceCollapse", { name: title() })}
                    icon={collapsed().has(id()) ? "caretRight" : "caretDown"}
                    text={String(row().children)} testID={`trace-branch-${id()}`} onPress={() => toggleChildren(id())} />
                </If>
              </View>
              <AccordionPanel accessibilityLabel={title()}>
                <If when={expanded().includes(id())}><View class="px-2 pt-1"><TaskTraceDetails node={node()} parent={byId().get(node().parentSpanId ?? "")} /></View></If>
              </AccordionPanel>
            </AccordionItem>;
          }}
        </Each>
      </Accordion>
      <If when={scope().rows.length === 1}><TaskTraceTimeline rows={scope().rows} domain={domain()} window={window()} onWindow={setWindow} /></If>
      <If when={filtered().length > pageSize}>
        <View class="flex-row items-center justify-between">
          <TraceButton label={t("previous")} testID="trace-prev-page" disabled={start() === 0} onPress={() => changePage(-1)} />
          <Text class="text-muted-foreground text-xs font-mono">{start() + 1}–{start() + visible().length} / {filtered().length}</Text>
          <TraceButton label={t("next")} testID="trace-next-page" disabled={start() + pageSize >= filtered().length} onPress={() => changePage(1)} />
        </View>
      </If>
    </If>
  </View>;
}
