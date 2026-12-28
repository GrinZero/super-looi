import { Clipboard, effect, signal, Text, View, windowSize, type JSX } from "nsh";
import { Button, Progress, Slider, Switch, Tab, Tabs } from "nsh/base";
import { currentLocale, t } from "../../../i18n";
import {
  validateQrCodeUrl,
  type BarsProps,
  type ButtonProps,
  type CardProps,
  type MetricProps,
  type ProgressProps,
  type QrCodeProps,
  type SegmentsProps,
  type SliderProps,
  type StackProps,
  type SwitchProps,
  type TextProps,
} from "../../../runtime/intelligent-ui/protocol";
import { QrCodeCanvas } from "../../QrCodeCanvas";
import { IntelligentUiBars } from "./Bars";
import type { IntelligentUiStagePort } from "./controller";
import type { NodeSlot } from "./projection";

function toneTextClass(tone?: "normal" | "muted" | "accent"): string {
  if (tone === "muted") return "text-stage-muted";
  if (tone === "accent") return "text-eye-core";
  return "text-stage-fg";
}

function gapValue(gap?: 4 | 8 | 12): number {
  if (gap === 4 || gap === 12) return gap;
  return 8;
}

/** Renders a single projected Intelligent UI node by immutable ID without spreading model props. */
export function ProjectedNode(props: {
  readonly id: string;
  readonly port: IntelligentUiStagePort;
  readonly largeText?: boolean;
  readonly availableWidth?: number;
}): JSX.Element {
  const slot = props.port.projection.getSlot(props.id);
  if (!slot) {
    return <View style={{ display: "none" }} />;
  }
  switch (slot.type) {
    case "Panel":
      return (
        <RenderChildren
          slot={slot}
          port={props.port}
          largeText={props.largeText}
          availableWidth={props.availableWidth}
        />
      );
    case "Column":
      return (
        <ColumnNode
          slot={slot}
          port={props.port}
          largeText={props.largeText}
          availableWidth={props.availableWidth}
        />
      );
    case "Row":
      return (
        <RowNode
          slot={slot}
          port={props.port}
          largeText={props.largeText}
          availableWidth={props.availableWidth}
        />
      );
    case "Card":
      return (
        <CardNode
          slot={slot}
          port={props.port}
          largeText={props.largeText}
          availableWidth={props.availableWidth}
        />
      );
    case "List":
      return (
        <ListNode
          slot={slot}
          port={props.port}
          largeText={props.largeText}
          availableWidth={props.availableWidth}
        />
      );
    case "Text":
      return <TextNode slot={slot} />;
    case "Metric":
      return <MetricNode slot={slot} />;
    case "Button":
      return <ButtonNode slot={slot} port={props.port} />;
    case "Slider":
      return <SliderNode slot={slot} port={props.port} />;
    case "Switch":
      return <SwitchNode slot={slot} port={props.port} />;
    case "Segments":
      return (
        <SegmentsNode
          slot={slot}
          port={props.port}
          largeText={props.largeText}
          availableWidth={props.availableWidth}
        />
      );
    case "Progress":
      return <ProgressNode slot={slot} />;
    case "Bars":
      return <BarsNode slot={slot} />;
    case "QrCode":
      return (
        <QrCodeNode
          slot={slot}
          port={props.port}
          largeText={props.largeText}
          availableWidth={props.availableWidth}
        />
      );
  }
}

function RenderChildren(props: {
  readonly slot: NodeSlot;
  readonly port: IntelligentUiStagePort;
  readonly largeText?: boolean;
  readonly availableWidth?: number;
}) {
  return (
    <Each of={props.slot.childIds()} key={(id) => id}>
      {(childId) => (
        <ProjectedNode
          id={childId()}
          port={props.port}
          largeText={props.largeText}
          availableWidth={props.availableWidth}
        />
      )}
    </Each>
  );
}

function ColumnNode(props: {
  readonly slot: NodeSlot;
  readonly port: IntelligentUiStagePort;
  readonly largeText?: boolean;
  readonly availableWidth?: number;
}) {
  return (
    <View
      testID={`iui-col-${props.slot.id}`}
      class="w-full min-w-0 flex-col"
      style={{ gap: gapValue((props.slot.props() as StackProps).gap) }}
    >
      <RenderChildren
        slot={props.slot}
        port={props.port}
        largeText={props.largeText}
        availableWidth={props.availableWidth}
      />
    </View>
  );
}

