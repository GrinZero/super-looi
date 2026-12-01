import { computed, safeAreaInsets, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import type { createAppStore } from "../store";
import { IconButton } from "./Controls";

const channels = [
  { id: "voice", title: "debugVoice" },
  { id: "foreground", title: "debugForeground" },
  { id: "background", title: "debugBackground" },
] as const;

interface InputSchema {
  properties?: Record<string, { type?: string | string[]; description?: string; enum?: unknown[]; anyOf?: unknown[]; oneOf?: unknown[]; items?: unknown; properties?: unknown }>;
  required?: string[];
}

export function DeveloperToolsView(props: {
  store: ReturnType<typeof createAppStore>;
  onClose: () => void;
  cutoutInsets: { left: number; right: number };
}) {
  const safe = safeAreaInsets();
  const inventory = signal(props.store.agentToolInventory());
  const channel = signal<(typeof channels)[number]["id"]>("voice");
  const selectedName = signal("");
  const raw = signal(false);
  const group = computed(() => inventory()[channel()]);
  const tools = computed(() => [...(group()?.tools ?? [])].sort((a, b) => a.name.localeCompare(b.name)));
  const selected = computed(() => tools().find(tool => tool.name === selectedName()) ?? tools()[0]);
  const schema = computed<InputSchema>(() => JSON.parse(selected()?.inputSchema ?? "{}"));
  const fields = computed(() => Object.entries(schema().properties ?? {}));
  const rawDefinition = computed(() => JSON.stringify({
    name: selected()?.name, description: selected()?.description, parameters: schema(),
  }, null, 2));

  return (
    <View testID="developer-workspace" class="flex-1 min-h-0 bg-background" style={{
      paddingLeft: safe().left + props.cutoutInsets.left,
      paddingRight: safe().right + props.cutoutInsets.right,
      paddingTop: safe().top, paddingBottom: safe().bottom,
    }}>
      <View class="flex-row items-center gap-3 px-4 py-1.5 border-b border-border bg-card">
        <IconButton testID="close-developer-workspace" icon="back" label={t("back")} onPress={props.onClose} />
        <Text class="text-foreground text-lg font-bold" role="header">{t("devWorkspace")}</Text>
        <Text class="flex-1 text-muted-foreground text-sm">{t("devRegistry")}</Text>
        <IconButton testID="refresh-agent-tools" icon="refresh" label={t("refresh")}
          onPress={() => inventory.set(props.store.agentToolInventory())} />
      </View>
      <View class="flex-1 min-h-0 flex-row">
        <View class="min-h-0 border-r border-border bg-card" style={{ width: "39%" }}>
          <View class="flex-row gap-1 px-2 py-1 border-b border-border">
            <Each of={[...channels]} key={item => item.id}>
              {item => (
                <Button testID={`debug-channel-${item().id}`} selected={channel() === item().id}
                  onPress={() => { channel.set(item().id); selectedName.set(""); raw.set(false); }}
                  class={channel() === item().id
                    ? "flex-1 min-h-11 items-center justify-center rounded-xl bg-primary"
                    : "flex-1 min-h-11 items-center justify-center rounded-xl active:bg-muted focus:border-ring"}>
                  <Text class={channel() === item().id ? "text-xs text-primary-foreground font-semibold" : "text-xs text-muted-foreground"}>
                    {t(item().title)}
                  </Text>
                </Button>
              )}
            </Each>
          </View>
          <View class="flex-row items-center justify-between px-3 py-2">
            <Text class="text-muted-foreground text-xs">{t(group()?.source === "session" ? "debugSession" : "debugConfigured")}</Text>
            <Text class="text-muted-foreground text-xs">{tools().length}</Text>
          </View>
          <Scroll class="flex-1 min-h-0" contentClass="px-2 pb-2 gap-1">
            <Each of={tools()} key={tool => tool.name}>
              {tool => (
                <Button testID={`inspect-${tool().name}`} selected={selected()?.name === tool().name}
                  onPress={() => { selectedName.set(tool().name); raw.set(false); }}
                  class={selected()?.name === tool().name
                    ? "min-h-11 justify-center px-2.5 rounded-lg bg-secondary"
                    : "min-h-11 justify-center px-2.5 rounded-lg active:bg-muted focus:border-ring"}>
                  <Text class="text-foreground text-xs font-mono">{tool().name}</Text>
                </Button>
              )}
            </Each>
          </Scroll>
        </View>
        <View class="flex-1 min-w-0 min-h-0 bg-background">
          <If when={Boolean(selected())} else={<Text class="p-4 text-muted-foreground">{t(group() ? "debugEmpty" : "debugUnavailable")}</Text>}>
            <Each of={selected() ? [selected()!] : []} key={tool => tool.name}>
              {tool => (
                <Scroll class="flex-1 min-h-0" contentClass="p-4 gap-3">
                  <Text class="text-lg text-foreground font-semibold" role="header">{tool().name}</Text>
                  <If when={Boolean(tool().source || tool().exposure)}>
                    <Text class="text-xs text-muted-foreground font-mono">{[tool().source, tool().exposure].filter(Boolean).join(" · ")}</Text>
                  </If>
                  <View selectable={true}><Text class="text-sm text-foreground">{tool().description}</Text></View>
                  <View class="flex-row items-center justify-between border-t border-border pt-1">
                    <Text class="text-sm text-foreground font-semibold">{t(raw() ? "devRaw" : "devInputs")}</Text>
                    <Button testID="toggle-tool-schema" onPress={() => raw.set(!raw())}
                      class="min-h-11 justify-center px-2 rounded-lg active:bg-muted focus:border-ring">
                      <Text class="text-xs text-primary font-semibold">{t(raw() ? "devFields" : "devRaw")}</Text>
                    </Button>
                  </View>
                  <If when={raw()} else={
                    <View class="gap-2">
                      <If when={fields().length === 0}><Text class="text-sm text-muted-foreground">{t("devNoInputs")}</Text></If>
                      <Each of={fields()} key={entry => entry[0]}>
                        {entry => (
                          <View class="gap-1 border-b border-border pb-2">
                            <View class="flex-row items-center gap-2">
                              <Text class="text-sm text-foreground font-mono font-semibold">{entry()[0]}</Text>
                              <Text class="text-xs text-muted-foreground">
                                {[entry()[1].type, t(schema().required?.includes(entry()[0]) ? "devRequired" : "devOptional")].filter(Boolean).join(" · ")}
                              </Text>
                            </View>
                            <If when={Boolean(entry()[1].description)}>
                              <Text class="text-xs text-muted-foreground">{entry()[1].description}</Text>
                            </If>
                            <If when={Boolean(entry()[1].anyOf || entry()[1].oneOf || entry()[1].items || entry()[1].properties)}>
                              <Text class="text-xs text-muted-foreground font-mono">{JSON.stringify(entry()[1], null, 2)}</Text>
                            </If>
                            <If when={Boolean(entry()[1].enum)}>
                              <Text class="text-xs text-foreground font-mono">{entry()[1].enum?.join(" | ")}</Text>
                            </If>
                          </View>
                        )}
                      </Each>
                    </View>
                  }>
                    <View selectable={true}><Text class="text-xs text-foreground font-mono">{rawDefinition()}</Text></View>
                  </If>
                </Scroll>
              )}
            </Each>
          </If>
        </View>
      </View>
    </View>
  );
}
