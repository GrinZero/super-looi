import { t } from "../../i18n";
import { signal, Text, View } from "nsh";
import { Button, Checkbox, Input, Switch } from "nsh/base";
import { UiIcon } from "./Icon";

export function TextField(props: {
  label?: string;
  description?: string;
  error?: string;
  invalid?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  masked?: boolean;
  revealable?: boolean;
  multiline?: boolean;
  mono?: boolean;
  onSubmit?: () => void;
  testID?: string;
  compact?: boolean;
}) {
  const revealed = signal(false);
  const fontClass = () => (props.mono ? "font-mono" : "");
  const isInvalid = () => Boolean(props.invalid || props.error);
  const borderClass = () =>
    isInvalid()
      ? "border-destructive focus:border-destructive"
      : "border-input focus:border-ring";
  const effectiveMasked = () => Boolean(props.masked && !revealed());
  const showRevealToggle = () => Boolean(props.masked && props.revealable && !props.multiline);

  const inputNode = () => (
    <Input
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel ?? props.label ?? props.placeholder ?? ""}
      value={props.value}
      disabled={props.disabled}
      onChange={(e) => props.onChange(e.value)}
      masked={effectiveMasked()}
      multiline={props.multiline}
      placeholder={props.placeholder}
      autoCorrect={false}
      autoCapitalize="none"
      maxLength={8192}
      onSubmit={props.multiline ? undefined : () => props.onSubmit?.()}
      class={
        props.multiline
          ? `min-h-20 py-2.5 rounded-xl border ${borderClass()} bg-background px-3.5 text-foreground text-sm ${fontClass()} focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-45`
          : showRevealToggle()
            ? props.compact
              ? `flex-1 min-w-0 min-h-11 py-2 rounded-xl border ${borderClass()} bg-background pl-3.5 pr-11 text-foreground text-sm ${fontClass()} focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-45`
              : `flex-1 min-w-0 min-h-12 py-2.5 rounded-xl border ${borderClass()} bg-background pl-4 pr-12 text-foreground text-sm ${fontClass()} focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-45`
            : props.compact
              ? `min-h-11 py-2 rounded-xl border ${borderClass()} bg-background px-3.5 text-foreground text-sm ${fontClass()} focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-45`
              : `min-h-12 py-2.5 rounded-xl border ${borderClass()} bg-background px-4 text-foreground text-sm ${fontClass()} focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-45`
      }
    />
  );

  return (
    <View class={props.label || props.description || props.error ? (props.compact ? "gap-1.5" : "gap-2") : ""}>
      <If when={Boolean(props.label)}>
        <Text class={props.compact ? "text-muted-foreground text-xs font-medium" : "text-muted-foreground text-sm font-medium"}>
          {props.label}
        </Text>
      </If>
      <If when={showRevealToggle()} else={inputNode()}>
        <View class="relative flex-row items-center">
          {inputNode()}
          <Button
            testID={props.testID ? `${props.testID}-reveal` : undefined}
            accessibilityLabel={revealed() ? t("hideSecret") : t("showSecret")}
            hitSlop={6}
            disabled={props.disabled}
            onPress={() => revealed.update((v) => !v)}
            class="absolute right-1 w-9 h-9 rounded-lg items-center justify-center hover:bg-muted active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <UiIcon name={revealed() ? "eyeOff" : "eye"} size={16} tone="muted" strokeWidth={1.8} />
          </Button>
        </View>
      </If>
      <If when={Boolean(props.error)}>
        <Text role="alert" class="text-destructive text-xs">
          {props.error}
        </Text>
      </If>
      <If when={!props.error && Boolean(props.description)}>
        <Text class="text-muted-foreground text-xs">{props.description}</Text>
      </If>
    </View>
  );
}

