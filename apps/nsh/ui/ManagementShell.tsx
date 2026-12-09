import { t } from "../i18n";
import { computed, effect, safeAreaInsets, signal, Text, View, Scroll, windowSize, type JSX } from "nsh";
import { Button } from "nsh/base";
import { isDecisionConfigured } from "../runtime/openai-setup";
import type { createAppStore, AppSpace } from "../store";
import { IconButton, LightToast } from "./Controls";
import { DecisionModelSettings } from "./DecisionModelSettings";
import { ModelSegmentedTabs, ModelStatusBadge } from "./ModelPrimitives";
import { ModelsSpaceView } from "./ModelsSpaceView";
import { OpenAiSetupGuide } from "./OpenAiSetupGuide";
import { VoiceSpaceView } from "./VoiceSpaceView";
import { HomeSpaceView } from "./HomeSpaceView";
import { BodySpaceView } from "./BodySpaceView";
import { TasksSpaceView } from "./TasksSpaceView";
import { TasksContextBar, WorkItemsSpaceView } from "./WorkItemsSpaceView";
import { SchedulesContextBar, SchedulesSpaceView } from "./SchedulesSpaceView";
import { PluginsContextBar, PluginsSpaceView } from "./PluginsSpaceView";
import { SettingsSpaceView } from "./SettingsSpaceView";
import { RetainedPage } from "./RetainedPage";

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

