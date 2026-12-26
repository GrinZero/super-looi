import { mount } from "nsh";
import { createWorkspaceFiles } from "./store-workspace";
import { WorkspaceFilesView } from "./ui/WorkspaceFilesView";

function WorkspaceFilesProbe() {
  // Headless NSH has no app data directory. Rust tests exercise the real
  // sandbox and the view receives the same virtual paths and preview shape.
  const documents = new Map([
    ["/workspace/report.txt", "ABC"],
    ["/home/exports/export.txt", "XYZ"],
  ]);
  const workspaceFiles = createWorkspaceFiles();
  workspaceFiles.list.set({
    entries: Array.from(documents, ([virtualPath, text]) => ({
      virtualPath, sizeBytes: text.length, modifiedAtMs: 1000,
    })),
    truncated: false,
  });
  const store = {
    workspaceFiles: {
      ...workspaceFiles,
      refresh: async () => {},
      preview: async (path: string) => ({
        content: documents.get(path) ?? "", binary: false, truncated: false,
      }),
    },
    notify: () => {},
  };
  return <WorkspaceFilesView active store={store} rightInset={() => 0} />;
}

mount(WorkspaceFilesProbe);