function RowNode(props: {
  readonly slot: NodeSlot;
  readonly port: IntelligentUiStagePort;
  readonly largeText?: boolean;
  readonly availableWidth?: number;
}) {
  const measuredWidth = signal(0);
  const stack = () => {
    const count = props.slot.childIds().length;
    if (count <= 1) return false;
    if (props.largeText) return true;
    const fallbackW =
      props.availableWidth && props.availableWidth > 0
        ? props.availableWidth
        : Math.min(494, windowSize().width - 64);
    const w = measuredWidth() > 0 ? measuredWidth() : fallbackW;
    const gap = gapValue((props.slot.props() as StackProps).gap);
    const colWidth = (w - gap * (count - 1)) / count;
    return colWidth < 160;
  };
  return (
    <View
      testID={`iui-row-${props.slot.id}`}
      onLayout={(ev) => {
        const w = ev.bounds.size.width;
        if (Math.abs(w - measuredWidth()) > 1) {
          measuredWidth.set(w);
        }
      }}
      class={stack() ? "w-full min-w-0 flex-col" : "w-full min-w-0 flex-row items-stretch"}
      style={{ gap: gapValue((props.slot.props() as StackProps).gap) }}
    >
      <Each of={props.slot.childIds()} key={(id) => id}>
        {(childId) => (
          <View class={stack() ? "w-full min-w-0" : "flex-1 min-w-0"}>
            <ProjectedNode
              id={childId()}
              port={props.port}
              largeText={props.largeText}
              availableWidth={
                stack()
                  ? measuredWidth() > 0
                    ? measuredWidth()
                    : props.availableWidth
                  : undefined
              }
            />
          </View>
        )}
      </Each>
    </View>
  );
}

function CardNode(props: {
  readonly slot: NodeSlot;
  readonly port: IntelligentUiStagePort;
  readonly largeText?: boolean;
  readonly availableWidth?: number;
}) {
  const title = () => (props.slot.props() as CardProps).title ?? "";
  const innerWidth = () =>
    props.availableWidth && props.availableWidth > 0
      ? Math.max(0, props.availableWidth - 24)
      : undefined;
  return (
    <View
      testID={`iui-card-${props.slot.id}`}
      class="w-full min-w-0 rounded-xl border border-stage-pill-border bg-stage-tile p-3 gap-2"
    >
      <If when={Boolean(title())}>
        <Text class="text-xs font-semibold text-stage-muted" style={{ numberOfLines: 1 }}>
          {title()}
        </Text>
      </If>
      <RenderChildren
        slot={props.slot}
        port={props.port}
        largeText={props.largeText}
        availableWidth={innerWidth()}
      />
    </View>
  );
}

function ListNode(props: {
  readonly slot: NodeSlot;
  readonly port: IntelligentUiStagePort;
  readonly largeText?: boolean;
  readonly availableWidth?: number;
}) {
  const label = () => (props.slot.props() as { label?: string }).label ?? "";
  return (
    <View testID={`iui-list-${props.slot.id}`} class="w-full min-w-0 gap-1.5">
      <If when={Boolean(label())}>
        <Text class="text-xs font-medium text-stage-muted" style={{ numberOfLines: 1 }}>
          {label()}
        </Text>
      </If>
      <RenderChildren
        slot={props.slot}
        port={props.port}
        largeText={props.largeText}
        availableWidth={props.availableWidth}
      />
    </View>
  );
}

function TextNode(props: { readonly slot: NodeSlot }) {
  const p = () => props.slot.props() as TextProps;
  const lines = () => {
    const l = p().lines;
    return l === 1 || l === 2 || l === 3 || l === 4 ? l : 2;
  };
  return (
    <Text
      testID={`iui-text-${props.slot.id}`}
      class={`text-sm font-normal ${toneTextClass(p().tone)}`}
      style={{ numberOfLines: lines(), flexShrink: 1 }}
    >
      {p().text}
    </Text>
  );
}

