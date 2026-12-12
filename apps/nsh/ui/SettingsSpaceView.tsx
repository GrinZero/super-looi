import { t, type LanguagePreference } from "../i18n";
import { Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import type {
  AppearancePreference,
  HostSystemPermissionKind,
  HostSystemPermissionState,
  TaskApprovalMode,
  createAppStore,
} from "../store";
import { ActionButton, SelectField, SwitchRow } from "./Controls";
import { AppUpdateCard } from "./AppUpdateCard";
import { ModelSegmentedTabs } from "./ModelPrimitives";

/** Landscape two-column general settings space with restrained hierarchy (single primary focal action). */
export function SettingsSpaceView(props: {
  store: ReturnType<typeof createAppStore>;
}) {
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
    title: "taskApprovalAsk" | "taskApprovalLocalAuto" | "taskApprovalYolo";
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
    { id: "yolo", title: "taskApprovalYolo", description: "taskApprovalYoloDescription" },
  ];

  const effectiveAppearanceLabel = () =>
    props.store.appearance() === "dark"
      ? t("appearanceOptionDark")
      : t("appearanceOptionLight");

  const effectiveLanguageLabel = () =>
    props.store.effectiveLocale() === "en-US" ? "English" : "简体中文";

  const renderAppearanceCard = () => (
    <View class="rounded-2xl border border-border bg-card p-4 gap-3">
      <View class="border-b border-border pb-2.5 gap-1">
        <Text class="text-foreground text-sm font-semibold" role="header">
          {t("appearance")}
        </Text>
        <Text class="text-muted-foreground text-xs">{t("appearanceDescription")}</Text>
      </View>

      <ModelSegmentedTabs<AppearancePreference>
        accessibilityLabel={t("appearance")}
        fullWidth={true}
        value={props.store.appearanceMode()}
        items={appearanceItems()}
        onChange={(next) => props.store.setAppearance(next)}
      />

      <Text class="text-muted-foreground text-xs">
        {t("currentlyActive", { value: effectiveAppearanceLabel() })}
      </Text>
    </View>
  );

  const renderLanguageCard = () => (
    <View class="rounded-2xl border border-border bg-card p-4 gap-3">
      <View class="border-b border-border pb-2.5 gap-1">
        <Text class="text-foreground text-sm font-semibold" role="header">
          {t("language")}
        </Text>
        <Text class="text-muted-foreground text-xs">{t("languageDescription")}</Text>
      </View>

      <SelectField
        testID="language-select"
        accessibilityLabel={t("language")}
        items={languageItems()}
        value={props.store.languagePreference()}
        onChange={(next) => {
          void props.store.setLanguagePreference(next);
        }}
      />

      <Text class="text-muted-foreground text-xs">
        {t("currentlyActive", { value: effectiveLanguageLabel() })}
      </Text>
    </View>
  );

  const renderTaskApprovalCard = () => (
    <View class="rounded-2xl border border-border bg-card p-4 gap-3">
      <View class="border-b border-border pb-2.5 gap-1">
        <Text class="text-foreground text-sm font-semibold" role="header">
          {t("taskApprovalMode")}
        </Text>
        <Text class="text-muted-foreground text-xs">{t("taskApprovalModeDescription")}</Text>
      </View>
      <View class="gap-2">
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
                    ? "min-h-16 rounded-xl border border-ring bg-accent p-3 gap-1 transition-colors duration-150 motion-reduce:transition-none active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
                    : "min-h-16 rounded-xl border border-border bg-muted p-3 gap-1 hover:bg-accent/60 transition-colors duration-150 motion-reduce:transition-none active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
                }
              >
                <Text class="text-foreground text-sm font-semibold">{t(option().title)}</Text>
                <Text class="text-muted-foreground text-xs">{t(option().description)}</Text>
              </Button>
            );
          }}
        </Each>
      </View>
    </View>
  );

  const renderMemoryCard = () => (
    <View testID="settings-memory-card" class="rounded-2xl border border-border bg-card p-4 gap-3">
      <View class="border-b border-border pb-2.5 gap-1">
        <Text class="text-foreground text-sm font-semibold" role="header">
          {t("memorySettings")}
        </Text>
        <Text class="text-muted-foreground text-xs">{t("memorySettingsDescription")}</Text>
      </View>

      <SwitchRow
        testID="memory-dream-toggle"
        label={t("memoryDreamToggleLabel")}
        checked={props.store.memoryDreamEnabled()}
        disabled={!props.store.ready()}
        onChange={(checked) => props.store.setMemoryDreamEnabled(checked)}
      />

      <Text class="text-muted-foreground text-xs">{t("memoryDreamToggleHint")}</Text>
    </View>
  );

  const renderWakeAutoTurnCard = () => (
    <View testID="settings-wake-turn-card" class="rounded-2xl border border-border bg-card p-4 gap-3">
      <View class="border-b border-border pb-2.5 gap-1">
        <Text class="text-foreground text-sm font-semibold" role="header">
          {t("voiceWakeAutoTurnSection")}
        </Text>
        <Text class="text-muted-foreground text-xs">{t("voiceWakeAutoTurnDesc")}</Text>
      </View>

      <SwitchRow
        testID="settings-wake-auto-turn-toggle"
        label={t("voiceWakeAutoTurn")}
        checked={props.store.voiceState().wakeAutoTurnEnabled !== false}
        disabled={!props.store.ready()}
        onChange={(checked) => props.store.setWakeAutoTurnEnabled(checked)}
      />

      <Text class="text-muted-foreground text-xs">{t("voiceWakeAutoTurnHint")}</Text>
    </View>
  );

  const permissionRows: Array<{
    kind: HostSystemPermissionKind;
    title: "systemPermissionCalendar" | "systemPermissionNotification" | "systemPermissionCamera";
    description:
      | "systemPermissionCalendarDesc"
      | "systemPermissionNotificationDesc"
      | "systemPermissionCameraDesc";
  }> = [
    {
      kind: "calendar",
      title: "systemPermissionCalendar",
      description: "systemPermissionCalendarDesc",
    },
    {
      kind: "notification",
      title: "systemPermissionNotification",
      description: "systemPermissionNotificationDesc",
    },
    {
      kind: "camera",
      title: "systemPermissionCamera",
      description: "systemPermissionCameraDesc",
    },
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

  const renderSystemPermissionsCard = () => (
    <View
      testID="settings-system-permissions"
      class="rounded-2xl border border-border bg-card p-4 gap-3"
    >
      <View class="border-b border-border pb-2.5 gap-1">
        <Text class="text-foreground text-sm font-semibold" role="header">
          {t("systemPermissions")}
        </Text>
        <Text class="text-muted-foreground text-xs">{t("systemPermissionsDescription")}</Text>
      </View>
      <View class="gap-2">
        <Each of={permissionRows} key={(row) => row.kind}>
          {(row) => {
            const state = () => props.store.systemPermissions()[row().kind];
            const canTrigger = () => state() !== "granted" && state() !== "unavailable";
            return (
              <View
                testID={`system-permission-${row().kind}`}
                class="rounded-xl border border-border bg-background p-3 flex-row items-center justify-between gap-3"
              >
                <View class="flex-1 min-w-0 gap-0.5">
                  <View class="flex-row items-center gap-2">
                    <View class={permissionDotClass(state())} />
                    <Text class="text-foreground text-xs font-semibold" style={{ numberOfLines: 1 }}>
                      {t(row().title)}
                    </Text>
                    <Text class="text-muted-foreground text-xs shrink-0">
                      · {permissionStatusLabel(state())}
                    </Text>
                  </View>
                  <Text class="text-muted-foreground text-xs">{t(row().description)}</Text>
                </View>
                <If when={canTrigger()}>
                  <ActionButton
                    testID={`system-permission-action-${row().kind}`}
                    compact
                    kind="quiet"
                    label={t(
                      state() === "denied"
                        ? "systemPermissionSettingsBtn"
                        : "systemPermissionGrantBtn",
                    )}
                    onPress={() => {
                      void props.store.requestSystemPermission(row().kind);
                    }}
                  />
                </If>
              </View>
            );
          }}
        </Each>
      </View>
    </View>
  );

  return (
    <View class="flex-1 flex-row gap-3 min-h-0">
      <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
        <Scroll class="flex-1" contentClass="gap-3 pb-6">
          {renderAppearanceCard()}
          {renderSystemPermissionsCard()}
          {renderWakeAutoTurnCard()}
        </Scroll>
      </View>
      <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
        <Scroll class="flex-1" contentClass="gap-3 pb-6">
          <AppUpdateCard store={props.store} />
          {renderLanguageCard()}
          {renderTaskApprovalCard()}
          {renderMemoryCard()}
        </Scroll>
      </View>
    </View>
  );
}
