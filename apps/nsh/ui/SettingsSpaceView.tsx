import { t, type LanguagePreference } from "../i18n";
import { platform, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type {
  AppearancePreference,
  HostSystemPermissionKind,
  HostSystemPermissionState,
  TaskApprovalMode,
  createAppStore,
} from "../store";
import { ActionButton, DeckSection, SelectField, SwitchRow, UiIcon } from "./Controls";
import { AppUpdateCard } from "./AppUpdateCard";
import { ModelSegmentedTabs } from "./ModelPrimitives";

/** Minimalist two-column preferences deck with zero sandwich descriptions or redundant state restatements. */
export function SettingsSpaceView(props: {
  store: ReturnType<typeof createAppStore>;
}) {
  const requestingPermission = signal<HostSystemPermissionKind | null>(null);

  const appearanceItems = () => [
    {
      value: "system" as AppearancePreference,
      testID: "appearance-system",
      label: t("systemDefault"),
    },
    {
      value: "light" as AppearancePreference,
      testID: "appearance-light",
      label: t("appearanceOptionLight"),
    },
    {
      value: "dark" as AppearancePreference,
      testID: "appearance-dark",
      label: t("appearanceOptionDark"),
    },
  ];

  const languageItems = (): Array<{
    value: LanguagePreference;
    title: string;
  }> => [
    { value: "system", title: t("systemDefault") },
    { value: "zh-CN", title: "简体中文" },
    { value: "en-US", title: "English" },
  ];

  const approvalOptions: Array<{
    id: TaskApprovalMode;
    title: "taskApprovalAsk" | "taskApprovalLocalAuto" | "taskApprovalFullAuto";
    description:
      | "taskApprovalAskDescription"
      | "taskApprovalLocalAutoDescription"
      | "taskApprovalYoloDescription";
  }> = [
    { id: "ask", title: "taskApprovalAsk", description: "taskApprovalAskDescription" },
    {
      id: "local_auto",
      title: "taskApprovalLocalAuto",
      description: "taskApprovalLocalAutoDescription",
    },
    { id: "yolo", title: "taskApprovalFullAuto", description: "taskApprovalYoloDescription" },
  ];

  const permissionRows: Array<{
    kind: HostSystemPermissionKind;
    title: "systemPermissionCalendar" | "systemPermissionNotification" | "systemPermissionCamera";
  }> = [
    { kind: "calendar", title: "systemPermissionCalendar" },
    { kind: "notification", title: "systemPermissionNotification" },
    { kind: "camera", title: "systemPermissionCamera" },
  ];

  const permissionDotClass = (state: HostSystemPermissionState) => {
    if (state === "granted") return "w-2 h-2 rounded-full bg-verified shrink-0";
    if (state === "write_only" || state === "read_only" || state === "undetermined") {
      return "w-2 h-2 rounded-full bg-warning shrink-0";
    }
    if (state === "denied") return "w-2 h-2 rounded-full bg-destructive shrink-0";
    return "w-2 h-2 rounded-full bg-subtle-text shrink-0";
  };

  const permissionStatusLabel = (state: HostSystemPermissionState) => {
    switch (state) {
      case "granted":
        return t("systemPermissionGranted");
      case "write_only":
      case "read_only":
        return t("systemPermissionLimited");
      case "denied":
        return t("systemPermissionDenied");
      case "undetermined":
        return t("systemPermissionUndetermined");
      case "unavailable":
      default:
        return t("systemPermissionUnavailable");
    }
  };

  const renderDisplayCard = () => (
    <DeckSection>
      <View class="gap-2">
        <View class="flex-row items-center gap-2">
          <UiIcon name="moon" size={14} tone="muted" strokeWidth={1.8} />
          <Text class="text-foreground text-sm font-semibold" role="header">
            {t("appearance")}
          </Text>
        </View>
        <ModelSegmentedTabs<AppearancePreference>
          accessibilityLabel={t("appearance")}
          fullWidth={true}
          value={props.store.appearanceMode()}
          items={appearanceItems()}
          onChange={(next) => props.store.setAppearance(next)}
        />
      </View>

      <View class="border-t border-border pt-3 gap-2">
        <View class="flex-row items-center gap-2">
          <UiIcon name="globe" size={14} tone="muted" strokeWidth={1.8} />
          <Text class="text-foreground text-sm font-semibold" role="header">
            {t("language")}
          </Text>
        </View>
        <SelectField
          compact={true}
          testID="language-select"
          accessibilityLabel={t("language")}
          items={languageItems()}
          value={props.store.languagePreference()}
          onChange={(next) => {
            void props.store.setLanguagePreference(next);
          }}
        />
      </View>
    </DeckSection>
  );

  const renderSystemPermissionsCard = () => (
    <DeckSection
      testID="settings-system-permissions"
      title={t("systemPermissions")}
      trailing={<UiIcon name="shield" size={14} tone="muted" strokeWidth={1.8} />}
    >
      <View class="gap-1.5">
        <Each of={permissionRows} key={(row) => row.kind}>
          {(row) => {
            const state = () => props.store.systemPermissions()[row().kind];
            const canTrigger = () => state() !== "granted" && state() !== "unavailable";
            return (
              <View
                testID={`system-permission-${row().kind}`}
                class="min-h-11 rounded-xl bg-background px-3 py-1.5 flex-row items-center justify-between gap-2"
              >
                <View class="flex-row items-center gap-2 flex-1 min-w-0">
                  <View class={permissionDotClass(state())} />
                  <Text class="text-foreground text-xs font-medium" style={{ numberOfLines: 1 }}>
                    {t(row().title)}
                  </Text>
                  <Text class="text-muted-foreground text-xs shrink-0">
                    {permissionStatusLabel(state())}
                  </Text>
                </View>
                <If when={canTrigger()}>
                  <ActionButton
                    testID={`system-permission-action-${row().kind}`}
                    compact
                    kind="quiet"
                    busy={requestingPermission() === row().kind}
                    disabled={requestingPermission() !== null}
                    label={
                      state() === "denied" || state() === "read_only" || state() === "write_only"
                        ? t("systemPermissionSettingsBtn")
                        : t("systemPermissionGrantBtn")
                    }
                    onPress={() => {
                      const kind = row().kind;
                      const currentState = state();
                      if (
                        currentState === "denied" ||
                        currentState === "read_only" ||
                        currentState === "write_only"
                      ) {
                        void props.store.openSystemSettingsFor(kind);
                        return;
                      }
                      requestingPermission.set(kind);
                      void props.store.requestSystemPermission(kind).finally(() => {
                        requestingPermission.set(null);
                      });
                    }}
                  />
                </If>
              </View>
            );
          }}
        </Each>
        <If when={platform.os === "android"}>
          <ActionButton
            testID="phone-control-settings"
            kind="quiet"
            label={t("phoneControlSettings")}
            onPress={() => void props.store.openSystemSettingsFor("phone")}
          />
        </If>
        <If when={platform.os === "ios"}>
          <Text class="text-muted-foreground text-xs">{t("phoneControlUnavailable")}</Text>
        </If>
      </View>
    </DeckSection>
  );

  const renderTaskApprovalCard = () => (
    <DeckSection title={t("taskApprovalMode")}>
      <View class="gap-1.5">
        <Each of={approvalOptions} key={(option) => option.id}>
          {(option) => {
            const selected = () => props.store.taskApprovalMode() === option().id;
            return (
              <Button
                testID={`task-approval-${option().id}`}
                selected={selected()}
                accessibilityLabel={`${t(option().title)} · ${t(option().description)}`}
                onPress={() => props.store.setTaskApprovalMode(option().id)}
                class={
                  selected()
                    ? "min-h-12 rounded-xl border border-ring bg-accent px-3 py-2 gap-0.5 transition-colors duration-150 motion-reduce:transition-none active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
                    : "min-h-12 rounded-xl border border-transparent bg-muted px-3 py-2 gap-0.5 hover:bg-accent/60 transition-colors duration-150 motion-reduce:transition-none active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
                }
              >
                <Text class="text-foreground text-sm font-semibold">{t(option().title)}</Text>
                <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
                  {t(option().description)}
                </Text>
              </Button>
            );
          }}
        </Each>
      </View>
      <If when={props.store.activeTasks().length > 0}>
        <Text class="text-muted-foreground text-xs">{t("taskApprovalRunningHint")}</Text>
      </If>
    </DeckSection>
  );

  const renderIntelligenceCard = () => (
    <DeckSection
      testID="settings-memory-card"
      title={t("memorySettings")}
      trailing={
        <ActionButton
          testID="memory-view-activity-btn"
          compact
          kind="quiet"
          label={t("memoryViewActivityBtn")}
          onPress={() => {
            props.store.setTasksSubView("sessions");
            props.store.openSpace("tasks");
          }}
        />
      }
    >
      <SwitchRow
        variant="flat"
        showDivider={true}
        testID="memory-dream-toggle"
        label={t("memoryDreamToggleLabel")}
        checked={props.store.memoryDreamEnabled()}
        disabled={!props.store.ready()}
        onChange={(checked) => props.store.setMemoryDreamEnabled(checked)}
      />
      <View testID="settings-wake-turn-card">
        <SwitchRow
          variant="flat"
          showDivider={false}
          testID="settings-wake-auto-turn-toggle"
          label={t("voiceWakeAutoTurn")}
          checked={props.store.voiceState().wakeAutoTurnEnabled !== false}
          disabled={!props.store.ready()}
          onChange={(checked) => props.store.setWakeAutoTurnEnabled(checked)}
        />
      </View>
    </DeckSection>
  );

  return (
    <View class="flex-1 flex-row gap-3.5 min-h-0">
      <View class="flex-1 min-w-0 min-h-0">
        <Scroll class="flex-1 min-h-0" contentClass="gap-3 pb-3">
          {renderDisplayCard()}
          {renderSystemPermissionsCard()}
          <AppUpdateCard store={props.store} />
        </Scroll>
      </View>
      <View class="flex-1 min-w-0 min-h-0">
        <Scroll class="flex-1 min-h-0" contentClass="gap-3 pb-3">
          {renderTaskApprovalCard()}
          {renderIntelligenceCard()}
        </Scroll>
      </View>
    </View>
  );
}
