import { expect, open, test } from "nsh/test";

test("Tasks exposes the Files page and its refresh action in landscape", async () => {
  const app = await open("./App.tsx", { width: 844, height: 390, locale: "zh-CN" });
  await app.waitFor("connection-settings");
  await app.press("connection-settings");
  await app.waitFor("nav-tasks");
  await app.press("nav-tasks");
  await app.waitFor("tasks-tab-files");
  await app.press("tasks-tab-files");
  await app.waitFor("refresh-tasks-btn");
  await app.press("refresh-tasks-btn");
  await app.waitFor("tasks-tab-checklist");
});

test("Workspace switches between previews from both file roots", async () => {
  const app = await open("./WorkspaceFilesProbe.tsx", { width: 844, height: 390 });
  const report = "workspace-file-row-/workspace/report.txt";
  const exported = "workspace-file-row-/home/exports/export.txt";
  await app.waitFor(report);
  await app.waitFor(exported);
  await app.press(report);
  await app.waitUntil(() => app.texts().includes("ABC"));
  await app.press(exported);
  await app.waitUntil(() => app.texts().includes("XYZ"));
  expect(app.texts().includes("ABC")).toBe(false);
});

test("Workspace list shows loading indicator, empty state, and error card with retry", async () => {
  const app = await open("./WorkspaceFilesProbe.tsx", { width: 844, height: 390, locale: "en-US" });
  const report = "workspace-file-row-/workspace/report.txt";
  await app.waitFor(report);

  await app.press("probe-list-loading");
  await app.waitFor("workspace-files-loading");
  expect(app.texts()).toContain("Reading…");

  await app.press("probe-list-empty");
  await app.waitFor("workspace-files-empty");
  expect(app.texts()).toContain("No files to show in the workspace or exports yet");

  await app.press("probe-list-error");
  await app.waitFor("workspace-files-error");
  await app.waitFor("workspace-files-retry-btn");
  expect(app.texts()).toContain("list failed");
  expect(app.texts()).toContain("Retry");

  await app.press("workspace-files-retry-btn");
  await app.waitFor(report);
  expect(app.texts().includes("list failed")).toBe(false);
});

test("Workspace preview shows error card with retry and loading indicator without leaking stale content", async () => {
  const app = await open("./WorkspaceFilesProbe.tsx", { width: 844, height: 390, locale: "zh-CN" });
  const report = "workspace-file-row-/workspace/report.txt";
  const exported = "workspace-file-row-/home/exports/export.txt";
  await app.waitFor(report);
  await app.waitUntil(() => app.texts().includes("ABC"));

  await app.press("probe-preview-error");
  await app.press(exported);
  await app.waitFor("workspace-file-preview-error");
  await app.waitFor("workspace-file-preview-retry-btn");
  expect(app.texts()).toContain("preview failed");
  expect(app.texts()).toContain("重试");
  expect(app.texts().includes("ABC")).toBe(false);

  await app.press("workspace-file-preview-retry-btn");
  await app.waitUntil(() => app.texts().includes("XYZ"));
  expect(app.texts().includes("preview failed")).toBe(false);

  await app.press("probe-preview-loading");
  await app.press(report);
  await app.waitFor("workspace-file-preview-loading");
  expect(app.texts()).toContain("正在读取…");
  expect(app.texts().includes("XYZ")).toBe(false);

  await app.press("probe-preview-resolve");
  await app.waitUntil(() => app.texts().includes("ABC"));
});
