import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import {
  createEmptyPluginCatalog,
  fetchPublishedCatalog,
  mergePluginCatalog,
  parsePluginCatalogDocument,
  selectCatalogEntries,
  type PluginCatalogReleaseRecord,
} from "../runtime/plugins/catalog-releases.js";
import { HOST_PLUGIN_API_VERSION, type PluginManifest } from "../runtime/plugins/shared-types.js";
import {
  computePluginReleasePlan,
  discoverOptionalPluginManifests,
  loadCatalogInput,
  resolvePluginTestScripts,
} from "../scripts/release-plugins.js";

function makeManifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    id: "sample-plugin",
    version: "1.0.0",
    minHostApiVersion: HOST_PLUGIN_API_VERSION,
    category: "utilities",
    icon: "package",
    author: { name: "Super LOOI" },
    permissions: [],
    name: { "zh-CN": "示例插件", "en-US": "Sample plugin" },
    summary: { "zh-CN": "测试", "en-US": "Sample" },
    ...overrides,
  };
}

function makeRecord(
  id: string,
  version: string,
  minHostApiVersion = HOST_PLUGIN_API_VERSION,
  auxiliaryAssets?: PluginCatalogReleaseRecord["auxiliaryAssets"],
): PluginCatalogReleaseRecord {
  return {
    version,
    manifest: makeManifest({ id, version, minHostApiVersion }),
    packageAsset: `${id}-${version}.nshpkg`,
    packageUrl: `https://example.com/${id}-${version}.nshpkg`,
    sha256: "a".repeat(64),
    size: 512,
    publishedAt: "2026-12-05T00:00:00Z",
    ...(auxiliaryAssets ? { auxiliaryAssets } : {}),
  };
}

test("discoverOptionalPluginManifests discovers all 14 optional plugins and excludes builtinCore", async () => {
  const pluginsDir = resolve(import.meta.dirname, "../plugins");
  const manifests = await discoverOptionalPluginManifests(pluginsDir);
  const ids = manifests.map((m) => m.id);
  assert.equal(ids.includes("vision-person-tracker"), false);
  assert.equal(ids.length, 14);
  for (const required of [
    "agy",
    "calendar",
    "codex",
    "feishu",
    "github",
    "gitlab",
    "mail",
    "orca-bridge",
    "provider-kimi",
    "provider-minimax",
    "provider-openai",
    "provider-xiaomi",
    "provider-zai",
    "werewolf-judge",
  ]) {
    assert.ok(ids.includes(required), `missing optional plugin ${required}`);
  }
});

