import { Text, View } from "nsh";
import { Button } from "nsh/base";
import type {
  HomeAppliance,
  HomeRoomSection,
  ResolvedApplianceCardView,
} from "../../generated/looi-ui-shared.js";
import { ActionIcon } from "./HomeActionIcons";
import {
  isCameraStreamLive,
  resolveActionIconName,
  type HomeController,
} from "./home-actions";

export function HomeStageStepTrack(props: {
  stages: () => Array<{ label: string; state: "completed" | "current" | "upcoming" }>;
}) {
  return (
    <View class="flex-1 gap-1.5" style={{ minWidth: 0 }}>
      <View class="flex-row items-center gap-1.5">
        <Each
          of={props.stages().map((step, idx) => ({ ...step, idx }))}
          key={(item) => `${item.idx}:${item.label}`}
        >
          {(item) => (
            <View class="flex-1 gap-1 items-center" style={{ minWidth: 0 }}>
              <View
                class={
                  item().state === "completed"
                    ? "w-full h-1.5 rounded-full bg-verified"
                    : item().state === "current"
                      ? "w-full h-1.5 rounded-full bg-primary"
                      : "w-full h-1.5 rounded-full bg-border"
                }
              />
              <Text
                class={
                  item().state === "current"
                    ? "text-foreground text-xs font-semibold"
                    : item().state === "completed"
                      ? "text-verified text-xs font-medium"
                      : "text-muted-foreground text-xs"
                }
                style={{ numberOfLines: 1 }}
              >
                {item().label}
              </Text>
            </View>
          )}
        </Each>
      </View>
    </View>
  );
}

export function HomeCameraCardBody(props: {
  ctrl: HomeController;
  room: () => HomeRoomSection;
  app: () => HomeAppliance;
  cardView: () => ResolvedApplianceCardView;
}) {
  const cam = () => props.cardView().cameraBody;
  const isLarge = () => props.cardView().span === "2x2";
  const streamLive = () => isCameraStreamLive(props.app());

  return (
    <If when={Boolean(cam())}>
      <View class="gap-2 mt-1">
        <View
          role="button"
          accessibilityLabel={`${props.cardView().header.title} · ${cam()?.statusPillText ?? ""}`}
          onLongPress={() => props.ctrl.enterLayoutEditWithCard(props.room().name, props.app().id)}
          onPress={() => {
            if (props.ctrl.isRoomEditing(props.room().name)) {
              props.ctrl.handleCardPressInEditMode(props.room(), props.app().id);
            } else {
              props.ctrl.store.setHomeInspectedApplianceId(props.app().id);
            }
          }}
          class="w-full rounded-xl bg-secondary border border-border p-2.5 justify-between items-stretch active:opacity-80"
          style={{
            minHeight:
              (isLarge() || props.cardView().span === "1x2") && streamLive()
                ? 104
                : isLarge() || props.cardView().span === "1x2"
                  ? 76
                  : 54,
          }}
        >
          <View class="flex-row items-center justify-between gap-2 w-full">
            <View class="flex-row items-center gap-1.5 px-2 py-0.5 rounded-full bg-card border border-border">
              <View
                class={
                  streamLive()
                    ? "w-2 h-2 rounded-full bg-verified"
                    : "w-2 h-2 rounded-full bg-muted-foreground"
                }
              />
              <Text class="text-foreground text-xs font-semibold">
                {cam()?.statusPillText}
              </Text>
            </View>
            <If when={Boolean(cam()?.resolutionBadge)}>
              <Text class="text-muted-foreground text-xs font-medium">
                {cam()?.resolutionBadge}
              </Text>
            </If>
          </View>

          <View class="flex-row items-center justify-between gap-2 mt-1.5 w-full">
            <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
              <ActionIcon name="shield" tone="muted" size={13} />
              <Text
                class="text-muted-foreground text-xs flex-1"
                style={{ numberOfLines: 1 }}
              >
                {cam()?.footnoteText}
              </Text>
            </View>
            <If when={Boolean(cam()?.storageBadge)}>
              <Text class="text-muted-foreground text-xs shrink-0">
                {cam()?.storageBadge}
              </Text>
            </If>
          </View>
        </View>

        <If when={(cam()?.featureToggles.length ?? 0) > 0}>
          <View class="flex-row items-center gap-1.5 flex-wrap">
            <Each of={cam()?.featureToggles ?? []} key={(tog) => tog.id}>
              {(tog) => (
                <Button
                  testID={`home-cam-tog-${tog().id}`}
                  disabled={!tog().controllable}
                  selected={tog().isOn}
                  onPress={() => props.ctrl.togglePower(tog().entityId, tog().domain, tog().isOn)}
                  class={
                    tog().isOn
                      ? "min-h-8 px-2.5 rounded-lg bg-verified-bg border border-verified-border flex-row items-center justify-center gap-1 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                      : "min-h-8 px-2.5 rounded-lg bg-muted border border-border flex-row items-center justify-center gap-1 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                  }
                >
                  <Text
                    class={
                      tog().isOn
                        ? "text-verified text-xs font-semibold"
                        : "text-foreground text-xs font-medium"
                    }
                  >
                    {tog().label}
                  </Text>
                </Button>
              )}
            </Each>
          </View>
        </If>
      </View>
    </If>
  );
}

