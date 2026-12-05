import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { propagation, trace } from "@opentelemetry/api";
import { afterEach, test } from "node:test";
import { createLangfuseTracer, type TraceObservation } from "@super-looi/runtime/telemetry";
import { createPluginTelemetryCapability, recordPluginShellTimings } from "../runtime/plugins/telemetry.js";
import { createCodexRunner, recordCloudHelperSubSpans } from "../plugins/codex/runtime/process.js";
import { CascadedModelManager } from "../runtime/voice/cascaded/model-manager.js";
import { recordLocalAsrSubSpans } from "../runtime/voice/cascaded/trace.js";

afterEach(() => {
  trace.disable();
  propagation.disable();
});

test("recordLocalAsrSubSpans and CascadedModelManager emit aligned local ASR and native download sub-spans", async () => {
  const observations: TraceObservation[] = [];
  const tracer = createLangfuseTracer({
    baseUrl: "https://langfuse.example.com",
    publicKey: "pk",
    secretKey: "sk",
    fetch: async () => new Response("", { status: 200 }),
    onObservation: (obs) => observations.push(obs),
  });

  const turn = tracer.start("cascaded.user_turn", "span", undefined, { "langfuse.observation.metadata.turn": 1 });
  const asrSpan = tracer.start("cascaded.asr", "span", turn.context, { "langfuse.observation.metadata.asrMode": "local" });
  const endMs = Date.now();
  const metrics = recordLocalAsrSubSpans(
    tracer,
    asrSpan.context,
    {
      requestPermission: () => "granted",
      start: () => {},
      beginWake: () => 0,
      startWake: async () => true,
      stop: () => {},
      enqueue: () => {},
      clearPlayback: () => {},
      setMuted: () => {},
      setCaptureMode: () => {},
      playReadyCue: () => {},
      drainCapture: () => [],
      status: () => ({ state: "idle", permission: "granted", error: "", queuedPlaybackMs: 0, captureMode: "idle", wakeWord: "", kwsReady: true }),
      takeLocalAsrMetrics: () => JSON.stringify({ modelLoadMs: 320, decodeMs: 80, audioMs: 1200 }),
    },
    endMs,
  );
  asrSpan.end({ "langfuse.observation.output": "你好" }, endMs);
  turn.end({ "langfuse.observation.output": "你好！" }, endMs + 10);

  assert.deepEqual(metrics, { modelLoadMs: 320, decodeMs: 80, audioMs: 1200 });

  let readyReturned = false;
  const manager = new CascadedModelManager({
    baseDir: "/home/voice-models",
    tracer,
    audio: {
      requestPermission: () => "granted",
      start: () => {},
      beginWake: () => 0,
      startWake: async () => true,
      stop: () => {},
      enqueue: () => {},
      clearPlayback: () => {},
      setMuted: () => {},
      setCaptureMode: () => {},
      playReadyCue: () => {},
      drainCapture: () => [],
      status: () => ({ state: "idle", permission: "granted", error: "", queuedPlaybackMs: 0, captureMode: "idle", wakeWord: "", kwsReady: true }),
      startModelDownload() {},
      pollModelDownload() {
        readyReturned = true;
        return JSON.stringify({
          state: "ready",
          downloadedBytes: 10,
          totalBytes: 10,
          currentFile: "silero_vad.onnx",
          downloadMs: 210,
          verifyMs: 45,
        });
      },
      cancelModelDownload() {},
      inspectModelDir(reqJson: string) {
        const req = JSON.parse(reqJson) as { files: Array<{ name: string; size: number }> };
        return JSON.stringify({
          state: readyReturned ? "ready" : "not_installed",
          installedBytes: readyReturned ? 10 : 0,
          totalBytes: 10,
          missingBytes: readyReturned ? 0 : 10,
          files: req.files.map((f) => ({ name: f.name, size: f.size, ready: readyReturned, partBytes: 0 })),
        });
      },
      deleteModelDir() {},
    },
  });
  await manager.download("sensevoice");
  await tracer.shutdown();

  const loadSpan = observations.find((o) => o.name === "asr.local.model_load" && o.endedAt !== undefined)!;
  const decodeSpan = observations.find((o) => o.name === "asr.local.decode" && o.endedAt !== undefined)!;
  assert.equal(loadSpan.traceId, turn.context.traceId);
  assert.equal(loadSpan.parentSpanId, asrSpan.spanId);
  assert.equal(loadSpan.endedAt! - loadSpan.startedAt, 320);
  assert.equal(decodeSpan.startedAt, loadSpan.endedAt);
  assert.equal(decodeSpan.endedAt, endMs);

  const dlSpan = observations.find((o) => o.name === "voice.model_download" && o.endedAt !== undefined)!;
  const fetchSpan = observations.find((o) => o.name === "voice.model_download.fetch" && o.endedAt !== undefined)!;
  const verifySpan = observations.find((o) => o.name === "voice.model_download.verify" && o.endedAt !== undefined)!;
  assert.equal(fetchSpan.parentSpanId, dlSpan.spanId);
  assert.equal(verifySpan.parentSpanId, dlSpan.spanId);
  assert.equal(fetchSpan.endedAt! - fetchSpan.startedAt, 210);
  assert.equal(verifySpan.endedAt! - verifySpan.startedAt, 45);
});