test("computePluginReleasePlan handles changed, downgrade, all, explicit csv, force, and dryRun", () => {
  const local = [
    makeManifest({ id: "alpha", version: "1.2.0" }),
    makeManifest({ id: "beta", version: "1.0.0" }),
    makeManifest({ id: "codex", version: "1.1.0" }),
  ];
  const catalog = {
    schemaVersion: 1 as const,
    updatedAt: "2026-12-05T00:00:00Z",
    plugins: {
      alpha: [makeRecord("alpha", "1.1.0")],
      beta: [makeRecord("beta", "1.0.0")],
    },
  };

  // changed: alpha bumped, beta unchanged, codex initial
  const changedPlan = computePluginReleasePlan(local, catalog, {
    selection: "changed",
    force: false,
    dryRun: false,
  });
  assert.deepEqual(changedPlan.items, [
    { id: "alpha", version: "1.2.0", previousVersion: "1.1.0", reason: "version_bump" },
    { id: "codex", version: "1.1.0", reason: "initial" },
  ]);
  assert.equal(changedPlan.needsGo, true);

  // no-op when catalog matches all local versions
  const syncedCatalog = {
    schemaVersion: 1 as const,
    updatedAt: "2026-12-05T00:00:00Z",
    plugins: {
      alpha: [makeRecord("alpha", "1.2.0")],
      beta: [makeRecord("beta", "1.0.0")],
      codex: [makeRecord("codex", "1.1.0")],
    },
  };
  const noopPlan = computePluginReleasePlan(local, syncedCatalog, {
    selection: "changed",
    force: false,
    dryRun: false,
  });
  assert.deepEqual(noopPlan.items, []);
  assert.equal(noopPlan.needsGo, false);

  // explicit published plugin without force or dryRun rejects
  assert.throws(
    () =>
      computePluginReleasePlan(local, syncedCatalog, {
        selection: "beta",
        force: false,
        dryRun: false,
      }),
    /already published/,
  );

  // force rebuilds already published explicit selection
  const forcedPlan = computePluginReleasePlan(local, syncedCatalog, {
    selection: "beta, alpha",
    force: true,
    dryRun: false,
  });
  assert.deepEqual(forcedPlan.pluginIds, ["beta", "alpha"]);
  assert.equal(forcedPlan.items[0]?.reason, "forced_rebuild");

  // dryRun allows rebuilding already published version
  const dryPlan = computePluginReleasePlan(local, syncedCatalog, {
    selection: "all",
    force: false,
    dryRun: true,
  });
  assert.equal(dryPlan.items.length, 3);
  assert.ok(dryPlan.items.every((item) => item.reason === "dry_run"));

  // unknown plugin id rejects
  assert.throws(
    () =>
      computePluginReleasePlan(local, syncedCatalog, {
        selection: "vision-person-tracker",
        force: false,
        dryRun: false,
      }),
    /Unknown or builtin/,
  );

  // manifest lower than published version rejects
  assert.throws(
    () =>
      computePluginReleasePlan(
        [makeManifest({ id: "alpha", version: "1.0.0" })],
        syncedCatalog,
        { selection: "changed", force: false, dryRun: false },
      ),
    /lower than published/,
  );
});

test("mergePluginCatalog preserves highest version per Host API bucket + latest 2 and computes prunedAssets", () => {
  const existing = {
    schemaVersion: 1 as const,
    updatedAt: "2026-12-01T00:00:00Z",
    plugins: {
      codex: [
        makeRecord("codex", "1.0.0", 2, [
          { name: "codex-1.0.0-looi-cloud", url: "https://example.com/100", sha256: "1".repeat(64), size: 10 },
        ]),
        makeRecord("codex", "1.1.0", 2, [
          { name: "codex-1.1.0-looi-cloud", url: "https://example.com/110", sha256: "2".repeat(64), size: 10 },
        ]),
        makeRecord("codex", "1.2.0", 2, [
          { name: "codex-1.2.0-looi-cloud", url: "https://example.com/120", sha256: "3".repeat(64), size: 10 },
        ]),
        makeRecord("codex", "2.0.0", 8, [
          { name: "codex-2.0.0-looi-cloud", url: "https://example.com/200", sha256: "4".repeat(64), size: 10 },
        ]),
      ],
    },
  };

  const incoming = [
    makeRecord("codex", "2.1.0", 8, [
      { name: "codex-2.1.0-looi-cloud", url: "https://example.com/210", sha256: "5".repeat(64), size: 10 },
    ]),
  ];

  const merged = mergePluginCatalog(existing, incoming, {
    nowIso: "2026-12-05T12:00:00Z",
    keepLatestPerPlugin: 2,
  });

  // Retained: 2.1.0 (latest + head of API 8), 2.0.0 (2nd latest), 1.2.0 (head of API 2)
  assert.deepEqual(
    merged.document.plugins.codex?.map((r) => r.version),
    ["2.1.0", "2.0.0", "1.2.0"],
  );
  // Pruned: 1.1.0 and 1.0.0 packages + auxiliary binaries
  assert.deepEqual(merged.prunedAssets, [
    "codex-1.0.0-looi-cloud",
    "codex-1.0.0.nshpkg",
    "codex-1.1.0-looi-cloud",
    "codex-1.1.0.nshpkg",
  ]);

  const empty = createEmptyPluginCatalog();
  const parsed = parsePluginCatalogDocument(merged.document);
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(empty.schemaVersion, 1);
});

