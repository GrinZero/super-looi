import { t } from "../../i18n";
import { Text, View } from "nsh";
import { Button, Input, Menu, MenuItem, MenuSeparator } from "nsh/base";
import type { TierModelBinding } from "../../generated/looi-runtime.js";
import type { SelectableTierModelOption } from "../../store-models";
import { UiIcon } from "../primitives/Icon";

/** Inline dark-stage compose dock with stage-scoped tokens (accessible in both light and dark system appearances). */
export function StageComposeBar(props: {
  readonly active: boolean;
  readonly ready: boolean;
  readonly busy: boolean;
  readonly draft: string;
  readonly modelOverrideOptions?: readonly SelectableTierModelOption[];
  readonly turnModelOverride?: TierModelBinding | null;
  readonly onSelectTurnModelOverride?: (binding: TierModelBinding | null) => void;
  readonly onChangeDraft: (value: string) => void;
  readonly onSubmitDraft: () => void;
}) {
  const isOptionSelected = (opt: SelectableTierModelOption) => {
    const current = props.turnModelOverride;
    if (!current) return false;
    return (
      current.providerId === opt.providerId &&
      current.modelId === opt.modelId &&
      current.authType === opt.authType
    );
  };

  return (
    <View
      class="w-full rounded-2xl border border-stage-pill-border bg-ask-bar-bg px-3 py-1.5 flex-row items-center gap-2"
      style={{ pointerEvents: "auto", maxWidth: 760 }}
    >
      <Input
        testID="message-input"
        accessibilityLabel={t("sendAMessageToLooi")}
        value={props.draft}
        onChange={(e) => props.onChangeDraft(e.value)}
        onSubmit={props.onSubmitDraft}
        autoFocus={props.active}
        autoCorrect={false}
        autoCapitalize="none"
        maxLength={8192}
        placeholder={t("askLooiEgListFilesOrWrite")}
        class="flex-1 min-h-11 rounded-xl border border-transparent bg-transparent px-2.5 text-stage-fg text-sm placeholder:text-stage-pill-muted focus:border-stage-pill-border"
      />
      <If when={Boolean(props.onSelectTurnModelOverride && props.modelOverrideOptions?.length)}>
        <Menu
          offset={6}
          backdropClass="bg-backdrop"
          popupClass="min-w-52 rounded-xl border border-stage-popover-border bg-stage-popover p-1 shadow-lg"
          trigger={
            <View
              testID="stage-turn-model-menu"
              accessibilityLabel={t("turnModelMenuLabel")}
              class="min-h-11 max-w-40 rounded-full border border-stage-pill-border bg-stage-pill-bg px-3 flex-row items-center justify-center gap-1.5 shrink-0 hover:bg-stage-hover-bg transition-colors duration-150 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring"
            >
              <Text class="text-stage-fg text-xs font-medium shrink" style={{ numberOfLines: 1 }}>
                {props.turnModelOverride
                  ? props.turnModelOverride.modelId
                  : t("routingSourceAuto")}
              </Text>
              <UiIcon name="chevronDown" size={13} tone="stageMuted" strokeWidth={1.8} />
            </View>
          }
        >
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
                <Text class="text-stage-fg text-xs font-mono flex-1 min-w-0" style={{ numberOfLines: 1 }}>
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
        disabled={!props.draft.trim() || !props.ready || props.busy}
        onPress={props.onSubmitDraft}
        class="min-h-11 rounded-full bg-eye-core px-4 items-center justify-center transition-opacity duration-150 motion-reduce:transition-none active:opacity-75 disabled:opacity-35 focus-visible:ring-2 focus-visible:ring-stage-ring focus-visible:ring-offset-2 focus-visible:ring-offset-stage-bg"
      >
        <Text class="text-stage-bg text-xs font-bold">{t("send")}</Text>
      </Button>
    </View>
  );
}
