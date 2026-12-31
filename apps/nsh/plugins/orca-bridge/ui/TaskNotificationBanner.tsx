import {
  computed,
  createMotion,
  effect,
  reduceMotion,
  safeAreaInsets,
  Scroll,
  signal,
  Text,
  View,
  windowSize,
} from "nsh";
import { Button, Dialog } from "nsh/base";
import type { MacTaskNotification, MacTaskStatus } from "@super-looi/orca-bridge-protocol";
import { t } from "../../../i18n";
import { ActionButton, UiIcon } from "../../../ui/Controls";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import {
  countTaskStatuses,
  primaryTaskStatus,
  type OrcaBridgePluginCommand,
  type OrcaBridgePluginState,
  type TaskBanner,
  type TaskBannerDecision,
} from "../contracts";
import { OrcaNotifGlyph, type OrcaNotifGlyphTone } from "./TaskNotificationIcons";

const TABULAR_NUMS = { fontVariant: ["tabular-nums"] as ["tabular-nums"], numberOfLines: 1 };

function statusLabel(status: MacTaskStatus): string {
  switch (status) {
    case "completed":
      return t("orcaTaskCompleted");
    case "failed":
      return t("orcaTaskFailed");
    case "needs_input":
      return t("orcaTaskNeedsInput");
  }
}

function statusFallbackSummary(status: MacTaskStatus): string {
  switch (status) {
    case "completed":
      return t("orcaTaskDoneSummary");
    case "failed":
      return t("orcaTaskFailedSummary");
    case "needs_input":
      return t("orcaTaskInputSummary");
  }
}

function stageAccentFor(status: MacTaskStatus): {
  readonly borderClass: string;
  readonly badgeBgClass: string;
  readonly glyphTone: OrcaNotifGlyphTone;
  readonly barClass: string;
} {
  switch (status) {
    case "failed":
      return {
        borderClass: "border-stage-rose-border",
        badgeBgClass: "bg-stage-rose-bg",
        glyphTone: "stageRose",
        barClass: "bg-destructive",
      };
    case "needs_input":
      return {
        borderClass: "border-stage-amber-border",
        badgeBgClass: "bg-stage-amber-bg",
        glyphTone: "stageAmber",
        barClass: "bg-warning",
      };
    case "completed":
      return {
        borderClass: "border-stage-sage-border",
        badgeBgClass: "bg-stage-sage-bg",
        glyphTone: "stageSage",
        barClass: "bg-verified",
      };
  }
}

function dialogToneFor(status: MacTaskStatus): {
  readonly badgeClass: string;
  readonly textClass: string;
  readonly glyphTone: OrcaNotifGlyphTone;
} {
  switch (status) {
    case "failed":
      return {
        badgeClass: "bg-destructive-bg border-destructive-border",
        textClass: "text-destructive",
        glyphTone: "destructive",
      };
    case "needs_input":
      return {
        badgeClass: "bg-warning-bg border-warning-border",
        textClass: "text-warning",
        glyphTone: "warning",
      };
    case "completed":
      return {
        badgeClass: "bg-verified-bg border-verified-border",
        textClass: "text-verified",
        glyphTone: "verified",
      };
  }
}

function decisionActionLabel(decision: TaskBannerDecision): string {
  switch (decision.action) {
    case "speak_now":
      return t("orcaTaskDecisionSpeak");
    case "visual_only":
      return t("orcaTaskDecisionVisual");
    case "silent_log":
      return t("orcaTaskDecisionSilent");
  }
}

function decisionSourceLabel(decision: TaskBannerDecision): string {
  switch (decision.source) {
    case "decision_api":
      return t("orcaTaskDecisionSourceApi");
    case "proactive_fallback":
      return t("orcaTaskDecisionSourceFallback");
    case "quiet_hours":
      return t("orcaTaskDecisionSourceQuiet");
    case "manual_speak":
      return t("orcaTaskDecisionSourceManual");
    case "user_silent":
      return t("orcaTaskDecisionSourceUserSilent");
  }
}

function formatClockTime(timestamp: number): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "";
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function primaryHeadline(tasks: readonly MacTaskNotification[]): string {
  if (tasks.length === 1) return tasks[0]!.title;
  return t("orcaTaskBatch", { count: tasks.length });
}

function compactSubline(tasks: readonly MacTaskNotification[]): string {
  if (tasks.length === 1) {
    const task = tasks[0]!;
    const label = statusLabel(task.status);
    return task.summary ? `${label} · ${task.summary}` : `${label} · ${statusFallbackSummary(task.status)}`;
  }
  const counts = countTaskStatuses(tasks);
  const parts: string[] = [];
  if (counts.needs_input) parts.push(`${t("orcaTaskNeedsInput")} ${counts.needs_input}`);
  if (counts.failed) parts.push(`${t("orcaTaskFailed")} ${counts.failed}`);
  if (counts.completed) parts.push(`${t("orcaTaskCompleted")} ${counts.completed}`);
  return parts.join(" · ");
}

