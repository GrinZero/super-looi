import { t } from "../../i18n";
import { createMotion, reduceMotion, Text, View } from "nsh";
import { Button, Input, Menu, MenuItem, MenuSeparator } from "nsh/base";
import type { TierModelBinding } from "../../generated/looi-runtime.js";
import type { SelectableTierModelOption } from "../../store-models";
import { UiIcon } from "../primitives/Icon";

/** Inline dark-stage compose dock with stage-scoped tokens, enter motion, and busy Stop/Steer morphing. */
export function StageComposeBar(props: {
  readonly active: boolean;
  readonly ready: boolean;
  readonly busy: boolean;
  readonly draft: string;
  readonly placeholder?: string;
  readonly llmConfigured?: boolean;
  readonly modelOverrideOptions?: readonly SelectableTierModelOption[];
  readonly turnModelOverride?: TierModelBinding | null;
  readonly onSelectTurnModelOverride?: (binding: TierModelBinding | null) => void;
  readonly onChangeDraft: (value: string) => void;
  readonly onSubmitDraft: () => void;
  readonly onStopOrSteer?: (guidance?: string) => void;
  readonly onOpenConfigureModel?: () => void;
  readonly onClose?: () => void;
}) {
  const enterMotion = createMotion(
    reduceMotion()
      ? {}
      : {
          initial: { opacity: 0, translateY: 6 },
          enter: { keyframes: { opacity: [0, 1], translateY: [6, 0] }, duration: 160, easing: "easeOut" },
        },
  );

  const isOptionSelected = (opt: SelectableTierModelOption) => {
    const current = props.turnModelOverride;
    if (!current) return false;
    return (
      current.providerId === opt.providerId &&
      current.modelId === opt.modelId &&
      current.authType === opt.authType
    );
  };

  const selectedModelDisplay = () => {
    const current = props.turnModelOverride;
    if (!current) return t("routingSourceAuto");
    const matched = props.modelOverrideOptions?.find((opt) => isOptionSelected(opt));
    return matched?.modelName ?? current.modelId;
  };

  const hasDraft = () => Boolean(props.draft.trim());
  const canStopOrSteer = () => props.busy && Boolean(props.onStopOrSteer);

  const handlePrimaryAction = () => {
    if (canStopOrSteer()) {
      props.onStopOrSteer?.(hasDraft() ? props.draft.trim() : undefined);
      return;
    }
    props.onSubmitDraft();
  };

  return (
    <View
      class="w-full rounded-2xl border border-stage-pill-border bg-ask-bar-bg px-3 py-1.5 flex-row items-center gap-2"
      style={{ ...enterMotion.style, pointerEvents: "auto", maxWidth: 760 }}
    >
      <Input
        testID="message-input"
        accessibilityLabel={t("sendAMessageToLooi")}
        value={props.draft}
        onChange={(e) => props.onChangeDraft(e.value)}
        onSubmit={handlePrimaryAction}
        autoFocus={props.active}
        autoCorrect={false}
        autoCapitalize="none"
        maxLength={8192}
        placeholder={props.placeholder ?? t("askLooiEgListFilesOrWrite")}
        class="flex-1 min-h-11 rounded-xl border border-transparent bg-transparent px-2.5 text-stage-fg text-sm placeholder:text-stage-pill-muted focus:border-stage-pill-border"
      />
      <If when={props.llmConfigured === false && Boolean(props.onOpenConfigureModel)}>
        <Button
          testID="stage-compose-configure-model"
          accessibilityLabel={t("stageComposeConfigureModel")}
          onPress={() => props.onOpenConfigureModel?.()}
          class="min-h-11 shrink-0 rounded-full border border-stage-amber-border bg-stage-amber-bg px-3 items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring transition-opacity duration-150 motion-reduce:transition-none"
        >
          <Text class="text-face-amber-core text-xs font-semibold">
            {t("stageComposeConfigureModel")}
          </Text>
        </Button>
      </If>
      <If when={Boolean(props.onSelectTurnModelOverride && props.modelOverrideOptions?.length)}>
        <Menu
          offset={6}
          backdropClass="bg-backdrop"
          popupClass="min-w-56 rounded-xl border border-stage-popover-border bg-stage-popover p-1 shadow-lg transition duration-150 motion-reduce:transition-none"
          popupStartingClass="opacity-0 scale-95 translate-y-1"
          popupEndingClass="opacity-0 scale-95 translate-y-1"
          trigger={
            <View
              testID="stage-turn-model-menu"
              hitSlop={{ top: 2, bottom: 2, left: 2, right: 2 }}
              accessibilityLabel={t("turnModelMenuLabel")}
              class={
                props.turnModelOverride
                  ? "min-h-10 max-w-44 rounded-full border border-eye-core bg-stage-hover-bg px-3 flex-row items-center justify-center gap-1.5 shrink-0 transition-colors duration-150 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring"
                  : "min-h-10 rounded-full border border-stage-pill-border bg-stage-pill-bg px-2.5 flex-row items-center justify-center gap-1 shrink-0 hover:bg-stage-hover-bg transition-colors duration-150 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring"
              }
            >
              <UiIcon
                name="spark"
                size={13}
                tone={props.turnModelOverride ? "stageFg" : "stageMuted"}
                strokeWidth={1.9}
              />
              <If when={Boolean(props.turnModelOverride)}>
                <Text class="text-stage-fg text-xs font-medium shrink" style={{ numberOfLines: 1 }}>
                  {selectedModelDisplay()}
                </Text>
              </If>
              <UiIcon name="chevronDown" size={12} tone="stageMuted" strokeWidth={1.8} />
            </View>
          }
        >
          <View class="px-3 py-1.5">
            <Text class="text-stage-muted text-xs">{t("stageTurnModelScopeHint")}</Text>
          </View>
          <MenuSeparator class="my-1 h-px bg-stage-popover-border" />
          <MenuItem
            class="min-h-11 rounded-lg px-3 flex-row items-center justify-between gap-2 hover:bg-stage-hover-bg focus-visible:bg-stage-hover-bg"
            onSelect={() => props.onSelectTurnModelOverride?.(null)}
          >
            <Text class="text-stage-fg text-xs font-semibold flex-1 min-w-0" style={{ numberOfLines: 1 }}>
              {t("turnModelAutoRoute")}
            </Text>
            <If when={!props.turnModelOverride}>
              <UiIcon name="check" size={13} tone="stageFg" strokeWidth={2.3} />
            </If>
          </MenuItem>
          <MenuSeparator class="my-1 h-px bg-stage-popover-border" />
          <Each of={[...(props.modelOverrideOptions ?? [])]} key={(opt) => opt.valueKey}>
            {(opt) => (
              <MenuItem
                class="min-h-11 rounded-lg px-3 flex-row items-center justify-between gap-2 hover:bg-stage-hover-bg focus-visible:bg-stage-hover-bg"
                onSelect={() =>
                  props.onSelectTurnModelOverride?.({
                    providerId: opt().providerId,
                    modelId: opt().modelId,
                    authType: opt().authType,
                  })
                }
              >
                <Text class="text-stage-fg text-xs font-medium flex-1 min-w-0" style={{ numberOfLines: 1 }}>
                  {`${opt().brandLabel} · ${opt().modelName}`}
                </Text>
                <If when={isOptionSelected(opt())}>
                  <UiIcon name="check" size={13} tone="stageFg" strokeWidth={2.3} />
                </If>
              </MenuItem>
            )}
          </Each>
        </Menu>
      </If>
      <Button
        testID="send-message"
        disabled={canStopOrSteer() ? !props.ready : !hasDraft() || !props.ready || props.busy}
        onPress={handlePrimaryAction}
        class={
          canStopOrSteer() && !hasDraft()
            ? "min-h-11 rounded-full border border-stage-rose-border bg-stage-rose-bg px-4 items-center justify-center transition duration-150 motion-reduce:transition-none active:scale-[0.96] motion-reduce:active:scale-100 disabled:opacity-35 focus-visible:ring-2 focus-visible:ring-stage-ring focus-visible:ring-offset-2 focus-visible:ring-offset-stage-bg"
            : "min-h-11 rounded-full bg-eye-core px-4 items-center justify-center transition duration-150 motion-reduce:transition-none active:scale-[0.96] motion-reduce:active:scale-100 disabled:opacity-35 focus-visible:ring-2 focus-visible:ring-stage-ring focus-visible:ring-offset-2 focus-visible:ring-offset-stage-bg"
        }
      >
        <Text
          class={
            canStopOrSteer() && !hasDraft()
              ? "text-face-rose-core text-xs font-bold"
              : "text-stage-bg text-xs font-bold"
          }
        >
          {canStopOrSteer()
            ? hasDraft()
              ? t("stageComposeSteer")
              : t("stageComposeStop")
            : t("send")}
        </Text>
      </Button>
      <If when={Boolean(props.onClose)}>
        <Button
          testID="stage-compose-close"
          accessibilityLabel={t("stageComposeClose")}
          hitSlop={6}
          onPress={() => props.onClose?.()}
          class="w-9 h-9 shrink-0 rounded-full items-center justify-center hover:bg-stage-hover-bg active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring"
        >
          <UiIcon name="close" size={15} tone="stageMuted" strokeWidth={2} />
        </Button>
      </If>
    </View>
  );
}
