import { t } from "../../i18n";
import { computed, Text, View, type JSX } from "nsh";
import { Button } from "nsh/base";
import type {
  NativeActiveTaskSummary,
  VoiceState,
} from "../../generated/looi-runtime.js";
import type { ResumableStageView } from "../../runtime/plugins/shared-types";
import { LiveTaskPill } from "../LiveTaskPill";
import { UiIcon } from "../primitives/Icon";
import { getPluginUiModule } from "../plugins/registry";
import type { PluginViewContext } from "../plugins/ui-contracts";
import { LiveVoiceButton } from "./StageChrome";
import type { ActiveStageLeaseView, StageSlotName } from "./MorphableStage";

export function StageHeaderBar(props: {
  readonly active: boolean;
  readonly ready: boolean;
  readonly statusText: string;
  readonly voiceState: VoiceState;
  readonly voiceConfigured?: boolean;
  readonly voiceAudioLevel: number;
  readonly voiceProviderLabel: string;
  readonly composeOpen: boolean;
  readonly settingsHasAttention?: boolean;
  readonly activeStage: ActiveStageLeaseView | null;
  readonly intelligentUiVisible?: boolean;
  readonly activePluginIds: readonly string[];
  readonly capsulePlacement: "below_top" | "top_bar";
  readonly hasStageCapsule: boolean;
  readonly topBarCapsuleMaxWidth?: number;
  readonly resumableStage?: ResumableStageView | null;
  readonly activeTasks?: readonly NativeActiveTaskSummary[];
  readonly getPluginViewContext: (pluginId: string) => PluginViewContext<any, any>;
  readonly renderBoundary: (
    pluginId: string,
    slot: StageSlotName,
    render: () => JSX.Element,
  ) => JSX.Element;
  readonly onInspectActiveTask?: (taskId: string) => void;
  readonly onToggleVoice: () => void;
  readonly onToggleCompose: () => void;
  readonly onOpenAgentTools?: () => void;
  readonly onOpenSettings: () => void;
  readonly onExitStage: (pluginId?: string) => void;
  readonly onCloseIntelligentUi?: () => void;
  readonly onResumeStage?: (pluginId: string) => void;
}) {
  const voiceActive = () =>
    ["connecting", "listening", "speaking"].includes(props.voiceState.phase);
  const showTopBarCapsule = () =>
    Boolean(
      props.activeStage?.presentation.active &&
        props.capsulePlacement === "top_bar" &&
        props.hasStageCapsule,
    );
  const hasActiveTasks = () =>
    Boolean(!props.activeStage && !props.intelligentUiVisible && props.activeTasks?.length);
  const hasResumable = () =>
    Boolean(!props.activeStage && !props.intelligentUiVisible && props.resumableStage);

  const stageCircleBtnClass =
    "w-11 h-11 shrink-0 rounded-full border border-stage-pill-border bg-stage-pill-bg items-center justify-center relative hover:bg-stage-hover-bg transition duration-150 motion-reduce:transition-none active:scale-[0.95] motion-reduce:active:scale-100 active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring focus-visible:ring-offset-2 focus-visible:ring-offset-stage-bg";

  return (
    <View
      class="flex-row items-center justify-between gap-3"
      style={{ pointerEvents: "box-none" }}
    >
      <If
        when={showTopBarCapsule()}
        else={
          <If
            when={hasActiveTasks() || hasResumable()}
            else={
              <View
                class="flex-1 min-w-0 flex-row items-center gap-2 px-2 py-1"
                style={{
                  opacity: 0.85,
                  minHeight: 38,
                  flexShrink: 1,
                  pointerEvents: "none",
                }}
              >
                <View
                  class={
                    voiceActive()
                      ? "w-1.5 h-1.5 rounded-full bg-verified"
                      : "w-1.5 h-1.5 rounded-full bg-eye-core"
                  }
                />
                <Text
                  class="text-stage-muted text-xs font-medium"
                  style={{ letterSpacing: 1, flexShrink: 1, numberOfLines: 1 }}
                >
                  {props.statusText}
                </Text>
              </View>
            }
          >
            <View
              class="flex-1 min-w-0 flex-row items-center gap-2"
              style={{ pointerEvents: "box-none" }}
            >
              <If when={hasActiveTasks()}>
                <LiveTaskPill
                  active={props.active}
                  tasks={props.activeTasks ?? []}
                  onInspect={(taskId) => props.onInspectActiveTask?.(taskId)}
                />
              </If>
              <If when={hasResumable()}>
                <Button
                  testID="stage-resumable-pill"
                  accessibilityLabel={
                    props.resumableStage?.subtitle
                      ? `${props.resumableStage.title} ${props.resumableStage.subtitle}`
                      : (props.resumableStage?.title ?? "")
                  }
                  onPress={() => {
                    const target = props.resumableStage;
                    if (target) props.onResumeStage?.(target.pluginId);
                  }}
                  class="min-h-11 max-w-full shrink px-3.5 rounded-full border border-stage-pill-border bg-elevated-glass flex-row items-center gap-2 hover:bg-stage-hover-bg transition-colors duration-150 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring"
                  style={{ pointerEvents: "auto" }}
                >
                  <View class="w-2 h-2 rounded-full bg-verified shrink-0" />
                  <Text
                    class="text-stage-pill-fg text-xs font-semibold shrink"
                    style={{ numberOfLines: 1 }}
                  >
                    {props.resumableStage?.subtitle
                      ? `${props.resumableStage.title} · ${props.resumableStage.subtitle}`
                      : (props.resumableStage?.title ?? "")}
                  </Text>
                  <Text class="text-eye-core text-xs font-bold shrink-0">
                    {props.resumableStage?.badgeText ?? t("pluginStageResumeCta")}
                  </Text>
                </Button>
              </If>
            </View>
          </If>
        }
      >
        <View
          testID="stage-topbar-capsule-region"
          class="flex-1 min-w-0 flex-row items-center"
          style={{
            maxWidth: props.topBarCapsuleMaxWidth ?? undefined,
            minHeight: 40,
            pointerEvents: "box-none",
          }}
        >
          <Each of={[...props.activePluginIds]} key={(id) => id}>
            {(pluginIdAccessor) => {
              const pluginId = pluginIdAccessor();
              const viewCtx = props.getPluginViewContext(pluginId);
              const CapsuleSlot = computed(
                () => getPluginUiModule(pluginId)?.StageCapsule,
              );
              return (
                <If when={Boolean(CapsuleSlot())}>
                  {() => {
                    const Comp = CapsuleSlot()!;
                    return props.renderBoundary(
                      pluginId,
                      "StageCapsule",
                      () => (
                        <View class="max-w-full" style={{ pointerEvents: "auto" }}>
                          <Comp ctx={viewCtx} />
                        </View>
                      ),
                    );
                  }}
                </If>
              );
            }}
          </Each>
        </View>
      </If>

      <View class="flex-row items-center gap-2" style={{ pointerEvents: "auto" }}>
        <If when={Boolean(props.onOpenAgentTools)}>
          <Button
            testID="open-agent-tools"
            disabled={!props.ready}
            accessibilityLabel={t("devWorkspace")}
            onPress={() => props.onOpenAgentTools?.()}
            class={`${stageCircleBtnClass} disabled:opacity-40`}
          >
            <UiIcon name="terminal" size={18} tone="stageMuted" strokeWidth={1.85} />
          </Button>
        </If>
        <If when={Boolean(props.intelligentUiVisible && !props.activeStage?.presentation.active)}>
          <Button
            testID="exit-intelligent-ui"
            accessibilityLabel={t("iuiClosePanel")}
            accessibilityHint={t("iuiClosePanelHint")}
            onPress={() => props.onCloseIntelligentUi?.()}
            class="min-h-12 min-w-12 px-3.5 rounded-full border border-stage-pill-border bg-elevated-glass flex-row items-center gap-1.5 hover:bg-stage-hover-bg transition-colors duration-150 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring focus-visible:ring-offset-2 focus-visible:ring-offset-stage-bg"
            style={{ minHeight: 48, minWidth: 48 }}
          >
            <UiIcon name="close" size={16} tone="stageFg" strokeWidth={2} />
            <Text class="text-stage-pill-fg text-xs font-semibold">
              {t("iuiClosePanel")}
            </Text>
          </Button>
        </If>
        <If when={Boolean(props.activeStage && props.activeStage.presentation.active)}>
          <Button
            testID="exit-plugin-stage"
            accessibilityLabel={t("pluginExitStageLabel")}
            onPress={() => props.onExitStage(props.activeStage?.pluginId)}
            class="h-11 px-3.5 rounded-full border border-stage-pill-border bg-elevated-glass flex-row items-center gap-1.5 hover:bg-stage-hover-bg transition-colors duration-150 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring focus-visible:ring-offset-2 focus-visible:ring-offset-stage-bg"
          >
            <UiIcon name="close" size={16} tone="stageFg" strokeWidth={2} />
            <Text class="text-stage-pill-fg text-xs font-semibold">
              {t("pluginExitStage")}
            </Text>
          </Button>
        </If>

        <LiveVoiceButton
          phase={props.voiceState.phase}
          muted={props.voiceState.muted}
          configured={props.voiceConfigured}
          audioLevel={props.voiceAudioLevel}
          accessibilityLabel={
            props.voiceState.phase === "speaking"
              ? t("interruptPlayback")
              : voiceActive()
                ? t("endLiveVoice")
                : t("startProviderVoice", {
                    provider: props.voiceProviderLabel,
                  })
          }
          disabled={!props.ready}
          onPress={props.onToggleVoice}
        />

        <Button
          testID="compose"
          accessibilityLabel={t("sendAMessageToLooi")}
          selected={props.composeOpen}
          onPress={props.onToggleCompose}
          class={
            props.composeOpen
              ? "w-11 h-11 shrink-0 rounded-full border border-eye-core bg-stage-hover-bg items-center justify-center transition duration-150 motion-reduce:transition-none active:scale-[0.95] motion-reduce:active:scale-100 active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring focus-visible:ring-offset-2 focus-visible:ring-offset-stage-bg"
              : stageCircleBtnClass
          }
        >
          <UiIcon
            name="chat"
            size={18}
            tone={props.composeOpen ? "stageFg" : "stageMuted"}
            strokeWidth={1.85}
          />
        </Button>

        <Button
          testID="connection-settings"
          accessibilityLabel={t("openConnectionsAndSettings")}
          onPress={props.onOpenSettings}
          class={stageCircleBtnClass}
        >
          <UiIcon name="settings" size={18} tone="stageMuted" strokeWidth={1.85} />
          <If when={Boolean(props.settingsHasAttention)}>
            <View
              testID="stage-settings-attention-dot"
              class="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-warning"
            />
          </If>
        </Button>
      </View>
    </View>
  );
}
