import { t } from "../../i18n";
import { List, signal, Text, View } from "nsh";
import { Button, Select, Sheet, type SelectItem } from "nsh/base";
import { ActionButton } from "./Button";
import { UiIcon } from "./Icon";

export function SelectField<T extends string = string>(props: {
  label?: string;
  placeholder?: string;
  accessibilityLabel?: string;
  items: Array<Omit<SelectItem, "value"> & { value: T; subtitle?: string }>;
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  testID?: string;
  compact?: boolean;
  presentation?: "sheet";
}) {
  const open = signal(false);
  const selectedItem = () => props.items.find((item) => item.value === props.value);
  const selectedTitle = () => selectedItem()?.title ?? "";
  const displayTitle = () => selectedTitle() || props.placeholder || "";
  const isPlaceholder = () => !selectedItem() && Boolean(props.placeholder);

  const triggerClass = () => {
    if (props.compact) {
      return open()
        ? "min-h-11 flex-row items-center justify-between gap-2 rounded-xl border border-ring bg-muted px-3 active:bg-muted transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card disabled:opacity-40"
        : "min-h-11 flex-row items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 hover:bg-muted active:bg-muted transition-colors duration-150 motion-reduce:transition-none focus:border-ring focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card disabled:opacity-40";
    }
    return open()
      ? "min-h-12 flex-row items-center justify-between gap-3 rounded-xl border border-ring bg-muted px-4 active:bg-muted transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card disabled:opacity-40"
      : "min-h-12 flex-row items-center justify-between gap-3 rounded-xl border border-input bg-background px-4 hover:bg-muted active:bg-muted transition-colors duration-150 motion-reduce:transition-none focus:border-ring focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card disabled:opacity-40";
  };

  const renderTrigger = () => (
    <>
      <Text
        class={
          isPlaceholder()
            ? props.compact
              ? "flex-1 text-sm text-muted-foreground"
              : "flex-1 text-sm text-muted-foreground"
            : props.compact
              ? "flex-1 text-sm font-medium text-foreground"
              : "flex-1 text-sm font-medium text-foreground"
        }
        style={{ numberOfLines: 1 }}
      >
        {displayTitle()}
      </Text>
      <UiIcon
        name={open() ? "chevronUp" : "chevronDown"}
        size={14}
        tone={open() ? "foreground" : "muted"}
        strokeWidth={1.8}
      />
    </>
  );

  const itemClass =
    "group my-0.5 w-full min-h-11 py-2 flex-row items-center justify-between gap-3 rounded-xl px-4 focus:bg-muted active:bg-muted selected:bg-muted disabled:opacity-40 transition-colors duration-120 motion-reduce:transition-none";

  const renderOption = (title: () => string, subtitle?: () => string | undefined) => (
    <View class="w-full flex-1 flex-row items-center justify-between gap-3">
      <View class="flex-1 min-w-0 gap-0.5">
        <Text
          class={
            props.compact
              ? "text-sm text-foreground group-selected:font-semibold"
              : "text-base text-foreground group-selected:font-semibold"
          }
          style={{ numberOfLines: 1 }}
        >
          {title()}
        </Text>
        <If when={Boolean(subtitle?.())}>
          <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 2 }}>
            {subtitle?.() ?? ""}
          </Text>
        </If>
      </View>
      <View class="w-4 h-4 items-center justify-center shrink-0 opacity-0 group-selected:opacity-100">
        <UiIcon name="check" size={14} tone="foreground" strokeWidth={2.2} />
      </View>
    </View>
  );

  if (props.presentation === "sheet") {
    const title = () => props.accessibilityLabel ?? props.label ?? "";
    const close = () => open.set(false);

    return (
      <View class="gap-1.5">
        <If when={props.label}>
          <Text class="text-muted-foreground text-xs font-medium">{props.label}</Text>
        </If>
        <Button
          testID={props.testID}
          accessibilityLabel={[title(), displayTitle()].filter(Boolean).join(" · ")}
          disabled={props.disabled}
          class={triggerClass()}
          onPress={() => open.set(true)}
        >
          {renderTrigger()}
        </Button>
        <Sheet
          open={open()}
          onOpenChange={(event) => open.set(event.open)}
          accessibilityLabel={title()}
          detents={[{ fraction: 0.85 }]}
          closeOnSwipe={true}
          grabber={true}
          grabberClass="w-10 h-1 rounded-full bg-border mx-auto mt-2 mb-1"
          backdropClass="bg-backdrop"
          popupClass="rounded-t-2xl border border-border bg-popover"
          popupStyle={{
            paddingBottom: "calc(env(safe-area-inset-bottom) + 8px)",
            paddingLeft: "calc(env(safe-area-inset-left) + 12px)",
            paddingRight: "calc(env(safe-area-inset-right) + 12px)",
          }}
        >
          <View class="flex-1 min-h-0">
            <View class="shrink-0 flex-row items-center justify-between gap-4 border-b border-border px-4 py-1">
              <Text role="header" class="flex-1 text-foreground text-base font-semibold">
                {title()}
              </Text>
              <ActionButton
                label={t("cancel")}
                kind="quiet"
                compact={true}
                testID={props.testID ? `${props.testID}-cancel` : undefined}
                onPress={close}
              />
            </View>
            <If
              when={props.items.length > 0}
              else={
                <View class="flex-1 items-center justify-center py-8 px-4">
                  <Text class="text-muted-foreground text-sm">{t("selectEmptyHint")}</Text>
                </View>
              }
            >
              <List
                each={props.items}
                keyExtractor={(item) => item.value}
                class="flex-1 min-h-0"
                contentClass="py-1"
              >
                {(item) => (
                  <Button
                    accessibilityLabel={
                      item().subtitle ? `${item().title} · ${item().subtitle}` : item().title
                    }
                    disabled={item().disabled}
                    selected={item().value === props.value}
                    class={itemClass}
                    onPress={() => {
                      const value = item().value;
                      close();
                      if (value !== props.value) props.onChange(value);
                    }}
                  >
                    {renderOption(() => item().title, () => item().subtitle)}
                  </Button>
                )}
              </List>
            </If>
          </View>
        </Sheet>
      </View>
    );
  }

  return (
    <View class={props.label ? (props.compact ? "gap-1.5" : "gap-2") : ""}>
      <If when={props.label}>
        <Text class={props.compact ? "text-muted-foreground text-xs font-medium" : "text-muted-foreground text-sm font-medium"}>
          {props.label}
        </Text>
      </If>
      <Select
        accessibilityLabel={props.accessibilityLabel ?? props.label}
        items={props.items}
        value={props.value}
        open={open()}
        onOpenChange={(event) => open.set(event.open)}
        disabled={props.disabled}
        onChange={(event) => {
          const matched = props.items.find((item) => item.value === event.value);
          if (matched) {
            props.onChange(matched.value);
          }
        }}
        backdropClass="bg-backdrop"
        popupClass="rounded-t-2xl border border-border bg-popover shadow-lg transition duration-150 motion-reduce:transition-none"
        popupStartingClass="opacity-0 scale-95 translate-y-2"
        popupEndingClass="opacity-0 scale-95 translate-y-2"
        popupStyle={{
          paddingTop: 8,
          paddingBottom: "calc(env(safe-area-inset-bottom) + 12px)",
          paddingLeft: "calc(env(safe-area-inset-left) + 12px)",
          paddingRight: "calc(env(safe-area-inset-right) + 12px)",
        }}
        itemClass={itemClass}
        groupClass="px-4 pt-3 pb-1"
        renderGroup={(group) => (
          <Text class="text-muted-foreground text-xs font-medium">{group.title}</Text>
        )}
        renderItem={(entry) =>
          renderOption(() => entry.title, () => (entry as { subtitle?: string }).subtitle)
        }
        trigger={
          <View testID={props.testID} hitSlop={props.compact ? 4 : undefined} class={triggerClass()}>
            {renderTrigger()}
          </View>
        }
      />
    </View>
  );
}
