import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { youtubeMusicManifest } from "../plugins/youtube-music/manifest.js";
import {
  OFFICIAL_PLUGIN_CATALOG_SOURCE,
  computePluginUpdateInfo,
  createEmptyPluginCatalog,
  fetchPublishedCatalog,
  mergePluginCatalog,
  parsePluginCatalogDocument,
  selectCatalogEntries,
  type PluginCatalogDocument,
  type PluginCatalogReleaseRecord,
} from "../runtime/plugins/catalog-releases.js";
import { HOST_PLUGIN_API_VERSION, type PluginManifest } from "../runtime/plugins/shared-types.js";
import {
  parsePluginChangelog,
  readPluginReleaseNotes,
  renderCatalogReleaseNotes,
} from "../scripts/plugin-changelog.js";
import {
  computePluginReleasePlan,
  discoverOptionalPluginManifests,
  loadCatalogInput,
  reconcilePluginCatalog,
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

test("discoverOptionalPluginManifests discovers all optional plugins and excludes builtinCore", async () => {
  const pluginsDir = resolve(import.meta.dirname, "../plugins");
  const manifests = await discoverOptionalPluginManifests(pluginsDir);
  const ids = manifests.map((m) => m.id);
  assert.equal(ids.includes("vision-person-tracker"), false);
  for (const required of [
    "lan-robot",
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
    "provider-xai",
    "provider-xiaomi",
    "provider-zai",
    "werewolf-judge",
    "youtube-music",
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

  // Default keepLatestPerPlugin=1 keeps only highest per Host API bucket + deduplicated history
  const defaultMerged = mergePluginCatalog(existing, incoming, {
    nowIso: "2026-12-05T12:00:00Z",
    source: OFFICIAL_PLUGIN_CATALOG_SOURCE,
    maxHistoryEntries: 10,
  });
  assert.deepEqual(
    defaultMerged.document.plugins.codex?.map((r) => r.version),
    ["2.1.0", "1.2.0"],
  );
  assert.ok(defaultMerged.prunedAssets.includes("codex-2.0.0.nshpkg"));
  assert.equal(defaultMerged.document.source?.id, "official");
  assert.equal(defaultMerged.document.history?.[0]?.previousVersion, "2.0.0");

  const empty = createEmptyPluginCatalog();
  const parsed = parsePluginCatalogDocument(defaultMerged.document);
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(parsed.source?.trust, "official");
  assert.equal(parsed.history?.length, 1);
  assert.equal(empty.schemaVersion, 1);

  assert.throws(
    () => parsePluginCatalogDocument({ schemaVersion: 1, plugins: {}, source: { id: "", name: "Bad" } }),
    { stage: "plugin.catalog.parse", code: "ERR_PLUGIN_CATALOG_SCHEMA" },
  );
  assert.throws(
    () => parsePluginCatalogDocument({ schemaVersion: 1, plugins: {}, history: [{ pluginId: 123 }] }),
    { stage: "plugin.catalog.parse", code: "ERR_PLUGIN_CATALOG_SCHEMA" },
  );
  assert.throws(
    () =>
      parsePluginCatalogDocument({
        schemaVersion: 1,
        plugins: {},
        history: [{ pluginId: "alpha", version: "bad", publishedAt: "2026-12-06T00:00:00Z", releaseNotes: "x" }],
      }),
    { stage: "plugin.catalog.parse", code: "ERR_PLUGIN_CATALOG_SCHEMA" },
  );

  // Mixed ISO timestamp formats compare chronologically rather than lexicographically
  const mixedTimeMerged = mergePluginCatalog(
    createEmptyPluginCatalog(),
    [
      { ...makeRecord("beta", "1.0.0"), publishedAt: "2026-12-06T02:00:00Z" },
      { ...makeRecord("alpha", "1.0.0"), publishedAt: "2026-12-06T02:00:00.500Z" },
    ],
  );
  assert.deepEqual(
    mixedTimeMerged.document.history?.map((h) => h.pluginId),
    ["alpha", "beta"],
  );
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

test("YouTube Music requires a host upgrade on v11 and is installable on v12", () => {
  const { id, version } = youtubeMusicManifest;
  const release = { ...makeRecord(id, version), manifest: youtubeMusicManifest };
  const { document } = mergePluginCatalog(createEmptyPluginCatalog(), [release]);
  const legacy = selectCatalogEntries(document, 11);
  assert.deepEqual(legacy.errors, []);
  assert.deepEqual(legacy.entries, []);
  const update = computePluginUpdateInfo({ id, installedVersion: "1.1.1", blocked: legacy.blocked[0] });
  assert.equal(update.status, "host_upgrade_required");
  assert.equal(update.requiredHostApiVersion, 12);

  const current = selectCatalogEntries(document, 12);
  assert.deepEqual(current.errors, []);
  assert.deepEqual(current.blocked, []);
  assert.deepEqual(current.entries[0]?.manifest, youtubeMusicManifest);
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

test("parsePluginChangelog, readPluginReleaseNotes, renderCatalogReleaseNotes, and reconcilePluginCatalog enforce handcrafted notes", async (t) => {
  const parsed = parsePluginChangelog(
    `# Changelog\n\n## [Unreleased]\n\n- WIP\n\n## [1.0.1] - 2026-12-06\n\n- Added logo | icon\n- Improved layout\n\n## [1.0.0]\n\n- Initial release\n\n[1.0.0]: https://example.com/1.0.0\n`,
    "sample/CHANGELOG.md",
  );
  assert.equal(parsed.size, 2);
  assert.equal(parsed.get("1.0.1")?.date, "2026-12-06");
  assert.match(parsed.get("1.0.1")!.notes, /Added logo \| icon/);
  assert.equal(parsed.get("1.0.0")?.notes, "- Initial release");

  assert.throws(
    () => parsePluginChangelog("## [1.0.0]\n- a\n## [1.0.0]\n- b\n", "dup/CHANGELOG.md"),
    /Duplicate CHANGELOG entry/,
  );

  const tmpPlugins = mkdtempSync(join(tmpdir(), "looi-changelog-"));
  t.after(() => rmSync(tmpPlugins, { recursive: true, force: true }));
  mkdirSync(join(tmpPlugins, "alpha"), { recursive: true });
  assert.throws(() => readPluginReleaseNotes(tmpPlugins, "alpha", "1.0.0"), /missing .*CHANGELOG\.md/);
  writeFileSync(join(tmpPlugins, "alpha", "CHANGELOG.md"), "## [1.0.0]\n\n");
  assert.throws(() => readPluginReleaseNotes(tmpPlugins, "alpha", "1.0.0"), /missing non-empty notes/);

  // Verify every real optional plugin has a valid CHANGELOG.md entry for its manifest version
  const realPluginsDir = resolve(import.meta.dirname, "../plugins");
  const realManifests = await discoverOptionalPluginManifests(realPluginsDir);
  for (const manifest of realManifests) {
    const entry = readPluginReleaseNotes(realPluginsDir, manifest.id, manifest.version);
    assert.ok(entry.notes.trim().length > 0, `empty changelog for ${manifest.id}@${manifest.version}`);
  }

  // Reconcile trims redundant same-Host-API asset, injects handcrafted notes, and renders Markdown
  const staleCatalog: PluginCatalogDocument = {
    schemaVersion: 1,
    updatedAt: "2026-12-06T01:00:00Z",
    plugins: {
      "provider-openai": [
        { ...makeRecord("provider-openai", "1.0.0", 7), publishedAt: "2026-12-05T10:00:00Z", releaseNotes: "git commit noise" },
        { ...makeRecord("provider-openai", "1.0.1", 7), publishedAt: "2026-12-06T01:00:00Z", releaseNotes: "git commit noise", htmlUrl: "https://github.com/GrinZero/super-looi/commit/1234567" },
      ],
    },
  };
  const reconciled = reconcilePluginCatalog(staleCatalog, realPluginsDir, "2026-12-06T02:00:00Z");
  assert.deepEqual(reconciled.document.plugins["provider-openai"]?.map((r) => r.version), ["1.0.1"]);
  assert.deepEqual(reconciled.prunedAssets, ["provider-openai-1.0.0.nshpkg"]);
  assert.match(reconciled.document.plugins["provider-openai"]![0]!.releaseNotes!, /OpenAI/);
  assert.equal(reconciled.document.history?.length, 2);
  assert.equal(reconciled.document.history?.[0]?.previousVersion, "1.0.0");

  // Reconciling a pruned catalog preserves previously recorded history & previousVersion
  const prunedSecondPass = reconcilePluginCatalog(
    {
      ...reconciled.document,
      plugins: {
        "provider-openai": reconciled.document.plugins["provider-openai"]!,
      },
    },
    realPluginsDir,
    "2026-12-06T03:00:00Z",
  );
  assert.equal(prunedSecondPass.document.history?.length, 2);
  assert.equal(prunedSecondPass.document.history?.[0]?.previousVersion, "1.0.0");

  const markdown = renderCatalogReleaseNotes(reconciled.document);
  assert.match(markdown, /## 当前插件列表/);
  assert.match(markdown, /\| .* \| `provider-openai` \| `v1\.0\.1` \|/);
  assert.match(markdown, /## 最近更新记录/);
  assert.match(markdown, /`v1\.0\.0` → `v1\.0\.1` \(\[1234567\]/);
});
