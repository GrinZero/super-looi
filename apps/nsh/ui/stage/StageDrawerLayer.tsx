import { t } from "../../i18n";
import {
  Animated,
  computed,
  createAnimatedValue,
  createMotion,
  effect,
  reduceMotion,
  Text,
  View,
  type JSX,
} from "nsh";
import { Button } from "nsh/base";
import type { StageDrawerDetent } from "../../runtime/plugins/shared-types";
import { UiIcon } from "../primitives/Icon";
import { getPluginUiModule } from "../plugins/registry";
import type { PluginViewContext } from "../plugins/ui-contracts";
import {
  nextCycledDrawerDetent,
  resolveSnapDrawerDetent,
  type StageLayoutMetrics,
} from "./posture-geometry";
import type { ActiveStageLeaseView, StageSlotName } from "./MorphableStage";

/** Layer 25: Plugin floating StageCapsule and 4-detent FLIP-animated StageDrawer. */
export function StageDrawerLayer(props: {
  readonly active: boolean;
  readonly activeStage: ActiveStageLeaseView | null;
  readonly activePluginIds: readonly string[];
  readonly capsulePlacement: "below_top" | "top_bar";
  readonly capsuleOccludedByDrawer: boolean;
  readonly effectiveDrawerDetent: StageDrawerDetent;
  readonly allowUserSwipeCollapse: boolean;
  readonly bottomDockActive: boolean;
  readonly effectiveInsets: { top: number; bottom: number; left: number; right: number };
  readonly layout: StageLayoutMetrics;
  readonly getPluginViewContext: (pluginId: string) => PluginViewContext<any, any>;
  readonly onSetUserDetentOverride: (detent: StageDrawerDetent | null) => void;
  readonly renderBoundary: (
    pluginId: string,
    slot: StageSlotName,
    render: () => JSX.Element,
  ) => JSX.Element;
}) {
  const drawerFlipTy = createAnimatedValue(0);
  const drawerPanY = createAnimatedValue(0);
  const drawerVisualTy = Animated.add(drawerFlipTy, drawerPanY);

  let drawerInitialized = false;
  let lastVisibleDrawerHeight = 0;
  let panStartDetent: StageDrawerDetent = "peek";
  let pendingInitialFlipTy: number | undefined;
  let pendingPanVelocityY: number | undefined;

  effect(() => {
    const nextHeight = props.layout.drawer.visibleHeight;
    const instant = !drawerInitialized || !props.active || reduceMotion();
    if (
      Math.abs(nextHeight - lastVisibleDrawerHeight) <= 0.5 &&
      pendingInitialFlipTy === undefined &&
      drawerInitialized
    ) {
      pendingPanVelocityY = undefined;
      return;
    }
    const deltaFromPrevious =
      pendingInitialFlipTy ?? nextHeight - lastVisibleDrawerHeight;
    pendingInitialFlipTy = undefined;
    lastVisibleDrawerHeight = nextHeight;
    drawerInitialized = true;
    drawerPanY.set(0);

    if (instant || nextHeight === 0) {
      pendingPanVelocityY = undefined;
      drawerFlipTy.set(0);
    } else {
      drawerFlipTy.set(deltaFromPrevious);
      const velocity = pendingPanVelocityY;
      pendingPanVelocityY = undefined;
      void drawerFlipTy.spring(0, {
        stiffness: 320,
        damping: 32,
        mass: 1,
        ...(velocity !== undefined ? { velocity } : {}),
      });
    }
  });

  return (
    <Each of={[...props.activePluginIds]} key={(id) => id}>
      {(pluginIdAccessor) => {
        const pluginId = pluginIdAccessor();
        const viewCtx = props.getPluginViewContext(pluginId);
        const CapsuleSlot = computed(() => getPluginUiModule(pluginId)?.StageCapsule);
        const DrawerSlot = computed(() => getPluginUiModule(pluginId)?.StageDrawer);
        return (
          <View class="absolute inset-0" style={{ zIndex: 25, pointerEvents: "box-none" }}>
            <If
              when={
                Boolean(CapsuleSlot()) &&
                props.capsulePlacement !== "top_bar" &&
                !props.capsuleOccludedByDrawer
              }
            >
              {() => {
                const Comp = CapsuleSlot()!;
                const capsuleMotion = createMotion(
                  reduceMotion() ? {} : { enter: "fadeIn", duration: 180 },
                );
                return (
                  <View
                    testID="stage-capsule-region"
                    class="absolute items-center"
                    style={{
                      top: props.layout.capsule.top,
                      left: props.layout.capsule.left,
                      right: props.layout.capsule.right,
                      opacity: capsuleMotion.opacity,
                      pointerEvents: "box-none",
                    }}
                  >
                    {props.renderBoundary(
                      pluginId,
                      "StageCapsule",
                      () => (
                        <View
                          class="rounded-full border border-stage-pill-border bg-elevated-glass px-3.5 py-1.5"
                          style={{ pointerEvents: "auto" }}
                        >
                          <Comp ctx={viewCtx} />
                        </View>
                      ),
                    )}
                  </View>
                );
              }}
            </If>

            <If when={Boolean(DrawerSlot()) && props.effectiveDrawerDetent !== "closed"}>
              {() => {
                const Comp = DrawerSlot()!;
                return (
                  <View
                    testID="stage-drawer"
                    accessibilityDescription={`detent:${props.effectiveDrawerDetent}`}
                    class="absolute bottom-0 rounded-t-3xl border-t border-x border-stage-pill-border bg-ask-bar-bg"
                    style={{
                      left: props.effectiveInsets.left + 12,
                      right: props.effectiveInsets.right + 12,
                      height: props.layout.drawer.visibleHeight,
                      pointerEvents: "auto",
                      transform: [{ translateY: drawerVisualTy }],
                    }}
                  >
                    <View
                      class="absolute bg-ask-bar-bg border-x border-stage-pill-border"
                      style={{
                        left: -1,
                        right: -1,
                        top: Math.max(0, props.layout.drawer.visibleHeight - 2),
                        height: props.layout.drawer.maxHeight + 96,
                        pointerEvents: "none",
                      }}
                    />
                    <View
                      class="flex-1 min-h-0 rounded-t-3xl overflow-hidden"
                      style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
                    >
                      <View
                        pan={{ y: drawerPanY }}
                        onPanStart={() => {
                          panStartDetent = props.effectiveDrawerDetent;
                        }}
                        onPanEnd={(ev) => {
                          if (ev.cancelled) {
                            drawerPanY.set(0);
                            if (!reduceMotion() && Math.abs(ev.translation.y) > 0.5) {
                              drawerFlipTy.set(ev.translation.y);
                              void drawerFlipTy.spring(0, {
                                stiffness: 320,
                                damping: 32,
                                mass: 1,
                                velocity: ev.velocity.y,
                              });
                            }
                            return;
                          }
                          const metrics = props.layout.drawer;
                          const oldHeight = metrics.visibleHeight;
                          const snapped = resolveSnapDrawerDetent({
                            startDetent: panStartDetent,
                            translationY: ev.translation.y,
                            velocityY: ev.velocity.y,
                            drawer: metrics,
                            allowUserSwipeCollapse: props.allowUserSwipeCollapse,
                          });
                          const newHeight =
                            snapped === "large"
                              ? metrics.largeHeight
                              : snapped === "medium"
                                ? metrics.mediumHeight
                                : snapped === "peek"
                                  ? metrics.peekHeight
                                  : 0;
                          drawerPanY.set(0);
                          if (snapped === props.effectiveDrawerDetent) {
                            if (reduceMotion()) {
                              drawerFlipTy.set(0);
                            } else {
                              drawerFlipTy.set(ev.translation.y);
                              void drawerFlipTy.spring(0, {
                                stiffness: 320,
                                damping: 32,
                                mass: 1,
                                velocity: ev.velocity.y,
                              });
                            }
                            return;
                          }
                          if (newHeight === 0) {
                            pendingInitialFlipTy = undefined;
                            pendingPanVelocityY = undefined;
                            drawerFlipTy.set(0);
                          } else {
                            pendingInitialFlipTy = newHeight - oldHeight + ev.translation.y;
                            pendingPanVelocityY = ev.velocity.y;
                          }
                          props.onSetUserDetentOverride(snapped);
                        }}
                        class="flex-row items-center justify-between px-3 h-7 border-b border-stage-pill-border shrink-0"
                      >
                        <View class="w-11 h-7" style={{ pointerEvents: "none" }} />
                        <Button
                          testID="stage-drawer-grabber"
                          accessibilityLabel={t("pluginStageDrawerHandle")}
                          hitSlop={{ top: 8, bottom: 8, left: 16, right: 16 }}
                          onPress={() => {
                            props.onSetUserDetentOverride(
                              nextCycledDrawerDetent(
                                props.effectiveDrawerDetent,
                                props.allowUserSwipeCollapse,
                              ),
                            );
                          }}
                          class="flex-1 h-7 rounded-lg border border-transparent items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring"
                        >
                          <View class="w-10 h-1.5 rounded-full bg-stage-pill-border" />
                        </Button>
                        <View class="w-11 items-end justify-center">
                          <If when={props.allowUserSwipeCollapse}>
                            <Button
                              testID="stage-drawer-collapse"
                              accessibilityLabel={t("pluginStageDrawerCollapse")}
                              hitSlop={8}
                              onPress={() => props.onSetUserDetentOverride("closed")}
                              class="w-9 h-7 rounded-full border border-transparent items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring"
                            >
                              <UiIcon name="chevronDown" size={16} tone="stageMuted" />
                            </Button>
                          </If>
                        </View>
                      </View>

                      <View class="flex-1 min-h-0 px-3.5 py-1">
                        {props.renderBoundary(
                          pluginId,
                          "StageDrawer",
                          () => (
                            <Comp
                              ctx={viewCtx}
                              detent={() => props.effectiveDrawerDetent}
                              requestDetent={(detent) => props.onSetUserDetentOverride(detent)}
                            />
                          ),
                        )}
                      </View>
                    </View>
                  </View>
                );
              }}
            </If>

            <If
              when={
                Boolean(DrawerSlot()) &&
                Boolean(props.activeStage?.presentation.active) &&
                props.activeStage?.presentation.drawerDetent !== "closed" &&
                props.effectiveDrawerDetent === "closed"
              }
            >
              <View
                class="absolute left-0 right-0 items-center"
                style={{
                  bottom: props.effectiveInsets.bottom + (props.bottomDockActive ? 66 : 14),
                  pointerEvents: "box-none",
                }}
              >
                <Button
                  testID="stage-drawer-reopen"
                  accessibilityLabel={t("pluginStageDrawerExpand")}
                  onPress={() => props.onSetUserDetentOverride(null)}
                  class="min-h-11 px-4 rounded-full border border-stage-pill-border bg-elevated-glass flex-row items-center justify-center hover:bg-stage-hover-bg transition-colors duration-150 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring"
                  style={{ pointerEvents: "auto" }}
                >
                  <Text class="text-stage-pill-fg text-xs font-semibold">
                    {t("pluginStageDrawerExpand")}
                  </Text>
                </Button>
              </View>
            </If>
          </View>
        );
      }}
    </Each>
  );
}
