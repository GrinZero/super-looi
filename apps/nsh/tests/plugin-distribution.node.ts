import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { PluginDistribution } from "../runtime/plugins/distribution.js";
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
  const texts = new Map<string, unknown>();
  let assetId = 0;
  const release = (entry: PluginManifest) => {
    const tag = `plugin-${entry.id}-v${entry.version}`;
    const manifestUrl = `https://example.com/${tag}/manifest.json`;
    texts.set(manifestUrl, entry);
    return {
      tag_name: tag,
      assets: [
        {
          id: ++assetId,
          name: "manifest.json",
          browser_download_url: manifestUrl,
        },
        {
          id: ++assetId,
          name: entry.id + ".nshpkg",
          browser_download_url: manifestUrl.replace("manifest.json", "package"),
        },
      ],
    };
  };
  let rows = [
    release(manifest),
    release({
      ...manifest,
      version: "2.0.0",
      minHostApiVersion: HOST_PLUGIN_API_VERSION + 1,
    }),
  ];
  const archive = "test archive";
  const remote = t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("api.github.com")) return Response.json(rows);
    if (url.endsWith("/package")) return new Response(archive);
    return Response.json(texts.get(url));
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
  assert.equal(digest, createHash("sha256").update(archive).digest("hex"));
  assert.equal(readFileSync(join(root, digest + ".nshpkg"), "utf8"), archive);
  const importModule = t.mock.fn(async (name: string) => {
    assert.equal(name, `looi-plugin-${manifest.id}-${digest}.js`);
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
    { code: 503 },
  );
  assert.equal(distribution.catalog([])[0]?.id, manifest.id);

  const broken = release({ ...manifest, id: "broken-release" });
  texts.set(broken.assets[0]!.browser_download_url, {});
  rows.push(broken);
  await assert.rejects(
    distribution.refresh(() => false),
    /broken-release@1.2.0/,
  );
  assert.equal(distribution.catalog([])[0]?.id, manifest.id);

  rows = [];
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
