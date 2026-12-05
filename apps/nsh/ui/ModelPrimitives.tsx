import { Clipboard, safeAreaInsets, Scroll, Text, View, windowSize, type JSX } from "nsh";
import { Button, Tab, Tabs } from "nsh/base";
import { t } from "../i18n";
import { nativeErrorReason, uiMessage } from "../runtime/messages";

/** Reads a trimmed non-empty secret from the clipboard and notifies on empty or native error. */
export async function readClipboardSecret(
  notify: (message: string) => void,
): Promise<string | undefined> {
  try {
    const text = (await Clipboard.readText()).trim();
    if (text) return text;
    notify(uiMessage("voiceClipboardEmpty"));
    return undefined;
  } catch (error) {
    notify(uiMessage("voiceClipboardReadError", { reason: nativeErrorReason(error) }));
    return undefined;
  }
}

export interface ModelSegmentItem<T extends string = string> {
  value: T;
  label: string;
  testID?: string;
  ready?: boolean;
  showDot?: boolean;
}

/** Compact semantic status pill used across text, voice, and decision headers. */
export function ModelStatusBadge(props: {
  label: string;
  tone?: "verified" | "muted" | "warning";
}) {
  const dotClass = () => {
    if (props.tone === "verified") return "w-1.5 h-1.5 rounded-full bg-verified shrink-0";
    if (props.tone === "warning") return "w-1.5 h-1.5 rounded-full bg-warning shrink-0";
    return "w-1.5 h-1.5 rounded-full bg-subtle-text shrink-0";
  };

  const textClass = () => {
    if (props.tone === "verified") return "text-verified text-xs font-medium";
    if (props.tone === "warning") return "text-warning text-xs font-medium";
    return "text-muted-foreground text-xs font-medium";
  };

  return (
    <View class="flex-row items-center gap-1.5 px-2.5 py-1 rounded-full bg-muted border border-border shrink-0">
      <View class={dotClass()} />
      <Text class={textClass()} style={{ numberOfLines: 1 }}>
        {props.label}
      </Text>
    </View>
  );
}

/** Single-row segmented control backed by NSH Tabs with a spring-animated card indicator. */
export function ModelSegmentedTabs<T extends string = string>(props: {
  items: ReadonlyArray<ModelSegmentItem<T>>;
  value: T;
  onChange: (value: T) => void;
  accessibilityLabel: string;
  fullWidth?: boolean;
}) {
  return (
    <Tabs
      orientation="horizontal"
      accessibilityLabel={props.accessibilityLabel}
      class={
        props.fullWidth
          ? "w-full h-11 flex-row items-center rounded-xl border border-border bg-muted px-1 gap-0.5 shrink-0"
          : "h-11 flex-row items-center rounded-xl border border-border bg-muted px-1 gap-0.5 shrink-0"
      }
      indicatorClass="inset-y-1 rounded-lg bg-card border border-border"
    >
      <Each of={props.items} key={(item) => item.value}>
        {(item) => {
          const isSelected = () => props.value === item().value;
          return (
            <Tab
              testID={item().testID}
              selected={isSelected()}
              onPress={() => props.onChange(item().value)}
              class={
                props.fullWidth
                  ? "group flex-1 min-w-0 h-11 px-2 overflow-hidden rounded-lg flex-row items-center justify-center gap-1.5 hover:bg-accent active:opacity-75 transition-colors duration-120 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-muted"
                  : "group h-11 px-3 overflow-hidden rounded-lg flex-row items-center justify-center gap-1.5 hover:bg-accent active:opacity-75 transition-colors duration-120 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-muted"
              }
            >
              <If when={Boolean(item().showDot ?? item().ready)}>
                <View
                  class={
                    item().ready
                      ? "w-1.5 h-1.5 rounded-full bg-verified shrink-0"
                      : "w-1.5 h-1.5 rounded-full bg-border shrink-0"
                  }
                />
              </If>
              <Text
                class="shrink min-w-0 text-xs font-medium text-muted-foreground group-selected:text-foreground group-selected:font-semibold"
                style={{ numberOfLines: 1 }}
              >
                {item().label}
              </Text>
            </Tab>
          );
        }}
      </Each>
    </Tabs>
  );
}

