import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PiAgentExecutor } from "@super-looi/runtime/agent";
import {
  AGY_MANIFEST_URL,
  compareAgyVersions,
  fetchAgyManifest,
  installCliScript,
  parseAgyVersion,
  probeCliScript,
  versionIsNewer,
} from "../plugins/agy/runtime/cli-update.js";
import {
  buildAgyProcessEnv,
  createAgyRunner,
  redactSecretValues,
} from "../plugins/agy/runtime/process.js";
import {
  AGY_SKILL,
  buildAgyLocalArgs,
  buildAgyRemoteArgs,
  createAgyStreamTracker,
} from "../plugins/agy/runtime/stream-exec.js";

test("parseAgyVersion, compareAgyVersions, and fetchAgyManifest preserve network causes", async () => {
  assert.deepEqual(parseAgyVersion("1.5.24"), { major: 1, minor: 5, patch: 24 });
  assert.deepEqual(parseAgyVersion("1.6.0-rc.1"), { major: 1, minor: 6, patch: 0, prerelease: "rc.1" });
  assert.equal(versionIsNewer("1.6.0", "1.6.0-rc.1"), true);
  assert.equal(compareAgyVersions("1.5.24", "1.5.24"), 0);

  const sha512 = "a".repeat(128);
  const manifest = await fetchAgyManifest(undefined, (async (url: RequestInfo | URL) => {
    assert.equal(String(url), AGY_MANIFEST_URL);
    return new Response(
      JSON.stringify({ version: "1.5.24", url: "https://storage.googleapis.com/cli.tar.gz", sha512 }),
      { status: 200 },
    );
  }) as typeof fetch);
  assert.equal(manifest.version, "1.5.24");
  assert.equal(manifest.sha512, sha512);

  await assert.rejects(
    fetchAgyManifest(undefined, (async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      });
    }) as typeof fetch),
    (err: any) =>
      err.stage === "agy.update.registry" &&
      err.code === "ECONNREFUSED" &&
      String(err.message).includes("ECONNREFUSED"),
  );

  assert.match(probeCliScript, /\/root\/\.looi-agy\/current/);
  assert.match(installCliScript, /sha512sum -c/);
  assert.match(installCliScript, /grep -Fxq -- "\$3"/);
});

test("process env keeps auto-update enabled and host platform enforces nsh guest", async () => {
  const env = buildAgyProcessEnv({ GEMINI_API_KEY: "secret-key-1" });
  assert.equal(env.HOME, "/root");
  assert.equal(env.GEMINI_API_KEY, "secret-key-1");
  assert.equal("AGY_CLI_DISABLE_AUTO_UPDATE" in env, false);
  assert.equal(
    redactSecretValues("failed with secret-key-1 in header secret-key-1", ["secret-key-1"]),
    "failed with [REDACTED] in header [REDACTED]",
  );

  const runner = createAgyRunner({ directory: path.join(os.tmpdir(), "looi-agy-proc-test") });
  const receipt = await runner.run({ stage: "agy.version", args: ["--version"], timeoutMs: 1_000 }).promise;
  assert.equal(receipt.state, "start_failed");
  assert.equal(receipt.failure?.code, "ERR_AGY_GUEST_REQUIRED");
});

