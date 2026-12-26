import { computed, createMotion, ErrorBoundary, reduceMotion, View, type JSX } from "nsh";
import type {
  NativeActiveTaskSummary,
  TierModelBinding,
  VoiceState,
} from "../../generated/looi-runtime.js";
import type {
  PluginStagePresentation,
  ResumableStageView,
  StageDrawerDetent,
} from "../../runtime/plugins/shared-types";
import type { SelectableTierModelOption } from "../../store-models";
import type { ActiveToast } from "../../store-toast";
import { getPluginUiModule } from "../plugins/registry";
import type { PluginViewContext } from "../plugins/ui-contracts";
import type { FaceVisualState } from "../RobotFace";
import type { IntelligentUiStagePort } from "./intelligent-ui/controller";
import type { StageLayoutMetrics } from "./posture-geometry";

export type StageSlotName =
  | "StageCanvas"
  | "StageCompanion"
  | "StageCapsule"
  | "StageDrawer"
  | "FloatingBanner";

export { canMountFloatingBanner, type FloatingBannerStageLease } from "./floating-banner-guard";

export interface ActiveStageLeaseView {
  readonly pluginId: string;
  readonly revision?: number;
  readonly presentation: PluginStagePresentation;
}

export interface MorphableStageProps {
  readonly active: boolean;
  readonly ready: boolean;
  readonly busy: boolean;
  readonly cutoutInsets?: { readonly left: number; readonly right: number };
  readonly faceState: FaceVisualState;
  readonly statusText: string;
  readonly toastText: string;
  readonly toastItem?: ActiveToast | null;
  readonly onInspectToast?: () => void;
  readonly voiceState: VoiceState;
  readonly mediaPlayback?: import("../../runtime/plugins/contracts").MediaPlaybackPresence | null;
  readonly onMediaControl?: (action: import("../../runtime/plugins/contracts").MediaPlayerControlAction) => void;
  readonly voiceConfigured?: boolean;
  readonly voiceAudioLevel: number;
  readonly voiceProviderLabel: string;
  readonly wakeGuideDismissed: boolean;
  readonly responseText: string;
  readonly messageTone?: "reply" | "error";
  readonly onRetryResponse?: () => void;
  readonly composeOpen: boolean;
  readonly composeDraft: string;
  readonly composePlaceholder?: string;
  readonly llmConfigured?: boolean;
  readonly onOpenConfigureModel?: () => void;
  readonly onStopOrSteer?: (guidance?: string) => void;
  readonly onCloseCompose?: () => void;
  readonly settingsHasAttention?: boolean;
  readonly bootFailed?: boolean;
  readonly bootError?: string;
  readonly onRetryBootstrap?: () => void;
  readonly modelOverrideOptions?: readonly SelectableTierModelOption[];
  readonly turnModelOverride?: TierModelBinding | null;
  readonly onSelectTurnModelOverride?: (binding: TierModelBinding | null) => void;
  readonly activeStage: ActiveStageLeaseView | null;
  readonly intelligentUi?: IntelligentUiStagePort;
  readonly resumableStage?: ResumableStageView | null;
  readonly activeTasks?: readonly NativeActiveTaskSummary[];
  readonly onInspectActiveTask?: (taskId: string) => void;
  readonly getPluginViewContext: (pluginId: string) => PluginViewContext<any, any>;
  readonly onToggleVoice: () => void;
  readonly onToggleCompose: () => void;
  readonly onChangeDraft: (value: string) => void;
  readonly onSubmitDraft: () => void;
  readonly onOpenAgentTools?: () => void;
  readonly onOpenSettings: () => void;
  readonly onOpenResponse: () => void;
  readonly onExitStage: (pluginId?: string) => void;
  readonly onResumeStage?: (pluginId: string) => void;
  readonly registerBackInterceptor?: (fn: (() => boolean) | null) => void;
  readonly onReportStageCrash: (
    pluginId: string,
    slot: StageSlotName,
    error: unknown,
  ) => void;
}

export const STAGE_DETENT_RANK: Record<StageDrawerDetent, number> = {
  closed: 0,
  peek: 1,
  medium: 2,
  large: 3,
};

/** Isolates a plugin stage slot so runtime render errors report back and safely tear down the slot. */
export function PluginStageSlotBoundary(props: {
  pluginId: string;
  slot: StageSlotName;
  onCrash: (pluginId: string, slot: StageSlotName, error: unknown) => void;
  children: JSX.Element;
}) {
  let reported = false;
  return (
    <ErrorBoundary
      fallback={(error) => {
        if (!reported) {
          reported = true;
          const id = props.pluginId;
          const slot = props.slot;
          void Promise.resolve().then(() => {
            props.onCrash(id, slot, error);
          });
        }
        return <View style={{ pointerEvents: "none" }} />;
      }}
    >
      {props.children}
    </ErrorBoundary>
  );
}

/** Deterministic stage lease identity key used to reset user drawer detent overrides on lease transitions. */
export function serializeStageLeaseIdentity(stage: ActiveStageLeaseView | null): string {
  if (!stage) return "";
  if (stage.revision !== undefined) {
    return `${stage.pluginId}#rev:${stage.revision}`;
  }
  const p = stage.presentation;
  return `${stage.pluginId}#${p.active ? "1" : "0"}:${p.drawerDetent}:${
    p.capsulePlacement ?? "below_top"
  }:${p.allowUserSwipeCollapse === false ? "0" : "1"}:${
    p.hideDefaultDock ? "1" : "0"
  }:${JSON.stringify(p.facePosture)}`;
}

/** Layer 16 split-left plugin companion slot rendered below the morphed RobotFace. */
export function StageCompanionLayer(props: {
  activePluginIds: readonly string[];
  layout: StageLayoutMetrics;
  getPluginViewContext: (pluginId: string) => PluginViewContext<any, any>;
  renderBoundary: (
    pluginId: string,
    slot: StageSlotName,
    render: () => JSX.Element,
  ) => JSX.Element;
}) {
  return (
    <Each of={props.activePluginIds} key={(id) => id}>
      {(pluginIdAccessor) => {
        const pluginId = pluginIdAccessor();
        const viewCtx = props.getPluginViewContext(pluginId);
        const CompanionSlot = computed(() => getPluginUiModule(pluginId)?.StageCompanion);
        return (
          <If
            when={
              Boolean(CompanionSlot()) &&
              Boolean(props.layout.leftCompanion) &&
              !props.layout.canvasOccludedByDrawer
            }
          >
            {() => {
              const Comp = CompanionSlot()!;
              const companionMotion = createMotion(
                reduceMotion() ? {} : { enter: "fadeIn", duration: 180 },
              );
              return (
                <View
                  testID="stage-companion-region"
                  class="absolute items-center justify-start"
                  style={{
                    zIndex: 16,
                    top: props.layout.leftCompanion?.top ?? 0,
                    right: props.layout.leftCompanion?.right ?? 0,
                    bottom: props.layout.leftCompanion?.bottom ?? 0,
                    left: props.layout.leftCompanion?.left ?? 0,
                    opacity: companionMotion.opacity,
                    pointerEvents: "box-none",
                  }}
                >
                  {props.renderBoundary(pluginId, "StageCompanion", () => <Comp ctx={viewCtx} />)}
                </View>
              );
            }}
          </If>
        );
      }}
    </Each>
  );
}
