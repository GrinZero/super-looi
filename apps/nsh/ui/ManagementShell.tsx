import { t } from "../i18n";
import {
  computed,
  createAnimatedValue,
  effect,
  reduceMotion,
  safeAreaInsets,
  Scroll,
  signal,
  Text,
  View,
} from "nsh";
import { Button } from "nsh/base";
import { isDecisionConfigured } from "../runtime/openai-setup";
import type { createAppStore } from "../store";
import { AmbientAura, IconButton, LightToast, UiIcon, type AmbientAuraTone } from "./Controls";
import { DecisionModelSettings } from "./DecisionModelSettings";
import { ManagementContextBar } from "./ManagementContextBar";
import {
  DeckMiniEyePortal,
  NAV_ITEM_GAP,
  NAV_ITEM_HEIGHT,
  NAV_ITEM_STRIDE,
  NAV_ITEMS,
} from "./ManagementDockParts";
import { ModelsSpaceView } from "./ModelsSpaceView";
import { OpenAiSetupGuide } from "./OpenAiSetupGuide";
import { VoiceSpaceView } from "./VoiceSpaceView";
import { HomeSpaceView } from "./HomeSpaceView";
import { BodySpaceView } from "./BodySpaceView";
import { TasksSpaceView } from "./TasksSpaceView";
import { WorkItemsSpaceView } from "./WorkItemsSpaceView";
import { WorkspaceFilesView } from "./WorkspaceFilesView";
import { SchedulesSpaceView } from "./SchedulesSpaceView";
import { PluginsSpaceView } from "./PluginsSpaceView";
import { SettingsSpaceView } from "./SettingsSpaceView";
import { RetainedPage } from "./RetainedPage";

