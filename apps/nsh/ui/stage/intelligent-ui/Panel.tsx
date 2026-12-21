import { createMotion, ErrorBoundary, reduceMotion, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../../i18n";
import type { IntelligentUiPhase, IntelligentUiStagePort } from "./controller";
import { ProjectedNode } from "./Controls";

function statusMeta(phase: IntelligentUiPhase): {
  label: string;
  dotClass: string;
  badgeClass: string;
} {
  switch (phase) {
    case "ready":
      return {
        label: t("iuiStatusReady"),
        dotClass: "bg-face-sage-core",
        badgeClass: "border-stage-sage-border bg-stage-sage-bg",
      };
    case "repairing":
      return {
        label: t("iuiStatusRepairing"),
        dotClass: "bg-face-amber-core",
        badgeClass: "border-stage-amber-border bg-stage-amber-bg",
      };
    case "streaming":
    case "preparing":
    case "submitting":
      return {
        label: phase === "submitting" ? t("iuiSubmitting") : phase === "preparing" ? t("iuiStatusPreparing") : t("iuiStatusStreaming"),
        dotClass: "bg-face-amber-core",
        badgeClass: "border-stage-amber-border bg-stage-amber-bg",
      };
    case "failed":
      return {
        label: t("iuiStatusFailed"),
        dotClass: "bg-face-rose-core",
        badgeClass: "border-stage-rose-border bg-stage-rose-bg",
      };
    default:
      return {
        label: t("iuiStatusClosed"),
        dotClass: "bg-stage-muted",
        badgeClass: "border-stage-pill-border bg-stage-pill-bg",
      };
  }
}

/**
 * Host-owned OLED dark panel container for Intelligent UI.
 * Enforces fixed header (28pt), single vertical Scroll body, fixed submit footer (48pt,
 * omitted when no submit action is present), opaque touch capture, and ErrorBoundary isolation.
 */
export function IntelligentUiPanel(props: {
  readonly port: IntelligentUiStagePort;
  readonly largeText?: boolean;
  readonly availableWidth?: number;
  readonly showInlineSummary?: boolean;
  readonly onOpenResponse?: () => void;
}) {
  const panelMotion = createMotion(reduceMotion() ? {} : { enter: "fadeIn", duration: 180 });
  let renderErrorReported = false;

  const rootSlot = () => {
    const rootId = props.port.projection.rootId();
    return rootId ? props.port.projection.getSlot(rootId) : undefined;
  };

  const submitButton = () => props.port.submitButton();

  const bodyChildIds = () => {
    const root = rootSlot();
    if (!root) return [] as readonly string[];
    const ids = root.childIds();
    const submit = submitButton();
    if (submit && ids.length > 0 && ids[ids.length - 1] === submit.id) {
      return ids.slice(0, ids.length - 1);
    }
    return ids;
  };

  const badge = () => statusMeta(props.port.phase());

  return (
    <ErrorBoundary
      fallback={(error) => {
        if (!renderErrorReported) {
          renderErrorReported = true;
          void Promise.resolve().then(() => {
            props.port.reportRenderError(error);
          });
        }
        return <View style={{ pointerEvents: "none" }} />;
      }}
    >
      <View
        testID="iui-panel"
        class="flex-1 min-w-0 min-h-0 rounded-2xl border border-stage-pill-border bg-stage-panel p-3 gap-2 overflow-hidden"
        style={{ opacity: panelMotion.opacity, pointerEvents: "auto" }}
      >
        {/* Fixed title bar (28pt) + status badge */}
        <View
          testID="iui-panel-header"
          class="flex-row items-center justify-between gap-2 min-w-0"
          style={{ height: 28 }}
        >
          <Text
            testID="iui-panel-title"
            class="text-base font-semibold text-stage-fg flex-1 min-w-0"
            style={{ numberOfLines: 1 }}
          >
            {props.port.title() || t("iuiDefaultTitle")}
          </Text>
          <View
            testID="iui-panel-status"
            class={`flex-row items-center gap-1.5 px-2 py-0.5 rounded-full border shrink-0 ${badge().badgeClass}`}
          >
            <View class={`w-1.5 h-1.5 rounded-full ${badge().dotClass}`} />
            <Text class="text-xs font-medium text-stage-fg" style={{ numberOfLines: 1 }}>
              {badge().label}
            </Text>
          </View>
        </View>

        {/* Transparent error banner (preserves stage, code, reason without leaking credentials) */}
        <If when={Boolean(props.port.error())}>
          <View
            testID="iui-panel-error"
            class="w-full rounded-xl border border-stage-rose-border bg-stage-rose-bg px-3 py-2 gap-0.5"
          >
            <Text class="text-xs font-semibold text-face-rose-core" style={{ numberOfLines: 1 }}>
              {t("iuiErrorTitle")}
            </Text>
            <Text class="text-xs text-stage-fg" style={{ numberOfLines: 2 }}>
              {(() => {
                const err = props.port.error();
                if (!err) return "";
                return `${err.stage} · ${String(err.code)}: ${err.reason}`;
              })()}
            </Text>
          </View>
        </If>

        {/* Single vertical Scroll body */}
        <Scroll testID="iui-panel-scroll" class="flex-1 min-w-0 min-h-0" bounces={false}>
          <View class="w-full min-w-0 gap-2 pb-1">
            <If when={Boolean(props.showInlineSummary && props.port.summaryText())}>
              <Button
                testID="iui-panel-inline-summary"
                accessibilityLabel={props.port.summaryText()}
                onPress={() => props.onOpenResponse?.()}
                class="w-full min-h-12 rounded-xl border border-stage-pill-border bg-stage-pill-bg px-3 py-2 items-start justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring"
                style={{ minHeight: 48 }}
              >
                <Text
                  class="text-xs font-medium text-stage-fg"
                  style={{ numberOfLines: 2, flexShrink: 1 }}
                >
                  {props.port.summaryText()}
                </Text>
              </Button>
            </If>
            <Each of={bodyChildIds()} key={(id) => id}>
              {(childId) => (
                <ProjectedNode
                  id={childId()}
                  port={props.port}
                  largeText={props.largeText}
                  availableWidth={props.availableWidth}
                />
              )}
            </Each>
          </View>
        </Scroll>

        {/* Fixed submit footer (48pt) — omitted when Panel has no submit action */}
        <If when={Boolean(submitButton())}>
          <View
            testID="iui-panel-footer"
            class="w-full min-w-0 flex-row items-center justify-between gap-2 pt-2 border-t border-stage-pill-border"
            style={{ minHeight: 48 }}
          >
            <Text
              testID="iui-panel-summary"
              class="text-xs font-medium text-stage-muted flex-1 min-w-0"
              style={{ numberOfLines: 2 }}
            >
              {props.port.selectionSummary()}
            </Text>
            <Button
              testID="iui-submit-btn"
              accessibilityLabel={t("iuiSubmitToLooi")}
              disabled={
                !props.port.isFinal() ||
                props.port.submitting() ||
                Boolean(submitButton()?.disabled)
              }
              onPress={() => {
                const sub = submitButton();
                if (!sub) return;
                props.port.noteActivity();
                props.port.onButtonPress(sub.id);
              }}
              class="min-h-12 px-4 rounded-xl bg-eye-core items-center justify-center shrink-0 transition duration-150 motion-reduce:transition-none active:opacity-80 active:scale-[0.97] motion-reduce:active:scale-100 focus-visible:ring-2 focus-visible:ring-stage-ring disabled:opacity-40"
              style={{ minHeight: 48, minWidth: 112 }}
            >
              <Text class="text-sm font-semibold text-stage-bg" style={{ numberOfLines: 1 }}>
                {props.port.submitting() ? t("iuiSubmitting") : t("iuiSubmitToLooi")}
              </Text>
            </Button>
          </View>
        </If>
      </View>
    </ErrorBoundary>
  );
}
