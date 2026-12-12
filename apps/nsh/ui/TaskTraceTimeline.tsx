import { Canvas, computed, signal, Text, token, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import { UiIcon, type UiIconName } from "./primitives/Icon";
import { firstOutputTime, traceRole, traceState, type TraceRow, type TimeWindow } from "./task-trace-model";

export const traceStyles = {
  model: { label: "traceRoleModel", ink: "text-trace-model", wash: "bg-trace-model/10", color: "trace-model" },
  tool: { label: "traceRoleTool", ink: "text-trace-tool", wash: "bg-trace-tool/10", color: "trace-tool" },
  user: { label: "traceRoleUser", ink: "text-trace-user", wash: "bg-trace-user/10", color: "trace-user" },
  context: { label: "traceRoleContext", ink: "text-trace-context", wash: "bg-trace-context/10", color: "trace-context" },
  system: { label: "traceRoleSystem", ink: "text-muted-foreground", wash: "bg-muted", color: "muted-foreground" },
} as const;

export function elapsed(ms: number) {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60000) return `${Number((ms / 1000).toFixed(2))} s`;
  return `${Math.floor(ms / 60000)} m ${Math.floor(ms % 60000 / 1000)} s`;
}

export function TraceButton(props: {
  label: string;
  text?: string;
  icon?: UiIconName;
  onPress: () => void;
  testID?: string;
  disabled?: boolean;
}) {
  return <Button accessibilityLabel={props.label} testID={props.testID} disabled={props.disabled} onPress={props.onPress}
    class="min-h-11 min-w-11 flex-row items-center justify-center gap-1 px-2 rounded-md hover:bg-muted active:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35 transition-colors duration-150">
    <If when={Boolean(props.icon)}>
      <UiIcon name={props.icon!} size={13} tone="foreground" />
    </If>
    <If when={Boolean(props.text) || !props.icon}>
      <Text class="text-foreground text-xs font-medium">{props.text ?? props.label}</Text>
    </If>
  </Button>;
}