function MetricNode(props: { readonly slot: NodeSlot }) {
  const p = () => props.slot.props() as MetricProps;
  return (
    <View
      testID={`iui-metric-${props.slot.id}`}
      accessibilityLabel={`${p().label} ${String(p().value)}${p().unit ? ` ${p().unit}` : ""}`}
      class="w-full min-w-0 rounded-xl border border-stage-pill-border bg-stage-tile px-3 py-2 gap-0.5"
    >
      <Text class="text-xs font-medium text-stage-muted" style={{ numberOfLines: 1 }}>
        {p().label}
      </Text>
      <View class="flex-row items-baseline gap-1 min-w-0">
        <Text
          class={`text-2xl font-semibold ${toneTextClass(p().tone)}`}
          style={{ numberOfLines: 1, fontVariant: ["tabular-nums"] }}
        >
          {String(p().value)}
        </Text>
        <If when={Boolean(p().unit)}>
          <Text class="text-xs font-medium text-stage-muted" style={{ numberOfLines: 1 }}>
            {p().unit ?? ""}
          </Text>
        </If>
      </View>
    </View>
  );
}

function ButtonNode(props: {
  readonly slot: NodeSlot;
  readonly port: IntelligentUiStagePort;
}) {
  const p = () => props.slot.props() as ButtonProps;
  const isSubmit = () => p().actionKind === "submit";
  const isClose = () => p().actionKind === "close";
  const label = () => {
    if (isSubmit()) return t("iuiSubmitToLooi");
    if (isClose()) return t("iuiClosePanel");
    return p().label;
  };
  const isDisabled = () => {
    if (p().disabled) return true;
    if (isSubmit()) return !props.port.canSubmit();
    return false;
  };
  const isPrimary = () => p().variant === "primary" || isSubmit();
  return (
    <Button
      testID={`iui-btn-${props.slot.key}`}
      accessibilityLabel={label()}
      disabled={isDisabled()}
      onPress={() => {
        props.port.noteActivity();
        props.port.onButtonPress(props.slot.id);
      }}
      class={
        isPrimary()
          ? "min-h-12 min-w-12 px-4 rounded-xl bg-eye-core items-center justify-center transition duration-150 motion-reduce:transition-none active:opacity-80 active:scale-[0.97] motion-reduce:active:scale-100 focus-visible:ring-2 focus-visible:ring-stage-ring disabled:opacity-40"
          : "min-h-12 min-w-12 px-4 rounded-xl border border-stage-pill-border bg-stage-tile items-center justify-center hover:bg-stage-hover-bg transition duration-150 motion-reduce:transition-none active:opacity-75 active:scale-[0.97] motion-reduce:active:scale-100 focus-visible:ring-2 focus-visible:ring-stage-ring disabled:opacity-40"
      }
      style={{ minHeight: 48, minWidth: 48 }}
    >
      <Text
        class={
          isPrimary()
            ? "text-sm font-semibold text-stage-bg"
            : "text-sm font-medium text-stage-fg"
        }
        style={{ numberOfLines: 1 }}
      >
        {label()}
      </Text>
    </Button>
  );
}

function SliderNode(props: {
  readonly slot: NodeSlot;
  readonly port: IntelligentUiStagePort;
}) {
  const p = () => props.slot.props() as SliderProps;
  const displayValue = () => props.port.getSliderValue(props.slot.id, p().value);
  return (
    <View testID={`iui-slider-wrap-${props.slot.key}`} class="w-full min-w-0 gap-1">
      <View class="flex-row items-baseline justify-between gap-2">
        <Text class="text-sm font-medium text-stage-fg" style={{ numberOfLines: 1, flexShrink: 1 }}>
          {p().label}
        </Text>
        <Text
          testID={`iui-slider-value-${props.slot.key}`}
          class="text-sm font-semibold text-eye-core"
          style={{ numberOfLines: 1, fontVariant: ["tabular-nums"] }}
        >
          {`${displayValue()}${p().unit ? ` ${p().unit}` : ""}`}
        </Text>
      </View>
      <Slider
        testID={`iui-slider-${props.slot.key}`}
        axis="horizontal"
        min={p().min}
        max={p().max}
        step={p().step}
        value={displayValue()}
        disabled={Boolean(p().disabled)}
        accessibilityLabel={`${p().label} ${displayValue()}${p().unit ? ` ${p().unit}` : ""}`}
        onChange={(ev) => {
          if (typeof ev.value === "number" && Number.isFinite(ev.value)) {
            props.port.noteActivity();
            props.port.onSliderChange(props.slot.id, ev.value);
          }
        }}
        onChangeEnd={(ev) => {
          if (typeof ev.value === "number" && Number.isFinite(ev.value)) {
            props.port.noteActivity();
            props.port.onSliderEnd(props.slot.id, ev.value);
          }
        }}
        class="w-full h-12 items-center justify-center disabled:opacity-40"
        style={{ minHeight: 48 }}
        trackClass="w-full h-12 justify-center"
        indicatorClass="w-full h-2 rounded-full bg-stage-pill-border justify-center"
        rangeClass="h-2 rounded-full bg-eye-core"
        thumbClass="w-5 h-5 rounded-full bg-eye-core border-2 border-stage-panel active:scale-110 motion-reduce:active:scale-100 focus:border-stage-ring"
      />
    </View>
  );
}

