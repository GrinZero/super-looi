import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";
import {
  resolveApplianceCardView,
  type HomeAppliance,
  type HomeRoomSection,
  type PackedBentoTile,
  type TileSpan,
} from "../../generated/looi-ui-shared.js";
import { ActionIcon } from "./HomeActionIcons";
import { ApplianceIcon, PowerIconButton } from "./HomeApplianceIcons";
import { HomeCameraCardBody, HomeCycleCardBody } from "./HomeCardBodiesA";
import {
  HomeClimateCardBody,
  HomeLightCardBody,
  HomeMultiGangCardBody,
} from "./HomeCardBodiesB";
import {
  BASE_ROW_HEIGHT,
  GRID_GAP,
  parseSpanDims,
  resolveActionIconName,
  type HomeController,
} from "./home-actions";

function HomeEditHandlesOverlay(props: {
  ctrl: HomeController;
  app: () => HomeAppliance;
}) {
  const name = () => props.app().displayName ?? props.app().name;
  return (
    <View
      style={{
        position: "absolute",
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        pointerEvents: "box-none",
      }}
    >
      <View
        testID={`home-resize-right-${props.app().id}`}
        panActivation={{ activeOffsetX: 0, activeOffsetY: 0 }}
        onResponderGrant={() => true}
        role="button"
        accessibilityLabel={t("homeResizeWidthA11y", { name: name() })}
        onTouchStart={(e) => props.ctrl.startResizeGesture(props.app(), "right", e.pageX, e.pageY)}
        onTouchMove={(e) => props.ctrl.updateResizeGesture(props.app(), e.pageX, e.pageY)}
        onTouchEnd={() => props.ctrl.endResizeTouch(props.app(), "right")}
        onPress={() => props.ctrl.tapResizeHandle(props.app(), "right")}
        onTouchCancel={() => props.ctrl.cancelResizeGesture()}
        style={{ position: "absolute", right: -4, top: 20, bottom: 36, width: 38 }}
        class="items-end justify-center pr-1.5"
      >
        <View class="w-1.5 h-7 rounded-full bg-primary opacity-75" />
      </View>

      <View
        testID={`home-resize-bottom-${props.app().id}`}
        panActivation={{ activeOffsetX: 0, activeOffsetY: 0 }}
        onResponderGrant={() => true}
        role="button"
        accessibilityLabel={t("homeResizeHeightA11y", { name: name() })}
        onTouchStart={(e) => props.ctrl.startResizeGesture(props.app(), "bottom", e.pageX, e.pageY)}
        onTouchMove={(e) => props.ctrl.updateResizeGesture(props.app(), e.pageX, e.pageY)}
        onTouchEnd={() => props.ctrl.endResizeTouch(props.app(), "bottom")}
        onPress={() => props.ctrl.tapResizeHandle(props.app(), "bottom")}
        onTouchCancel={() => props.ctrl.cancelResizeGesture()}
        style={{ position: "absolute", left: 24, right: 40, bottom: -4, height: 38 }}
        class="items-center justify-end pb-1.5"
      >
        <View class="w-7 h-1.5 rounded-full bg-primary opacity-75" />
      </View>

      <View
        testID={`home-resize-corner-${props.app().id}`}
        panActivation={{ activeOffsetX: 0, activeOffsetY: 0 }}
        onResponderGrant={() => true}
        role="button"
        accessibilityLabel={t("homeResizeSizeA11y", { name: name() })}
        onTouchStart={(e) => props.ctrl.startResizeGesture(props.app(), "corner", e.pageX, e.pageY)}
        onTouchMove={(e) => props.ctrl.updateResizeGesture(props.app(), e.pageX, e.pageY)}
        onTouchEnd={() => props.ctrl.endResizeTouch(props.app(), "corner")}
        onPress={() => props.ctrl.tapResizeHandle(props.app(), "corner")}
        onTouchCancel={() => props.ctrl.cancelResizeGesture()}
        style={{ position: "absolute", right: 0, bottom: 0, width: 40, height: 40 }}
        class="items-end justify-end p-2"
      >
        <View class="w-3.5 h-3.5 rounded-br-lg border-r-2 border-b-2 border-primary" />
      </View>
    </View>
  );
}

