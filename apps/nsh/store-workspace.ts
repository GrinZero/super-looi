import { platform, signal } from "nsh";
import { WorkspaceFileHost, type WorkspaceFileList } from "super-looi/native";
import { nativeErrorReason } from "./runtime/messages";

/** Shared by the Tasks refresh button and its retained Files page. */
export function createWorkspaceFiles() {
  let instance: WorkspaceFileHost | undefined;
  const host = () => (instance ??= new WorkspaceFileHost());
  const list = signal<WorkspaceFileList | undefined>(undefined);
  const error = signal("");
  const busy = signal(false);
  const sync = signal<"idle" | "syncing" | "synced" | "failed">("idle");

  async function refresh() {
    if (busy()) return;
    busy.set(true);
    error.set("");
    sync.set("idle");
    try {
      const result = await host().list();
      list.set(result);
      if (platform.os === "ios" && result.entries.length > 0) {
        sync.set("syncing");
        await host().syncToFilesApp();
        sync.set("synced");
      }
    } catch (cause) {
      if (sync() === "syncing") sync.set("failed");
      else list.set(undefined);
      error.set(nativeErrorReason(cause));
    } finally {
      busy.set(false);
    }
  }

  return {
    list,
    busy,
    error,
    sync,
    refresh,
    preview: (path: string) => host().readPreview(path),
    share: (path: string) => host().shareFile(path),
  };
}
