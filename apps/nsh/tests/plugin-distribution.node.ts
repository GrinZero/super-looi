import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createLangfuseTracer, type TraceObservation } from "@super-looi/runtime/telemetry";
import { createPluginTelemetryCapability } from "../runtime/plugins/telemetry.js";
import { PluginHost } from "../runtime/plugins/host.js";
import * as otelApi from "@opentelemetry/api";
import {
  PLUGIN_CATALOG_URL,
  type PluginCatalogDocument,
  type PluginCatalogReleaseRecord,
} from "../runtime/plugins/catalog-releases.js";
import { PluginDistribution, runtimeModules } from "../runtime/plugins/distribution.js";
import { validateNshPkgManifest } from "../runtime/plugins/package-loader.js";
import {
  HOST_PLUGIN_API_VERSION,
  type PluginManifest,
} from "../runtime/plugins/shared-types.js";

test("discovers a new release, keeps the compatible version offline and retains delisted installations", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "looi-catalog-"));
  const database = new DatabaseSync(":memory:");
  t.after(() => {
    database.close();
    rmSync(root, { recursive: true, force: true });
  });
  const open = () => new PluginDistribution(database, {}, undefined, root);
  const manifest: PluginManifest = {
    id: "fourth-plugin",
    version: "1.2.0",
    minHostApiVersion: HOST_PLUGIN_API_VERSION,
    category: "utilities",
    icon: "package",
    author: { name: "Fixture" },
    permissions: [],
    name: { "zh-CN": "第四个插件", "en-US": "Fourth plugin" },
    summary: { "zh-CN": "测试插件", "en-US": "Fixture" },
  };
  const archive = "test archive";
  const archiveSha = createHash("sha256").update(archive).digest("hex");
  const record = (entry: PluginManifest): PluginCatalogReleaseRecord => ({
    version: entry.version,
    manifest: entry,
    packageAsset: `${entry.id}-${entry.version}.nshpkg`,
    packageUrl: `https://example.com/${entry.id}-${entry.version}/package`,
    sha256: archiveSha,
    size: Buffer.byteLength(archive),
    publishedAt: "2026-12-05T00:00:00Z",
  });
  let doc: PluginCatalogDocument = {
    schemaVersion: 1,
    updatedAt: "2026-12-05T00:00:00Z",
    plugins: {
      [manifest.id]: [
        record(manifest),
        record({
          ...manifest,
          version: "2.0.0",
          minHostApiVersion: HOST_PLUGIN_API_VERSION + 1,
        }),
      ],
    },
  };
  const remote = t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === PLUGIN_CATALOG_URL) return Response.json(doc);
    if (url.endsWith("/package")) return new Response(archive);
    throw new Error(`unexpected fetch url: ${url}`);
  });

  let distribution = open();
  await distribution.refresh(() => false);
  assert.deepEqual(
    distribution
      .catalog([])
      .map((item) => [item.id, item.version, item.installed]),
    [["fourth-plugin", "1.2.0", false]],
  );
  const { digest, version } = await distribution.download(manifest.id);
  assert.equal(version, manifest.version);
  assert.equal(digest, archiveSha);
  assert.equal(readFileSync(join(root, digest + ".nshpkg"), "utf8"), archive);
  const importModule = t.mock.fn(async (name: string) => {
    assert.equal(name, `looi-plugin-runtime-${manifest.id}-${digest}.js`);
    return { createRuntime: () => ({ manifest }), createUi: () => ({ pluginId: manifest.id }) };
  });
  Object.defineProperty(globalThis, "__nsh_import", { configurable: true, value: importModule });
  t.after(() => { Reflect.deleteProperty(globalThis, "__nsh_import"); });
  const prepared = await distribution.prepare(manifest.id, digest);
  distribution.save(prepared.definition.manifest, digest);
  assert.equal(importModule.mock.callCount(), 1);

  distribution = open();
  assert.equal(distribution.catalog([])[0]?.name, manifest.name["zh-CN"]);
  remote.mock.mockImplementationOnce(
    async () => new Response("Offline", { status: 503 }),
  );
  await assert.rejects(
    distribution.refresh(() => false),
    { stage: "plugin.catalog.fetch", code: 503 },
  );
  assert.equal(distribution.catalog([])[0]?.id, manifest.id);

  doc = {
    schemaVersion: 1,
    updatedAt: "2026-12-05T00:00:00Z",
    plugins: {
      ...doc.plugins,
      "broken-release": [record({ ...manifest, id: "broken-release" })],
    },
  };
  (doc.plugins["broken-release"]![0] as any).manifest = {};
  await assert.rejects(
    distribution.refresh(() => false),
    /broken-release@1\.2\.0/,
  );
  assert.equal(distribution.catalog([])[0]?.id, manifest.id);

  doc = { schemaVersion: 1, updatedAt: "2026-12-05T00:00:00Z", plugins: {} };
  await distribution.refresh(() => false);
  distribution.failed(
    manifest.id,
    new Error("plugin.module.verify: invalid signature"),
  );
  assert.equal(distribution.catalog([])[0]?.installed, true);
  assert.match(
    distribution.catalog([])[0]!.lastError!.reason,
    /invalid signature/,
  );
  distribution.remove(manifest.id);
  assert.deepEqual(distribution.catalog([]), []);
});