export function HomeVacuumCardBody(props: {
  ctrl: HomeController;
  cardView: () => ResolvedApplianceCardView;
}) {
  const vacBody = () => props.cardView().vacuumBody;

  return (
    <If when={Boolean(vacBody())}>
      <View class="gap-2 mt-1">
        <If when={(vacBody()?.actions.length ?? 0) > 0}>
          <View class="flex-row items-center gap-1.5 flex-wrap">
            <Each of={vacBody()?.actions ?? []} key={(act) => act.id}>
              {(act) => (
                <Button
                  testID={`home-vac-act-${act().id}`}
                  onPress={() => props.ctrl.triggerAction(act())}
                  class={
                    act().tone === "primary"
                      ? "min-h-8 px-2.5 rounded-lg bg-primary flex-row items-center justify-center gap-1 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                      : "min-h-8 px-2.5 rounded-lg bg-muted border border-border flex-row items-center justify-center gap-1 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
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

        <If when={Boolean(vacBody()?.fallbackStages)}>
          <View class="rounded-xl bg-muted border border-border px-3 py-2 flex-row items-center">
            <HomeStageStepTrack stages={() => vacBody()?.fallbackStages ?? []} />
          </View>
        </If>

        <If when={(vacBody()?.consumables.length ?? 0) > 0}>
          <View class="flex-row items-center gap-1.5 flex-wrap">
            <Each of={vacBody()?.consumables ?? []} key={(c) => c.id}>
              {(c) => (
                <View class="px-2 py-1 rounded-lg bg-muted border border-border flex-row items-center gap-1">
                  <Text class="text-muted-foreground text-xs">
                    {c().label.replace(/寿命|life/gi, "").trim()}
                  </Text>
                  <Text class="text-foreground text-xs font-semibold">{c().percent}%</Text>
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>
    </If>
  );
}

export function HomeCycleCardBody(props: {
  ctrl: HomeController;
  cardView: () => ResolvedApplianceCardView;
}) {
  const cycleBody = () => props.cardView().cycleBody;
  const isTallOnly = () => props.cardView().span === "1x2";

  return (
    <If
      when={Boolean(props.cardView().vacuumBody)}
      else={
        <If when={Boolean(cycleBody())}>
          <View class="gap-2 mt-1">
            <View
              class={
                isTallOnly()
                  ? "gap-2 rounded-xl bg-muted border border-border px-2.5 py-2"
                  : "flex-row items-center justify-between gap-3 rounded-xl bg-muted border border-border px-3 py-2"
              }
            >
              <If when={Boolean(cycleBody()?.primaryReadout)}>
                <View class="gap-0.5 shrink-0">
                  <Text class="text-foreground text-base font-bold">
                    {cycleBody()?.primaryReadout?.value}
                  </Text>
                  <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
                    {cycleBody()?.primaryReadout?.caption}
                  </Text>
                </View>
              </If>

              <If when={(cycleBody()?.stages.length ?? 0) > 1}>
                <HomeStageStepTrack stages={() => cycleBody()?.stages ?? []} />
              </If>
            </View>

            <If when={(cycleBody()?.actions.length ?? 0) > 0}>
              <View class="flex-row items-center gap-1.5 flex-wrap">
                <Each of={cycleBody()?.actions ?? []} key={(act) => act.id}>
                  {(act) => (
                    <Button
                      testID={`home-cycle-act-${act().id}`}
                      onPress={() => props.ctrl.triggerAction(act())}
                      class={
                        act().tone === "primary"
                          ? "min-h-8 px-2.5 rounded-lg bg-primary flex-row items-center justify-center gap-1 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                          : "min-h-8 px-2.5 rounded-lg bg-muted border border-border flex-row items-center justify-center gap-1 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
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
          </View>
        </If>
      }
    >
      <HomeVacuumCardBody ctrl={props.ctrl} cardView={props.cardView} />
    </If>
  );
}
