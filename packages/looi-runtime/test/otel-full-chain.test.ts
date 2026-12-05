import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ROOT_CONTEXT, propagation, trace } from "@opentelemetry/api";
import {
  createLangfuseTracer,
  injectShellTraceEnv,
  recordShellTimings,
  type TraceObservation,
} from "../src/telemetry/index.js";
import { runSchedulePrecheck } from "../src/schedule/precheck.js";

afterEach(() => {
  trace.disable();
  propagation.disable();
});

function createOtlpCapture() {
  const requests: any[] = [];
  const observations: TraceObservation[] = [];
  const fetchMock = (async (_url: unknown, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    return new Response("", { status: 200 });
  }) as typeof fetch;
  const spans = () =>
    requests.flatMap((req) => req.resourceSpans ?? []).flatMap((rs: any) => rs.scopeSpans ?? []).flatMap((ss: any) => ss.spans ?? []);
  const attrMap = (span: any) =>
    Object.fromEntries((span.attributes ?? []).map((entry: any) => [entry.key, entry.value]));
  return { fetchMock, observations, spans, attrMap };
}

test("global @opentelemetry/api interop hits both local SQLite observations and OTLP export", async () => {
  const cap = createOtlpCapture();
  const tracer = createLangfuseTracer({
    baseUrl: "https://langfuse.example.com",
    publicKey: "pk",
    secretKey: "sk-super-secret-token",
    fetch: cap.fetchMock,
    registerGlobal: true,
    onObservation: (obs) => cap.observations.push(obs),
  });

  const hostRoot = tracer.start("host.root", "span", undefined, {
    "langfuse.observation.input": { token: "sk-super-secret-token", count: 42 },
  });

  // Simulate an external .nshpkg plugin importing standard @opentelemetry/api only.
  const carrier = tracer.injectTraceContext(hostRoot.context);
  assert.match(carrier.traceparent ?? "", /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

  const extTracer = trace.getTracer("external-nshpkg-plugin", "1.0.0");
  const parentCtx = propagation.extract(
    ROOT_CONTEXT,
    carrier,
    { keys: Object.keys, get: (c: Record<string, string>, k: string) => c[k] },
  );

  const extSpan = extTracer.startSpan(
    "plugin.external.work",
    { attributes: { "looi.plugin.id": "external-demo", "secret.leak": "Bearer sk-super-secret-token" } },
    parentCtx,
  );
  extSpan.end();
  hostRoot.end({ "langfuse.observation.output": "ok" });
  await tracer.shutdown();

  const localExt = cap.observations.find((o) => o.name === "plugin.external.work" && o.endedAt !== undefined);
  assert.ok(localExt, "external @opentelemetry/api span should reach local SQLite observer");
  assert.equal(localExt.traceId, hostRoot.context.traceId);
  assert.equal(localExt.parentSpanId, hostRoot.spanId);
  assert.equal(localExt.attributes["looi.plugin.id"], "external-demo");

  const otlpExt = cap.spans().find((s: any) => s.name === "plugin.external.work");
  assert.ok(otlpExt, "external span should export to OTLP HTTP");
  assert.ok(Number(otlpExt.endTimeUnixNano) >= Number(otlpExt.startTimeUnixNano));
  const otlpAttrs = cap.attrMap(otlpExt);
  assert.equal(otlpAttrs["looi.plugin.id"].stringValue, "external-demo");
  assert.doesNotMatch(otlpAttrs["secret.leak"].stringValue, /sk-super-secret-token/);

  // Verify SpanImpl prototype getters survived LangfuseNormalizingSpanExporter wrapper.
  const otlpHost = cap.spans().find((s: any) => s.name === "host.root");
  assert.ok(otlpHost);
  assert.equal(otlpHost.droppedAttributesCount ?? 0, 0);
  assert.ok(Number(otlpHost.startTimeUnixNano) > 0 && Number(otlpHost.endTimeUnixNano) >= Number(otlpHost.startTimeUnixNano));
  const hostInput = JSON.parse(cap.attrMap(otlpHost)["langfuse.observation.input"].stringValue);
  assert.equal(hostInput.token, "[redacted]");
  assert.equal(hostInput.count, 42);
});

test("W3C extractTraceContext, historical recordSpan timestamps, and recordShellTimings produce aligned spans", async () => {
  const cap = createOtlpCapture();
  const tracer = createLangfuseTracer({
    baseUrl: "https://langfuse.example.com",
    publicKey: "pk",
    secretKey: "sk",
    fetch: cap.fetchMock,
    onObservation: (obs) => cap.observations.push(obs),
  });

  const parent = tracer.start("agent.tool.bash", "tool");
  const env = injectShellTraceEnv({ HOME: "/root" }, tracer, parent.context);
  assert.ok(env?.TRACEPARENT);

  const extracted = tracer.extractTraceContext(
    { traceparent: env!.TRACEPARENT, tracestate: env!.TRACESTATE },
    { traceName: "child.guest" },
  );
  assert.equal(extracted?.traceId, parent.context.traceId);
  assert.ok(extracted?.parentSpanId);

  const endedAt = Date.now() - 5_000;
  recordShellTimings(
    tracer,
    parent.context,
    { engine: "proot", installMs: 120, bootMs: 0, execMs: 350, cleanupMs: 30 },
    endedAt,
  );
  parent.end();
  await tracer.shutdown();

  const installObs = cap.observations.find((o) => o.name === "linux_shell.install" && o.endedAt !== undefined)!;
  const execObs = cap.observations.find((o) => o.name === "linux_shell.exec" && o.endedAt !== undefined)!;
  const cleanupObs = cap.observations.find((o) => o.name === "linux_shell.cleanup" && o.endedAt !== undefined)!;

  assert.equal(installObs.endedAt! - installObs.startedAt, 120);
  assert.equal(execObs.startedAt, installObs.endedAt);
  assert.equal(execObs.endedAt! - execObs.startedAt, 350);
  assert.equal(cleanupObs.startedAt, execObs.endedAt);
  assert.equal(cleanupObs.endedAt, endedAt);
  assert.equal(execObs.attributes["linux_shell.engine"], "proot");

  const otlpExec = cap.spans().find((s: any) => s.name === "linux_shell.exec");
  assert.equal(otlpExec.traceId, parent.context.traceId);
});

test("runSchedulePrecheck emits schedule.precheck span, TRACEPARENT env, and linux_shell sub-spans", async () => {
  const cap = createOtlpCapture();
  const tracer = createLangfuseTracer({
    baseUrl: "https://langfuse.example.com",
    publicKey: "pk",
    secretKey: "sk",
    fetch: cap.fetchMock,
    onObservation: (obs) => cap.observations.push(obs),
  });

  const dir = mkdtempSync(path.join(tmpdir(), "looi-precheck-trace-"));
  try {
    writeFileSync(path.join(dir, "precheck.py"), "print('{\"trigger\":false}')\n", "utf8");
    let seenEnv: Record<string, string> = {};
    const outcome = await runSchedulePrecheck({
      ruleId: "rule_1",
      title: "Check trace",
      ruleDir: dir,
      precheck: { kind: "script", runtime: "python3", entry: "precheck.py" },
      triggerReason: "scheduled",
      dryRun: false,
      now: new Date(),
      tracer,
      runner: async (input) => {
        seenEnv = input.env;
        return {
          exitCode: 0,
          signal: null,
          stdout: '{"trigger": true, "summary": "matched"}',
          stderr: "",
          timedOut: false,
          shellTimings: { engine: "ish", bootMs: 40, execMs: 85, cleanupMs: 15 },
        };
      },
    });
    assert.equal(outcome.outcome, "matched");
    assert.match(seenEnv.TRACEPARENT ?? "", /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    await tracer.shutdown();

    const precheckObs = cap.observations.find((o) => o.name === "schedule.precheck" && o.endedAt !== undefined);
    assert.ok(precheckObs);
    assert.equal(precheckObs.attributes["langfuse.observation.metadata.outcome"], "matched");

    const shellExec = cap.observations.find((o) => o.name === "linux_shell.exec" && o.endedAt !== undefined);
    assert.ok(shellExec);
    assert.equal(shellExec.traceId, precheckObs.traceId);
    assert.equal(shellExec.parentSpanId, precheckObs.spanId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