export function ManagementShell(props: {
  store: ReturnType<typeof createAppStore>;
  cutoutInsets?: { left: number; right: number };
}) {
  const insets = safeAreaInsets();
  const leftInset = () => insets().left + (props.cutoutInsets?.left ?? 0);
  const rightInset = () => insets().right + (props.cutoutInsets?.right ?? 0);
  const homeModeTab = signal<"direct_miot" | "external_ha" | "simulation">(
    "direct_miot",
  );
  const scheduleCreateRuleNonce = signal(0);
  const scheduleAddQuietNonce = signal(0);
  const openAiGuideOpen = signal(false);

  // Sync homeModeTab only when configured home mode transitions
  let lastSyncedHomeMode = "";
  effect(() => {
    const mode = props.store.homeConfiguration().mode;
    if (mode === lastSyncedHomeMode) return;
    lastSyncedHomeMode = mode;
    if (mode === "external_ha") {
      homeModeTab.set("external_ha");
    } else if (mode === "simulation") {
      homeModeTab.set("simulation");
    } else if (mode === "direct_miot") {
      homeModeTab.set("direct_miot");
    }
  });

  const activeSpace = computed(() => props.store.activeSpace());
  const wide = computed(() => windowSize().width >= 600);

  const contextBarHeight = signal(0);
  const taskBarOffset = signal(0);
  const scrollTaskBar = (delta: number) => {
    if (wide() && activeSpace() === "tasks") {
      taskBarOffset.update((offset) => Math.max(0, Math.min(contextBarHeight(), offset + delta)));
    }
  };

  const modelSections = [
    { space: "models", id: "model-tab-text", label: "textModels" },
    { space: "voice", id: "model-tab-voice", label: "voiceModels" },
    { space: "decisions", id: "model-tab-decision", label: "decisionModels" },
  ] as const;
  const inModels = computed(() => {
    const space = activeSpace();
    return space === "models" || space === "voice" || space === "decisions";
  });
  const edgeToEdge = computed(
    () =>
      inModels() ||
      activeSpace() === "plugins" ||
      (activeSpace() === "tasks" && props.store.tasksSubView() === "checklist"),
  );
  const activeDecisionReady = computed(() =>
    typeof props.store.decisionSettings === "function"
      ? isDecisionConfigured(props.store.decisionSettings())
      : false,
  );
  const openAiInstalled = computed(() =>
    props.store.llm().brands.some((item) => item.brandId === "openai"),
  );
  const allModelsConfigured = computed(
    () =>
      Boolean(props.store.llm().active) &&
      (typeof props.store.voiceConfigured === "function"
        ? props.store.voiceConfigured()
        : false) &&
      activeDecisionReady(),
  );
  const activeModelSummary = computed(() => {
    const space = activeSpace();
    if (space === "models") return props.store.llm().active?.modelId ?? "";
    if (space === "voice") {
      return typeof props.store.voiceConfigured === "function" &&
        props.store.voiceConfigured()
        ? (props.store.voiceProviderLabel?.() ?? "")
        : "";
    }
    if (space === "decisions") {
      const settings = props.store.decisionSettings?.();
      const profile = settings?.profiles.find((item) => item.id === settings.active);
      return profile?.hasKey ? profile.model : "";
    }
    return "";
  });
  const modelTabsItems = computed(() =>
    modelSections.map((section) => ({
      value: section.space,
      testID: section.id,
      label: t(section.label),
      showDot: true,
      ready:
        section.space === "models"
          ? Boolean(props.store.llm().active)
          : section.space === "voice"
            ? Boolean(props.store.voiceConfigured?.())
            : activeDecisionReady(),
    })),
  );
  const scheduleNavStatus = computed(() => {
    if (props.store.pendingScheduleInteractionCount() > 0) return "warning" as const;
    let hasActive = false;
    for (const item of props.store.scheduleRules()) {
      if (item.state === "unconfirmed") return "warning" as const;
      if (item.state === "running" || (item.state === "active" && item.enabled)) {
        hasActive = true;
      }
    }
    return hasActive ? ("active" as const) : ("idle" as const);
  });
  const scheduleHasWarning = computed(() => scheduleNavStatus() === "warning");
  const scheduleIsActive = computed(() => scheduleNavStatus() === "active");
  const activeAgentTasks = computed(() => props.store.activeTasks());
  const runningAgentTaskCount = computed(() => activeAgentTasks().length);
  const tasksNavStatus = computed(() => {
    for (const item of activeAgentTasks()) {
      if (item.state === "awaiting_approval" || item.state === "awaiting_input") {
        return "needs_user" as const;
      }
    }
    let hasActive = runningAgentTaskCount() > 0;
    for (const item of props.store.workItems()) {
      if (item.state === "needs_user") return "needs_user" as const;
      if (item.state === "in_progress" || item.state === "waiting_cloud") {
        hasActive = true;
      }
    }
    return hasActive ? ("active" as const) : ("idle" as const);
  });
  const tasksNeedsUser = computed(() => tasksNavStatus() === "needs_user");
  const tasksIsActive = computed(() => tasksNavStatus() === "active");
  const pluginUpdateCount = computed(() => props.store.availablePluginUpdateCount());
  const pluginHostUpgradeOnly = computed(
    () =>
      pluginUpdateCount() === 0 &&
      props.store.hostUpgradeRequiredPluginCount() > 0,
  );
  const settingsHasUpdate = computed(() => props.store.hasAppUpdateNotice());
  const bodyConnected = computed(() => props.store.bodyStatus().connected);
  const homeHealthy = computed(() => Boolean(props.store.homeConnection()?.healthy));

  const renderNavButton = (
    space: AppSpace,
    label: () => string,
    testId: string,
    rail = false,
  ) => {
    const isSelected = computed(() =>
      space === "models" ? inModels() : activeSpace() === space,
    );
    const widthClass = rail ? "w-full min-h-11 px-1" : "min-h-11 min-w-11 px-1.5";
    const focusRingClass = rail
      ? "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-sidebar"
      : "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card";
    const navAccessibilityLabel = () => {
      if (space === "tasks") {
        if (tasksNeedsUser()) return `${label()} · ${t("workItemStateNeedsUser")}`;
        if (runningAgentTaskCount() > 0) {
          return `${label()} · ${t("taskNavRunningA11y", { count: runningAgentTaskCount() })}`;
        }
        if (tasksIsActive()) return `${label()} · ${t("workItemFilterActive")}`;
      } else if (space === "plugins") {
        const updates = pluginUpdateCount();
        if (updates > 0) {
          return `${label()} · ${t("pluginUpdateAvailableBadge")} ${updates}`;
        }
        if (pluginHostUpgradeOnly()) {
          return `${label()} · ${t("pluginHostUpgradeBadge")}`;
        }
      } else if (space === "settings" && settingsHasUpdate()) {
        return `${label()} · ${t("appUpdateAvailableBadge", { version: props.store.appUpdate().latest?.version ?? "" })}`;
      }
      return label();
    };
    return (
      <Button
        testID={testId}
        selected={isSelected()}
        accessibilityLabel={navAccessibilityLabel()}
        onPress={() => { if (space !== "models" || !inModels()) props.store.openSpace(space); }}
        class={
          isSelected()
            ? `${widthClass} rounded-xl bg-primary items-center justify-center transition-colors duration-150 active:opacity-75 ${focusRingClass}`
            : `${widthClass} rounded-xl items-center justify-center hover:bg-muted transition-colors duration-150 active:opacity-75 ${focusRingClass}`
        }
      >
        <View class="w-full items-center justify-center relative">
          <Text
            class={
              isSelected()
                ? "text-primary-foreground text-xs font-bold text-center"
                : "text-muted-foreground text-xs font-medium text-center"
            }
            style={{ numberOfLines: 1 }}
          >
            {label()}
          </Text>
          {space === "body" ? (
            <If when={bodyConnected()}>
              <View class="absolute -top-1 right-0.5 w-2 h-2 rounded-full bg-verified" />
            </If>
          ) : null}
          {space === "home" ? (
            <If when={homeHealthy()}>
              <View class="absolute -top-1 right-0.5 w-2 h-2 rounded-full bg-verified" />
            </If>
          ) : null}
          {space === "schedules" ? (
            <>
              <If when={scheduleHasWarning()}>
                <View testID="nav-schedules-warning-dot" class="absolute -top-1 right-0.5 w-2 h-2 rounded-full bg-warning" />
              </If>
              <If when={scheduleIsActive()}>
                <View testID="nav-schedules-active-dot" class="absolute -top-1 right-0.5 w-2 h-2 rounded-full bg-verified" />
              </If>
            </>
          ) : null}
          {space === "tasks" ? (
            <>
              <If when={tasksNeedsUser()}>
                <View testID="nav-tasks-warning-dot" class="absolute -top-1 right-0.5 w-2 h-2 rounded-full bg-warning" />
              </If>
              <If when={!tasksNeedsUser() && runningAgentTaskCount() > 0}>
                <View
                  testID="nav-tasks-running-badge"
                  class="absolute -top-1.5 right-0 min-w-4 h-4 px-1 rounded-full bg-verified items-center justify-center"
                >
                  <Text class="text-primary-foreground text-xs font-bold tabular-nums">
                    {String(runningAgentTaskCount())}
                  </Text>
                </View>
              </If>
              <If when={!tasksNeedsUser() && runningAgentTaskCount() === 0 && tasksIsActive()}>
                <View testID="nav-tasks-active-dot" class="absolute -top-1 right-0.5 w-2 h-2 rounded-full bg-verified" />
              </If>
            </>
          ) : null}
          {space === "plugins" ? (
            <>
              <If when={pluginUpdateCount() > 0}>
                <View
                  testID="nav-plugins-update-badge"
                  class="absolute -top-1.5 right-0 min-w-4 h-4 px-1 rounded-full bg-warning items-center justify-center"
                >
                  <Text class="text-primary-foreground text-xs font-bold tabular-nums">
                    {String(pluginUpdateCount())}
                  </Text>
                </View>
              </If>
              <If when={pluginHostUpgradeOnly()}>
                <View
                  testID="nav-plugins-host-upgrade-dot"
                  class="absolute -top-1 right-0.5 w-2 h-2 rounded-full bg-warning"
                />
              </If>
            </>
          ) : null}
          {space === "settings" ? (
            <If when={settingsHasUpdate()}>
              <View
                testID="nav-settings-update-dot"
                class="absolute -top-1 right-0.5 w-2 h-2 rounded-full bg-warning"
              />
            </If>
          ) : null}
        </View>
      </Button>
    );
  };

  const renderContextPillBar = () => (
    <View class="flex-1 min-w-0 h-11 flex-row items-center">
      <RetainedContextSlot active={inModels()}>
        <View class="flex-1 min-w-0 h-11 flex-row items-center justify-between gap-3">
          <Scroll
            horizontal={true}
            scrollbar={false}
            class="flex-1 min-w-0 h-11"
            contentClass="flex-row items-center h-11"
          >
            <ModelSegmentedTabs
              accessibilityLabel={t("models")}
              value={activeSpace()}
              items={modelTabsItems()}
              onChange={(space) => props.store.openSpace(space)}
            />
          </Scroll>
          <If when={openAiInstalled() && !allModelsConfigured()}>
            <Button
              testID="open-openai-guide-btn"
              onPress={() => openAiGuideOpen.set(true)}
              class="min-h-11 px-3 rounded-full border border-border bg-muted flex-row items-center justify-center shrink-0 hover:bg-accent transition-colors duration-150 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
            >
              <Text class="text-foreground text-xs font-medium" style={{ numberOfLines: 1 }}>
                {t("openAiGuideTrigger")}
              </Text>
            </Button>
          </If>
          <If when={wide() && Boolean(activeModelSummary())}>
            <View class="min-w-0 shrink">
              <ModelStatusBadge tone="verified" label={activeModelSummary()} />
            </View>
          </If>
        </View>
      </RetainedContextSlot>
      <RetainedContextSlot active={activeSpace() === "plugins"}>
        <PluginsContextBar store={props.store} />
      </RetainedContextSlot>

      <RetainedContextSlot active={activeSpace() === "home"}>
        <View class="flex-1 min-w-0 h-11 flex-row items-center justify-between gap-2">
          <Scroll
            horizontal={true}
            scrollbar={false}
            class="flex-1 h-11"
            contentClass="flex-row items-center gap-1.5 h-11"
          >
            <Button
              testID="home-tab-devices"
              selected={props.store.homeSubView() === "devices"}
              onPress={() => props.store.setHomeSubView("devices")}
              class={
                props.store.homeSubView() === "devices"
                  ? "min-h-11 px-3 rounded-full bg-primary border border-transparent flex-row items-center gap-1.5 transition-colors duration-150 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
                  : "min-h-11 px-3 rounded-full border border-border bg-muted flex-row items-center gap-1.5 hover:bg-accent transition-colors duration-150 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
              }
            >
              <Text
                class={
                  props.store.homeSubView() === "devices"
                    ? "text-primary-foreground text-xs font-semibold"
                    : "text-muted-foreground text-xs font-medium"
                }
              >
                {props.store.homeDashboard().totalAppliances > 0
                  ? `${t("myDevices")} · ${props.store.homeDashboard().totalAppliances}`
                  : t("myDevices")}
              </Text>
            </Button>

            <Button
              testID="home-tab-services"
              selected={props.store.homeSubView() === "services"}
              onPress={() => props.store.setHomeSubView("services")}
              class={
                props.store.homeSubView() === "services"
                  ? "min-h-11 px-3 rounded-full bg-primary border border-transparent flex-row items-center gap-1.5 transition-colors duration-150 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
                  : "min-h-11 px-3 rounded-full border border-border bg-muted flex-row items-center gap-1.5 hover:bg-accent transition-colors duration-150 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
              }
            >
              <If when={props.store.homeConnection()?.healthy}>
                <View class="w-1.5 h-1.5 rounded-full bg-verified" />
              </If>
              <Text
                class={
                  props.store.homeSubView() === "services"
                    ? "text-primary-foreground text-xs font-semibold"
                    : "text-muted-foreground text-xs font-medium"
                }
              >
                {t("serviceBinding")}
              </Text>
            </Button>
          </Scroll>

          <If
            when={
              props.store.homeSubView() === "services" &&
              props.store.homeConfiguration().mode !== "disabled"
            }
          >
            <Button
              testID="home-disable"
              onPress={() =>
                void props.store.configureHome({ mode: "disabled" })
              }
              class="min-h-11 px-3 rounded-full border border-border bg-muted items-center justify-center shrink-0 hover:bg-accent transition-colors duration-150 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
            >
              <Text class="text-muted-foreground text-xs font-medium">{t("disableHome95")}</Text>
            </Button>
          </If>

          <If
            when={
              props.store.homeSubView() === "devices" &&
              props.store.homeDashboard().totalAppliances > 0
            }
          >
            <View class="flex-row items-center gap-1.5">
              <IconButton
                testID="home-refresh-btn"
                icon="refresh"
                label={t("refresh")}
                busy={props.store.homeRefreshing()}
                onPress={() => void props.store.refreshHomeDashboard()}
              />
            </View>
          </If>
        </View>
      </RetainedContextSlot>

      <RetainedContextSlot active={activeSpace() === "body"}>
        <View class="flex-1 min-w-0 h-11 flex-row items-center justify-between gap-2">
          <Scroll
            horizontal={true}
            scrollbar={false}
            class="flex-1 h-11"
            contentClass="flex-row items-center gap-1.5 h-11"
          >
            <Button
              testID="body-mode-ble"
              selected={props.store.bodyStatus().mode !== "simulation"}
              onPress={() =>
                void props.store.configureBody({ mode: "real_ble" })
              }
              class={
                props.store.bodyStatus().mode !== "simulation"
                  ? "min-h-11 px-3 rounded-full bg-primary border border-transparent items-center justify-center transition-colors duration-150 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
                  : "min-h-11 px-3 rounded-full border border-border bg-muted items-center justify-center hover:bg-accent transition-colors duration-150 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
              }
            >
              <Text
                class={
                  props.store.bodyStatus().mode !== "simulation"
                    ? "text-primary-foreground text-xs font-semibold"
                    : "text-muted-foreground text-xs font-medium"
                }
              >
                {t("bleDock")}
              </Text>
            </Button>
            <Button
              testID="body-mode-sim"
              selected={props.store.bodyStatus().mode === "simulation"}
              onPress={() =>
                void props.store.configureBody({ mode: "simulation" })
              }
              class={
                props.store.bodyStatus().mode === "simulation"
                  ? "min-h-11 px-3 rounded-full bg-primary border border-transparent items-center justify-center transition-colors duration-150 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
                  : "min-h-11 px-3 rounded-full border border-border bg-muted items-center justify-center hover:bg-accent transition-colors duration-150 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
              }
            >
              <Text
                class={
                  props.store.bodyStatus().mode === "simulation"
                    ? "text-primary-foreground text-xs font-semibold"
                    : "text-muted-foreground text-xs font-medium"
                }
              >
                {t("simulationMode")}
              </Text>
            </Button>
          </Scroll>
          <IconButton
            testID="body-scan-btn"
            icon="scan"
            label={props.store.bodyStatus().scanning
              ? t("scanningNearbyDocks")
              : t("scanNearbyDocks")}
            busy={props.store.bodyStatus().scanning}
            onPress={() => void props.store.scanBodyDevices()}
          />
        </View>
      </RetainedContextSlot>

      <RetainedContextSlot active={activeSpace() === "tasks"}>
        <TasksContextBar store={props.store} />
      </RetainedContextSlot>

      <RetainedContextSlot active={activeSpace() === "schedules"}>
        <SchedulesContextBar
          store={props.store}
          onNewRule={() => scheduleCreateRuleNonce.update((n) => n + 1)}
          onAddQuietWindow={() => scheduleAddQuietNonce.update((n) => n + 1)}
        />
      </RetainedContextSlot>

      <RetainedContextSlot active={activeSpace() === "settings"}>
        <View class="flex-row items-center gap-2 flex-1 min-w-0 h-11">
          <Text class="text-foreground text-xs font-semibold">
            {t("generalSettings")}
          </Text>
        </View>
      </RetainedContextSlot>
    </View>
  );

  const renderActiveWorkspace = () => (
    <View class="flex-1 min-h-0">
      <RetainedPage active={activeSpace() === "models"}>
        <ModelsSpaceView
          store={props.store}
          rightInset={rightInset}
          showOpenAiGuide={() => openAiInstalled() && !allModelsConfigured()}
          onOpenOpenAiGuide={() => openAiGuideOpen.set(true)}
        />
      </RetainedPage>
      <RetainedPage active={activeSpace() === "decisions"}>
        <DecisionModelSettings store={props.store} rightInset={rightInset} />
      </RetainedPage>
      <RetainedPage active={activeSpace() === "voice"}>
        <VoiceSpaceView store={props.store} rightInset={rightInset} />
      </RetainedPage>
      <RetainedPage active={activeSpace() === "home"}>
        <HomeSpaceView
          store={props.store}
          modeTab={() => homeModeTab()}
        />
      </RetainedPage>
      <RetainedPage active={activeSpace() === "body"}>
        <BodySpaceView store={props.store} />
      </RetainedPage>
      <RetainedPage active={activeSpace() === "tasks"}>
        <View class="flex-1 min-h-0 relative">
          <RetainedPage active={props.store.tasksSubView() === "checklist"}>
            <WorkItemsSpaceView store={props.store} rightInset={rightInset} />
          </RetainedPage>
          <RetainedPage active={props.store.tasksSubView() === "sessions"}>
            <TasksSpaceView
              active={activeSpace() === "tasks" && props.store.tasksSubView() === "sessions"}
              store={props.store}
              onRevealBar={() => taskBarOffset.set(0)}
              onScrollDelta={scrollTaskBar}
            />
          </RetainedPage>
        </View>
      </RetainedPage>
      <RetainedPage active={activeSpace() === "schedules"}>
        <SchedulesSpaceView
          store={props.store}
          createRuleNonce={() => scheduleCreateRuleNonce()}
          addQuietNonce={() => scheduleAddQuietNonce()}
        />
      </RetainedPage>
      <RetainedPage active={activeSpace() === "plugins"}>
        <PluginsSpaceView store={props.store} rightInset={rightInset} />
      </RetainedPage>
      <RetainedPage active={activeSpace() === "settings"}>
        <SettingsSpaceView store={props.store} />
      </RetainedPage>
    </View>
  );

  return (
    <>
    <If
      when={wide()}
      else={
        // Handheld portrait layout
        <View
          class="flex-1 bg-background"
        >
          {/* Top header */}
          <View
            class="min-h-12 border-b border-border px-3 py-1.5 flex-row items-center justify-between gap-2 bg-card"
            style={{
              paddingTop: insets().top + 6,
              paddingLeft: leftInset() + 12,
              paddingRight: rightInset() + 12,
            }}
          >
            <Button
              testID="back-to-face"
              accessibilityLabel={t("backToLooi")}
              onPress={() => props.store.backToFace()}
              class="min-h-11 px-2.5 rounded-xl bg-stage-bg border border-border flex-row items-center justify-center gap-1 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
            >
              <View class="w-2 h-2 rounded-full bg-eye-core" />
              <View class="w-2 h-2 rounded-full bg-eye-core" />
            </Button>
            {renderContextPillBar()}
            <If
              when={
                !(
                  activeSpace() === "plugins" &&
                  Boolean(props.store.inspectedPluginId())
                )
              }
            >
              <IconButton
                testID="back-btn"
                icon="back"
                label={t("back")}
                kind="outline"
                onPress={() => props.store.goBack()}
              />
            </If>
          </View>

          {/* Main Workspace */}
          <View
            class={
              inModels()
                ? "flex-1 min-h-0 relative bg-background"
                : "flex-1 p-3 min-h-0 relative"
            }
            style={
              inModels()
                ? { paddingLeft: leftInset(), paddingRight: rightInset() }
                : { paddingLeft: leftInset() + 12, paddingRight: rightInset() + 12 }
            }
          >
            {renderActiveWorkspace()}
            <If when={props.store.toast()}>
              <View class="absolute top-2 inset-x-0 items-center pointer-events-none z-30">
                <LightToast text={props.store.toast()} />
              </View>
            </If>
          </View>

          {/* Bottom navigation bar */}
          <View
            class="min-h-14 bg-sidebar border-t border-border flex-row items-center justify-around px-2 py-1"
            style={{
              paddingBottom: insets().bottom + 4,
              paddingLeft: leftInset() + 8,
              paddingRight: rightInset() + 8,
            }}
          >
            {renderNavButton("models", () => t("models"), "nav-models")}
            {renderNavButton("home", () => t("home"), "nav-home")}
            {renderNavButton("body", () => t("body"), "nav-body")}
            {renderNavButton("tasks", () => t("tasks"), "nav-tasks")}
            {renderNavButton("schedules", () => t("schedules"), "nav-schedules")}
            {renderNavButton("plugins", () => t("plugins"), "nav-plugins")}
            {renderNavButton("settings", () => t("settings"), "nav-settings")}
          </View>
        </View>
      }
    >
      {/* Landscape dock layout */}
      <View
        class="flex-1 flex-row bg-background"
      >
        {/* Left Slim Rail */}
        <View
          class="w-20 bg-sidebar border-r border-border pt-2.5 pb-2.5 items-center justify-between"
          style={{
            width: 80 + leftInset(),
            paddingLeft: leftInset(),
            paddingTop: insets().top + 10,
            paddingBottom: insets().bottom + 10,
          }}
        >
          <Button
            testID="back-to-face"
            accessibilityLabel={t("backToLooi")}
            onPress={() => props.store.backToFace()}
            class="w-11 h-11 rounded-xl bg-stage-bg border border-border flex-row items-center justify-center gap-1.5 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-sidebar"
          >
            <View class="w-2 h-2 rounded-full bg-eye-core" />
            <View class="w-2 h-2 rounded-full bg-eye-core" />
          </Button>

          <Scroll
            scrollbar={false}
            class="w-full flex-1 my-1"
            contentClass="w-full px-1.5 gap-1 items-center justify-center grow"
          >
            {renderNavButton("models", () => t("models"), "nav-models", true)}
            {renderNavButton("home", () => t("home"), "nav-home", true)}
            {renderNavButton("body", () => t("body"), "nav-body", true)}
            {renderNavButton("tasks", () => t("tasks"), "nav-tasks", true)}
            {renderNavButton("schedules", () => t("schedules"), "nav-schedules", true)}
            {renderNavButton("plugins", () => t("plugins"), "nav-plugins", true)}
            {renderNavButton("settings", () => t("settings"), "nav-settings", true)}
          </Scroll>

          <View
            accessibilityLabel={
              props.store.ready()
                ? t("pluginDependencyReady")
                : t("runtimeLocalRuntimeIsNotReady")
            }
            class={
              props.store.ready()
                ? "w-2 h-2 rounded-full bg-verified"
                : "w-2 h-2 rounded-full bg-border"
            }
          />
        </View>

        {/* Right Main Workspace */}
        <View class="flex-1 min-w-0 flex flex-col min-h-0 overflow-hidden">
          {/* Top 48pt Context Pill Bar */}
          <View
            class="min-h-12 border-b border-border px-4 py-1.5 flex-row items-center justify-between gap-3 bg-card"
            onLayout={(event) => contextBarHeight.set(event.bounds.size.height)}
            style={{ marginTop: activeSpace() === "tasks" && props.store.tasksSubView() === "sessions" ? -taskBarOffset() : 0, paddingTop: insets().top + 6, paddingRight: rightInset() + 16 }}
          >
            {renderContextPillBar()}
            <If
              when={
                !(
                  activeSpace() === "plugins" &&
                  Boolean(props.store.inspectedPluginId())
                )
              }
            >
              <IconButton
                testID="back-btn"
                icon="back"
                label={t("back")}
                kind="outline"
                onPress={() => props.store.goBack()}
              />
            </If>
          </View>

          {/* Bottom Workspace Body */}
          <View
            class={
              inModels()
                ? "flex-1 min-h-0 relative bg-card"
                : edgeToEdge()
                  ? "flex-1 min-h-0 relative bg-background"
                  : "flex-1 px-3.5 pt-2.5 min-h-0 relative"
            }
            style={
              edgeToEdge()
                ? undefined
                : { paddingRight: rightInset() + 14, paddingBottom: Math.max(10, insets().bottom) }
            }
          >
            {renderActiveWorkspace()}
            <If when={props.store.toast()}>
              <View class="absolute top-2 inset-x-0 items-center pointer-events-none z-30">
                <LightToast text={props.store.toast()} />
              </View>
            </If>
          </View>
        </View>
      </View>
    </If>
    <If when={openAiInstalled()}>
      <OpenAiSetupGuide
        open={() => openAiGuideOpen()}
        onClose={() => openAiGuideOpen.set(false)}
        store={props.store}
      />
    </If>
    </>
  );
}