test("package download retries transient 5xx failures and rejects SHA-256 mismatch before writing to disk", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "looi-pkg-retry-"));
  const database = new DatabaseSync(":memory:");
  t.after(() => {
    database.close();
    rmSync(root, { recursive: true, force: true });
  });
  const distribution = new PluginDistribution(database, {}, undefined, root);
  const manifest: PluginManifest = {
    id: "retry-plugin",
    version: "1.0.0",
    minHostApiVersion: HOST_PLUGIN_API_VERSION,
    category: "utilities",
    icon: "package",
    author: { name: "Fixture" },
    permissions: [],
    name: { "zh-CN": "重试测试插件", "en-US": "Retry plugin" },
    summary: { "zh-CN": "测试", "en-US": "Fixture" },
  };
  const archiveUrl = "https://example.com/retry-plugin.nshpkg";
  const goodArchive = "recovered archive";
  let expectedSha = createHash("sha256").update(goodArchive).digest("hex");
  let payload = goodArchive;
  let pkgAttempt = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === PLUGIN_CATALOG_URL) {
      return Response.json({
        schemaVersion: 1,
        updatedAt: "2026-12-05T00:00:00Z",
        plugins: {
          "retry-plugin": [
            {
              version: "1.0.0",
              manifest,
              packageAsset: "retry-plugin-1.0.0.nshpkg",
              packageUrl: archiveUrl,
              sha256: expectedSha,
              size: Buffer.byteLength(goodArchive),
              publishedAt: "2026-12-05T00:00:00Z",
            },
          ],
        },
      } satisfies PluginCatalogDocument);
    }
    pkgAttempt += 1;
    if (pkgAttempt < 3) return new Response("Bad Gateway", { status: 502 });
    return new Response(payload);
  });

  await distribution.refresh(() => false);
  const downloaded = await distribution.download(manifest.id, { retryDelayMs: 0, maxAttempts: 3 });
  assert.equal(pkgAttempt, 3);
  assert.equal(downloaded.version, "1.0.0");

  pkgAttempt = 0;
  await assert.rejects(
    distribution.download(manifest.id, { retryDelayMs: 0, maxAttempts: 2 }),
    { stage: "plugin.download", code: 502 },
  );
  assert.equal(pkgAttempt, 2);

  // Tampered payload fails integrity check before touching disk
  payload = "corrupted bytes";
  pkgAttempt = 3;
  const tamperedDigest = createHash("sha256").update(payload).digest("hex");
  await assert.rejects(
    distribution.download(manifest.id, { retryDelayMs: 0, maxAttempts: 1 }),
    { stage: "plugin.download.integrity", code: "ERR_PLUGIN_DIGEST_MISMATCH" },
  );
  assert.equal(existsSync(join(root, tamperedDigest + ".nshpkg")), false);
});

