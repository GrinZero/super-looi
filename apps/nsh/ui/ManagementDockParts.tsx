import { t } from "../i18n";
import { View } from "nsh";
import { Button } from "nsh/base";
import type { AppSpace } from "../store";
import type { UiIconName } from "./Controls";

/** Concentric geometry for the 48pt floating pill dock: 36pt circular pill + 6pt padding = 48pt capsule. */
export const NAV_ITEM_HEIGHT = 36;
export const NAV_ITEM_GAP = 4;
export const NAV_ITEM_STRIDE = NAV_ITEM_HEIGHT + NAV_ITEM_GAP;

export const NAV_ITEMS: ReadonlyArray<{
  space: AppSpace;
  labelKey: "models" | "home" | "body" | "tasks" | "schedules" | "plugins" | "settings";
  testId: string;
  icon: UiIconName;
}> = [
  { space: "models", labelKey: "models", testId: "nav-models", icon: "spark" },
  { space: "home", labelKey: "home", testId: "nav-home", icon: "home" },
  { space: "body", labelKey: "body", testId: "nav-body", icon: "robot" },
  { space: "tasks", labelKey: "tasks", testId: "nav-tasks", icon: "checkCircle" },
  { space: "schedules", labelKey: "schedules", testId: "nav-schedules", icon: "clock" },
  { space: "plugins", labelKey: "plugins", testId: "nav-plugins", icon: "grid" },
  { space: "settings", labelKey: "settings", testId: "nav-settings", icon: "sliders" },
];

/** Top 44pt circular OLED eye portal aligned with the context bar, with integrated rim runtime LED. */
export function DeckMiniEyePortal(props: { onPress: () => void; ready: () => boolean }) {
  return (
    <View class="relative items-center justify-center">
      <Button
        testID="back-to-face"
        accessibilityLabel={t("backToLooi")}
        accessibilityDescription={
          props.ready() ? t("runtimeStatusReadyDesc") : t("runtimeStatusNotReadyDesc")
        }
        onPress={props.onPress}
        class="w-11 h-11 rounded-full bg-stage-bg border border-stage-pill-border flex-row items-center justify-center gap-1.5 shadow-sm transition duration-150 motion-reduce:transition-none active:scale-[0.94] motion-reduce:active:scale-100 active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
      >
        <View class="w-2 h-2 rounded-full bg-eye-core" accessibilityElementsHidden={true} />
        <View class="w-2 h-2 rounded-full bg-eye-core" accessibilityElementsHidden={true} />
      </Button>
      <View
        testID="runtime-status-indicator"
        accessibilityLabel={
          props.ready() ? t("pluginDependencyReady") : t("runtimeLocalRuntimeIsNotReady")
        }
        style={{ pointerEvents: "none" }}
        class={
          props.ready()
            ? "absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full bg-verified border-2 border-background"
            : "absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full bg-warning border-2 border-background"
        }
      />
    </View>
  );
}
