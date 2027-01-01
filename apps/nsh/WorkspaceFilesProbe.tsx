import { locale, mount, View } from "nsh";
import { bindLocale, resolveLocale } from "./i18n";
import { createWorkspaceFiles } from "./store-workspace";
import { ActionButton } from "./ui/primitives/Button";
import { WorkspaceFilesView } from "./ui/WorkspaceFilesView";

function WorkspaceFilesProbe() {
  bindLocale(() => resolveLocale("system", locale()));
  // Headless NSH has no app data directory. Rust tests exercise the real
  // sandbox and the view receives the same virtual paths and preview shape.
  const documents = new Map([
    ["/workspace/report.txt", "ABC"],
    ["/home/exports/export.txt", "XYZ"],
  ]);
  const initialList = {
    entries: Array.from(documents, ([virtualPath, text]) => ({
      virtualPath, sizeBytes: text.length, modifiedAtMs: 1000,
    })),
    truncated: false,
  };
  const workspaceFiles = createWorkspaceFiles();
  workspaceFiles.list.set(initialList);

  let nextRefreshRecovers = false;
  let failNextPreview = false;
  let holdNextPreview = false;
  let resolveHeldPreview: (() => void) | undefined;

  const store = {
    workspaceFiles: {
      ...workspaceFiles,
      refresh: async () => {
        if (!nextRefreshRecovers) return;
        nextRefreshRecovers = false;
        workspaceFiles.busy.set(true);
        workspaceFiles.error.set("");
        workspaceFiles.list.set(initialList);
        workspaceFiles.busy.set(false);
      },
      preview: async (path: string) => {
        if (failNextPreview) {
          failNextPreview = false;
          throw new Error("preview failed");
        }
        if (holdNextPreview) {
          holdNextPreview = false;
          await new Promise<void>((resolve) => {
            resolveHeldPreview = resolve;
          });
          resolveHeldPreview = undefined;
        }
        return {
          content: documents.get(path) ?? "", binary: false, truncated: false,
        };
      },
    },
    notify: () => {},
  };

  return (
    <View class="flex-1 min-h-0">
      <View class="flex-row gap-1 px-2 py-1 shrink-0">
        <ActionButton
          compact
          testID="probe-list-loading"
          label="List loading"
          onPress={() => {
            workspaceFiles.list.set(undefined);
            workspaceFiles.error.set("");
            workspaceFiles.busy.set(true);
          }}
        />
        <ActionButton
          compact
          testID="probe-list-error"
          label="List error"
          onPress={() => {
            nextRefreshRecovers = true;
            workspaceFiles.list.set(undefined);
            workspaceFiles.busy.set(false);
            workspaceFiles.error.set("list failed");
          }}
        />
        <ActionButton
          compact
          testID="probe-list-empty"
          label="List empty"
          onPress={() => {
            workspaceFiles.list.set({ entries: [], truncated: false });
            workspaceFiles.error.set("");
            workspaceFiles.busy.set(false);
          }}
        />
        <ActionButton
          compact
          testID="probe-preview-error"
          label="Preview error"
          onPress={() => {
            failNextPreview = true;
          }}
        />
        <ActionButton
          compact
          testID="probe-preview-loading"
          label="Preview loading"
          onPress={() => {
            holdNextPreview = true;
          }}
        />
        <ActionButton
          compact
          testID="probe-preview-resolve"
          label="Resolve preview"
          onPress={() => {
            resolveHeldPreview?.();
          }}
        />
      </View>
      <WorkspaceFilesView active store={store} rightInset={() => 0} />
    </View>
  );
}

mount(WorkspaceFilesProbe);