export function HomeApplianceCard(props: {
  ctrl: HomeController;
  room: () => HomeRoomSection;
  app: () => HomeAppliance;
  placement?: () => PackedBentoTile | undefined;
}) {
  const editingThisRoom = () => props.ctrl.isRoomEditing(props.room().name);
  const activeSpan = (): TileSpan => {
    const p = props.ctrl.resizePreview();
    if (p && p.applianceId === props.app().id) return p.targetSpan;
    return props.app().span;
  };
  const cardView = () => resolveApplianceCardView(props.app(), activeSpan());
  const dims = () => parseSpanDims(activeSpan());
  const effectiveColSpan = () =>
    props.placement?.()?.colSpan ?? (dims().cols === 2 ? Math.min(2, props.ctrl.gridColumns()) : 1);
  const effectiveRowSpan = () => props.placement?.()?.rowSpan ?? dims().rows;
  const trailing = () => cardView().header.trailing;
  const isMovingSelected = () =>
    editingThisRoom() && props.ctrl.movingApplianceId() === props.app().id;
  const isResizingThis = () => props.ctrl.resizePreview()?.applianceId === props.app().id;

  const cardBorderClass = () => {
    if (isResizingThis() || isMovingSelected()) {
      return "rounded-2xl border-2 border-ring bg-card p-3 justify-between overflow-hidden";
    }
    if (editingThisRoom()) {
      return "rounded-2xl border border-dashed border-ring bg-card p-3 justify-between overflow-hidden";
    }
    if (!props.app().online) {
      return "rounded-2xl border border-border/70 bg-card/65 p-3 justify-between";
    }
    return "rounded-2xl border border-border bg-card p-3 justify-between";
  };

  return (
    <View
      style={{
        position: "relative",
        gridColumn: props.placement?.()
          ? `${props.placement()!.colStart} / span ${props.placement()!.colSpan}`
          : `span ${effectiveColSpan()}`,
        gridRow: props.placement?.()
          ? `${props.placement()!.rowStart} / span ${props.placement()!.rowSpan}`
          : `span ${effectiveRowSpan()}`,
        minHeight:
          effectiveRowSpan() === 2 ? BASE_ROW_HEIGHT * 2 + GRID_GAP : BASE_ROW_HEIGHT,
      }}
      class={cardBorderClass()}
    >
      <View class="gap-1.5 flex-1 justify-between">
        <View class="flex-row items-start justify-between gap-2">
          <View
            testID={`home-card-${props.app().id}`}
            role="button"
            accessibilityLabel={`${cardView().header.title} · ${cardView().header.subtitle}`}
            onTouchStart={(e) => {
              if (editingThisRoom()) {
                props.ctrl.startCardDrag(props.room().name, props.app().id, e.pageX, e.pageY);
              }
            }}
            onTouchMove={(e) => {
              if (editingThisRoom()) {
                props.ctrl.moveCardDrag(props.room(), props.app(), e.pageX, e.pageY);
              }
            }}
            onTouchEnd={() => props.ctrl.endCardDrag(props.room().id)}
            onPress={() => {
              if (editingThisRoom()) {
                props.ctrl.handleCardPressInEditMode(props.room(), props.app().id);
              } else {
                props.ctrl.store.setHomeInspectedApplianceId(props.app().id);
              }
            }}
            onLongPress={() => props.ctrl.enterLayoutEditWithCard(props.room().name, props.app().id)}
            class="flex-1 flex-row items-start gap-2.5 active:opacity-75"
            style={{ minWidth: 0 }}
          >
            <ApplianceIcon
              kind={props.app().icon}
              active={props.app().online && props.app().isActive}
              size="md"
            />
            <View class="flex-1 gap-0.5" style={{ minWidth: 0 }}>
              <Text
                class={
                  props.app().online
                    ? "text-foreground text-sm font-semibold"
                    : "text-foreground/75 text-sm font-semibold"
                }
                style={{ numberOfLines: 2 }}
              >
                {cardView().header.title}
              </Text>
              <If when={Boolean(cardView().header.subtitle)}>
                <Text
                  class={
                    props.app().isActive
                      ? "text-foreground text-xs font-medium"
                      : "text-muted-foreground text-xs"
                  }
                  style={{ numberOfLines: 1 }}
                >
                  {cardView().header.subtitle}
                </Text>
              </If>
            </View>
          </View>

          <If when={!editingThisRoom()}>
            <If when={trailing().kind === "power"}>
              <PowerIconButton
                testID={`home-power-${props.app().id}`}
                isOn={
                  trailing().kind === "power" && Boolean((trailing() as { isOn: boolean }).isOn)
                }
                disabled={
                  trailing().kind !== "power" ||
                  !(trailing() as { controllable: boolean }).controllable
                }
                size="sm"
                accessibilityLabel={`${cardView().header.title} ${trailing().kind === "power" && (trailing() as { isOn: boolean }).isOn ? t("powerOff") : t("powerOn")}`}
                onPress={() => {
                  const tr = trailing();
                  if (tr.kind === "power") {
                    props.ctrl.togglePower(tr.entityId, tr.domain, tr.isOn);
                  }
                }}
              />
            </If>
            <If when={trailing().kind === "badge"}>
              <View
                class={
                  trailing().kind === "badge" && (trailing() as { tone: string }).tone === "offline"
                    ? "px-2 py-0.5 rounded-full bg-warning-bg border border-warning-border flex-row items-center gap-1"
                    : trailing().kind === "badge" && (trailing() as { tone: string }).tone === "warning"
                      ? "px-2 py-0.5 rounded-full bg-destructive-bg border border-destructive-border"
                      : "px-2 py-0.5 rounded-full bg-muted border border-border"
                }
              >
                <If
                  when={
                    trailing().kind === "badge" &&
                    (trailing() as { tone: string }).tone === "offline"
                  }
                >
                  <ActionIcon name="cloud_off" tone="warning" size={12} />
                </If>
                <Text
                  class={
                    trailing().kind === "badge" && (trailing() as { tone: string }).tone === "offline"
                      ? "text-warning text-xs font-semibold"
                      : trailing().kind === "badge" && (trailing() as { tone: string }).tone === "warning"
                        ? "text-destructive text-xs font-semibold"
                        : "text-muted-foreground text-xs"
                  }
                >
                  {trailing().kind === "badge" ? (trailing() as { label: string }).label : ""}
                </Text>
              </View>
            </If>
          </If>
        </View>

        <View style={{ pointerEvents: editingThisRoom() ? "none" : "auto" }}>
          <If when={Boolean(cardView().offlineBody)}>
            <If when={props.app().icon === "camera"}>
              <View class="gap-2 mt-1">
                <View
                  class="w-full rounded-xl bg-secondary/70 border border-border/60 items-center justify-center p-3 gap-1.5"
                  style={{
                    minHeight:
                      cardView().span === "2x2" || cardView().span === "1x2" ? 88 : 56,
                  }}
                >
                  <ActionIcon name="cloud_off" tone="muted" size={24} />
                  <Text class="text-foreground/85 text-sm font-semibold">
                    {cardView().offlineBody?.title}
                  </Text>
                  <Text class="text-muted-foreground text-xs">
                    {cardView().offlineBody?.subtitle}
                  </Text>
                </View>
                <If when={Boolean(cardView().offlineBody?.footnote)}>
                  <View class="flex-row items-center gap-1.5 px-0.5">
                    <ActionIcon name="video" tone="muted" size={13} />
                    <Text class="text-muted-foreground text-xs">
                      {cardView().offlineBody?.footnote}
                    </Text>
                  </View>
                </If>
              </View>
            </If>
            <If when={props.app().icon !== "camera"}>
              <View class="items-center justify-center py-2 gap-0.5">
                <Text class="text-muted-foreground text-sm font-medium">
                  {cardView().offlineBody?.title}
                </Text>
                <Text class="text-muted-foreground/75 text-xs">
                  {cardView().offlineBody?.subtitle}
                </Text>
              </View>
            </If>
          </If>
          <If when={!cardView().offlineBody}>
            <If when={props.app().icon === "camera"}>
              <HomeCameraCardBody
                ctrl={props.ctrl}
                room={props.room}
                app={props.app}
                cardView={cardView}
              />
            </If>
            <If when={props.app().archetype === "cycle_appliance"}>
              <HomeCycleCardBody ctrl={props.ctrl} cardView={cardView} />
            </If>
            <If when={props.app().archetype === "climate"}>
              <HomeClimateCardBody ctrl={props.ctrl} app={props.app} cardView={cardView} />
            </If>
            <If when={props.app().archetype === "lighting_power"}>
              <HomeLightCardBody ctrl={props.ctrl} app={props.app} cardView={cardView} />
            </If>
            <If when={props.app().icon === "switch_gang"}>
              <HomeMultiGangCardBody ctrl={props.ctrl} cardView={cardView} />
            </If>
            <If when={(cardView().quickActions?.length ?? 0) > 0}>
              <View class="flex-row items-center gap-1.5 mt-1 flex-wrap">
                <Each of={cardView().quickActions ?? []} key={(act) => act.id}>
                  {(act) => (
                    <Button
                      testID={`home-pet-act-${act().id}`}
                      onPress={() => props.ctrl.triggerAction(act())}
                      class={
                        act().tone === "primary"
                          ? "min-h-8 px-3 rounded-lg bg-primary flex-row items-center justify-center gap-1.5 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                          : "min-h-8 px-2.5 rounded-lg bg-muted border border-border flex-row items-center justify-center gap-1.5 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                      }
                    >
                      <ActionIcon
                        name={resolveActionIconName(act())}
                        tone={act().tone === "primary" ? "primaryFg" : "foreground"}
                        size={13}
                      />
                      <Text
                        class={
                          act().tone === "primary"
                            ? "text-primary-foreground text-xs font-semibold"
                            : "text-foreground text-xs font-medium"
                        }
                      >
                        {act().label}
                      </Text>
                    </Button>
                  )}
                </Each>
              </View>
            </If>
          </If>
        </View>
      </View>

      <If when={editingThisRoom()}>
        <HomeEditHandlesOverlay ctrl={props.ctrl} app={props.app} />
      </If>
    </View>
  );
}
