import type { OrcaFrameApi } from "orca/frame";
import { assert, mockHost, mountWorker, test } from "orca/testing";
import { downloadWorkspaceFile } from "./file-transfer.ts";
import {
  classifyWorkspaceFile,
  filterAuditLogs,
  filterTasks,
  formatCountdown,
  formatSafeRelativeTime,
  formatTaskTitle,
  isPairingActive,
  tokenizeCodeLine,
} from "./view-model.ts";
import * as workerModule from "../worker.js";

test("view-model formats timestamps safely, handles empty voice_tool prompts, and checks pairing expiry", () => {
  assert.equal(formatSafeRelativeTime(null), "—");
  assert.equal(formatSafeRelativeTime(undefined), "—");
  assert.equal(formatSafeRelativeTime(0), "—");
  assert.equal(formatSafeRelativeTime(Number.NaN), "—");
  assert.equal(formatSafeRelativeTime(10_000, 15_000), "刚刚");

  assert.equal(
    formatTaskTitle({ id: "voice_tool_1234", kind: "voice_tool", state: "succeeded", prompt: "", updatedAt: 0, voiceToolName: "light_set" }),
    "语音工具 · light_set",
  );
  assert.equal(
    formatTaskTitle({ id: "task_1", kind: "agent", state: "running", prompt: "line1\n  line2", updatedAt: 1000 }),
    "line1 line2",
  );

  const now = 100_000;
  assert.equal(isPairingActive({ code: "c", qrDataUrl: "d", host: "h", port: 1, macId: "m", deviceName: "d", expiresAt: 165_000 }, now), true);
  assert.equal(isPairingActive({ code: "c", qrDataUrl: "d", host: "h", port: 1, macId: "m", deviceName: "d", expiresAt: 99_000 }, now), false);
  assert.deepEqual(formatCountdown(165_000, now), { text: "01:05", expired: false });
  assert.deepEqual(formatCountdown(99_000, now), { text: "已过期", expired: true });
});

test("view-model filters tasks/audit logs, classifies workspace files, and tokenizes code losslessly", () => {
  const tasks = [
    { id: "1", kind: "agent" as const, state: "running", prompt: "Build app", updatedAt: 100 },
    { id: "2", kind: "agent" as const, state: "succeeded", prompt: "Run lint", updatedAt: 200 },
    { id: "3", kind: "agent" as const, state: "failed", prompt: "Deploy", updatedAt: 300 },
  ];
  assert.equal(filterTasks(tasks, "active").length, 1);
  assert.equal(filterTasks(tasks, "all", "lint")[0]?.id, "2");
  assert.equal(filterTasks(tasks, "failed").length, 1);

  const logs = [
    { id: "a", method: "mac.workspace.list", risk: "L1" as const, ok: true, summary: "ok", timestamp: 1 },
    { id: "b", method: "mac.agent.launch", risk: "L2" as const, ok: true, summary: "ok", timestamp: 2 },
    { id: "c", method: "mac.exec", risk: "DENIED" as const, ok: false, summary: "no", timestamp: 3 },
  ];
  assert.equal(filterAuditLogs(logs, "L2").length, 1);
  assert.equal(filterAuditLogs(logs, "DENIED").length, 1);

  assert.equal(classifyWorkspaceFile({ path: "schedules", name: "schedules", kind: "dir", protectedSystemDir: true }).kind, "protected-dir");
  assert.equal(classifyWorkspaceFile({ path: "bundle.tgz", name: "bundle.tgz", kind: "file", sizeBytes: 18_852_626 }).kind, "archive");
  assert.equal(classifyWorkspaceFile({ path: "codex-smoke", name: "codex-smoke", kind: "file", sizeBytes: 279_318_936 }).exceedsDownloadLimit, true);

  for (const [lang, sample] of [
    ["json", '  "enabled": true, // note'],
    ["ts", 'export const x = 42; // test'],
    ["yaml", "port: 39417 # comment"],
  ] as const) {
    const tokens = tokenizeCodeLine(sample, lang);
    assert.equal(tokens.map((t) => t.text).join(""), sample);
  }
});

test("downloadWorkspaceFile assembles multi-chunk base64 payloads and saves via files.saveAs", async () => {
  const b64Part1 = btoa(String.fromCharCode(1, 2, 3, 4));
  const b64Part2 = btoa(String.fromCharCode(5, 6, 7));
  const saved: Array<{ suggestedName?: string; bytes: number[] }> = [];
  const progressEvents: number[] = [];

  const mockApi = {
    plugin: {
      async request(name: string, input?: { offset?: number }) {
        assert.equal(name, "mobile.workspace.readChunk");
        if ((input?.offset ?? 0) === 0) {
          return { path: "bundle.tgz", offset: 0, length: 4, totalBytes: 7, eof: false, base64: b64Part1, protectedSystemDir: false };
        }
        return { path: "bundle.tgz", offset: 4, length: 3, totalBytes: 7, eof: true, base64: b64Part2, protectedSystemDir: false };
      },
    },
    files: {
      async saveAs(opts: { suggestedName?: string; data: ArrayBuffer | string }) {
        const arr = opts.data instanceof ArrayBuffer ? Array.from(new Uint8Array(opts.data)) : [];
        saved.push({ suggestedName: opts.suggestedName, bytes: arr });
        return { status: "saved" as const };
      },
    },
  } as unknown as OrcaFrameApi;

  const res = await downloadWorkspaceFile(mockApi, {
    path: "dir/bundle.tgz",
    sizeBytes: 7,
    onProgress: (p) => progressEvents.push(p.loadedBytes),
  });
  assert.equal(res.status, "saved");
  assert.deepEqual(saved, [{ suggestedName: "bundle.tgz", bytes: [1, 2, 3, 4, 5, 6, 7] }]);
  assert.deepEqual(progressEvents, [4, 7]);
});

test("BridgeSessionManager.snapshot omits expired pairing sessions automatically", async () => {
  const host = mockHost({
    settings: { port: 0, bindHost: "127.0.0.1", allowRemoteControl: true, pairingTtlSeconds: 30 },
  });
  const worker = await mountWorker(workerModule, { host });
  const realNow = Date.now;
  try {
    const first = (await worker.request("bridge.startPairing", { ttlSeconds: 30 })) as { pairing?: { expiresAt: number } };
    assert.ok(first.pairing);
    Date.now = () => first.pairing!.expiresAt + 1000;
    const snap = await worker.request("bridge.state");
    assert.equal((snap as { pairing?: unknown }).pairing, undefined);
  } finally {
    Date.now = realNow;
    await worker.deactivate();
  }
});
