import { LayoutAnimation, reduceMotion, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";
import { ActionIcon } from "./HomeActionIcons";
import { shortRoomLabel, type HomeController } from "./home-actions";

/** Room navigation rail: wide sidebar, collapsed compact rail, and narrow pill bar. */
export function HomeRoomSidebar(props: { ctrl: HomeController }) {
  const dash = () => props.ctrl.dashboard();
  const selected = () => props.ctrl.selectedRoomName();
  const collapsed = () => props.ctrl.overviewCollapsed();
  const wide = () => props.ctrl.isWide();

  return (
    <If
      when={wide()}
      else={
        <If
          when={!collapsed()}
          else={
            <Button
              testID="home-overview-collapse"
              accessibilityLabel={t("expandHomeOverview")}
              onPress={() => {
                if (!reduceMotion()) {
                  LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
                }
                props.ctrl.store.setHomeOverviewCollapsed(false);
              }}
              class="min-h-11 rounded-2xl border border-border bg-card px-3.5 py-2 flex-row items-center justify-between gap-2 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <View class="flex-row items-center gap-2 min-w-0 flex-1">
                <ActionIcon name="sidebar_expand" tone="foreground" size={15} />
                <Text class="text-foreground text-xs font-semibold" style={{ numberOfLines: 1 }}>
                  {selected() === "all" ? t("allRoomsOverview") : selected()}
                </Text>
                <Text class="text-muted-foreground text-xs">
                  ·{" "}
                  {t("activeCountSummary", {
                    active: dash().activeAppliances,
                    total: dash().totalAppliances,
                  })}
                </Text>
              </View>
              <Text class="text-muted-foreground text-xs font-medium">
                {t("expandHomeOverview")}
              </Text>
            </Button>
          }
        >
          <View class="rounded-2xl border border-border bg-card px-2.5 py-1.5 flex-row items-center gap-2">
            <Scroll
              horizontal={true}
              scrollbar={false}
              class="flex-1"
              contentClass="flex-row items-center gap-1.5"
            >
              <Button
                testID="home-room-pill-all"
                selected={selected() === "all"}
                hitSlop={4}
                onPress={() => props.ctrl.store.setHomeSelectedRoom("all")}
                class={
                  selected() === "all"
                    ? "min-h-9 px-3.5 rounded-full bg-accent border border-ring items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                    : "min-h-9 px-3.5 rounded-full bg-muted border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                }
              >
                <Text
                  class={
                    selected() === "all"
                      ? "text-foreground text-xs font-semibold"
                      : "text-muted-foreground text-xs font-medium"
                  }
                >
                  {t("allRoomsOverview")} ({dash().totalAppliances})
                </Text>
              </Button>
              <Each of={dash().rooms} key={(rm) => rm.id}>
                {(rm) => (
                  <Button
                    testID={`home-room-pill-${rm().name}`}
                    selected={selected() === rm().name}
                    hitSlop={4}
                    onPress={() => props.ctrl.store.setHomeSelectedRoom(rm().name)}
                    class={
                      selected() === rm().name
                        ? "min-h-9 px-3.5 rounded-full bg-accent border border-ring items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                        : "min-h-9 px-3.5 rounded-full bg-muted border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                    }
                  >
                    <Text
                      class={
                        selected() === rm().name
                          ? "text-foreground text-xs font-semibold"
                          : "text-muted-foreground text-xs font-medium"
                      }
                    >
                      {rm().name} ({rm().activeCount}/{rm().totalCount})
                    </Text>
                  </Button>
                )}
              </Each>
            </Scroll>

            <Button
              testID="home-overview-collapse"
              accessibilityLabel={t("collapseHomeOverview")}
              hitSlop={4}
              onPress={() => {
                if (!reduceMotion()) {
                  LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
                }
                props.ctrl.store.setHomeOverviewCollapsed(true);
              }}
              class="w-9 h-9 shrink-0 rounded-xl bg-muted border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ActionIcon name="sidebar_collapse" tone="foreground" size={15} />
            </Button>
          </View>
        </If>
      }
    >
      <If
        when={!collapsed()}
        else={
          <View
            class="rounded-2xl border border-border bg-card p-1.5 items-center gap-1 flex-col"
            style={{ width: 56, minHeight: 0 }}
          >
            <Button
              testID="home-overview-collapse"
              accessibilityLabel={t("expandHomeOverview")}
              hitSlop={4}
              onPress={() => {
                if (!reduceMotion()) {
                  LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
                }
                props.ctrl.store.setHomeOverviewCollapsed(false);
              }}
              class="w-10 h-9 shrink-0 rounded-xl bg-muted border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ActionIcon name="sidebar_expand" tone="foreground" size={15} />
            </Button>

            <View class="w-6 h-px bg-border shrink-0" />

            <Scroll class="flex-1 w-full" scrollbar={false} contentClass="items-center gap-1 pb-1.5">
              <Button
                testID="home-room-rail-all"
                selected={selected() === "all"}
                accessibilityLabel={t("allRoomsOverview")}
                hitSlop={4}
                onPress={() => props.ctrl.store.setHomeSelectedRoom("all")}
                class={
                  selected() === "all"
                    ? "w-10 h-9 rounded-xl bg-accent border border-ring items-center justify-center relative active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                    : "w-10 h-9 rounded-xl bg-muted border border-border items-center justify-center relative active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                }
              >
                <Text
                  class={
                    selected() === "all"
                      ? "text-foreground text-xs font-bold"
                      : "text-muted-foreground text-xs font-medium"
                  }
                  style={{ numberOfLines: 1 }}
                >
                  {t("allRoomsShort")}
                </Text>
                <If when={dash().activeAppliances > 0}>
                  <View class="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-verified" />
                </If>
              </Button>

              <Each of={dash().rooms} key={(rm) => rm.id}>
                {(rm) => (
                  <Button
                    testID={`home-room-rail-${rm().name}`}
                    selected={selected() === rm().name}
                    accessibilityLabel={rm().name}
                    hitSlop={4}
                    onPress={() => props.ctrl.store.setHomeSelectedRoom(rm().name)}
                    class={
                      selected() === rm().name
                        ? "w-10 h-9 rounded-xl bg-accent border border-ring items-center justify-center relative active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                        : "w-10 h-9 rounded-xl bg-muted border border-border items-center justify-center relative active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                    }
                  >
                    <Text
                      class={
                        selected() === rm().name
                          ? "text-foreground text-xs font-bold"
                          : "text-muted-foreground text-xs font-medium"
                      }
                      style={{ numberOfLines: 1 }}
                    >
                      {shortRoomLabel(rm().name)}
                    </Text>
                    <If when={rm().activeCount > 0}>
                      <View class="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-verified" />
                    </If>
                  </Button>
                )}
              </Each>
            </Scroll>
          </View>
        }
      >
        <View
          class="rounded-2xl border border-border bg-card p-2.5 gap-2 flex-col"
          style={{ width: 196, minHeight: 0 }}
        >
          <View class="pl-1.5 pr-0.5 flex-row items-center justify-between gap-2">
            <Text class="text-foreground text-xs font-bold flex-1" style={{ numberOfLines: 1 }}>
              {dash().homeName}
            </Text>
            <Button
              testID="home-overview-collapse"
              accessibilityLabel={t("collapseHomeOverview")}
              hitSlop={4}
              onPress={() => {
                if (!reduceMotion()) {
                  LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
                }
                props.ctrl.store.setHomeOverviewCollapsed(true);
              }}
              class="w-9 h-9 rounded-xl bg-muted border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ActionIcon name="sidebar_collapse" tone="foreground" size={16} />
            </Button>
          </View>

          <Scroll class="flex-1" scrollbar={false} contentClass="gap-1.5 pb-2">
            <Button
              testID="home-room-nav-all"
              selected={selected() === "all"}
              onPress={() => props.ctrl.store.setHomeSelectedRoom("all")}
              class={
                selected() === "all"
                  ? "w-full rounded-xl bg-accent border border-ring px-3 py-2 items-start gap-0.5 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                  : "w-full rounded-xl bg-muted border border-border px-3 py-2 items-start gap-0.5 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
              }
            >
              <Text
                class={
                  selected() === "all"
                    ? "text-foreground text-sm font-semibold"
                    : "text-foreground text-sm font-medium"
                }
              >
                {t("allRoomsOverview")}
              </Text>
              <Text class="text-muted-foreground text-xs">
                {t("activeCountSummary", {
                  active: dash().activeAppliances,
                  total: dash().totalAppliances,
                })}
              </Text>
            </Button>

            <Each of={dash().rooms} key={(rm) => rm.id}>
              {(rm) => (
                <Button
                  testID={`home-room-nav-${rm().name}`}
                  selected={selected() === rm().name}
                  onPress={() => props.ctrl.store.setHomeSelectedRoom(rm().name)}
                  class={
                    selected() === rm().name
                      ? "w-full rounded-xl bg-accent border border-ring px-3 py-2 items-start gap-0.5 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                      : "w-full rounded-xl bg-card border border-border px-3 py-2 items-start gap-0.5 active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                  }
                >
                  <View class="w-full flex-row items-center justify-between">
                    <Text
                      class={
                        selected() === rm().name
                          ? "text-foreground text-sm font-semibold"
                          : "text-foreground text-sm font-medium"
                      }
                      style={{ numberOfLines: 1 }}
                    >
                      {rm().name}
                    </Text>
                    <If when={rm().activeCount > 0}>
                      <View class="w-2 h-2 rounded-full bg-verified" />
                    </If>
                  </View>
                  <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
                    {[
                      rm().environment.find((e) => e.key === "temperature")?.value,
                      t("activeCountSummary", {
                        active: rm().activeCount,
                        total: rm().totalCount,
                      }),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </Text>
                </Button>
              )}
            </Each>
          </Scroll>
        </View>
      </If>
    </If>
  );
}
