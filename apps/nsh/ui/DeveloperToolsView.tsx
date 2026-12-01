import { safeAreaInsets, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import type { createAppStore } from "../store";
import { IconButton } from "./Controls";
import { ActionIcon } from "./HomeIcons";
import { ToolRegistryView } from "./ToolRegistryView";

export function DeveloperToolsView(props: {
  store: ReturnType<typeof createAppStore>;
  page: "home" | "registry";
  onOpenRegistry: () => void;
  onBack: () => void;
  cutoutInsets: { left: number; right: number };
}) {
  const safe = safeAreaInsets();
  return (
    <View testID="developer-workspace" class="flex-1 min-h-0 bg-background" style={{
      paddingLeft: safe().left + props.cutoutInsets.left,
      paddingRight: safe().right + props.cutoutInsets.right,
      paddingTop: safe().top, paddingBottom: safe().bottom,
    }}>
      <If when={props.page === "registry"} else={
        <View testID="debug-home" class="flex-1">
          <View class="flex-row items-center gap-3 px-4 py-1.5 border-b border-border bg-card">
            <IconButton testID="close-developer-workspace" icon="back" label={t("back")} onPress={props.onBack} />
            <Text class="text-foreground text-lg font-bold" role="header">{t("devWorkspace")}</Text>
          </View>
          <View class="p-4">
            <Button testID="open-tool-registry" accessibilityLabel={t("devRegistry")} onPress={props.onOpenRegistry}
              class="min-h-16 flex-row items-center gap-3 rounded-xl border border-border bg-card px-4 py-3 active:bg-muted focus:border-ring">
              <View class="flex-1 gap-1">
                <Text class="text-base text-foreground font-semibold">{t("devRegistry")}</Text>
                <Text class="text-sm text-muted-foreground">{t("devRegistrySummary")}</Text>
              </View>
              <ActionIcon name="move_right" size={18} tone="foreground" />
            </Button>
          </View>
        </View>
      }>
        <ToolRegistryView store={props.store} onBack={props.onBack} />
      </If>
    </View>
  );
}