function speechChipInfo(banner: TaskBanner): {
  readonly label: string;
  readonly tone: "live" | "amber" | "rose" | "subtle";
  readonly showSpark: boolean;
  readonly loading?: boolean;
} | null {
  switch (banner.speechPhase) {
    case "evaluating":
      return {
        label: t("orcaTaskBannerEvaluating"),
        tone: "amber",
        showSpark: false,
        loading: true,
      };
    case "speaking":
      return {
        label: t("orcaTaskBannerSpeaking"),
        tone: "live",
        showSpark: false,
      };
    case "spoken":
      return {
        label: t("orcaTaskBannerSpoken"),
        tone: "live",
        showSpark: banner.decision?.source === "decision_api",
      };
    case "failed":
      return {
        label: t("orcaTaskBannerSpeakFailed"),
        tone: "rose",
        showSpark: false,
      };
    case "skipped":
      if (banner.decision?.source === "quiet_hours") {
        return { label: t("orcaTaskBannerQuiet"), tone: "subtle", showSpark: false };
      }
      if (banner.decision?.source === "decision_api") {
        return { label: t("orcaTaskBannerSilentDecision"), tone: "subtle", showSpark: true };
      }
      return null;
    case "idle":
    default:
      return null;
  }
}

function OrcaTaskDetailDialog(props: {
  readonly open: boolean;
  readonly banner: TaskBanner | null;
  readonly isLive: boolean;
  readonly onClose: () => void;
  readonly onToggleSpeak: () => void;
  readonly onDismissBanner: () => void;
}) {
  const insets = safeAreaInsets();
  const dialogWidth = () =>
    Math.min(580, Math.max(320, windowSize().width - insets().left - insets().right - 32));
  const dialogMaxHeight = () =>
    Math.max(240, windowSize().height - insets().top - insets().bottom - 28);

  const tasks = () => props.banner?.tasks ?? [];
  const mainStatus = () => (tasks().length ? primaryTaskStatus(tasks()) : "completed");
  const headerTone = () => dialogToneFor(mainStatus());
  const isSpeaking = () => props.isLive && props.banner?.speechPhase === "speaking";
  const isEvaluating = () => props.isLive && props.banner?.speechPhase === "evaluating";
  const decision = () => props.banner?.decision;
  const confidencePct = () => {
    const c = decision()?.confidence;
    return typeof c === "number" && Number.isFinite(c) ? Math.round(c * 100) : null;
  };

  return (
    <Dialog
      testID="orca-task-detail-dialog"
      accessibilityLabel={t("orcaTaskDetailTitle")}
      open={props.open}
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
      animation={reduceMotion() ? "none" : "fade"}
      presentation="fullScreen"
      closeOnEscape={true}
      closeOnBackdropPress={true}
      backdropClass="bg-backdrop"
      class="m-auto rounded-2xl border border-border bg-popover overflow-hidden shadow-lg"
      style={{ width: dialogWidth(), maxHeight: dialogMaxHeight() }}
    >
      <View class="min-h-0" style={{ maxHeight: dialogMaxHeight() }}>
        {/* Header */}
        <View class="flex-row items-center justify-between gap-3 border-b border-border bg-card px-4 py-2.5">
          <View class="flex-1 min-w-0 flex-row items-center gap-2.5">
            <View
              class={`w-8 h-8 rounded-xl border items-center justify-center shrink-0 ${headerTone().badgeClass}`}
            >
              <OrcaNotifGlyph name={mainStatus()} tone={headerTone().glyphTone} size={17} />
            </View>
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-foreground text-sm font-bold" role="header" style={{ numberOfLines: 1 }}>
                {t("orcaTaskDetailTitle")}
              </Text>
              <Text class="text-muted-foreground text-xs" style={TABULAR_NUMS}>
                {t("orcaTaskDetailCount", { count: tasks().length })}
              </Text>
            </View>
          </View>
          <Button
            testID="orca-task-detail-close"
            accessibilityLabel={t("orcaTaskCloseAction")}
            onPress={props.onClose}
            class="w-11 h-11 rounded-full bg-muted items-center justify-center hover:bg-accent active:opacity-75 transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <UiIcon name="close" size={16} tone="foreground" />
          </Button>
        </View>

        {/* Scrollable body */}
        <Scroll class="min-h-0" style={{ flexShrink: 1 }} contentClass="p-3 gap-2.5">
          {/* Task list */}
          <View class="gap-2">
            <Each of={tasks()} key={(item) => `${item.taskId}:${item.timestamp}`}>
              {(task) => {
                const tone = () => dialogToneFor(task().status);
                return (
                  <View class="rounded-xl border border-border bg-background px-3 py-2 flex-row items-start gap-2.5">
                    <View
                      class={`w-7 h-7 rounded-lg border items-center justify-center shrink-0 ${tone().badgeClass}`}
                    >
                      <OrcaNotifGlyph name={task().status} tone={tone().glyphTone} size={15} />
                    </View>
                    <View class="flex-1 min-w-0 gap-0.5">
                      <View class="flex-row items-center justify-between gap-2">
                        <Text
                          class="flex-1 min-w-0 text-foreground text-xs font-semibold"
                          style={{ numberOfLines: 1 }}
                        >
                          {task().title}
                        </Text>
                        <Text class="text-subtle-text text-xs shrink-0" style={TABULAR_NUMS}>
                          {formatClockTime(task().timestamp)}
                        </Text>
                      </View>
                      <View class="flex-row items-center gap-1.5 min-w-0">
                        <Text class={`text-xs font-medium shrink-0 ${tone().textClass}`}>
                          {statusLabel(task().status)}
                        </Text>
                        <Text class="text-muted-foreground text-xs shrink min-w-0" style={{ numberOfLines: 1 }}>
                          {task().summary || statusFallbackSummary(task().status)}
                        </Text>
                      </View>
                    </View>
                  </View>
                );
              }}
            </Each>
          </View>

          {/* Decision API insight panel */}
          <If when={Boolean(decision())}>
            <View
              testID="orca-task-decision-card"
              class="rounded-xl border border-border bg-muted px-3 py-2.5 gap-1.5"
            >
              <View class="flex-row items-center justify-between gap-2">
                <View class="flex-row items-center gap-1.5 min-w-0 shrink">
                  <OrcaNotifGlyph name="spark" tone="foreground" size={14} />
                  <Text class="text-foreground text-xs font-semibold" style={{ numberOfLines: 1 }}>
                    {`${decisionSourceLabel(decision()!)} · ${decisionActionLabel(decision()!)}`}
                  </Text>
                </View>
                <View class="flex-row items-center gap-1.5 shrink-0">
                  <If when={confidencePct() !== null}>
                    <View class="rounded-full bg-card border border-border px-2 py-0.5">
                      <Text class="text-foreground text-xs font-semibold" style={TABULAR_NUMS}>
                        {`${t("orcaTaskDecisionConfidence")} ${confidencePct()}%`}
                      </Text>
                    </View>
                  </If>
                  <If when={Boolean(decision()?.followUpExpected)}>
                    <View class="rounded-full bg-verified-bg border border-verified-border px-2 py-0.5">
                      <Text class="text-verified text-xs font-medium" style={{ numberOfLines: 1 }}>
                        {t("orcaTaskDecisionFollowUp")}
                      </Text>
                    </View>
                  </If>
                </View>
              </View>

              <View class="flex-row items-center justify-between gap-2">
                <Text class="flex-1 min-w-0 text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
                  {decision()!.reason}
                </Text>
                <If when={Boolean(decision()?.model)}>
                  <Text class="text-subtle-text text-xs font-mono shrink-0" style={{ numberOfLines: 1 }}>
                    {decision()!.latencyMs !== undefined
                      ? `${decision()!.model} · ${decision()!.latencyMs}ms`
                      : decision()!.model!}
                  </Text>
                </If>
              </View>

              <If when={Boolean(props.banner?.spokenText)}>
                <View class="rounded-lg border border-border bg-card px-2.5 py-1.5 gap-0.5">
                  <Text class="text-subtle-text text-xs font-medium">
                    {t("orcaTaskSpokenScriptLabel")}
                  </Text>
                  <Text class="text-foreground text-xs" style={{ numberOfLines: 2 }}>
                    {props.banner!.spokenText!}
                  </Text>
                </View>
              </If>

              <If when={Boolean(decision()?.error || props.banner?.speechError)}>
                <View class="rounded-lg border border-destructive-border bg-destructive-bg px-2.5 py-1.5">
                  <Text class="text-destructive text-xs font-mono">
                    {props.banner?.speechError ??
                      `[stage=${decision()!.error!.stage}${decision()!.error!.code === undefined ? "" : ` code=${decision()!.error!.code}`}] ${decision()!.error!.reason}`}
                  </Text>
                </View>
              </If>
            </View>
          </If>
        </Scroll>

        {/* Footer action bar: at most one primary action; hide live-only actions if banner expired */}
        <View class="flex-row items-center justify-end gap-2 border-t border-border bg-card px-4 py-2">
          <If
            when={props.isLive}
            else={
              <ActionButton
                testID="orca-task-detail-expired-close"
                compact
                kind="primary"
                label={t("orcaTaskCloseAction")}
                onPress={props.onClose}
              />
            }
          >
            <ActionButton
              testID="orca-task-detail-dismiss"
              compact
              label={t("orcaTaskDismissAction")}
              onPress={() => {
                props.onDismissBanner();
                props.onClose();
              }}
            />
            <ActionButton
              testID="orca-task-detail-speak"
              compact
              kind="primary"
              disabled={isEvaluating()}
              label={isSpeaking() ? t("orcaTaskStopSpeakAction") : t("orcaTaskSpeakAction")}
              onPress={props.onToggleSpeak}
            />
          </If>
        </View>
      </View>
    </Dialog>
  );
}