function SwitchNode(props: {
  readonly slot: NodeSlot;
  readonly port: IntelligentUiStagePort;
}) {
  const p = () => props.slot.props() as SwitchProps;
  const checked = () => props.port.getSwitchChecked(props.slot.id, p().checked);
  return (
    <View
      testID={`iui-switch-wrap-${props.slot.key}`}
      class="w-full min-w-0 min-h-12 flex-row items-center justify-between gap-3 px-3 rounded-xl border border-stage-pill-border bg-stage-tile"
      style={{ minHeight: 48 }}
    >
      <Text class="text-sm font-medium text-stage-fg flex-1 min-w-0" style={{ numberOfLines: 2 }}>
        {p().label}
      </Text>
      <Switch
        testID={`iui-switch-${props.slot.key}`}
        checked={checked()}
        disabled={Boolean(p().disabled)}
        accessibilityLabel={p().label}
        onChange={(ev) => {
          props.port.noteActivity();
          props.port.onSwitchChange(props.slot.id, Boolean(ev.checked));
        }}
        class="w-12 h-12 items-center justify-center shrink-0 disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-stage-ring"
        style={{ minWidth: 48, minHeight: 48 }}
        trackClass="w-11 h-6 rounded-full bg-stage-pill-border checked:bg-eye-core p-0.5 justify-center transition-colors duration-150 motion-reduce:transition-none"
        thumbClass="w-5 h-5 rounded-full bg-stage-bg checked:bg-stage-panel transition-transform duration-150 motion-reduce:transition-none"
      />
    </View>
  );
}

