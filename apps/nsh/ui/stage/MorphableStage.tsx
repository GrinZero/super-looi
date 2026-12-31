import {
  Canvas,
  cleanup,
  computed,
  createAnimatedValue,
  createMotion,
  effect,
  fontScale,
  keyboardFrame,
  reduceMotion,
  safeArea,
  signal,
  Text,
  token,
  View,
  windowSize,
  type JSX,
} from "nsh";
import { Button } from "nsh/base";
import type {
  FaceStagePosture,
  StageDrawerDetent,
} from "../../runtime/plugins/shared-types";
import { t } from "../../i18n";
import { StageMediaBar, StagePlaylistSheet } from "./StageMediaControls";
import { LightToast } from "../primitives/Overlay";
import { getPluginUiModule, listPluginUiModules } from "../plugins/registry";
import { drawStageAmbientBackdrop, RobotFace } from "../RobotFace";
import { IntelligentUiPanel } from "./intelligent-ui/Panel";
import {
  computeStageLayout,
  STAGE_BASE_PILL_HEIGHT,
  STAGE_BASE_PILL_WIDTH,
} from "./posture-geometry";
import {
  canMountFloatingBanner,
  PluginStageSlotBoundary,
  serializeStageLeaseIdentity,
  STAGE_DETENT_RANK,
  StageCompanionLayer,
  type ActiveStageLeaseView,
  type MorphableStageProps,
  type StageSlotName,
} from "./stage-contracts";
import { ResponsePreview, StageBootErrorBanner, WakeGuideBar } from "./StageChrome";
import { StageComposeBar } from "./StageComposeBar";
import { StageDrawerLayer } from "./StageDrawerLayer";
import { StageHeaderBar } from "./StageHeaderBar";

export type { ActiveStageLeaseView, MorphableStageProps, StageSlotName };

const FULL_POSTURE: FaceStagePosture = { kind: "full" };

/**
 * Landscape Morphable First-Screen Stage Compositor:
 * Keeps a single persistent `<RobotFace />` mounted across all 5 `FaceStagePosture`s,
 * hosts isolated plugin `StageCanvas` / `StageCapsule` / 4-detent `StageDrawer` slots,
 * and enforces an unblockable top-right host safety & exit bar.
 */