/** App-owned toggle switch using `nsh/base` Switch with unmistakable semantic on/off contrast. */
export function ToggleSwitch(props: {
  checked: boolean;
  disabled?: boolean;
  testID?: string;
  accessibilityLabel: string;
  hitSlop?: number | { top?: number; bottom?: number; left?: number; right?: number };
  onChange: (checked: boolean) => void;
}) {
  return (
    <Switch
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      checked={props.checked}
      disabled={props.disabled}
      hitSlop={props.hitSlop ?? { top: 10, bottom: 10, left: 6, right: 6 }}
      onChange={(ev) => props.onChange(ev.checked)}
      class="min-h-11 flex-row items-center justify-center rounded-full disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
      trackClass="w-11 h-6 rounded-full bg-border p-0.5 justify-center checked:bg-verified transition-colors duration-150 motion-reduce:transition-none"
      thumbClass="w-5 h-5 rounded-full bg-switch-thumb checked:translate-x-5 transition-transform duration-150 motion-reduce:transition-none"
    />
  );
}

export function SwitchRow(props: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  testID?: string;
  variant?: "boxed" | "flat";
  showDivider?: boolean;
  onChange: (checked: boolean) => void;
}) {
  const isFlat = () => props.variant === "flat";
  const showDivider = () => props.showDivider ?? true;
  return (
    <View
      class={
        isFlat()
          ? showDivider()
            ? "min-h-11 py-1.5 border-b border-border flex-row items-center justify-between gap-3"
            : "min-h-11 py-1.5 flex-row items-center justify-between gap-3"
          : "min-h-12 rounded-xl bg-muted border border-border px-3.5 py-2 flex-row items-center justify-between gap-3"
      }
    >
      <Text class="text-foreground text-sm font-medium flex-1" style={{ numberOfLines: 1 }}>
        {props.label}
      </Text>
      <ToggleSwitch
        testID={props.testID}
        accessibilityLabel={props.label}
        checked={props.checked}
        disabled={props.disabled}
        onChange={props.onChange}
      />
    </View>
  );
}

export function CheckboxChip(props: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  testID?: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <Checkbox
      testID={props.testID}
      accessibilityLabel={props.label}
      checked={props.checked}
      disabled={props.disabled}
      onChange={(ev) => props.onChange(ev.checked)}
      class="min-h-11 px-3 rounded-xl border border-border bg-card flex-row items-center gap-2 checked:border-ring checked:bg-background disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card transition-colors duration-150 motion-reduce:transition-none"
      indicatorClass="w-4 h-4 items-center justify-center rounded border border-border checked:border-primary checked:bg-primary"
      indicator={
        <If when={props.checked}>
          <UiIcon name="check" size={12} tone="primaryFg" strokeWidth={2.6} />
        </If>
      }
    >
      <Text class="text-foreground text-xs font-medium">{props.label}</Text>
    </Checkbox>
  );
}

/** Full-width accessible checklist item backed by `nsh/base` Checkbox. */
export function CheckboxRow(props: {
  label: string;
  subtitle?: string;
  subtitleMono?: boolean;
  checked: boolean;
  disabled?: boolean;
  testID?: string;
  accessibilityLabel?: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <Checkbox
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      checked={props.checked}
      disabled={props.disabled}
      onChange={(ev) => props.onChange(ev.checked)}
      class="w-full min-h-11 px-3 py-2 rounded-xl border border-border bg-background flex-row items-center gap-3 hover:bg-muted active:opacity-80 disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-card transition-colors duration-150 motion-reduce:transition-none"
      indicatorClass="w-5 h-5 shrink-0 items-center justify-center rounded-md border border-border bg-card checked:border-primary checked:bg-primary"
      indicator={
        <If when={props.checked}>
          <UiIcon name="check" size={13} tone="primaryFg" strokeWidth={2.6} />
        </If>
      }
    >
      <View class="flex-1 min-w-0 gap-0.5">
        <Text
          class={
            props.checked
              ? "text-sm text-muted-foreground"
              : "text-sm font-medium text-foreground"
          }
        >
          {props.label}
        </Text>
        <If when={Boolean(props.subtitle)}>
          <Text
            class={
              props.subtitleMono
                ? "text-muted-foreground text-xs font-mono"
                : "text-muted-foreground text-xs"
            }
          >
            {props.subtitle}
          </Text>
        </If>
      </View>
    </Checkbox>
  );
}