test("fetchPackageBytesWithRetry retries DOMException TimeoutError with ERR_TIMEOUT and wraps stream read failures", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "looi-pkg-timeout-"));
  const database = new DatabaseSync(":memory:");
  t.after(() => {
    database.close();
    rmSync(root, { recursive: true, force: true });
  });
  const distribution = new PluginDistribution(database, {}, undefined, root);
  const manifest: PluginManifest = {
    id: "timeout-plugin",
    version: "1.0.0",
    minHostApiVersion: HOST_PLUGIN_API_VERSION,
    category: "utilities",
    icon: "package",
    author: { name: "Fixture" },
    permissions: [],
    name: { "zh-CN": "超时测试插件", "en-US": "Timeout plugin" },
    summary: { "zh-CN": "测试", "en-US": "Fixture" },
  };
  const archive = "ok-after-timeout";
  const archiveSha = createHash("sha256").update(archive).digest("hex");
  let attempts = 0;
  let mode: "timeout_then_ok" | "always_timeout" | "stream_abort" = "timeout_then_ok";

  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === PLUGIN_CATALOG_URL) {
      return Response.json({
        schemaVersion: 1,
        updatedAt: "2026-12-05T00:00:00Z",
        plugins: {
          "timeout-plugin": [
            {
              version: "1.0.0",
              manifest,
              packageAsset: "timeout-plugin-1.0.0.nshpkg",
              packageUrl: "https://example.com/timeout-plugin.nshpkg",
              sha256: archiveSha,
              size: Buffer.byteLength(archive),
              publishedAt: "2026-12-05T00:00:00Z",
            },
          ],
        },
      } satisfies PluginCatalogDocument);
    }
    attempts += 1;
    if (mode === "timeout_then_ok" && attempts === 1) {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }
    if (mode === "always_timeout") {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }
    if (mode === "stream_abort") {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        arrayBuffer: async () => {
          throw new DOMException("Stream timed out", "TimeoutError");
        },
      } as unknown as Response;
    }
    return new Response(archive);
  });

  await distribution.refresh(() => false);
  const downloaded = await distribution.download(manifest.id, { retryDelayMs: 0, maxAttempts: 2 });
  assert.equal(attempts, 2);
  assert.equal(downloaded.digest, archiveSha);

  mode = "always_timeout";
  attempts = 0;
  await assert.rejects(
    distribution.download(manifest.id, { retryDelayMs: 0, maxAttempts: 2 }),
    { stage: "plugin.download", code: "ERR_TIMEOUT" },
  );
  assert.equal(attempts, 2);

  mode = "stream_abort";
  await assert.rejects(
    distribution.download(manifest.id, { retryDelayMs: 0, maxAttempts: 1 }),
    { stage: "plugin.download", code: "ERR_TIMEOUT" },
  );
});

test("manifest validation accepts valid iconDataUrl and rejects invalid or oversized data URLs", () => {
  const base: PluginManifest = {
    id: "icon-plugin",
    version: "1.0.0",
    minHostApiVersion: HOST_PLUGIN_API_VERSION,
    category: "utilities",
    icon: "package",
    author: { name: "Fixture" },
    permissions: [],
    name: { "zh-CN": "图标插件", "en-US": "Icon plugin" },
    summary: { "zh-CN": "测试", "en-US": "Fixture" },
  };
  const validUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const validated = validateNshPkgManifest({ ...base, iconDataUrl: validUrl }, HOST_PLUGIN_API_VERSION);
  assert.equal(validated.iconDataUrl, validUrl);

  assert.throws(
    () => validateNshPkgManifest({ ...base, iconDataUrl: "https://example.com/icon.png" }, HOST_PLUGIN_API_VERSION),
    { stage: "nshpkg.manifest.validate", code: "ERR_NSHPKG_MANIFEST_INVALID" },
  );
  assert.throws(
    () => validateNshPkgManifest({ ...base, iconDataUrl: "data:text/html;base64,PGI+" }, HOST_PLUGIN_API_VERSION),
    { stage: "nshpkg.manifest.validate", code: "ERR_NSHPKG_MANIFEST_INVALID" },
  );
  assert.throws(
    () => validateNshPkgManifest({ ...base, iconDataUrl: "data:image/png;base64," }, HOST_PLUGIN_API_VERSION),
    { stage: "nshpkg.manifest.validate", code: "ERR_NSHPKG_MANIFEST_INVALID" },
  );
  assert.throws(
    () => validateNshPkgManifest({ ...base, iconDataUrl: "data:image/png;base64,====" }, HOST_PLUGIN_API_VERSION),
    { stage: "nshpkg.manifest.validate", code: "ERR_NSHPKG_MANIFEST_INVALID" },
  );
  assert.throws(
    () => validateNshPkgManifest({ ...base, iconDataUrl: "data:image/png;base64,A" }, HOST_PLUGIN_API_VERSION),
    { stage: "nshpkg.manifest.validate", code: "ERR_NSHPKG_MANIFEST_INVALID" },
  );
  assert.throws(
    () =>
      validateNshPkgManifest(
        { ...base, iconDataUrl: `data:image/png;base64,${Buffer.alloc(131_073).toString("base64")}` },
        HOST_PLUGIN_API_VERSION,
      ),
    { stage: "nshpkg.manifest.validate", code: "ERR_NSHPKG_MANIFEST_INVALID" },
  );
});