test("buildAgyLocalArgs, buildAgyRemoteArgs isolation, and createAgyStreamTracker parsing", () => {
  assert.deepEqual(
    buildAgyLocalArgs({
      prompt: "Fix tests",
      conversationId: "conv-1",
      model: "gemini-2.5-pro",
      effort: "high",
      approvalMode: "yolo",
      authMode: "gemini_api_key",
    }),
    [
      "-p",
      "Fix tests",
      "--output-format",
      "stream-json",
      "--conversation",
      "conv-1",
      "--model",
      "gemini-2.5-pro",
      "--effort",
      "high",
      "--dangerously-skip-permissions",
      "--settings",
      '{"modelProvider":"gemini"}',
    ],
  );

  const remoteArgs = buildAgyRemoteArgs({
    prompt: "Audit repo",
    project: "proj-42",
    conversationId: "rem-9",
    model: "gemini-2.5-pro",
    effort: "xhigh",
  });
  assert.deepEqual(remoteArgs, [
    "--remote-agent",
    "-p",
    "Audit repo",
    "--output-format",
    "stream-json",
    "--project",
    "proj-42",
    "--conversation",
    "rem-9",
    "--model",
    "gemini-2.5-pro",
    "--effort",
    "xhigh",
  ]);
  assert.equal(remoteArgs.includes("--settings"), false);
  assert.equal(remoteArgs.includes("--add-dir"), false);
  assert.equal(remoteArgs.includes("--sandbox"), false);

  const partials: Array<{ conversationId?: string; answer: string }> = [];
  const tracker = createAgyStreamTracker({
    stagePrefix: "agy.exec",
    onMessage: (u) => partials.push(u),
  });
  tracker.feed('{"event":"init","conversation_id":"conv-77","init":{"model":"gemini-2.5-pro"}}\n{"ev');
  tracker.feed('ent":"step_update","step_update":{"state":"ACTIVE","step_type":"agent_response","text_delta":"Hel"}}\n');
  for (let i = 0; i < 26; i += 1) {
    tracker.feed(
      `${JSON.stringify({
        event: "step_update",
        step_update: { state: "DONE", step_type: "tool", tool_name: `tool-${i}` },
      })}\n`,
    );
  }
  tracker.feed(
    '{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"agent_response","text_delta":"lo"}}\n' +
      '{"event":"result","result":{"status":"WAITING","conversation_id":"conv-77","num_turns":2,"duration_seconds":1.5}}',
  );
  const summary = tracker.finish();
  assert.equal(summary.conversationId, "conv-77");
  assert.equal(summary.answer, "Hello");
  assert.equal(summary.resultStatus, "needs_approval");
  assert.equal(summary.activities.length, 24);
  assert.equal(summary.activities[0]?.name, "tool-2");
  assert.equal(partials.length, 2);

  // Structured events without answer text must not dump raw NDJSON lines into answer.
  const structuredNoText = createAgyStreamTracker({ stagePrefix: "agy.exec" });
  const rawNdjson =
    '{"event":"step_update","step_update":{"state":"DONE","step_type":"tool","tool_name":"read_file"}}\n' +
    '{"event":"result","result":{"status":"UNKNOWN","error":"Tool execution blocked"}}';
  structuredNoText.feed(rawNdjson);
  const noTextSummary = structuredNoText.finish(rawNdjson);
  assert.equal(noTextSummary.answer, "");
  assert.equal(noTextSummary.resultStatus, "failed");
  assert.equal(noTextSummary.failure?.reason, "Tool execution blocked");

  // Buffered NDJSON fallback without feed() calls still parses structured result.
  const buffered = createAgyStreamTracker({ stagePrefix: "agy.remote" }).finish(
    '{"event":"init","conversation_id":"rem-buf"}\n{"event":"result","result":{"status":"ERROR","error":"Quota exhausted"}}',
  );
  assert.equal(buffered.conversationId, "rem-buf");
  assert.equal(buffered.resultStatus, "failed");
  assert.equal(buffered.failure?.stage, "agy.remote.result");
  assert.equal(buffered.failure?.code, "ERROR");
});

test("AGY_SKILL includes valid YAML frontmatter and loads into Pi <available_skills>", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "looi-agy-skill-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const skillDir = path.join(root, "agent", "plugins", "agy", "skill");
  fs.mkdirSync(skillDir, { recursive: true });
  const skillPath = path.join(skillDir, "SKILL.md");
  fs.writeFileSync(skillPath, AGY_SKILL, "utf8");

  let capturedRequest = "";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    capturedRequest = String(init?.body ?? "");
    const chunks = [
      { id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "agy skill loaded" }, finish_reason: null }] },
      { id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ];
    const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const executor = new PiAgentExecutor({
    stateDirectory: path.join(root, "agent"),
    workspaceRoot: path.join(root, "workspace"),
    baseUrl: "https://mock-agy.local/v1",
    apiKey: "sk-test",
    model: "mock-gpt",
    taskTools: () => ({ tools: [], skillPaths: [skillPath] }),
  });

  try {
    const res = await executor.run("Check agy skill", { approvalMode: "ask" });
    assert.equal(res.answer, "agy skill loaded");
    assert.match(capturedRequest, /<available_skills>/);
    assert.match(capturedRequest, /<name>agy<\/name>/);
    assert.match(capturedRequest, /Google Antigravity CLI/);
  } finally {
    await executor.close();
  }
});