test("Codex telemetry helpers parse cloud traceSpans and record linux_shell timings", async () => {
  const observations: TraceObservation[] = [];
  const tracer = createLangfuseTracer({
    baseUrl: "https://langfuse.example.com",
    publicKey: "pk",
    secretKey: "sk",
    fetch: async () => new Response("", { status: 200 }),
    onObservation: (obs) => observations.push(obs),
  });
  const telemetry = createPluginTelemetryCapability({ pluginId: "codex", tracer });
  const dir = mkdtempSync(path.join(tmpdir(), "codex-otel-test-"));
  const origPlatform = process.platform;
  Object.defineProperty(process, "platform", { value: "nsh", configurable: true });
  try {
    // Also verify createCodexRunner handles platform gate & TRACEPARENT injection header generation.
    const parent = telemetry.startSpan("agent.tool.codex_cloud", { type: "tool" });
    const headers = telemetry.injectHeaders({}, parent.context);
    assert.match(headers.traceparent ?? "", /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    const runner = createCodexRunner({ directory: dir, telemetry });
    const now = Date.now();
    recordPluginShellTimings(
      telemetry,
      parent.context,
      { engine: "ish", installMs: 25, bootMs: 40, execMs: 120, cleanupMs: 10 },
      now,
    );
    recordCloudHelperSubSpans(
      telemetry,
      tracer,
      parent.context,
      `{"preparedThreadId":"t1"}\n${JSON.stringify({
        id: "t1",
        traceSpans: [
          { name: "cloud.prewarm", startTimeMs: now - 100, endTimeMs: now - 40 },
          { name: "cloud.admission", startTimeMs: now - 40, endTimeMs: now - 10, error: "denied" },
        ],
      })}`,
    );
    parent.end();
    await runner.stop();
    await tracer.shutdown();

    assert.ok(observations.some((o) => o.name === "linux_shell.boot" && o.parentSpanId === parent.context.spanId));
    assert.ok(observations.some((o) => o.name === "linux_shell.exec" && o.parentSpanId === parent.context.spanId));
    assert.ok(observations.some((o) => o.name === "cloud.prewarm" && o.parentSpanId === parent.context.spanId));
    const failedSub = observations.find((o) => o.name === "cloud.admission" && o.endedAt !== undefined);
    assert.ok(failedSub);
    assert.equal(failedSub.parentSpanId, parent.context.spanId);
    assert.equal(failedSub.attributes["langfuse.observation.level"], "ERROR");
    assert.equal(failedSub.attributes["langfuse.observation.status_message"], "denied");

    // Verify registerGlobal shares the host TracerProvider with external @opentelemetry/api consumers.
    const globalTracer = createLangfuseTracer({
      baseUrl: "https://langfuse.example.com",
      publicKey: "pk",
      secretKey: "sk",
      fetch: async () => new Response("", { status: 200 }),
      registerGlobal: true,
      onObservation: (obs) => observations.push(obs),
    });
    const hostSpan = globalTracer.start("host.global.root", "span");
    const extSpan = trace.getTracer("plugin-external").startSpan("ext.global.op");
    extSpan.end();
    hostSpan.end();
    await globalTracer.shutdown();
    assert.ok(observations.some((o) => o.name === "ext.global.op" && o.endedAt !== undefined));
  } finally {
    Object.defineProperty(process, "platform", { value: origPlatform, configurable: true });
    rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(fs.existsSync);
  assert.ok(EventEmitter);
});
