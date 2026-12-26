import { cleanup, mount } from "nsh";
import { NodeCompat } from "super-looi/native";
import { createWorkspaceFiles } from "./store-workspace";
import { WorkspaceFilesView } from "./ui/WorkspaceFilesView";

function WorkspaceFilesProbe() {
  const native = new NodeCompat();
  cleanup(() => native.close());
  function request(op: string, path: string, data?: number[]) {
    const result = JSON.parse(native.request(JSON.stringify({ op, path, data, recursive: true })));
    if (result.error) throw new Error(result.error);
  }
  request("fs.mkdir", "/workspace");
  request("fs.mkdir", "/home/exports");
  request("fs.write", "/workspace/report.txt", [65, 66, 67]);
  request("fs.write", "/workspace/secret.db", [65]);
  request("fs.write", "/home/exports/export.txt", [88, 89, 90]);
  const store = { workspaceFiles: createWorkspaceFiles(), notify: () => {} };
  return <WorkspaceFilesView active store={store} rightInset={() => 0} />;
}

mount(WorkspaceFilesProbe);
