import { effect, LayoutAnimation, reduceMotion, signal, Text, View, type JSX } from "nsh";
import { Button } from "nsh/base";
import { UiIcon, type UiIconName } from "./Icon";

/** Minimal architectural group with optional calm header and trailing action—no nested card boilerplate. */
export function DeckSection(props: {
  title?: string;
  trailing?: JSX.Element;
  surface?: "card" | "bare";
  testID?: string;
  children?: JSX.Element;
}) {
  const containerClass = () =>
    props.surface === "bare"
      ? "gap-2.5"
      : "rounded-2xl border border-border bg-card p-3.5 gap-2.5";

  return (
    <View testID={props.testID} class={containerClass()}>
      <If when={Boolean(props.title || props.trailing)}>
        <View class="flex-row items-center justify-between gap-2 min-h-6">
          <If when={Boolean(props.title)}>
            <Text
              role="header"
              class="text-muted-foreground text-xs font-semibold flex-1 min-w-0"
              style={{ numberOfLines: 1, letterSpacing: 0.4 }}
            >
              {props.title}
            </Text>
          </If>
          {props.trailing}
        </View>
      </If>
      {props.children}
    </View>
  );
}

/** Progressive disclosure drawer backed by native LayoutAnimation (skipped when reduced motion is on). */
export function DeckDisclosure(props: {
  title: string;
  summary?: string;
  open?: boolean;
  defaultOpen?: boolean;
  autoOpenWhen?: boolean;
  onToggle?: (next: boolean) => void;
  testID?: string;
  children?: JSX.Element;
}) {
  const localOpen = signal(Boolean(props.defaultOpen || props.autoOpenWhen));
  const isOpen = () => (props.open !== undefined ? props.open : localOpen());
  let prevAutoOpen = Boolean(props.autoOpenWhen);

  effect(() => {
    const shouldAutoOpen = Boolean(props.autoOpenWhen);
    if (shouldAutoOpen && !prevAutoOpen && !isOpen()) {
      if (!reduceMotion()) {
        LayoutAnimation.configureNext(
          LayoutAnimation.create(180, LayoutAnimation.Types.easeInEaseOut, LayoutAnimation.Properties.opacity),
        );
      }
      if (props.onToggle) props.onToggle(true);
      else localOpen.set(true);
    }
    prevAutoOpen = shouldAutoOpen;
  });

  const toggle = () => {
    const next = !isOpen();
    if (!reduceMotion()) {
      LayoutAnimation.configureNext(
        LayoutAnimation.create(180, LayoutAnimation.Types.easeInEaseOut, LayoutAnimation.Properties.opacity),
      );
    }
    if (props.onToggle) props.onToggle(next);
    else localOpen.set(next);
  };

  return (
    <View class="rounded-2xl border border-border bg-card overflow-hidden">
      <Button
        testID={props.testID}
        accessibilityLabel={props.summary ? `${props.title} · ${props.summary}` : props.title}
        onPress={toggle}
        class="w-full min-h-11 px-3.5 py-2 flex-row items-center justify-between gap-2 hover:bg-muted active:opacity-80 transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Text class="text-foreground text-xs font-semibold flex-1 min-w-0" style={{ numberOfLines: 1 }}>
          {props.title}
        </Text>
        <View class="flex-row items-center gap-1.5 shrink-0">
          <If when={Boolean(props.summary)}>
            <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
              {props.summary}
            </Text>
          </If>
          <UiIcon name={isOpen() ? "chevronDown" : "chevronRight"} size={14} tone="muted" strokeWidth={2} />
        </View>
      </Button>
      <If when={isOpen()}>
        <View class="border-t border-border px-3.5 py-3 gap-2.5 bg-background/40">
          {props.children}
        </View>
      </If>
    </View>
  );
}

/** Compact metric tile with hero tabular value and quiet 1-word label. */
export function DeckStatTile(props: {
  value: string;
  label: string;
  tone?: "default" | "verified" | "warning";
  testID?: string;
}) {
  const valueClass = () => {
    if (props.tone === "verified") return "text-verified text-lg font-bold tabular-nums";
    if (props.tone === "warning") return "text-warning text-lg font-bold tabular-nums";
    return "text-foreground text-lg font-bold tabular-nums";
  };

  return (
    <View testID={props.testID} class="flex-1 min-w-0 rounded-xl bg-muted border border-border px-3 py-2 gap-0.5">
      <Text class={valueClass()} style={{ fontVariant: ["tabular-nums"], numberOfLines: 1 }}>
        {props.value}
      </Text>
      <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
        {props.label}
      </Text>
    </View>
  );
}

/** Spacious, whisper-quiet empty state with icon, short phrase, and optional single primary action. */
export function DeckEmptyState(props: {
  icon?: UiIconName;
  title: string;
  subtitle?: string;
  action?: JSX.Element;
  testID?: string;
}) {
  return (
    <View testID={props.testID} class="flex-1 items-center justify-center px-6 py-8 gap-2.5">
      <If when={Boolean(props.icon)}>
        <View class="w-11 h-11 rounded-2xl bg-muted border border-border items-center justify-center">
          <UiIcon name={props.icon!} size={20} tone="muted" strokeWidth={1.75} />
        </View>
      </If>
      <Text class="text-foreground text-sm font-semibold text-center">{props.title}</Text>
      <If when={Boolean(props.subtitle)}>
        <Text class="text-muted-foreground text-xs text-center" style={{ maxWidth: 280 }}>
          {props.subtitle}
        </Text>
      </If>
      <If when={Boolean(props.action)}>
        <View class="pt-1">{props.action}</View>
      </If>
    </View>
  );
}