function SegmentsNode(props: {
  readonly slot: NodeSlot;
  readonly port: IntelligentUiStagePort;
  readonly largeText?: boolean;
  readonly availableWidth?: number;
}) {
  const measuredWidth = signal(0);
  const p = () => props.slot.props() as SegmentsProps;
  const selectedVal = () => props.port.getSegmentValue(props.slot.id, p().value);
  const useVertical = () => {
    const count = p().options.length;
    if (props.largeText) return true;
    const fallbackW =
      props.availableWidth && props.availableWidth > 0
        ? props.availableWidth
        : Math.min(470, windowSize().width - 80);
    const w = measuredWidth() > 0 ? measuredWidth() : fallbackW;
    return w / Math.max(1, count) < 88;
  };
  return (
    <View
      testID={`iui-segments-wrap-${props.slot.key}`}
      onLayout={(ev) => {
        const w = ev.bounds.size.width;
        if (Math.abs(w - measuredWidth()) > 1) {
          measuredWidth.set(w);
        }
      }}
      class="w-full min-w-0 gap-1.5"
    >
      <Text class="text-xs font-medium text-stage-muted" style={{ numberOfLines: 1 }}>
        {p().label}
      </Text>
      <If
        when={useVertical()}
        else={
          <Tabs
            testID={`iui-segments-${props.slot.key}`}
            orientation="horizontal"
            accessibilityLabel={p().label}
            class="w-full flex-row rounded-xl border border-stage-pill-border bg-stage-bg p-1 gap-1"
            indicatorClass="inset-y-1 rounded-lg bg-stage-sage-bg border border-stage-sage-border"
          >
            <Each of={p().options} key={(opt) => opt.value}>
              {(optAccessor) => {
                const isSelected = () => selectedVal() === optAccessor().value;
                return (
                  <Tab
                    testID={`iui-seg-${props.slot.key}-${optAccessor().value}`}
                    selected={isSelected()}
                    accessibilityLabel={`${p().label} ${optAccessor().label}`}
                    onPress={() => {
                      props.port.noteActivity();
                      props.port.onSegmentChange(props.slot.id, optAccessor().value);
                    }}
                    class="flex-1 min-h-12 px-2 rounded-lg items-center justify-center transition-colors duration-150 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring"
                    style={{ minHeight: 48 }}
                  >
                    <Text
                      class={
                        isSelected()
                          ? "text-xs font-semibold text-stage-fg"
                          : "text-xs font-medium text-stage-muted"
                      }
                      style={{ numberOfLines: 1 }}
                    >
                      {optAccessor().label}
                    </Text>
                  </Tab>
                );
              }}
            </Each>
          </Tabs>
        }
      >
        <View
          testID={`iui-segments-vertical-${props.slot.key}`}
          accessibilityLabel={p().label}
          class="w-full flex-col gap-1.5"
        >
          <Each of={p().options} key={(opt) => opt.value}>
            {(optAccessor) => {
              const isSelected = () => selectedVal() === optAccessor().value;
              return (
                <Button
                  testID={`iui-seg-${props.slot.key}-${optAccessor().value}`}
                  selected={isSelected()}
                  accessibilityLabel={`${p().label} ${optAccessor().label}`}
                  onPress={() => {
                    props.port.noteActivity();
                    props.port.onSegmentChange(props.slot.id, optAccessor().value);
                  }}
                  class={
                    isSelected()
                      ? "w-full min-h-12 px-3 rounded-xl border border-stage-sage-border bg-stage-sage-bg flex-row items-center justify-between transition-colors duration-150 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring"
                      : "w-full min-h-12 px-3 rounded-xl border border-stage-pill-border bg-stage-tile flex-row items-center justify-between transition-colors duration-150 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring"
                  }
                  style={{ minHeight: 48 }}
                >
                  <Text
                    class={
                      isSelected()
                        ? "text-sm font-semibold text-stage-fg"
                        : "text-sm font-medium text-stage-muted"
                    }
                    style={{ numberOfLines: 2, flexShrink: 1 }}
                  >
                    {optAccessor().label}
                  </Text>
                  <View
                    class={
                      isSelected()
                        ? "w-3 h-3 rounded-full bg-face-sage-core shrink-0"
                        : "w-3 h-3 rounded-full border border-stage-pill-border shrink-0"
                    }
                  />
                </Button>
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}

function ProgressNode(props: { readonly slot: NodeSlot }) {
  const p = () => props.slot.props() as ProgressProps;
  const clamped = () => {
    const v = p().value;
    if (!Number.isFinite(v)) return 0;
    return Math.max(0, Math.min(100, Math.round(v)));
  };
  return (
    <View
      testID={`iui-progress-${props.slot.id}`}
      accessibilityLabel={`${p().label} ${t("iuiProgressValue", { value: String(clamped()) })}`}
      class="w-full min-w-0 gap-1"
    >
      <View class="flex-row items-baseline justify-between gap-2">
        <Text class="text-xs font-medium text-stage-muted" style={{ numberOfLines: 1 }}>
          {p().label}
        </Text>
        <Text
          class="text-xs font-semibold text-stage-fg"
          style={{ numberOfLines: 1, fontVariant: ["tabular-nums"] }}
        >
          {t("iuiProgressValue", { value: String(clamped()) })}
        </Text>
      </View>
      <Progress
        value={clamped()}
        accessibilityLabel={p().label}
        class="w-full"
        trackClass="w-full h-2 rounded-full bg-stage-pill-border overflow-hidden"
        indicatorClass="h-2 rounded-full bg-eye-core"
      />
    </View>
  );
}

function BarsNode(props: { readonly slot: NodeSlot }) {
  const p = () => props.slot.props() as BarsProps;
  return (
    <IntelligentUiBars
      id={props.slot.id}
      label={() => p().label}
      values={() => p().values}
      labels={() => p().labels}
    />
  );
}

function qrUrlHostSummary(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

function QrCodeNode(props: {
  readonly slot: NodeSlot;
  readonly port: IntelligentUiStagePort;
  readonly largeText?: boolean;
  readonly availableWidth?: number;
}) {
  const copied = signal(false);
  const copyError = signal("");
  const p = () => props.slot.props() as QrCodeProps;
  const safeUrl = () => {
    const raw = p().url;
    return validateQrCodeUrl(raw) === null ? raw : "";
  };
  const label = () => p().label?.trim() || t("iuiQrDefaultLabel");
  const description = () => p().description?.trim() || t("iuiQrDefaultDescription");
  const hostSummary = () => {
    const url = safeUrl();
    return url ? qrUrlHostSummary(url) : "";
  };
  const stacked = () =>
    Boolean(props.largeText) ||
    (props.availableWidth !== undefined && props.availableWidth > 0 && props.availableWidth < 300);

  let prevUrl = "";
  effect(() => {
    const nextUrl = safeUrl();
    if (nextUrl !== prevUrl) {
      prevUrl = nextUrl;
      copied.set(false);
      copyError.set("");
    }
  });

  effect(() => {
    if (!copied()) return;
    const timer = setTimeout(() => copied.set(false), 1800);
    return () => clearTimeout(timer);
  });

  const copyUrl = () => {
    const url = safeUrl();
    if (!url) return;
    props.port.noteActivity();
    void Clipboard.writeText(url)
      .then(() => {
        copyError.set("");
        copied.set(true);
      })
      .catch((err) => {
        const detail = err instanceof Error ? err.message : String(err);
        copyError.set(
          detail.includes("code=")
            ? detail
            : `[stage=iui.qr.copy code=ERR_CLIPBOARD_WRITE] ${detail || "Clipboard write failed"}`,
        );
        copied.set(false);
      });
  };

  return (
    <View
      testID={`iui-qr-${props.slot.key}`}
      class={
        stacked()
          ? "w-full min-w-0 rounded-xl border border-stage-pill-border bg-stage-tile p-3 flex-col items-center gap-3"
          : "w-full min-w-0 rounded-xl border border-stage-pill-border bg-stage-tile p-3 flex-row items-center gap-3"
      }
    >
      <QrCodeCanvas
        value={safeUrl()}
        size={124}
        surface="stage"
        label={label()}
        description={description()}
        locale={currentLocale()}
        testID={`iui-qr-canvas-${props.slot.key}`}
        onNotify={(msg) => copyError.set(msg)}
      />
      <View class={stacked() ? "w-full min-w-0 gap-1.5" : "flex-1 min-w-0 gap-1.5"}>
        <Text class="text-sm font-semibold text-stage-fg" style={{ numberOfLines: 1 }}>
          {label()}
        </Text>
        <Text class="text-xs text-stage-muted" style={{ numberOfLines: 3, flexShrink: 1 }}>
          {description()}
        </Text>
        <If when={Boolean(hostSummary())}>
          <Text
            testID={`iui-qr-host-${props.slot.key}`}
            class="text-xs font-mono text-eye-core"
            style={{ numberOfLines: 1 }}
          >
            {hostSummary()}
          </Text>
        </If>
        <View class="flex-row items-center gap-2 pt-0.5">
          <Button
            testID={`iui-qr-copy-${props.slot.key}`}
            accessibilityLabel={copied() ? t("iuiQrCopied") : t("iuiQrCopyLink")}
            disabled={!safeUrl()}
            onPress={copyUrl}
            class="min-h-12 px-3.5 rounded-xl border border-stage-pill-border bg-stage-bg items-center justify-center transition duration-150 motion-reduce:transition-none active:opacity-75 active:scale-[0.97] motion-reduce:active:scale-100 focus-visible:ring-2 focus-visible:ring-stage-ring disabled:opacity-40"
            style={{ minHeight: 48 }}
          >
            <Text class="text-xs font-semibold text-stage-fg" style={{ numberOfLines: 1 }}>
              {copied() ? t("iuiQrCopied") : t("iuiQrCopyLink")}
            </Text>
          </Button>
        </View>
        <If when={Boolean(copyError())}>
          <Text
            testID={`iui-qr-error-${props.slot.key}`}
            class="text-xs text-face-rose-core"
            style={{ numberOfLines: 2 }}
          >
            {copyError()}
          </Text>
        </If>
      </View>
    </View>
  );
}
