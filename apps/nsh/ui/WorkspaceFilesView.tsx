import {
  Clipboard, computed, effect, List, platform, resource,
  safeAreaInsets, Scroll, signal, Text, View,
} from "nsh";
import { Button } from "nsh/base";
import { formatDate, t } from "../i18n";
import { nativeErrorReason } from "../runtime/messages";
import type { createAppStore } from "../store";
import { ActionButton } from "./primitives/Button";
import { LoadingIndicator } from "./primitives/Overlay";

function fileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function fileName(path: string) {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function WorkspaceFilesView(props: {
  active: boolean;
  store: Pick<ReturnType<typeof createAppStore>, "workspaceFiles" | "notify">;
  rightInset: () => number;
}) {
  const files = props.store.workspaceFiles;
  const insets = safeAreaInsets();
  const entries = () => files.list()?.entries ?? [];
  const selection = signal("");
  const current = computed(() =>
    entries().find((entry) => entry.virtualPath === selection()) ?? entries()[0],
  );
  const preview = resource(current, (entry) => files.preview(entry.virtualPath));
  // A resource keeps the previous value during a refresh or error. Never
  // display/copy that text under a different file's name.
  const shown = () => preview.state() === "ready" ? preview() : undefined;
  const sharing = signal(false);
  let wasActive = false;
  effect(() => {
    const activated = props.active && !wasActive;
    wasActive = props.active;
    if (activated) void files.refresh();
  });

  async function share() {
    const entry = current();
    if (!entry || sharing()) return;
    sharing.set(true);
    try {
      if (await files.share(entry.virtualPath)) props.store.notify(t("workspaceFileShared"));
    } catch (cause) {
      props.store.notify(nativeErrorReason(cause), { tone: "error" });
    } finally {
      sharing.set(false);
    }
  }

  async function copy() {
    const text = shown()?.content;
    if (!text) return;
    try {
      const status = await Clipboard.writeText(text);
      if (status === "failed") props.store.notify(t("clipboardWriteRejected"), { tone: "error" });
      else props.store.notify(t(status === "written" ? "copied" : "clipboardWriteRequested"));
    } catch (cause) {
      props.store.notify(nativeErrorReason(cause), { tone: "error" });
    }
  }

  const syncStatus = () => {
    switch (files.sync()) {
      case "syncing": return t("workspaceFilesSyncing");
      case "synced": return t("workspaceFilesSynced");
      case "failed": return t("workspaceFilesSyncFailed");
      default: return "";
    }
  };

  return (
    <If
      when={entries().length > 0}
      else={
        <View class="flex-1 items-center justify-center px-5 bg-background">
          <If
            when={files.busy()}
            else={
              <If
                when={Boolean(files.error())}
                else={
                  <Text testID="workspace-files-empty" class="text-muted-foreground text-sm text-center">
                    {t("workspaceFilesEmpty")}
                  </Text>
                }
              >
                <View
                  testID="workspace-files-error"
                  class="w-full max-w-md rounded-xl border border-destructive-border bg-destructive-bg px-4 py-3 items-center gap-3"
                >
                  <Text role="alert" class="text-destructive text-sm text-center">
                    {files.error()}
                  </Text>
                  <ActionButton
                    compact
                    kind="primary"
                    testID="workspace-files-retry-btn"
                    busy={files.busy()}
                    label={t("workspaceFilesRetry")}
                    onPress={() => void files.refresh()}
                  />
                </View>
              </If>
            }
          >
            <LoadingIndicator testID="workspace-files-loading" label={t("workspaceFilesLoading")} />
          </If>
        </View>
      }
    >
      <View class="flex-1 min-h-0 flex-row bg-background">
        <View class="flex-[3.8] min-w-0 min-h-0 border-r border-border">
          <View class="min-h-11 px-3 py-2 gap-1 justify-center shrink-0">
            <Text role="header" class="text-foreground text-sm font-medium">
              {files.list()?.truncated ? t("workspaceFilesRecent") : t("workspaceFilesCount", { total: entries().length })}
            </Text>
            <If when={Boolean(syncStatus())}>
              <Text class={files.error() ? "text-destructive text-xs" : "text-muted-foreground text-xs"}>
                {files.error() ? `${syncStatus()} · ${files.error()}` : syncStatus()}
              </Text>
            </If>
          </View>
          <List
            testID="workspace-files-list"
            class="flex-1 min-h-0"
            contentClass="px-2"
            contentStyle={{ paddingBottom: Math.max(12, insets().bottom) }}
            each={entries()}
            keyExtractor={(entry) => entry.virtualPath}
            estimatedItemSize={64}
          >
            {(entry) => {
              const path = () => entry().virtualPath;
              const selected = () => current()?.virtualPath === path();
              return (
                <Button
                  testID={`workspace-file-row-${path()}`}
                  accessibilityLabel={path()}
                  selected={selected()}
                  onPress={() => selection.set(path())}
                  class={`w-full min-h-16 rounded-xl border px-3 py-2 gap-1 items-start active:opacity-75 transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring ${selected() ? "border-border bg-card" : "border-transparent hover:bg-muted"}`}
                >
                  <View class="w-full flex-row items-center gap-2">
                    <Text class="flex-1 min-w-0 text-foreground text-sm font-medium" style={{ numberOfLines: 1 }}>
                      {fileName(path())}
                    </Text>
                    <Text class="text-muted-foreground text-xs shrink-0" style={{ fontVariant: ["tabular-nums"] }}>
                      {fileSize(entry().sizeBytes)}
                    </Text>
                  </View>
                  <Text class="w-full text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
                    {path().slice(0, path().lastIndexOf("/"))}
                  </Text>
                </Button>
              );
            }}
          </List>
        </View>
        <View class="flex-[6.2] min-w-0 min-h-0 bg-card" style={{ paddingRight: props.rightInset() }}>
          <View class="min-h-12 px-3 py-2 border-b border-border flex-row items-center gap-2 shrink-0">
            <View class="flex-1 min-w-0 gap-1">
              <Text role="header" class="text-foreground text-sm font-semibold" style={{ numberOfLines: 1 }}>
                {fileName(current()?.virtualPath ?? "")}
              </Text>
              <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
                {current() ? formatDate(current()!.modifiedAtMs) : ""}
              </Text>
            </View>
            <If when={Boolean(shown()?.content) && !shown()?.truncated}>
              <ActionButton compact testID="workspace-file-copy-btn" label={t("copy")} onPress={() => void copy()} />
            </If>
            <If when={platform.os === "ios"}>
              <ActionButton
                compact
                kind="primary"
                testID="workspace-file-share-btn"
                busy={sharing()}
                label={t("workspaceFileShare")}
                onPress={() => void share()}
              />
            </If>
          </View>
          <If when={shown()?.truncated}>
            <Text class="px-4 pt-2 text-xs text-muted-foreground">{t("workspaceFileTruncated")}</Text>
          </If>
          <If
            when={Boolean(shown()?.content)}
            else={
              <View class="flex-1 items-center justify-center px-4">
                <If
                  when={preview.loading()}
                  else={
                    <If
                      when={Boolean(preview.error())}
                      else={
                        <Text testID="workspace-file-preview-notice" class="text-sm text-muted-foreground text-center">
                          {t(shown()?.binary ? "workspaceFileBinary" : "workspaceFileEmpty")}
                        </Text>
                      }
                    >
                      <View
                        testID="workspace-file-preview-error"
                        class="w-full max-w-md rounded-xl border border-destructive-border bg-destructive-bg px-4 py-3 items-center gap-3"
                      >
                        <Text role="alert" class="text-destructive text-sm text-center">
                          {nativeErrorReason(preview.error())}
                        </Text>
                        <ActionButton
                          compact
                          kind="primary"
                          testID="workspace-file-preview-retry-btn"
                          busy={preview.loading()}
                          label={t("workspaceFilesRetry")}
                          onPress={() => preview.refetch()}
                        />
                      </View>
                    </If>
                  }
                >
                  <LoadingIndicator testID="workspace-file-preview-loading" label={t("workspaceFilesLoading")} />
                </If>
              </View>
            }
          >
            <Scroll
              testID="workspace-file-preview-scroll"
              class="flex-1 min-h-0"
              contentClass="px-4 py-3"
              contentStyle={{ paddingBottom: insets().bottom + 12 }}
            >
              <View selectable={true}>
                <Text class="text-foreground text-sm font-mono" style={{ lineHeight: 20 }}>
                  {shown()?.content ?? ""}
                </Text>
              </View>
            </Scroll>
          </If>
        </View>
      </View>
    </If>
  );
}
