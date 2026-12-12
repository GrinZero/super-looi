import { t } from "../i18n";
import { computed, effect, safeAreaInsets, signal, Text, View, Scroll } from "nsh";
import { Button } from "nsh/base";
import { isDecisionConfigured } from "../runtime/openai-setup";
import type { createAppStore, AppSpace } from "../store";
import { IconButton, LightToast } from "./Controls";
import { DecisionModelSettings } from "./DecisionModelSettings";
import { ManagementContextBar } from "./ManagementContextBar";
import { ModelsSpaceView } from "./ModelsSpaceView";
import { OpenAiSetupGuide } from "./OpenAiSetupGuide";
import { VoiceSpaceView } from "./VoiceSpaceView";
import { HomeSpaceView } from "./HomeSpaceView";
import { BodySpaceView } from "./BodySpaceView";
import { TasksSpaceView } from "./TasksSpaceView";
import { WorkItemsSpaceView } from "./WorkItemsSpaceView";
import { SchedulesSpaceView } from "./SchedulesSpaceView";
import { PluginsSpaceView } from "./PluginsSpaceView";
import { SettingsSpaceView } from "./SettingsSpaceView";
import { RetainedPage } from "./RetainedPage";

/** Landscape-first three-zone Management Shell: 80pt left rail + 48pt context bar + active workspace. */
export function ManagementShell(props: {
  store: ReturnType<typeof createAppStore>;
  cutoutInsets?: { left: number; right: number };
  onInspectToast?: () => void;
}) {
  const insets = safeAreaInsets();
  const leftInset = () => insets().left + (props.cutoutInsets?.left ?? 0);
  const rightInset = () => insets().right + (props.cutoutInsets?.right ?? 0);
  const homeModeTab = signal<"direct_miot" | "external_ha" | "simulation">("direct_miot");
  const scheduleCreateRuleNonce = signal(0);
  const scheduleAddQuietNonce = signal(0);
  const openAiGuideOpen = signal(false);

  let lastSyncedHomeMode = "";
  effect(() => {
    const mode = props.store.homeConfiguration().mode;
    if (mode === lastSyncedHomeMode) return;
    lastSyncedHomeMode = mode;
    if (mode === "external_ha" || mode === "simulation" || mode === "direct_miot") {
      homeModeTab.set(mode);
    }
  });

  const activeSpace = computed(() => props.store.activeSpace());

  const inModels = computed(() => {
    const space = activeSpace();
    return space === "models" || space === "voice" || space === "decisions";
  });

  const edgeToEdge = computed(
    () =>
      inModels() ||
      activeSpace() === "plugins" ||
      activeSpace() === "tasks",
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

  const renderNavButton = (space: AppSpace, label: () => string, testId: string) => {
    const isSelected = computed(() =>
      space === "models" ? inModels() : activeSpace() === space,
    );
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
        hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
        onPress={() => {
          if (space !== "models" || !inModels()) props.store.openSpace(space);
        }}
        class={
          isSelected()
            ? "w-full min-h-9 py-1.5 px-1 rounded-xl bg-card border border-border items-center justify-center transition-colors duration-150 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-sidebar"
            : "w-full min-h-9 py-1.5 px-1 rounded-xl border border-transparent items-center justify-center hover:bg-muted transition-colors duration-150 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-sidebar"
        }
      >
        <View class="w-full items-center justify-center relative">
          <Text
            class={
              isSelected()
                ? "text-foreground text-xs font-semibold text-center"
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
                  <Text class="text-switch-thumb text-xs font-bold tabular-nums">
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
                  <Text class="text-switch-thumb text-xs font-bold tabular-nums">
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
        <HomeSpaceView store={props.store} modeTab={() => homeModeTab()} />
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
              rightInset={rightInset}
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

  const toastText = () =>
    typeof props.store.managementToast === "function"
      ? props.store.managementToast()
      : props.store.toast?.() ?? "";

  return (
    <>
      <View class="flex-1 flex-row bg-background">
        {/* Left 80pt Slim Rail */}
        <View
          class="w-20 bg-sidebar border-r border-border items-center justify-between"
          style={{
            width: 80 + leftInset(),
            paddingLeft: leftInset(),
            paddingTop: insets().top + 8,
            paddingBottom: insets().bottom + 8,
          }}
        >
          <Button
            testID="back-to-face"
            accessibilityLabel={t("backToLooi")}
            onPress={() => props.store.backToFace()}
            class="w-11 h-11 rounded-xl bg-stage-bg border border-border flex-row items-center justify-center gap-1.5 transition-opacity duration-150 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-sidebar"
          >
            <View class="w-2 h-2 rounded-full bg-eye-core" />
            <View class="w-2 h-2 rounded-full bg-eye-core" />
          </Button>

          <Scroll
            scrollbar={false}
            class="w-full flex-1 my-1"
            contentClass="w-full px-1.5 gap-0.5 items-center justify-center grow"
          >
            {renderNavButton("models", () => t("models"), "nav-models")}
            {renderNavButton("home", () => t("home"), "nav-home")}
            {renderNavButton("body", () => t("body"), "nav-body")}
            {renderNavButton("tasks", () => t("tasks"), "nav-tasks")}
            {renderNavButton("schedules", () => t("schedules"), "nav-schedules")}
            {renderNavButton("plugins", () => t("plugins"), "nav-plugins")}
            {renderNavButton("settings", () => t("settings"), "nav-settings")}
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
          {/* Top 48pt Context Bar */}
          <View
            class="min-h-12 border-b border-border px-4 py-1.5 flex-row items-center justify-between gap-3 bg-card"
            style={{
              paddingTop: insets().top + 6,
              paddingRight: rightInset() + 16,
            }}
          >
            <ManagementContextBar
              store={props.store}
              activeSpace={activeSpace}
              inModels={inModels}
              activeDecisionReady={activeDecisionReady}
              openAiInstalled={openAiInstalled}
              allModelsConfigured={allModelsConfigured}
              activeModelSummary={activeModelSummary}
              onOpenOpenAiGuide={() => openAiGuideOpen.set(true)}
              onNewRule={() => scheduleCreateRuleNonce.update((n) => n + 1)}
              onAddQuietWindow={() => scheduleAddQuietNonce.update((n) => n + 1)}
            />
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
                : {
                    paddingRight: rightInset() + 14,
                    paddingBottom: Math.max(10, insets().bottom),
                  }
            }
          >
            {renderActiveWorkspace()}
            <If when={Boolean(toastText())}>
              <View
                class="absolute inset-x-0 items-center z-30"
                style={{
                  bottom: Math.max(12, insets().bottom + 8),
                  pointerEvents: "box-none",
                }}
              >
                <LightToast text={toastText()} onInspect={props.onInspectToast} />
              </View>
            </If>
          </View>
        </View>
      </View>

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
