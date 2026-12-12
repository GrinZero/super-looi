import { computed, effect, Scroll, signal, Text, View, type JSX } from "nsh";
import { t } from "../i18n";
import type { AppSpace, createAppStore } from "../store";
import { ActionButton, IconButton } from "./Controls";
import { ModelSegmentedTabs, ModelStatusBadge } from "./ModelPrimitives";
import { PluginsContextBar } from "./PluginsSpaceView";
import { SchedulesContextBar } from "./SchedulesSpaceView";
import { TasksContextBar } from "./WorkItemsSpaceView";

function RetainedContextSlot(props: { active: boolean; children?: JSX.Element }) {
  const active = computed(() => props.active);
  const visited = signal(active());
  let hasVisited = visited();

  effect(() => {
    if (hasVisited) return;
    if (active()) {
      hasVisited = true;
      visited.set(true);
    }
  });

  return (
    <If when={visited()}>
      <View
        class="flex-1 min-w-0 h-11 flex-row items-center"
        style={{ display: active() ? "flex" : "none" }}
      >
        {props.children}
      </View>
    </If>
  );
}

const MODEL_SECTIONS = [
  { space: "models", id: "model-tab-text", label: "textModels" },
  { space: "voice", id: "model-tab-voice", label: "voiceModels" },
  { space: "decisions", id: "model-tab-decision", label: "decisionModels" },
] as const;

/** Unified 48pt top context bar for all management spaces (Models, Home, Body, Tasks, Schedules, Plugins, Settings). */
export function ManagementContextBar(props: {
  store: ReturnType<typeof createAppStore>;
  activeSpace: () => AppSpace;
  inModels: () => boolean;
  activeDecisionReady: () => boolean;
  openAiInstalled: () => boolean;
  allModelsConfigured: () => boolean;
  activeModelSummary: () => string;
  onOpenOpenAiGuide: () => void;
  onNewRule: () => void;
  onAddQuietWindow: () => void;
}) {
  const modelTabsItems = computed(() =>
    MODEL_SECTIONS.map((section) => ({
      value: section.space,
      testID: section.id,
      label: t(section.label),
      showDot: true,
      ready:
        section.space === "models"
          ? Boolean(props.store.llm().active)
          : section.space === "voice"
            ? Boolean(props.store.voiceConfigured?.())
            : props.activeDecisionReady(),
    })),
  );

  const homeTabsItems = computed(() => [
    {
      value: "devices" as const,
      testID: "home-tab-devices",
      label:
        (props.store.homeDashboard?.()?.totalAppliances ?? 0) > 0
          ? `${t("myDevices")} · ${props.store.homeDashboard?.()?.totalAppliances ?? 0}`
          : t("myDevices"),
    },
    {
      value: "services" as const,
      testID: "home-tab-services",
      label: t("serviceBinding"),
      showDot: Boolean(props.store.homeConnection?.()?.healthy),
      ready: Boolean(props.store.homeConnection?.()?.healthy),
    },
  ]);

  const bodyTabsItems = computed(() => [
    {
      value: "real_ble" as const,
      testID: "body-mode-ble",
      label: t("bleDock"),
    },
    {
      value: "simulation" as const,
      testID: "body-mode-sim",
      label: t("simulationMode"),
    },
  ]);

  return (
    <View class="flex-1 min-w-0 h-11 flex-row items-center">
      <RetainedContextSlot active={props.inModels()}>
        <View class="flex-1 min-w-0 h-11 flex-row items-center justify-between gap-3">
          <Scroll
            horizontal={true}
            scrollbar={false}
            class="flex-1 min-w-0 h-11"
            contentClass="flex-row items-center h-11"
          >
            <ModelSegmentedTabs
              accessibilityLabel={t("models")}
              value={props.activeSpace()}
              items={modelTabsItems()}
              onChange={(space) => props.store.openSpace(space)}
            />
          </Scroll>
          <If when={props.openAiInstalled() && !props.allModelsConfigured()}>
            <ActionButton
              compact
              kind="quiet"
              testID="open-openai-guide-btn"
              label={t("openAiGuideTrigger")}
              onPress={props.onOpenOpenAiGuide}
            />
          </If>
          <If when={Boolean(props.activeModelSummary())}>
            <View class="min-w-0 shrink">
              <ModelStatusBadge tone="verified" label={props.activeModelSummary()} />
            </View>
          </If>
        </View>
      </RetainedContextSlot>

      <RetainedContextSlot active={props.activeSpace() === "plugins"}>
        <PluginsContextBar store={props.store} />
      </RetainedContextSlot>

      <RetainedContextSlot active={props.activeSpace() === "home"}>
        <View class="flex-1 min-w-0 h-11 flex-row items-center justify-between gap-2">
          <ModelSegmentedTabs
            accessibilityLabel={t("home")}
            value={props.store.homeSubView() === "services" ? "services" : "devices"}
            items={homeTabsItems()}
            onChange={(value) => props.store.setHomeSubView(value)}
          />
          <View class="flex-row items-center gap-1.5 shrink-0">
            <If
              when={
                props.store.homeSubView() === "services" &&
                props.store.homeConfiguration().mode !== "disabled"
              }
            >
              <ActionButton
                compact
                kind="quiet"
                testID="home-disable"
                label={t("disableHome95")}
                onPress={() => props.store.disableHomeWithUndo()}
              />
            </If>
            <If
              when={
                props.store.homeSubView() === "devices" &&
                props.store.homeConfiguration().mode !== "disabled"
              }
            >
              <IconButton
                testID="home-refresh-btn"
                icon="refresh"
                label={t("refresh")}
                busy={props.store.homeRefreshing()}
                onPress={() => void props.store.refreshHomeDashboard()}
              />
            </If>
          </View>
        </View>
      </RetainedContextSlot>

      <RetainedContextSlot active={props.activeSpace() === "body"}>
        <View class="flex-1 min-w-0 h-11 flex-row items-center justify-between gap-2">
          <ModelSegmentedTabs
            accessibilityLabel={t("body")}
            value={props.store.bodyConfiguration().mode === "simulation" ? "simulation" : "real_ble"}
            items={bodyTabsItems()}
            onChange={(mode) => void props.store.configureBody({ mode })}
          />
          <If when={props.store.bodyConfiguration().mode !== "simulation"}>
            <IconButton
              testID="body-scan-btn"
              icon="scan"
              label={
                props.store.bodyStatus().scanning
                  ? t("scanningNearbyDocks")
                  : t("scanNearbyDocks")
              }
              busy={props.store.bodyStatus().scanning}
              onPress={() => void props.store.scanBodyDevices()}
            />
          </If>
        </View>
      </RetainedContextSlot>

      <RetainedContextSlot active={props.activeSpace() === "tasks"}>
        <TasksContextBar store={props.store} />
      </RetainedContextSlot>

      <RetainedContextSlot active={props.activeSpace() === "schedules"}>
        <SchedulesContextBar
          store={props.store}
          onNewRule={props.onNewRule}
          onAddQuietWindow={props.onAddQuietWindow}
        />
      </RetainedContextSlot>

      <RetainedContextSlot active={props.activeSpace() === "settings"}>
        <View class="flex-row items-center gap-2 flex-1 min-w-0 h-11">
          <Text role="header" class="text-foreground text-sm font-semibold">
            {t("generalSettings")}
          </Text>
        </View>
      </RetainedContextSlot>
    </View>
  );
}