test("resolvePluginTestScripts deduplicates provider tests and preserves host + plugin scripts", () => {
  const pkgScripts = {
    "test:plugin-host": "node x",
    "test:provider-plugins": "node p",
    "test:codex": "node c && go test",
    "test:feishu": "node f",
  };
  assert.deepEqual(
    resolvePluginTestScripts(["provider-kimi", "provider-openai", "codex", "feishu", "agy"], pkgScripts),
    ["test:plugin-host", "test:provider-plugins", "test:codex", "test:feishu"],
  );
});

test("parsePluginCatalogDocument and selectCatalogEntries enforce schema, sha256, and builtinCore rules", () => {
  assert.throws(
    () => parsePluginCatalogDocument({ schemaVersion: 99, plugins: {} }),
    { stage: "plugin.catalog.parse", code: "ERR_PLUGIN_CATALOG_SCHEMA" },
  );

  const valid = makeRecord("alpha", "1.0.0", HOST_PLUGIN_API_VERSION);
  const blocked = makeRecord("alpha", "2.0.0", HOST_PLUGIN_API_VERSION + 1);
  const badDigest = { ...makeRecord("bad-sha", "1.0.0"), sha256: "not-a-sha" };
  const builtin = makeRecord("core-x", "1.0.0");
  (builtin.manifest as any).builtinCore = true;

  const selected = selectCatalogEntries(
    {
      schemaVersion: 1,
      updatedAt: "2026-12-05T00:00:00Z",
      plugins: {
        alpha: [valid, blocked],
        "bad-sha": [badDigest],
        "core-x": [builtin],
        "vision-person-tracker": [makeRecord("vision-person-tracker", "1.0.0")],
      },
    },
    HOST_PLUGIN_API_VERSION,
  );

  assert.deepEqual(
    selected.entries.map((e) => [e.manifest.id, e.manifest.version, e.sha256]),
    [["alpha", "1.0.0", "a".repeat(64)]],
  );
  assert.deepEqual(
    selected.blocked.map((b) => [b.id, b.version, b.minHostApiVersion]),
    [["alpha", "2.0.0", HOST_PLUGIN_API_VERSION + 1]],
  );
  assert.equal(selected.errors.length, 2);
  assert.match(selected.errors[0]!, /ERR_PLUGIN_CATALOG_SCHEMA/);
  assert.match(selected.errors[1]!, /ERR_PLUGIN_CATALOG_IDENTITY/);
});

test("loadCatalogInput and fetchPublishedCatalog distinguish HTTP 404 bootstrap from real HTTP/JSON/timeout failures", async (t) => {
  const url = "https://example.com/plugins-catalog/catalog.json";
  let mode: "404" | "403" | "bad_json" | "timeout" = "404";

  t.mock.method(globalThis, "fetch", async () => {
    if (mode === "404") return new Response("Not Found", { status: 404, statusText: "Not Found" });
    if (mode === "403") return new Response("Forbidden", { status: 403, statusText: "Forbidden" });
    if (mode === "bad_json") return new Response("{not-json", { status: 200 });
    throw new DOMException("Timed out", "TimeoutError");
  });

  // 404 with bootstrapEmpty=true yields empty catalog; without bootstrapEmpty it fails loudly
  const bootstrapped = await loadCatalogInput(url, true);
  assert.deepEqual(bootstrapped, createEmptyPluginCatalog());
  await assert.rejects(loadCatalogInput(url, false), /HTTP 404/);

  // 403/5xx never silently downgrade to empty catalog even with bootstrapEmpty=true
  mode = "403";
  await assert.rejects(loadCatalogInput(url, true), /HTTP 403/);
  await assert.rejects(fetchPublishedCatalog({ catalogUrl: url }), {
    stage: "plugin.catalog.fetch",
    code: 403,
  });

  // Malformed JSON and TimeoutError retain exact error stage/code
  mode = "bad_json";
  await assert.rejects(fetchPublishedCatalog({ catalogUrl: url }), {
    stage: "plugin.catalog.parse",
    code: "ERR_PLUGIN_CATALOG_JSON",
  });

  mode = "timeout";
  await assert.rejects(fetchPublishedCatalog({ catalogUrl: url }), {
    stage: "plugin.catalog.fetch",
    code: "ERR_TIMEOUT",
  });
});