/** Landscape-first Control Deck shell: 72pt icon-first spring dock + luminous horizon context bar + active workspace. */
export function ManagementShell(props: {
  store: ReturnType<typeof createAppStore>;
  cutoutInsets?: { left: number; right: number };
  onInspectToast?: () => void;
  onOpenVoiceTranscript?: () => void;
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

  const activeNavIndex = computed(() => {
    const space = activeSpace();
    const effective = space === "voice" || space === "decisions" ? "models" : space;
    const idx = NAV_ITEMS.findIndex((item) => item.space === effective);
    return idx >= 0 ? idx : 0;
  });

  const navIndicatorY = createAnimatedValue(activeNavIndex() * NAV_ITEM_STRIDE);
  let hasAnimatedNav = false;
  effect(() => {
    const target = activeNavIndex() * NAV_ITEM_STRIDE;
    if (!hasAnimatedNav || reduceMotion()) {
      hasAnimatedNav = true;
      navIndicatorY.set(target);
      return;
    }
    void navIndicatorY.spring(target, { stiffness: 340, damping: 32, mass: 1 });
  });

  const framedSplit = computed(() => inModels() || activeSpace() === "tasks");
  const isPluginsSpace = computed(() => activeSpace() === "plugins");
  const zeroInset = () => 0;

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

  const voiceLive = computed(
    () =>
      typeof props.store.voiceState === "function" &&
      ["connecting", "listening", "speaking"].includes(props.store.voiceState().phase),
  );
  const deckAuraTone = computed<AmbientAuraTone>(() => {
    if (tasksNeedsUser() || scheduleHasWarning()) return "attention";
    if (voiceLive() || runningAgentTaskCount() > 0 || bodyConnected()) return "live";
    return "idle";
  });

  const renderNavButton = (item: (typeof NAV_ITEMS)[number]) => {
    const space = item.space;
    const label = () => t(item.labelKey);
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
        testID={item.testId}
        selected={isSelected()}
        accessibilityLabel={navAccessibilityLabel()}
        hitSlop={{ top: 4, bottom: 4, left: 6, right: 6 }}
        onPress={() => { if (space !== "models" || !inModels()) props.store.openSpace(space); }}
        class="w-9 h-9 rounded-full items-center justify-center transition duration-150 motion-reduce:transition-none active:scale-[0.92] motion-reduce:active:scale-100 active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-card"
        style={{ height: NAV_ITEM_HEIGHT }}
      >
        <View class="w-9 h-9 items-center justify-center relative">
          <UiIcon
            name={item.icon}
            size={18}
            tone={isSelected() ? "foreground" : "muted"}
            strokeWidth={isSelected() ? 2.1 : 1.7}
          />
          {space === "body" ? (
            <If when={bodyConnected()}>
              <View class="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-verified" />
            </If>
          ) : null}
          {space === "home" ? (
            <If when={homeHealthy()}>
              <View class="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-verified" />
            </If>
          ) : null}
          {space === "schedules" ? (
            <>
              <If when={scheduleHasWarning()}>
                <View testID="nav-schedules-warning-dot" class="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-warning" />
              </If>
              <If when={scheduleIsActive()}>
                <View testID="nav-schedules-active-dot" class="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-verified" />
              </If>
            </>
          ) : null}
          {space === "tasks" ? (
            <>
              <If when={tasksNeedsUser()}>
                <View testID="nav-tasks-warning-dot" class="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-warning" />
              </If>
              <If when={!tasksNeedsUser() && runningAgentTaskCount() > 0}>
                <View
                  testID="nav-tasks-running-badge"
                  class="absolute -top-0.5 -right-0.5 min-w-3.5 h-3.5 px-1 rounded-full bg-verified items-center justify-center"
                >
                  <Text class="text-primary-foreground font-bold tabular-nums" style={{ fontSize: 9, lineHeight: 11 }}>
                    {String(runningAgentTaskCount())}
                  </Text>
                </View>
              </If>
              <If when={!tasksNeedsUser() && runningAgentTaskCount() === 0 && tasksIsActive()}>
                <View testID="nav-tasks-active-dot" class="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-verified" />
              </If>
            </>
          ) : null}
          {space === "plugins" ? (
            <>
              <If when={pluginUpdateCount() > 0}>
                <View
                  testID="nav-plugins-update-badge"
                  class="absolute -top-0.5 -right-0.5 min-w-3.5 h-3.5 px-1 rounded-full bg-warning items-center justify-center"
                >
                  <Text class="text-primary-foreground font-bold tabular-nums" style={{ fontSize: 9, lineHeight: 11 }}>
                    {String(pluginUpdateCount())}
                  </Text>
                </View>
              </If>
              <If when={pluginHostUpgradeOnly()}>
                <View
                  testID="nav-plugins-host-upgrade-dot"
                  class="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-warning"
                />
              </If>
            </>
          ) : null}
          {space === "settings" ? (
            <If when={settingsHasUpdate()}>
              <View
                testID="nav-settings-update-dot"
                class="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-warning"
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
          rightInset={zeroInset}
          showOpenAiGuide={() => openAiInstalled() && !allModelsConfigured()}
          onOpenOpenAiGuide={() => openAiGuideOpen.set(true)}
        />
      </RetainedPage>
      <RetainedPage active={activeSpace() === "decisions"}>
        <DecisionModelSettings store={props.store} rightInset={zeroInset} />
      </RetainedPage>
      <RetainedPage active={activeSpace() === "voice"}>
        <VoiceSpaceView
          store={props.store}
          rightInset={zeroInset}
          onOpenTranscript={props.onOpenVoiceTranscript}
        />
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
            <WorkItemsSpaceView store={props.store} rightInset={zeroInset} />
          </RetainedPage>
          <RetainedPage active={props.store.tasksSubView() === "sessions"}>
            <TasksSpaceView
              active={activeSpace() === "tasks" && props.store.tasksSubView() === "sessions"}
              store={props.store}
              rightInset={zeroInset}
            />
          </RetainedPage>
          <RetainedPage active={props.store.tasksSubView() === "files"}>
            <WorkspaceFilesView
              active={activeSpace() === "tasks" && props.store.tasksSubView() === "files"}
              store={props.store}
              rightInset={zeroInset}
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

  const toastItem = () =>
    typeof props.store.managementToastItem === "function"
      ? props.store.managementToastItem()
      : null;
  const toastText = () =>
    toastItem()?.text ??
    (typeof props.store.managementToast === "function"
      ? props.store.managementToast()
      : props.store.toast?.() ?? "");

  return (
    <>
      <View class="flex-1 flex-row bg-background relative overflow-hidden">
        {/* Full-span ambient GPU horizon washing softly across top edge */}
        <AmbientAura
          variant="horizon"
          tone={deckAuraTone()}
          active={activeSpace() !== "face"}
          class="absolute inset-x-0 top-0 h-16 overflow-hidden"
        />

        {/* Left Floating Ornament Rail: 44pt OLED Eye Portal + 48pt Concentric Icon Capsule */}
        <View
          class="shrink-0 items-center"
          style={{
            paddingLeft: Math.max(leftInset(), 12),
            paddingTop: insets().top + 8,
            paddingBottom: Math.max(10, insets().bottom - 6),
          }}
        >
          <DeckMiniEyePortal
            onPress={() => props.store.backToFace()}
            ready={() => props.store.ready()}
          />

          <View class="flex-1 items-center justify-center pt-1.5">
            <View class="rounded-full bg-card border border-border shadow-md p-1.5">
              <Scroll
                scrollbar={false}
                class="w-9"
                style={{ maxHeight: NAV_ITEMS.length * NAV_ITEM_STRIDE - NAV_ITEM_GAP }}
                contentClass="w-9 items-center"
              >
                <View
                  class="w-9 relative"
                  style={{ height: NAV_ITEMS.length * NAV_ITEM_STRIDE - NAV_ITEM_GAP }}
                >
                  <View
                    class="absolute inset-x-0 rounded-full bg-accent border border-deck-hairline"
                    style={{
                      top: 0,
                      height: NAV_ITEM_HEIGHT,
                      transform: [{ translateY: navIndicatorY }],
                      pointerEvents: "none",
                    }}
                  />
                  <View class="w-9" style={{ gap: NAV_ITEM_GAP }}>
                    {NAV_ITEMS.map((item) => renderNavButton(item))}
                  </View>
                </View>
              </Scroll>
            </View>
          </View>
        </View>

        {/* Right Main Workspace */}
        <View class="flex-1 min-w-0 flex flex-col min-h-0 overflow-hidden">
          {/* Borderless Top Context Bar locked to the 44pt Eye Portal centerline */}
          <View
            class="min-h-11 flex-row items-center justify-between gap-3"
            style={{
              paddingLeft: 14,
              paddingTop: insets().top + 8,
              paddingBottom: 6,
              paddingRight: rightInset() + 14,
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
              framedSplit()
                ? inModels()
                  ? "flex-1 min-h-0 relative rounded-2xl border border-border overflow-hidden bg-card"
                  : "flex-1 min-h-0 relative rounded-2xl border border-border overflow-hidden bg-background"
                : "flex-1 min-h-0 relative"
            }
            style={
              framedSplit()
                ? {
                    marginLeft: 14,
                    marginRight: rightInset() + 14,
                    marginTop: 2,
                    marginBottom: Math.max(10, insets().bottom),
                  }
                : isPluginsSpace()
                  ? undefined
                  : {
                      paddingLeft: 14,
                      paddingRight: rightInset() + 14,
                      paddingTop: 2,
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
                <LightToast
                  toast={toastItem()}
                  text={toastText()}
                  onInspect={props.onInspectToast}
                />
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
