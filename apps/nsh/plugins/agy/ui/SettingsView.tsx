import { effect, Scroll, signal, View, windowSize } from "nsh";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type { AgyEffortLevel, AgyPluginCommand, AgyPluginState } from "../contracts";
import { AccountSection } from "./AccountSection";
import { DefaultsAndCliPanel } from "./DefaultsAndCliPanel";

export function AgySettingsView(props: {
  ctx: PluginViewContext<AgyPluginState, AgyPluginCommand>;
}) {
  const defaultModel = signal("");
  const defaultEffort = signal<AgyEffortLevel>("medium");
  const defaultProject = signal("");
  const geminiBaseUrl = signal("https://generativelanguage.googleapis.com");

  const wide = () => windowSize().width >= 600;
  const enabled = () => props.ctx.enabled();

  let syncedKey = "";
  let refreshedOnce = false;

  effect(() => {
    const st = props.ctx.state();
    if (!st) return;
    const nextKey = JSON.stringify([
      props.ctx.pluginId,
      st.defaultModel,
      st.defaultEffort,
      st.defaultProject,
      st.geminiBaseUrl,
    ]);
    if (syncedKey !== nextKey) {
      syncedKey = nextKey;
      defaultModel.set(st.defaultModel ?? "");
      defaultEffort.set(st.defaultEffort ?? "medium");
      defaultProject.set(st.defaultProject ?? "");
      geminiBaseUrl.set(st.geminiBaseUrl || "https://generativelanguage.googleapis.com");
    }
  });

  effect(() => {
    if (enabled() && !refreshedOnce) {
      refreshedOnce = true;
      void props.ctx.refresh();
    }
  });

  return (
    <View class={wide() ? "flex-1 min-h-0 flex-row gap-3.5" : "flex-1 min-h-0 gap-3"}>
      <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
        <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
          <AccountSection
            ctx={props.ctx}
            geminiBaseUrl={geminiBaseUrl}
            setGeminiBaseUrl={(val) => geminiBaseUrl.set(val)}
          />
        </Scroll>
      </View>

      <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
        <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
          <DefaultsAndCliPanel
            ctx={props.ctx}
            defaultModel={defaultModel}
            setDefaultModel={(val) => defaultModel.set(val)}
            defaultEffort={defaultEffort}
            setDefaultEffort={(val) => defaultEffort.set(val)}
            defaultProject={defaultProject}
            setDefaultProject={(val) => defaultProject.set(val)}
            geminiBaseUrl={geminiBaseUrl}
          />
        </Scroll>
      </View>
    </View>
  );
}