/**
 * Refined, compact landscape floating notification strip for Orca desktop tasks.
 * Mounted in the stage `FloatingBanner` slot with `floatingBannerPreservesFace: true`
 * so LOOI's face expression remains completely untouched at natural scale and center.
 */
export function TaskNotificationBanner(props: {
  readonly ctx: PluginViewContext<OrcaBridgePluginState, OrcaBridgePluginCommand>;
}) {
  const banner = computed(() => props.ctx.state()?.taskBanner ?? null);
  const bannerId = computed(() => banner()?.id ?? "");
  const detailSnapshot = signal<TaskBanner | null>(null);
  const detailOpen = computed(() => detailSnapshot() !== null);

  // Live view inside detail dialog tracks speechPhase updates while keeping snapshot if banner auto-dismisses
  const activeDetailBanner = computed(() => {
    const snap = detailSnapshot();
    if (!snap) return null;
    const live = banner();
    return live && live.id === snap.id ? live : snap;
  });

  const motion = createMotion();
  let lastAnimatedId = "";

  effect(() => {
    const id = bannerId();
    if (!id) {
      lastAnimatedId = "";
      return;
    }
    if (id === lastAnimatedId) return;
    lastAnimatedId = id;
    if (reduceMotion()) {
      motion.opacity.set(1);
      motion.translateY.set(0);
      return;
    }
    motion.opacity.set(0);
    motion.translateY.set(-8);
    void motion.opacity.timing(1, { duration: 180, easing: "easeOut" });
    void motion.translateY.timing(0, { duration: 220, easing: "easeOut" });
  });

  const insets = safeAreaInsets();
  const isDetailLive = computed(() => {
    const snap = detailSnapshot();
    const live = banner();
    return Boolean(snap && live && live.id === snap.id);
  });

  const maxWidth = () => {
    const sa = insets();
    const safeSpan = windowSize().width - sa.left - sa.right;
    return Math.min(440, Math.max(260, safeSpan - 310));
  };

  const handleToggleSpeak = () => {
    const active = banner();
    if (!active) return;
    if (active.speechPhase === "speaking") {
      void props.ctx.sendCommand({ type: "stop_task_speech" });
    } else {
      void props.ctx.sendCommand({ type: "speak_task_banner" });
    }
  };

  const handleDismiss = () => {
    void props.ctx.sendCommand({ type: "dismiss_task_banner" });
  };

  return (
    <>
      <If when={Boolean(banner())}>
        {() => {
          const active = () => banner()!;
          const status = () => primaryTaskStatus(active().tasks);
          const accent = () => stageAccentFor(status());
          const chip = () => speechChipInfo(active());
          const isSpeaking = () => active().speechPhase === "speaking";
          const isEvaluating = () => active().speechPhase === "evaluating";

          const chipSurfaceClass = () => {
            const c = chip();
            if (!c) return "";
            switch (c.tone) {
              case "live":
                return "bg-stage-sage-bg border-stage-sage-border";
              case "amber":
                return "bg-stage-amber-bg border-stage-amber-border";
              case "rose":
                return "bg-stage-rose-bg border-stage-rose-border";
              default:
                return "bg-stage-pill-bg border-stage-pill-border";
            }
          };

          return (
            <View
              testID="orca-task-banner-shell"
              role="status"
              class={`w-full rounded-2xl border bg-elevated-glass overflow-hidden ${accent().borderClass}`}
              style={{
                opacity: motion.opacity,
                transform: [{ translateY: motion.translateY }],
                maxWidth: maxWidth(),
                pointerEvents: "auto",
              }}
            >
              <View class="min-h-12 flex-row items-center gap-1.5 pl-2 pr-1.5 py-1">
                {/* Main inspect trigger (never nests sibling buttons) */}
                <Button
                  testID="orca-task-banner"
                  accessibilityLabel={`Orca · ${primaryHeadline(active().tasks)} · ${compactSubline(active().tasks)} · ${t("orcaTaskInspectHint")}`}
                  onPress={() => detailSnapshot.set(active())}
                  class="flex-1 min-w-0 min-h-11 flex-row items-center gap-2.5 rounded-xl px-1.5 py-1 hover:bg-stage-hover-bg active:opacity-80 transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-stage-ring"
                >
                  <View
                    class={`w-8 h-8 rounded-xl items-center justify-center shrink-0 ${accent().badgeBgClass}`}
                  >
                    <OrcaNotifGlyph name={status()} tone={accent().glyphTone} size={17} />
                  </View>

                  <View class="flex-1 min-w-0 gap-0.5">
                    <View class="flex-row items-center gap-1.5 min-w-0">
                      <Text
                        testID="orca-task-banner-title"
                        class="shrink min-w-0 text-stage-fg text-xs font-semibold"
                        style={{ numberOfLines: 1 }}
                      >
                        {primaryHeadline(active().tasks)}
                      </Text>
                      <If when={Boolean(chip())}>
                        <View
                          testID="orca-task-banner-chip"
                          class={`flex-row items-center gap-1 rounded-full border px-1.5 py-0.5 shrink-0 ${chipSurfaceClass()}`}
                        >
                          <If when={Boolean(chip()?.loading || chip()?.showSpark)}>
                            <OrcaNotifGlyph
                              name="spark"
                              tone={
                                chip()?.tone === "live"
                                  ? "stageSage"
                                  : chip()?.tone === "amber"
                                    ? "stageAmber"
                                    : "stageMuted"
                              }
                              size={10}
                            />
                          </If>
                          <If when={isSpeaking()}>
                            <OrcaNotifGlyph name="speakerActive" tone="stageSage" size={11} />
                          </If>
                          <Text class="text-stage-pill-fg text-xs font-medium" style={{ numberOfLines: 1 }}>
                            {chip()!.label}
                          </Text>
                        </View>
                      </If>
                    </View>
                    <Text
                      testID="orca-task-banner-subline"
                      class="text-stage-muted text-xs"
                      style={{ numberOfLines: 1 }}
                    >
                      {compactSubline(active().tasks)}
                    </Text>
                  </View>
                </Button>

                {/* Quick voice readout / stop button */}
                <Button
                  testID="orca-task-speak-btn"
                  accessibilityLabel={isSpeaking() ? t("orcaTaskStopSpeakAction") : t("orcaTaskSpeakAction")}
                  disabled={isEvaluating()}
                  onPress={handleToggleSpeak}
                  class={
                    isSpeaking()
                      ? "w-11 h-11 rounded-xl border border-stage-sage-border bg-stage-sage-bg items-center justify-center active:opacity-75 transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-stage-ring"
                      : "w-11 h-11 rounded-xl border border-stage-pill-border bg-stage-pill-bg items-center justify-center hover:bg-stage-hover-bg active:opacity-75 disabled:opacity-40 transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-stage-ring"
                  }
                >
                  <OrcaNotifGlyph
                    name={isSpeaking() ? "stop" : "speaker"}
                    tone={isSpeaking() ? "stageSage" : "stageFg"}
                    size={16}
                  />
                </Button>

                {/* Instant dismiss button */}
                <Button
                  testID="orca-task-dismiss-btn"
                  accessibilityLabel={t("orcaTaskDismissAction")}
                  onPress={handleDismiss}
                  class="w-11 h-11 rounded-xl border border-stage-pill-border bg-stage-pill-bg items-center justify-center hover:bg-stage-hover-bg active:opacity-75 transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-stage-ring"
                >
                  <UiIcon name="close" size={14} tone="stageMuted" />
                </Button>
              </View>

              {/* Subtle 2px signature semantic voice/status accent line along bottom edge */}
              <If when={isSpeaking() || isEvaluating()}>
                <View class={`h-0.5 w-full ${accent().barClass}`} style={{ opacity: 0.72 }} />
              </If>
            </View>
          );
        }}
      </If>

      <OrcaTaskDetailDialog
        open={detailOpen()}
        banner={activeDetailBanner()}
        isLive={isDetailLive()}
        onClose={() => detailSnapshot.set(null)}
        onToggleSpeak={handleToggleSpeak}
        onDismissBanner={handleDismiss}
      />
    </>
  );
}