export function MorphableStage(props: MorphableStageProps) {
  const userDetentOverride = signal<StageDrawerDetent | null>(null);
  let lastStageIdentity = "";

  effect(() => {
    const nextIdentity = serializeStageLeaseIdentity(props.activeStage);
    if (nextIdentity !== lastStageIdentity) {
      lastStageIdentity = nextIdentity;
      userDetentOverride.set(null);
    }
  });

  const effectiveInsets = computed(() => {
    const sa = safeArea();
    const cutout = props.cutoutInsets;
    return {
      top: sa.top,
      bottom: sa.bottom,
      left: sa.left + (cutout?.left ?? 0),
      right: sa.right + (cutout?.right ?? 0),
    };
  });

  const floatingBannerPluginIds = computed(() => {
    if (!props.active) return [];
    return listPluginUiModules()
      .filter((mod) => {
        if (!mod.FloatingBanner) return false;
        const viewCtx = props.getPluginViewContext(mod.pluginId);
        if (!viewCtx) return false;
        return canMountFloatingBanner({
          pluginId: mod.pluginId,
          enabled: viewCtx.enabled(),
          lifecycle: viewCtx.lifecycle(),
          permissions: viewCtx.manifest().permissions,
          activeStage: props.activeStage,
        });
      })
      .map((mod) => mod.pluginId);
  });

  const activePluginIds = computed(() => {
    const stage = props.activeStage;
    return stage && stage.presentation.active ? [stage.pluginId] : [];
  });

  const activeUiModule = computed(() => {
    const stage = props.activeStage;
    if (!stage || !stage.presentation.active) return undefined;
    return getPluginUiModule(stage.pluginId);
  });

  const hasStageDrawer = computed(() => Boolean(activeUiModule()?.StageDrawer));
  const hasStageCapsule = computed(() => Boolean(activeUiModule()?.StageCapsule));
  const hasStageCompanion = computed(() => Boolean(activeUiModule()?.StageCompanion));

  const showIntelligentUi = computed(() =>
    Boolean(
      props.active &&
        !props.activeStage?.presentation.active &&
        props.intelligentUi?.visible(),
    ),
  );

  const topIslandFloatingBannerPluginIds = computed(() =>
    floatingBannerPluginIds().filter(
      (pluginId) => getPluginUiModule(pluginId)?.floatingBannerPreservesFace === true,
    ),
  );

  const stackedFloatingBannerPluginIds = computed(() =>
    floatingBannerPluginIds().filter(
      (pluginId) => getPluginUiModule(pluginId)?.floatingBannerPreservesFace !== true,
    ),
  );

  const hasVisibleFloatingBanner = computed(() => {
    if (!props.active || props.activeStage?.presentation.active || showIntelligentUi()) {
      return false;
    }
    return stackedFloatingBannerPluginIds().some((pluginId) => {
      const mod = getPluginUiModule(pluginId);
      if (!mod?.hasFloatingBanner) return false;
      const viewCtx = props.getPluginViewContext(pluginId);
      return Boolean(viewCtx && mod.hasFloatingBanner(viewCtx));
    });
  });

  const intelligentUiPosture = computed<FaceStagePosture>(() => {
    const vp = windowSize();
    const ins = effectiveInsets();
    const safeWidth = Math.max(200, vp.width - ins.left - ins.right);
    const splitBoundaryX = ins.left + Math.round(safeWidth * 0.32);
    const rightWidth = vp.width - (splitBoundaryX + 8) - (ins.right + 12);
    if (rightWidth < 360) {
      return { kind: "floating_top", chrome: "frameless", scale: 0.18 };
    }
    return { kind: "split_left", widthRatio: 0.32 };
  });

  const effectivePosture = computed<FaceStagePosture>(() => {
    const stage = props.activeStage;
    if (stage && stage.presentation.active) return stage.presentation.facePosture;
    if (showIntelligentUi()) return intelligentUiPosture();
    return FULL_POSTURE;
  });

  const capsulePlacement = computed<"below_top" | "top_bar">(
    () => props.activeStage?.presentation.capsulePlacement ?? "below_top",
  );

  const effectiveDrawerDetent = computed<StageDrawerDetent>(() => {
    const stage = props.activeStage;
    if (!stage || !stage.presentation.active || !hasStageDrawer()) {
      return "closed";
    }
    return userDetentOverride() ?? stage.presentation.drawerDetent;
  });

  const allowUserSwipeCollapse = computed(() => {
    const stage = props.activeStage;
    if (!stage) return true;
    return stage.presentation.allowUserSwipeCollapse !== false;
  });

  props.registerBackInterceptor?.(() => {
    const stage = props.activeStage;
    if (!stage || !stage.presentation.active || !hasStageDrawer()) {
      return false;
    }
    const current = effectiveDrawerDetent();
    const baseline = stage.presentation.drawerDetent;
    if (STAGE_DETENT_RANK[current] > STAGE_DETENT_RANK[baseline]) {
      userDetentOverride.set(null);
      return true;
    }
    return false;
  });
  cleanup(() => props.registerBackInterceptor?.(null));

  const layout = computed(() => {
    const iui = showIntelligentUi();
    return computeStageLayout({
      viewport: windowSize(),
      insets: effectiveInsets(),
      posture: effectivePosture(),
      drawerDetent: iui ? "closed" : effectiveDrawerDetent(),
      hasDrawer: iui ? false : hasStageDrawer(),
      hasAgentToolsButton: Boolean(props.onOpenAgentTools),
      hasCapsule: iui ? false : hasStageCapsule(),
      capsulePlacement: capsulePlacement(),
      hasCompanion: iui ? true : hasStageCompanion(),
    });
  });

  const capsuleOccludedByDrawer = computed(() => {
    const m = layout();
    if (m.drawer.visibleHeight <= 0) return false;
    const drawerTopY = windowSize().height - m.drawer.visibleHeight;
    return drawerTopY <= m.capsule.top + 36;
  });

  const faceTx = createAnimatedValue(0);
  const faceTy = createAnimatedValue(0);
  const faceScale = createAnimatedValue(1);
  const pillTx = createAnimatedValue(0);
  const pillTy = createAnimatedValue(0);
  const pillScale = createAnimatedValue(1);
  const pillOpacity = createAnimatedValue(0);

  let faceInitialized = false;
  let lastFaceTarget = {
    tx: 0,
    ty: 0,
    scale: 1,
    pillTx: 0,
    pillTy: 0,
    pillScale: 1,
    pillOpacity: 0,
  };

  effect(() => {
    const m = layout().face;
    const bannerOffsetY = hasVisibleFloatingBanner() && effectivePosture().kind === "full" ? 38 : 0;
    const bannerScaleMul = hasVisibleFloatingBanner() && effectivePosture().kind === "full" ? 0.78 : 1;
    const targetTy = m.translateY + bannerOffsetY;
    const targetScale = m.scale * bannerScaleMul;
    const instant = !faceInitialized || !props.active || reduceMotion();
    const changed =
      !faceInitialized ||
      Math.abs(m.translateX - lastFaceTarget.tx) > 0.25 ||
      Math.abs(targetTy - lastFaceTarget.ty) > 0.25 ||
      Math.abs(targetScale - lastFaceTarget.scale) > 0.002 ||
      Math.abs(m.pillTranslateX - lastFaceTarget.pillTx) > 0.25 ||
      Math.abs(m.pillTranslateY - lastFaceTarget.pillTy) > 0.25 ||
      Math.abs(m.pillScale - lastFaceTarget.pillScale) > 0.002 ||
      Math.abs(m.pillOpacity - lastFaceTarget.pillOpacity) > 0.01;

    if (!changed) return;
    lastFaceTarget = {
      tx: m.translateX,
      ty: targetTy,
      scale: targetScale,
      pillTx: m.pillTranslateX,
      pillTy: m.pillTranslateY,
      pillScale: m.pillScale,
      pillOpacity: m.pillOpacity,
    };
    faceInitialized = true;

    if (instant) {
      faceTx.set(m.translateX);
      faceTy.set(targetTy);
      faceScale.set(targetScale);
      pillTx.set(m.pillTranslateX);
      pillTy.set(m.pillTranslateY);
      pillScale.set(m.pillScale);
      pillOpacity.set(m.pillOpacity);
      return;
    }

    const springCfg = { stiffness: 280, damping: 30, mass: 1 };
    void faceTx.spring(m.translateX, springCfg);
    void faceTy.spring(targetTy, springCfg);
    void faceScale.spring(targetScale, springCfg);
    void pillTx.spring(m.pillTranslateX, springCfg);
    void pillTy.spring(m.pillTranslateY, springCfg);
    void pillScale.spring(m.pillScale, springCfg);
    void pillOpacity.timing(m.pillOpacity, { duration: 180, easing: "easeOut" });
  });

  const voiceActive = () =>
    ["connecting", "listening", "speaking"].includes(props.voiceState.phase);

  const playlistOpen = signal(false);

  const showStageMediaBar = () => {
    if (!props.mediaPlayback || !props.onMediaControl || props.composeOpen || showIntelligentUi()) return false;
    if (["listening", "speaking"].includes(props.voiceState.phase) && props.voiceState.transcript) {
      return false;
    }
    const stage = props.activeStage;
    if (stage && stage.presentation.active) {
      if (stage.presentation.hideDefaultDock) return false;
      if (effectiveDrawerDetent() !== "closed") return false;
    }
    return true;
  };

  const showMediaDozingOverlay = () => {
    const media = props.mediaPlayback;
    if (!media || (media.status !== "playing" && media.status !== "buffering")) {
      return false;
    }
    if (!showStageMediaBar() || voiceActive() || playlistOpen() || media.ducked) return false;
    if (props.activeStage && props.activeStage.presentation.active) return false;
    return true;
  };

  // Gentle floating motion for the dozing `.zZ` cue; stays static under reduceMotion.
  const zzzFloatY = createAnimatedValue(0);
  let zzzTimer: ReturnType<typeof setInterval> | undefined;
  let zzzUp = false;
  effect(() => {
    if (zzzTimer) {
      clearInterval(zzzTimer);
      zzzTimer = undefined;
    }
    if (!showMediaDozingOverlay() || !props.active || reduceMotion()) {
      zzzFloatY.set(0);
      return;
    }
    zzzUp = true;
    void zzzFloatY.timing(-8, { duration: 1400, easing: "easeInOut" });
    zzzTimer = setInterval(() => {
      zzzUp = !zzzUp;
      void zzzFloatY.timing(zzzUp ? -8 : 0, { duration: 1400, easing: "easeInOut" });
    }, 1450);
  });
  cleanup(() => {
    if (zzzTimer) clearInterval(zzzTimer);
  });

  effect(() => {
    if (!props.active || !showStageMediaBar()) playlistOpen.set(false);
  });

  const showResponsePreview = () => {
    if (!props.responseText) return false;
    if (showIntelligentUi()) return false;
    const stage = props.activeStage;
    if (stage && stage.presentation.active) {
      if (stage.presentation.hideDefaultDock) return false;
      if (effectiveDrawerDetent() !== "closed") return false;
    }
    return true;
  };
  const compactQuoteMode = () => props.composeOpen && keyboardFrame().height > 0;
  const hasToast = () => Boolean(props.toastItem?.text || props.toastText);

  const showWakeGuide = () => {
    if (props.composeOpen || props.wakeGuideDismissed || voiceActive()) {
      return false;
    }
    if (showIntelligentUi()) return false;
    const stage = props.activeStage;
    if (stage && stage.presentation.active) {
      if (stage.presentation.hideDefaultDock) return false;
      if (effectiveDrawerDetent() !== "closed") return false;
    }
    return true;
  };

  const renderBoundary = (pluginId: string, slot: StageSlotName, render: () => JSX.Element) => (
    <PluginStageSlotBoundary
      pluginId={pluginId}
      slot={slot}
      onCrash={props.onReportStageCrash}
    >
      {render()}
    </PluginStageSlotBoundary>
  );

  return (
    <View
      testID="morphable-stage"
      accessibilityDescription={`posture:${effectivePosture().kind};detent:${effectiveDrawerDetent()}`}
      class="flex-1 relative overflow-hidden"
    >
      {/* Layer 0: Full-screen static OLED dot matrix & horizon glow */}
      <Canvas
        testID="stage-backdrop"
        accessibilityElementsHidden={true}
        class="absolute inset-0"
        style={{ zIndex: 0, pointerEvents: "none" }}
        draw={(cx, size) => {
          cx.clearRect(0, 0, size.width, size.height);
          if (!props.active) return;
          drawStageAmbientBackdrop(cx, size, token, effectiveInsets());
        }}
      />

      {/* Layer 10: Plugin StageCanvas */}
      <Each of={activePluginIds()} key={(id) => id}>
        {(pluginIdAccessor) => {
          const pluginId = pluginIdAccessor();
          const viewCtx = props.getPluginViewContext(pluginId);
          const CanvasSlot = computed(() => getPluginUiModule(pluginId)?.StageCanvas);
          return (
            <If when={Boolean(CanvasSlot())}>
              {() => {
                const Comp = CanvasSlot()!;
                const canvasMotion = createMotion(
                  reduceMotion() ? {} : { enter: "fadeIn", duration: 180 },
                );
                return (
                  <View
                    testID="stage-canvas-region"
                    class="absolute"
                    style={{
                      zIndex: 10,
                      top: layout().canvas.top,
                      right: layout().canvas.right,
                      bottom: layout().canvas.bottom,
                      left: layout().canvas.left,
                      opacity: canvasMotion.opacity,
                      pointerEvents: layout().canvasOccludedByDrawer ? "none" : "box-none",
                    }}
                  >
                    <View
                      class="flex-1 min-h-0"
                      style={{
                        opacity: layout().canvasOccludedByDrawer ? 0 : 1,
                        pointerEvents: layout().canvasOccludedByDrawer ? "none" : "box-none",
                      }}
                    >
                      {renderBoundary(pluginId, "StageCanvas", () => <Comp ctx={viewCtx} />)}
                    </View>
                  </View>
                );
              }}
            </If>
          );
        }}
      </Each>

      {/* Layer 10: Host-owned Intelligent UI Panel (mutually exclusive with plugin stage) */}
      <If when={showIntelligentUi() && Boolean(props.intelligentUi)}>
        <View
          testID="stage-iui-region"
          class="absolute"
          style={{
            zIndex: 10,
            top: layout().canvas.top,
            right: layout().canvas.right,
            bottom: layout().canvas.bottom,
            left: layout().canvas.left,
            pointerEvents: "auto",
          }}
        >
          <IntelligentUiPanel
            port={props.intelligentUi!}
            largeText={fontScale() >= 1.3}
            availableWidth={Math.max(
              0,
              windowSize().width - layout().canvas.left - layout().canvas.right - 24,
            )}
            showInlineSummary={effectivePosture().kind === "floating_top" || !layout().leftCompanion}
            onOpenResponse={props.onOpenResponse}
          />
        </View>
      </If>

      {/* Layer 14: Optional Pill Chrome Frame synchronized 1:1 with morphed RobotFace */}
      <View
        class="absolute inset-0 items-center justify-center"
        style={{ zIndex: 14, pointerEvents: "none" }}
      >
        <View
          testID="stage-face-pill"
          class="rounded-full border border-stage-pill-border bg-elevated-glass"
          style={{
            width: STAGE_BASE_PILL_WIDTH,
            height: STAGE_BASE_PILL_HEIGHT,
            opacity: pillOpacity,
            pointerEvents: "none",
            transform: [
              { translateX: pillTx },
              { translateY: pillTy },
              { scale: pillScale },
            ],
          }}
        />
      </View>

      {/* Layer 15: Single persistent RobotFace instance */}
      <View
        testID="stage-face-layer"
        class="absolute inset-0"
        style={{
          zIndex: 15,
          pointerEvents: "none",
          transform: [
            { translateX: faceTx },
            { translateY: faceTy },
            { scale: faceScale },
          ],
        }}
      >
        <RobotFace
          active={props.active}
          state={props.faceState}
          shift={{ dx: 0, dy: 0 }}
          skipBackdrop={true}
          insets={effectiveInsets()}
        />
      </View>

      {/* Layer 16: Split-left Companion slot below RobotFace */}
      <StageCompanionLayer
        activePluginIds={activePluginIds()}
        layout={layout()}
        getPluginViewContext={props.getPluginViewContext}
        renderBoundary={renderBoundary}
      />

      {/* Layer 16: Host-owned Intelligent UI companion summary below RobotFace */}
      <If when={showIntelligentUi() && Boolean(layout().leftCompanion) && Boolean(props.intelligentUi)}>
        <View
          testID="stage-iui-companion"
          class="absolute items-center justify-start px-2"
          style={{
            zIndex: 16,
            top: layout().leftCompanion?.top ?? 0,
            right: layout().leftCompanion?.right ?? 0,
            bottom: layout().leftCompanion?.bottom ?? 0,
            left: layout().leftCompanion?.left ?? 0,
            pointerEvents: "box-none",
          }}
        >
          <Button
            testID="iui-companion-summary"
            accessibilityLabel={props.intelligentUi?.summaryText() ?? ""}
            onPress={() => props.onOpenResponse()}
            class="max-w-full rounded-xl border border-stage-pill-border bg-stage-pill-bg px-3 py-2 active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring"
            style={{ minHeight: 44, pointerEvents: "auto" }}
          >
            <Text
              class="text-xs font-medium text-stage-fg text-center"
              style={{ numberOfLines: 2 }}
            >
              {props.intelligentUi?.summaryText() ?? ""}
            </Text>
          </Button>
        </View>
      </If>

      {/* Layer 25: Plugin StageCapsule & 4-Detent StageDrawer */}
      <StageDrawerLayer
        active={props.active}
        activeStage={props.activeStage}
        activePluginIds={activePluginIds()}
        capsulePlacement={capsulePlacement()}
        capsuleOccludedByDrawer={capsuleOccludedByDrawer()}
        effectiveDrawerDetent={effectiveDrawerDetent()}
        allowUserSwipeCollapse={allowUserSwipeCollapse()}
        bottomDockActive={showStageMediaBar() || props.composeOpen || showResponsePreview() || showWakeGuide()}
        effectiveInsets={effectiveInsets()}
        layout={layout()}
        getPluginViewContext={props.getPluginViewContext}
        onSetUserDetentOverride={(detent) => userDetentOverride.set(detent)}
        renderBoundary={renderBoundary}
      />

      {/* Layer 35: Persistent tap-to-wake zone (kept ABOVE bottom media bar) + dozing .zZ + hand-held sign */}
      <View
        class="absolute left-0 right-0 top-0"
        style={{
          bottom: effectiveInsets().bottom + 82,
          zIndex: 35,
          display: showMediaDozingOverlay() ? "flex" : "none",
          pointerEvents: showMediaDozingOverlay() ? "box-none" : "none",
        }}
      >
        <Button
          testID="media-tap-wake-overlay"
          accessibilityLabel={t("mediaTapToWakeSign")}
          disabled={!props.ready || !showMediaDozingOverlay()}
          onPress={props.onToggleVoice}
          class="absolute inset-0 bg-transparent"
        >
          <View class="flex-1" />
        </Button>

        {/* Style B: Subtle breathing orbit ring framing LOOI's dozing eyes */}
        <View
          class="absolute inset-0 items-center justify-center"
          style={{ pointerEvents: "none" }}
        >
          <View
            class="rounded-full border border-stage-pill-border"
            style={{
              width: Math.min(300, Math.round(windowSize().width * 0.36)),
              height: Math.min(168, Math.round(windowSize().height * 0.42)),
              opacity: 0.35,
            }}
          />
        </View>

        {/* Floating .zZ cue above right of LOOI's dozing eyes */}
        <View
          testID="media-dozing-zzz"
          class="absolute flex-row items-end gap-0.5"
          style={{
            right: Math.max(effectiveInsets().right + 84, Math.round(windowSize().width * 0.22)),
            top: Math.max(effectiveInsets().top + 50, Math.round(windowSize().height * 0.18)),
            transform: [{ translateY: zzzFloatY }],
            pointerEvents: "none",
          }}
        >
          <Text class="text-stage-muted text-sm font-bold">.</Text>
          <Text class="text-stage-pill-fg text-lg font-bold">z</Text>
          <Text class="text-eye-core text-2xl font-bold">Z</Text>
        </View>

        {/* Style C: Cozy tilted warm placard sign held beside LOOI's dozing face */}
        <View
          testID="media-dozing-sign"
          class="absolute items-center"
          style={{
            right: Math.max(effectiveInsets().right + 32, Math.round(windowSize().width * 0.07)),
            bottom: 6,
            transform: [{ rotate: "3deg" }],
            pointerEvents: "none",
          }}
        >
          <View class="rounded-2xl border border-stage-pill-fg bg-eye-core px-4 py-2 flex-row items-center gap-2">
            <View class="w-2 h-2 rounded-full bg-stage-bg shrink-0" />
            <Text class="text-stage-bg text-xs font-bold">
              {t("mediaTapToWakeSign")}
            </Text>
          </View>
          {/* Little vertical placard handle/post */}
          <View class="w-2 h-5 rounded-b-md bg-stage-pill-border" />
        </View>
      </View>

      {/* Layer 42: Top-center floating island slot for face-preserving compact banners */}
      <If when={topIslandFloatingBannerPluginIds().length > 0}>
        <View
          class="absolute left-0 right-0 top-0 items-center"
          style={{
            zIndex: 42,
            pointerEvents: "box-none",
            paddingTop: effectiveInsets().top + 8,
            paddingLeft: effectiveInsets().left + 124,
            paddingRight: effectiveInsets().right + (props.onOpenAgentTools ? 236 : 184),
          }}
        >
          <Each of={topIslandFloatingBannerPluginIds()} key={(id) => id}>
            {(pluginIdAccessor) => {
              const pluginId = pluginIdAccessor();
              const viewCtx = props.getPluginViewContext(pluginId);
              const BannerSlot = computed(() => getPluginUiModule(pluginId)?.FloatingBanner);
              return (
                <If when={Boolean(BannerSlot())}>
                  {() => {
                    const Comp = BannerSlot()!;
                    return renderBoundary(pluginId, "FloatingBanner", () => <Comp ctx={viewCtx} />);
                  }}
                </If>
              );
            }}
          </Each>
        </View>
      </If>

      {/* Layer 40: Unblockable Host Safety Top Bar & Bottom Ambient/Compose Dock */}
      <View
        class="absolute inset-0 justify-between"
        style={{
          zIndex: 40,
          pointerEvents: "box-none",
          paddingTop: effectiveInsets().top + 10,
          paddingBottom: effectiveInsets().bottom + 10,
          paddingLeft: effectiveInsets().left + 16,
          paddingRight: effectiveInsets().right + 16,
        }}
      >
        <View class="gap-1.5" style={{ pointerEvents: "box-none" }}>
          <StageHeaderBar
            active={props.active}
            ready={props.ready}
            statusText={props.statusText}
            voiceState={props.voiceState}
            voiceConfigured={props.voiceConfigured}
            voiceAudioLevel={props.voiceAudioLevel}
            voiceProviderLabel={props.voiceProviderLabel}
            composeOpen={props.composeOpen}
            settingsHasAttention={props.settingsHasAttention}
            activeStage={props.activeStage}
            intelligentUiVisible={showIntelligentUi()}
            activePluginIds={activePluginIds()}
            capsulePlacement={capsulePlacement()}
            hasStageCapsule={hasStageCapsule()}
            topBarCapsuleMaxWidth={layout().topBarCapsuleMaxWidth ?? undefined}
            resumableStage={props.resumableStage}
            activeTasks={props.activeTasks}
            getPluginViewContext={props.getPluginViewContext}
            renderBoundary={renderBoundary}
            onInspectActiveTask={props.onInspectActiveTask}
            onToggleVoice={props.onToggleVoice}
            onToggleCompose={props.onToggleCompose}
            onOpenAgentTools={props.onOpenAgentTools}
            onOpenSettings={props.onOpenSettings}
            onExitStage={props.onExitStage}
            onCloseIntelligentUi={() => props.intelligentUi?.close("header_close")}
            onResumeStage={props.onResumeStage}
          />
          <If when={hasToast() && Boolean(props.activeStage?.presentation.active)}>
            <View class="items-center" style={{ pointerEvents: "box-none" }}>
              <LightToast toast={props.toastItem} text={props.toastText} stage={true} onInspect={props.onInspectToast} />
            </View>
          </If>
          <Each of={stackedFloatingBannerPluginIds()} key={(id) => id}>
            {(pluginIdAccessor) => {
              const pluginId = pluginIdAccessor();
              const viewCtx = props.getPluginViewContext(pluginId);
              const BannerSlot = computed(() => getPluginUiModule(pluginId)?.FloatingBanner);
              return (
                <If when={Boolean(BannerSlot())}>
                  {() => {
                    const Comp = BannerSlot()!;
                    return (
                      <View class="items-center" style={{ pointerEvents: "box-none" }}>
                        {renderBoundary(pluginId, "FloatingBanner", () => <Comp ctx={viewCtx} />)}
                      </View>
                    );
                  }}
                </If>
              );
            }}
          </Each>
        </View>

        <View
          class="items-center gap-2"
          style={{
            marginBottom: "env(keyboard-inset-height)",
            pointerEvents: "box-none",
          }}
        >
          <If when={Boolean(props.bootFailed)}>
            <StageBootErrorBanner error={props.bootError} onRetry={props.onRetryBootstrap} />
          </If>

          <If when={hasToast() && !props.activeStage?.presentation.active}>
            <View class="items-center" style={{ pointerEvents: "box-none" }}>
              <LightToast toast={props.toastItem} text={props.toastText} stage={true} onInspect={props.onInspectToast} />
            </View>
          </If>

          <If when={showResponsePreview()}>
            <View style={{ pointerEvents: "auto" }}>
              <ResponsePreview
                text={props.responseText}
                tone={props.messageTone}
                compactQuote={compactQuoteMode() || (showStageMediaBar() && props.messageTone !== "error")}
                onOpen={props.onOpenResponse}
                onRetry={props.onRetryResponse}
              />
            </View>
          </If>
          <If when={!showResponsePreview() && !showStageMediaBar() && showWakeGuide()}>
            <View style={{ pointerEvents: "auto" }}>
              <WakeGuideBar
                active={props.voiceState.phase === "standby"}
                configured={props.voiceConfigured}
                onPress={props.onToggleVoice}
              />
            </View>
          </If>
          <If when={showStageMediaBar()}>
            <StageMediaBar
              media={props.mediaPlayback!}
              onControl={(action) => props.onMediaControl?.(action)}
              onOpenPlaylist={() => playlistOpen.set(true)}
            />
          </If>

          <If when={props.composeOpen}>
            <StageComposeBar
              active={props.active}
              ready={props.ready}
              busy={props.busy}
              draft={props.composeDraft}
              placeholder={props.composePlaceholder}
              llmConfigured={props.llmConfigured}
              modelOverrideOptions={props.modelOverrideOptions}
              turnModelOverride={props.turnModelOverride}
              onSelectTurnModelOverride={props.onSelectTurnModelOverride}
              onChangeDraft={props.onChangeDraft}
              onSubmitDraft={props.onSubmitDraft}
              onStopOrSteer={props.onStopOrSteer}
              onOpenConfigureModel={props.onOpenConfigureModel}
              onClose={props.onCloseCompose}
            />
          </If>
        </View>
      </View>
      {/* Layer 50: Glass Playlist & Play-Mode Sheet */}
      <StagePlaylistSheet
        open={playlistOpen()}
        media={props.mediaPlayback ?? null}
        onControl={(action) => props.onMediaControl?.(action)}
        onClose={() => playlistOpen.set(false)}
      />
    </View>
  );
}