/** Horizontal brushing and the keyboard controls both set the same absolute time interval. */
export function TaskTraceTimeline(props: { rows: TraceRow[]; domain: TimeWindow; window?: TimeWindow; onWindow: (window?: TimeWindow) => void }) {
  const current = () => props.window ?? props.domain;
  const width = signal(0);
  const brush = signal<{ start: number; end: number } | undefined>(undefined);
  let touch: { x: number; y: number; localX: number } | undefined;
  const lanes = computed(() => {
    const ordered = [...props.rows].sort((a, b) => a.node.startedAt - b.node.startedAt);
    return (["system", "user", "context", "model", "tool"] as const).flatMap(role => {
      const ends: number[] = [];
      const bars = [];
      for (const { node } of ordered) {
        if (traceRole(node) !== role) continue;
        let track = ends.findIndex(end => end < node.startedAt);
        if (track < 0) track = ends.length;
        ends[track] = node.endedAt ?? node.startedAt;
        bars.push({ node, track, failed: traceState(node) === "traceFailed" });
      }
      return bars.length ? [{ role, bars, height: Math.max(18, ends.length * 8 + 4) }] : [];
    });
  });
  const height = computed(() => lanes().reduce((sum, lane) => sum + lane.height, 0));
  const xTime = (x: number) => current().start + Math.round(Math.max(0, Math.min(1, x / Math.max(1, width()))) * (current().end - current().start));
  function move(direction: number) {
    const span = current().end - current().start;
    const start = Math.max(props.domain.start, Math.min(props.domain.end - span, current().start + direction * span));
    props.onWindow({ start, end: start + span });
  }
  return <View class="min-w-0 rounded-lg bg-muted px-2 gap-1">
    <View class="flex-row items-center justify-between gap-1">
      <Text class="text-foreground text-xs font-semibold">{t("traceTimeline")}</Text>
      <View class="flex-row items-center">
        <If when={Boolean(props.window)}>
          <TraceButton label={t("traceEarlier")} icon="chevronLeft" disabled={current().start <= props.domain.start} onPress={() => move(-1)} />
          <TraceButton label={t("traceReset")} testID="trace-reset-range" onPress={() => props.onWindow()} />
          <TraceButton label={t("traceLater")} icon="chevronRight" disabled={current().end >= props.domain.end} onPress={() => move(1)} />
        </If>
        <TraceButton label={t("traceZoom")} icon="zoomIn" testID="trace-zoom" disabled={current().end - current().start < 2}
          onPress={() => { const { start, end } = current(); props.onWindow({ start, end: start + Math.ceil((end - start) / 2) }); }} />
      </View>
    </View>
    <View class="flex-row gap-2">
      <View>
        <Each of={lanes()} key={lane => lane.role}>{lane =>
          <View class="justify-center" style={{ height: lane().height }}><Text class={`text-xs ${traceStyles[lane().role].ink}`}>{t(traceStyles[lane().role].label)}</Text></View>
        }</Each>
      </View>
      <Canvas testID="trace-time-range" class="flex-1" style={{ height: height() }}
        accessibilityLabel={t("traceRange")}
        onLayout={e => width.set(e.bounds.size.width)}
        onTouchStart={e => { touch = { x: e.pageX, y: e.pageY, localX: e.locationX }; }}
        onTouchMove={e => {
          if (!touch) return;
          const dx = e.pageX - touch.x;
          if (Math.abs(e.pageY - touch.y) > Math.max(8, Math.abs(dx))) { touch = undefined; brush.set(undefined); return; }
          if (Math.abs(dx) >= 5) brush.set({ start: touch.localX, end: touch.localX + dx });
        }}
        onTouchCancel={() => { touch = undefined; brush.set(undefined); }}
        onTouchEnd={e => {
          if (touch && Math.abs(e.pageX - touch.x) >= 5) {
            const a = xTime(touch.localX), b = xTime(touch.localX + e.pageX - touch.x);
            if (a !== b) props.onWindow({ start: Math.min(a, b), end: Math.max(a, b) });
          }
          touch = undefined; brush.set(undefined);
        }}
        draw={(cx, size) => {
          cx.clearRect(0, 0, size.width, size.height);
          const { start, end } = current();
          const px = (time: number) => Math.min(size.width - 2, Math.max(0, (time - start) / Math.max(1, end - start) * (size.width - 2)));
          let top = 0;
          for (const lane of lanes()) {
            cx.fillStyle = token("border");
            cx.fillRect(0, top + lane.height / 2, size.width, 1);
            for (const { node, track, failed } of lane.bars) {
              if (node.startedAt > end || (node.endedAt ?? node.startedAt) < start) continue;
              const left = px(node.startedAt), right = px(node.endedAt ?? node.startedAt);
              const y = top + (lane.height === 18 ? 6 : 2) + track * 8;
              const first = firstOutputTime(node);
              cx.fillStyle = token(failed ? "destructive" : traceStyles[lane.role].color);
              cx.globalAlpha = first !== undefined ? 0.42 : 1;
              cx.fillRect(left, y, Math.max(2, right - left), 6);
              cx.globalAlpha = 1;
              if (first !== undefined && node.endedAt !== undefined && first <= end) cx.fillRect(px(first), y, Math.max(1, right - px(first)), 6);
            }
            top += lane.height;
          }
          const selected = brush();
          if (selected) {
            cx.fillStyle = token("primary"); cx.globalAlpha = 0.16;
            cx.fillRect(Math.min(selected.start, selected.end), 0, Math.abs(selected.end - selected.start), size.height);
            cx.globalAlpha = 1;
          }
        }} />
    </View>
    <View class="flex-row justify-between pb-1">
      <Text class="text-muted-foreground text-xs font-mono">{elapsed(current().start - props.domain.start)}</Text>
      <Text class="text-muted-foreground text-xs font-mono">{elapsed(current().end - props.domain.start)}</Text>
    </View>
    <Text class="text-muted-foreground text-xs pb-1.5">{t("taskTraceLegendHint")}</Text>
  </View>;
}