/** Wrapping or stacked recessed option selector for channel/protocol lists. */
export function ModelOptionGroup<T extends string = string>(props: {
  items: ReadonlyArray<ModelSegmentItem<T>>;
  value: T;
  onChange: (value: T) => void;
  testID?: string;
  layout?: "wrap" | "stack";
}) {
  return (
    <View
      testID={props.testID}
      class={
        props.layout === "stack"
          ? "rounded-xl border border-border bg-muted p-1 gap-0.5"
          : "rounded-xl border border-border bg-muted p-1 flex-row flex-wrap items-center gap-1"
      }
    >
      <Each of={props.items} key={(item) => item.value}>
        {(item) => {
          const isSelected = () => props.value === item().value;
          return (
            <Button
              testID={item().testID}
              selected={isSelected()}
              hitSlop={4}
              onPress={() => props.onChange(item().value)}
              class={
                props.layout === "stack"
                  ? isSelected()
                    ? "w-full min-w-0 min-h-9 px-2.5 rounded-lg border border-border bg-card flex-row items-center justify-start gap-2 transition-colors duration-120 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                    : "w-full min-w-0 min-h-9 px-2.5 rounded-lg border border-transparent flex-row items-center justify-start gap-2 hover:bg-accent transition-colors duration-120 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                  : isSelected()
                    ? "grow shrink-0 min-w-0 max-w-full min-h-9 px-3 rounded-lg border border-border bg-card flex-row items-center justify-center gap-1.5 transition-colors duration-120 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                    : "grow shrink-0 min-w-0 max-w-full min-h-9 px-3 rounded-lg border border-transparent flex-row items-center justify-center gap-1.5 hover:bg-accent transition-colors duration-120 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
              }
            >
              <If when={Boolean(item().showDot)}>
                <View
                  class={
                    item().ready
                      ? "w-1.5 h-1.5 rounded-full bg-verified shrink-0"
                      : "w-1.5 h-1.5 rounded-full bg-border shrink-0"
                  }
                />
              </If>
              <Text
                class={
                  isSelected()
                    ? props.layout === "stack"
                      ? "flex-1 min-w-0 text-foreground text-xs font-semibold"
                      : "shrink min-w-0 text-foreground text-xs font-semibold"
                    : props.layout === "stack"
                      ? "flex-1 min-w-0 text-muted-foreground text-xs font-medium"
                      : "shrink min-w-0 text-muted-foreground text-xs font-medium"
                }
                style={{ numberOfLines: 1 }}
              >
                {item().label}
              </Text>
            </Button>
          );
        }}
      </Each>
    </View>
  );
}

/** Adaptive provider source rail: 160pt warm-stone left column on landscape, horizontal strip on portrait. */
export function ModelSourceRail(props: {
  accessibilityLabel: string;
  children?: JSX.Element;
}) {
  const insets = safeAreaInsets();
  const wide = () => windowSize().width >= 600;

  return (
    <If
      when={wide()}
      else={
        <Scroll
          horizontal={true}
          scrollbar={false}
          accessibilityLabel={props.accessibilityLabel}
          class="shrink-0 bg-background border-b border-border"
          contentClass="px-3 py-2 flex-row items-center gap-1.5"
        >
          {props.children}
        </Scroll>
      }
    >
      <View
        accessibilityLabel={props.accessibilityLabel}
        class="w-40 shrink-0 bg-background border-r border-border min-h-0"
      >
        <Scroll
          class="flex-1 min-h-0"
          scrollbar={false}
          contentClass="p-2 gap-1"
          contentStyle={{ paddingBottom: Math.max(12, insets().bottom) }}
        >
          {props.children}
        </Scroll>
      </View>
    </If>
  );
}

/** Provider row inside ModelSourceRail with aligned status dot slot and quiet elevated card selection. */
export function ModelSourceItem(props: {
  label: string;
  testID: string;
  selected: boolean;
  configured?: boolean;
  active?: boolean;
  onPress: () => void;
}) {
  const wide = () => windowSize().width >= 600;
  const statusSummary = () => {
    if (props.active) return `${props.label}, ${t("inUse")}`;
    if (props.configured) return `${props.label}, ${t("credentialsSaved")}`;
    return props.label;
  };

  return (
    <Button
      testID={props.testID}
      selected={props.selected}
      accessibilityLabel={statusSummary()}
      onPress={() => props.onPress()}
      class={
        wide()
          ? props.selected
            ? "w-full min-h-11 px-2.5 py-2 rounded-xl border border-border bg-card flex-row items-center justify-between gap-1.5 transition-colors duration-120 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background"
            : "w-full min-h-11 px-2.5 py-2 rounded-xl border border-transparent hover:bg-muted flex-row items-center justify-between gap-1.5 transition-colors duration-120 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background"
          : props.selected
            ? "shrink-0 min-h-11 px-3 py-2 rounded-xl border border-border bg-card flex-row items-center gap-1.5 transition-colors duration-120 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background"
            : "shrink-0 min-h-11 px-3 py-2 rounded-xl border border-transparent bg-muted flex-row items-center gap-1.5 transition-colors duration-120 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background"
      }
    >
      <View class={wide() ? "flex-row items-center gap-2 flex-1 min-w-0" : "flex-row items-center gap-1.5"}>
        <View
          class={
            props.configured || props.active
              ? "w-1.5 h-1.5 rounded-full bg-verified shrink-0"
              : "w-1.5 h-1.5 rounded-full bg-border shrink-0"
          }
        />
        <Text
          class={
            props.selected
              ? wide()
                ? "flex-1 min-w-0 text-foreground text-xs font-semibold"
                : "text-foreground text-xs font-semibold"
              : wide()
                ? "flex-1 min-w-0 text-muted-foreground text-xs font-medium"
                : "text-muted-foreground text-xs font-medium"
          }
          style={{ numberOfLines: 1 }}
        >
          {props.label}
        </Text>
      </View>
      <If when={Boolean(props.active)}>
        <Text class="text-verified text-xs font-semibold shrink-0">✓</Text>
      </If>
    </Button>
  );
}
