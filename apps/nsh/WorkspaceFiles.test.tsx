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

test("Workspace reads both NodeCompat roots and switches previews", async () => {
  const app = await open("./WorkspaceFilesProbe.tsx", { width: 844, height: 390 });
  const report = "workspace-file-row-/workspace/report.txt";
  const exported = "workspace-file-row-/home/exports/export.txt";
  await app.waitFor(report);
  await app.waitFor(exported);
  expect(app.texts().includes("secret.db")).toBe(false);
  await app.press(report);
  await app.waitUntil(() => app.texts().includes("ABC"));
  await app.press(exported);
  await app.waitUntil(() => app.texts().includes("XYZ"));
  expect(app.texts().includes("ABC")).toBe(false);
});