test("development refresh detects same-version edits only for installed plugins", async t => {
  const directory = mkdtempSync(join(tmpdir(), "looi-live-plugins-"));
  const db = new DatabaseSync(":memory:");
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  const manifest = (await import("../plugins/werewolf-judge/manifest.js")).default;
  let digest = "a".repeat(64);
  const stage = t.mock.fn(async (_digest: string, _tool: boolean) => {});
  const development = new PluginDistribution(db, {}, undefined, directory, {
    catalog: async () => ({entries: [{manifest,digest,tools:[]}], errors:[]}), stage
  });
  await development.refresh(() => false);
  assert.deepEqual(development.catalog([]).map(p => [p.id, p.installed]), [[manifest.id, false]]);
  assert.deepEqual(development.developmentUpdates(), []);
  assert.deepEqual(await development.download(manifest.id), {digest,version:manifest.version});
  assert.deepEqual(stage.mock.calls[0]?.arguments,[digest,false]);
  development.save(manifest, digest);
  digest = "b".repeat(64);
  await development.refresh(() => false);
  assert.deepEqual(development.developmentUpdates().map(entry => entry.digest), [digest]);
  development.save(manifest, digest);
  assert.deepEqual(development.developmentUpdates(), []);
  development.remove(manifest.id);
  assert.deepEqual(development.developmentUpdates(), []);
});

test("PluginTelemetryCapability records spans, errors, headers, sub-spans and mounts onto PluginHost", async () => {
  const observations: TraceObservation[] = [];
  const tracer = createLangfuseTracer({
    baseUrl: "https://langfuse.example.com",
    publicKey: "pk",
    secretKey: "sk-plugin-secret",
    fetch: async () => new Response("", { status: 200 }),
    onObservation: (obs) => observations.push(obs),
  });

  const db = new DatabaseSync(":memory:");
  let receivedCtxTelemetry: ReturnType<typeof createPluginTelemetryCapability> | undefined;
  const host = new PluginHost(
    db,
    [
      {
        manifest: {
          id: "telemetry-probe",
          version: "1.0.0",
          minHostApiVersion: HOST_PLUGIN_API_VERSION,
          category: "utilities",
          icon: "package",
          author: { name: "Test" },
          permissions: [],
          name: { "zh-CN": "遥测", "en-US": "Telemetry" },
          summary: { "zh-CN": "测试", "en-US": "Test" },
        },
        initialState: () => ({}),
        create(ctx) {
          receivedCtxTelemetry = ctx.telemetry;
          return { async start() {} };
        },
      },
    ],
    {
      tracer,
      activeTraceContext: () => ({ traceId: "1".repeat(32), parentSpanId: "2".repeat(16), traceName: "fg.task" }),
    },
  );
  try {
    assert.ok(receivedCtxTelemetry?.enabled);
    assert.equal(receivedCtxTelemetry!.currentTraceContext()?.traceId, "1".repeat(32));
    assert.equal(receivedCtxTelemetry!.currentTraceContext()?.spanId, "2".repeat(16));

    await receivedCtxTelemetry!.withSpan("plugin.probe.ok", { input: { k: "v" } }, async (span) => {
      span.setAttribute("probe.custom", 7);
      const headers = receivedCtxTelemetry!.injectHeaders({}, span.context);
      assert.match(headers.traceparent ?? "", /^00-1{32}-[0-9a-f]{16}-01$/);
      receivedCtxTelemetry!.recordSubSpan({
        name: "plugin.probe.sub",
        parent: span.context,
        startTimeMs: Date.now() - 30,
        endTimeMs: Date.now() - 10,
        attributes: { step: "child" },
      });
    });

    await assert.rejects(
      () =>
        receivedCtxTelemetry!.withSpan("plugin.probe.fail", undefined, async () => {
          throw Object.assign(new Error("boom sk-plugin-secret"), { stage: "probe.run", code: "ERR_BOOM" });
        }),
      /boom/,
    );
    await tracer.shutdown();

    const okObs = observations.find((o) => o.name === "plugin.probe.ok" && o.endedAt !== undefined);
    const subObs = observations.find((o) => o.name === "plugin.probe.sub" && o.endedAt !== undefined);
    const failObs = observations.find((o) => o.name === "plugin.probe.fail" && o.endedAt !== undefined);
    assert.ok(okObs && subObs && failObs);
    assert.equal(okObs.attributes["looi.plugin.id"], "telemetry-probe");
    assert.equal(okObs.attributes["probe.custom"], 7);
    assert.equal(subObs.parentSpanId, okObs.spanId);
    assert.equal(failObs.attributes["langfuse.observation.level"], "ERROR");
    assert.equal(failObs.attributes["langfuse.observation.metadata.failureStage"], "probe.run");
    assert.equal(failObs.attributes["langfuse.observation.metadata.errorCode"], "ERR_BOOM");
    assert.doesNotMatch(String(failObs.attributes["langfuse.observation.status_message"]), /sk-plugin-secret/);
    assert.equal(runtimeModules["@opentelemetry/api"], otelApi);
  } finally {
    await host.close();
    db.close();
  }
});
