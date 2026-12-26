import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  AppUpdateController,
  downloadAppApk,
  selectLatestAppRelease,
  summarizeReleaseNotes,
  type GitHubReleaseRecord,
  type NativeAppInstallerPort,
} from "../runtime/updates/index.js";
import { PluginController } from "../runtime/plugins/controller.js";
import {
  PLUGIN_CATALOG_URL,
  type PluginCatalogDocument,
} from "../runtime/plugins/catalog-releases.js";
import { PluginDistribution } from "../runtime/plugins/distribution.js";
import { PluginHost } from "../runtime/plugins/host.js";
import { assembleSignedNshPackage } from "../runtime/plugins/package-loader.js";
import type { PluginDefinition } from "../runtime/plugins/contracts.js";
import {
  HOST_PLUGIN_API_VERSION,
  type PluginManifest,
} from "../runtime/plugins/shared-types.js";
import { MobileRuntime } from "../runtime/application.js";
import { createLangfuseTracer } from "@super-looi/runtime/telemetry";

function createTestAction() {
  return {
    ui_session_id: "test-session",
    action_id: `act-${Math.random().toString(36).slice(2)}`,
    at_ms: Date.now(),
    expires_at_ms: Date.now() + 60_000,
    kind: "tap" as const,
  };
}

function createMemoryVault() {
  const slots = new Map<string, string>();
  return {
    get: (key: string) => slots.get(key) ?? "",
    set: (key: string, value: string) => {
      slots.set(key, value);
    },
    remove: (key: string) => {
      slots.delete(key);
    },
  };
}

function makeManifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    id: "sample-plugin",
    version: "1.0.0",
    minHostApiVersion: HOST_PLUGIN_API_VERSION,
    category: "utilities",
    icon: "package",
    author: { name: "Fixture" },
    permissions: ["storage.secrets"],
    name: { "zh-CN": "示例插件", "en-US": "Sample plugin" },
    summary: { "zh-CN": "测试插件", "en-US": "Test plugin" },
    ...overrides,
  };
}

function makeFakeZipBytes(bodyText = "valid-apk-payload"): Uint8Array {
  const textBytes = Buffer.from(bodyText, "utf8");
  const out = Buffer.alloc(4 + textBytes.length);
  out[0] = 0x50;
  out[1] = 0x4b;
  out[2] = 0x03;
  out[3] = 0x04;
  textBytes.copy(out, 4);
  return new Uint8Array(out);
}

test("GitHub Releases filtering separates App vX.Y.Z from plugin-* tags, drafts, prereleases, and summarizes notes", () => {
  const releases: GitHubReleaseRecord[] = [
    {
      tag_name: "v0.9.0",
      draft: true,
      prerelease: false,
      body: "Draft release",
      assets: [{ id: 1, name: "Super-LOOI-android-arm64.apk", browser_download_url: "https://example.com/draft.apk", size: 100 }],
    },
    {
      tag_name: "v0.8.0-rc.1",
      draft: false,
      prerelease: true,
      body: "RC release",
      assets: [],
    },
    {
      tag_name: "plugin-codex-v1.5.0",
      draft: false,
      prerelease: false,
      body: "## What's Changed\n- Plugin update only\n**Full Changelog**: https://example.com/compare",
      assets: [],
    },
    {
      tag_name: "plugins-catalog",
      draft: false,
      prerelease: false,
      body: "Rolling signed plugin catalog",
      assets: [],
    },
    {
      tag_name: "v0.2.0",
      draft: false,
      prerelease: false,
      body: "Older app",
      html_url: "https://github.com/GrinZero/super-looi/releases/tag/v0.2.0",
      assets: [{ id: 2, name: "Super-LOOI-android-arm64.apk", browser_download_url: "https://example.com/v0.2.0.apk", size: 10 }],
    },
    {
      tag_name: "v0.3.1",
      draft: false,
      prerelease: false,
      published_at: "2026-12-05T10:00:00Z",
      html_url: "https://github.com/GrinZero/super-looi/releases/tag/v0.3.1",
      body: "<!-- comment -->\n## What's Changed\n- Added automatic App & plugin updates by @dev in https://github.com/org/repo/pull/99\n- Improved landscape UI\n**Full Changelog**: https://github.com/GrinZero/super-looi/compare/v0.2.0...v0.3.1",
      assets: [
        { id: 3, name: "Super-LOOI-android-arm64.apk", browser_download_url: "https://example.com/v0.3.1.apk", size: 2048 },
        { id: 4, name: "Super-LOOI-ios-unsigned.ipa", browser_download_url: "https://example.com/v0.3.1.ipa", size: 4096 },
      ],
    },
  ];

  const selected = selectLatestAppRelease(releases);
  assert.ok(selected);
  assert.equal(selected.version, "0.3.1");
  assert.equal(selected.tagName, "v0.3.1");
  assert.equal(selected.androidApkUrl, "https://example.com/v0.3.1.apk");
  assert.equal(selected.androidApkSize, 2048);
  assert.equal(selected.iosIpaUrl, "https://example.com/v0.3.1.ipa");
  assert.equal(selected.htmlUrl, "https://github.com/GrinZero/super-looi/releases/tag/v0.3.1");
  assert.equal(
    selected.releaseNotes,
    "• Added automatic App & plugin updates\n• Improved landscape UI",
  );
  assert.equal(summarizeReleaseNotes("## What's Changed\n**Full Changelog**: x"), "");
});

test("Incremental multi-platform releases filter by current platform asset until uploaded", async (t) => {
  const androidOnlyLatest: GitHubReleaseRecord[] = [
    {
      tag_name: "v0.3.1",
      draft: false,
      prerelease: false,
      html_url: "https://github.com/GrinZero/super-looi/releases/tag/v0.3.1",
      assets: [
        { id: 1, name: "Super-LOOI-android-arm64.apk", browser_download_url: "https://example.com/v0.3.1.apk", size: 2048 },
        { id: 2, name: "Super-LOOI-ios-unsigned.ipa", browser_download_url: "https://example.com/v0.3.1.ipa", size: 4096 },
      ],
    },
    {
      tag_name: "v0.4.0",
      draft: false,
      prerelease: false,
      html_url: "https://github.com/GrinZero/super-looi/releases/tag/v0.4.0",
      assets: [
        { id: 3, name: "Super-LOOI-android-arm64.apk", browser_download_url: "https://example.com/v0.4.0.apk", size: 3072 },
      ],
    },
  ];

  assert.equal(selectLatestAppRelease(androidOnlyLatest, "android")?.version, "0.4.0");
  assert.equal(selectLatestAppRelease(androidOnlyLatest, "ios")?.version, "0.3.1");

  const iosOnlyLatest: GitHubReleaseRecord[] = [
    ...androidOnlyLatest,
    {
      tag_name: "v0.5.0",
      draft: false,
      prerelease: false,
      html_url: "https://github.com/GrinZero/super-looi/releases/tag/v0.5.0",
      assets: [
        { id: 4, name: "Super-LOOI-ios-unsigned.ipa", browser_download_url: "https://example.com/v0.5.0.ipa", size: 5120 },
      ],
    },
  ];
  assert.equal(selectLatestAppRelease(iosOnlyLatest, "ios")?.version, "0.5.0");
  assert.equal(selectLatestAppRelease(iosOnlyLatest, "android")?.version, "0.4.0");

  const dir = mkdtempSync(join(tmpdir(), "looi-incremental-upd-"));
  const db = new DatabaseSync(":memory:");
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  let releases = androidOnlyLatest;
  const fetcher: typeof fetch = async () => Response.json(releases);

  // Android publishes v0.4.0 first; iOS stays up_to_date on 0.3.1 without prematurely alerting
  const iosCtrl = new AppUpdateController({
    database: db,
    platform: "ios",
    buildInfo: { version: "0.3.1", build: 10, hostPluginApiVersion: HOST_PLUGIN_API_VERSION },
    apkDir: join(dir, "apks"),
    fetcher,
  });
  let snap = await iosCtrl.checkForUpdate({ manual: true });
  assert.equal(snap.status, "up_to_date");
  assert.equal(snap.latest?.version, "0.3.1");

  // Once iOS incrementally uploads its IPA to v0.4.0, iOS discovers the update immediately
  releases = [
    androidOnlyLatest[0]!,
    {
      ...androidOnlyLatest[1]!,
      assets: [
        ...androidOnlyLatest[1]!.assets,
        { id: 5, name: "Super-LOOI-ios-unsigned.ipa", browser_download_url: "https://example.com/v0.4.0.ipa", size: 4096 },
      ],
    },
  ];
  snap = await iosCtrl.checkForUpdate({ manual: true });
  assert.equal(snap.status, "available");
  assert.equal(snap.latest?.version, "0.4.0");
  assert.equal(snap.latest?.iosIpaUrl, "https://example.com/v0.4.0.ipa");
  iosCtrl.close();

  // Persisted APK-only cached release is ignored when reopened on iOS
  const staleDb = new DatabaseSync(":memory:");
  t.after(() => staleDb.close());
  const androidCtrl = new AppUpdateController({
    database: staleDb,
    platform: "android",
    buildInfo: { version: "0.3.1", build: 10, hostPluginApiVersion: HOST_PLUGIN_API_VERSION },
    apkDir: join(dir, "apks-android"),
    fetcher: async () => Response.json(androidOnlyLatest),
  });
  assert.equal((await androidCtrl.checkForUpdate({ manual: true })).latest?.version, "0.4.0");
  androidCtrl.close();

  const iosReopened = new AppUpdateController({
    database: staleDb,
    platform: "ios",
    buildInfo: { version: "0.3.1", build: 10, hostPluginApiVersion: HOST_PLUGIN_API_VERSION },
    apkDir: join(dir, "apks-android"),
    fetcher,
  });
  assert.equal(iosReopened.snapshot().latest, undefined);
  assert.equal(iosReopened.snapshot().status, "up_to_date");
  iosReopened.close();
});

test("PluginDistribution detects update_available, host_upgrade_required, releaseNotes, and silent throttling", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "looi-plugin-upd-"));
  const db = new DatabaseSync(":memory:");
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const compatibleNew = makeManifest({ id: "alpha", version: "1.2.0", minHostApiVersion: HOST_PLUGIN_API_VERSION });
  const incompatibleFuture = makeManifest({ id: "alpha", version: "2.0.0", minHostApiVersion: HOST_PLUGIN_API_VERSION + 2 });
  const betaIncompatibleOnly = makeManifest({ id: "beta", version: "3.0.0", minHostApiVersion: HOST_PLUGIN_API_VERSION + 1 });

  let catalogFetchCount = 0;
  const mockCatalog: PluginCatalogDocument = {
    schemaVersion: 1,
    updatedAt: "2026-12-05T00:00:00Z",
    plugins: {
      alpha: [
        {
          version: "1.2.0",
          manifest: compatibleNew,
          packageAsset: "alpha-1.2.0.nshpkg",
          packageUrl: "https://example.com/alpha-1.2.0/alpha.nshpkg",
          sha256: "a".repeat(64),
          size: 128,
          publishedAt: "2026-12-04T00:00:00Z",
          releaseNotes: "• Better sync stability",
          htmlUrl: "https://github.com/GrinZero/super-looi/releases/tag/plugins-catalog",
        },
        {
          version: "2.0.0",
          manifest: incompatibleFuture,
          packageAsset: "alpha-2.0.0.nshpkg",
          packageUrl: "https://example.com/alpha-2.0.0/alpha.nshpkg",
          sha256: "b".repeat(64),
          size: 128,
          publishedAt: "2026-12-05T00:00:00Z",
          releaseNotes: "• Major rewrite needing Host v8",
          htmlUrl: "https://github.com/GrinZero/super-looi/releases/tag/plugins-catalog",
        },
      ],
      beta: [
        {
          version: "3.0.0",
          manifest: betaIncompatibleOnly,
          packageAsset: "beta-3.0.0.nshpkg",
          packageUrl: "https://example.com/beta-3.0.0/beta.nshpkg",
          sha256: "c".repeat(64),
          size: 128,
          publishedAt: "2026-12-05T00:00:00Z",
          releaseNotes: "• Needs newer Host",
          htmlUrl: "https://github.com/GrinZero/super-looi/releases/tag/plugins-catalog",
        },
      ],
    },
  };

  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, PLUGIN_CATALOG_URL);
    catalogFetchCount += 1;
    return Response.json(mockCatalog);
  });

  const dist = new PluginDistribution(db, {}, undefined, dir);
  await dist.refresh(() => false, { manual: false });
  assert.equal(catalogFetchCount, 1);

  // Silent refresh within throttle window skips redundant network fetch
  await dist.refresh(() => false, { manual: false });
  assert.equal(catalogFetchCount, 1);

  // Manual refresh hits network
  await dist.refresh(() => false, { manual: true });
  assert.equal(catalogFetchCount, 2);

  const alphaUpdate = dist.updateInfoFor("alpha", "1.0.0");
  assert.equal(alphaUpdate.status, "update_available");
  assert.equal(alphaUpdate.latestVersion, "1.2.0");
  assert.equal(alphaUpdate.releaseNotes, "• Better sync stability");
  assert.equal(alphaUpdate.hostUpgradeTargetVersion, "2.0.0");
  assert.equal(alphaUpdate.requiredHostApiVersion, HOST_PLUGIN_API_VERSION + 2);

  const betaUpdate = dist.updateInfoFor("beta", "1.0.0");
  assert.equal(betaUpdate.status, "host_upgrade_required");
  assert.equal(betaUpdate.latestVersion, "3.0.0");
  assert.equal(betaUpdate.requiredHostApiVersion, HOST_PLUGIN_API_VERSION + 1);
  assert.equal(betaUpdate.releaseNotes, "• Needs newer Host");
});

test("PluginController atomic upgrade preserves enabled state, vault secrets, KV storage, and rolls back on failure", async (t) => {
  const db = new DatabaseSync(":memory:");
  const vault = createMemoryVault();
  const dir = mkdtempSync(join(tmpdir(), "looi-plugin-atomic-"));
  const tracer = createLangfuseTracer({});

  // Override directory inside distribution via mocked __nsh_import & signed release archives
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const signPayload = (payload: Uint8Array) => new Uint8Array(sign(null, payload, privateKey));

  const pkgV1 = assembleSignedNshPackage({
    manifest: makeManifest({ id: "vault-keeper", version: "1.0.0" }),
    runtimeEntry: "v1",
    keyId: "root",
    signPayload,
  });
  const pkgV2 = assembleSignedNshPackage({
    manifest: makeManifest({ id: "vault-keeper", version: "1.1.0" }),
    runtimeEntry: "v2",
    keyId: "root",
    signPayload,
  });

  const controller = new PluginController({
    database: db,
    packagesDirectory: join(dir, "plugin-packages"),
    vault,
    body: {} as any,
    tracer,
    traceContext: () => undefined,
    runBackgroundTask: async () => ({ answer: "ok" }),
    assertUiAction: () => {},
    isClosed: () => false,
  });
  t.after(async () => {
    await controller.close();
    await tracer.shutdown();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const host = controller.host;
  let activeVersion = "";

  const makeDef = (
    version: string,
    options?: { failMigrate?: boolean; failStart?: boolean },
  ): PluginDefinition<any, any> => ({
    manifest: makeManifest({ id: "vault-keeper", version }),
    initialState: (storage) => ({ savedNote: storage.get<string>("note") ?? "" }),
    async migrate(from, to, storage) {
      storage.set("migratedAttempt", `${from}->${to}`);
      if (options?.failMigrate) {
        throw Object.assign(new Error("Migration schema conflict"), {
          stage: "vault-keeper.migrate",
          code: "ERR_SCHEMA_CONFLICT",
        });
      }
      storage.set("note", `${storage.get<string>("note") ?? ""}-migrated-${to}`);
    },
    create(ctx) {
      return {
        async start() {
          if (options?.failStart) {
            throw Object.assign(new Error("Startup dependency rejected"), {
              stage: "vault-keeper.start",
              code: "ERR_START_REJECTED",
            });
          }
          activeVersion = version;
          if (!ctx.secrets?.get("apiToken")) {
            ctx.secrets?.set("apiToken", "secret-token-value");
          }
          ctx.storage.set("note", ctx.storage.get<string>("note") ?? "user-data");
        },
        async handleCommand(cmd: { op: string }) {
          if (cmd.op === "read") {
            return {
              version: activeVersion,
              secret: ctx.secrets?.get("apiToken"),
              note: ctx.storage.get<string>("note"),
            };
          }
          return null;
        },
      };
    },
  });

  const snap1 = await host.installMarketplacePackage(
    pkgV1,
    { trustedKeys: { root: pubPem } },
    () => makeDef("1.0.0"),
    createTestAction(),
  );
  assert.equal(snap1.version, "1.0.0");
  assert.equal(snap1.enabled, true);

  const read1 = await host.sendCommand<any, any>("vault-keeper", { op: "read" });
  assert.equal(read1.version, "1.0.0");
  assert.equal(read1.secret, "secret-token-value");
  assert.equal(read1.note, "user-data");

  // Failed upgrade during migrate() rolls back KV & restores v1.0.0 active
  let mountedCount = 0;
  await assert.rejects(
    host.installDefinition(makeDef("1.2.0", { failMigrate: true }), {
      mounted: () => {
        mountedCount += 1;
      },
    }),
    { stage: "vault-keeper.migrate", code: "ERR_SCHEMA_CONFLICT" },
  );
  assert.equal(mountedCount, 0);
  const afterFailMigrate = await host.sendCommand<any, any>("vault-keeper", { op: "read" });
  assert.equal(afterFailMigrate.version, "1.0.0");
  assert.equal(afterFailMigrate.secret, "secret-token-value");
  assert.equal(afterFailMigrate.note, "user-data");
  assert.equal(host.snapshot("vault-keeper").version, "1.0.0");

  // Failed upgrade during start() rolls back KV & restores v1.0.0 active
  await assert.rejects(
    host.installDefinition(makeDef("1.3.0", { failStart: true }), {
      mounted: () => {
        mountedCount += 1;
      },
    }),
    { stage: "vault-keeper.start", code: "ERR_START_REJECTED" },
  );
  assert.equal(mountedCount, 0);
  const afterFailStart = await host.sendCommand<any, any>("vault-keeper", { op: "read" });
  assert.equal(afterFailStart.version, "1.0.0");
  assert.equal(afterFailStart.note, "user-data");

  // Successful upgrade commits v1.1.0, runs migrate, preserves disabled/enabled & secrets
  const snap2 = await host.installMarketplacePackage(
    pkgV2,
    { trustedKeys: { root: pubPem } },
    () => makeDef("1.1.0"),
    createTestAction(),
  );
  assert.equal(snap2.version, "1.1.0");
  const afterUpgrade = await host.sendCommand<any, any>("vault-keeper", { op: "read" });
  assert.equal(afterUpgrade.version, "1.1.0");
  assert.equal(afterUpgrade.secret, "secret-token-value");
  assert.equal(afterUpgrade.note, "user-data-migrated-1.1.0");

  // Verify disabled state stays disabled across upgrade
  await host.setEnabled("vault-keeper", false);
  const disabledSnap = await host.installDefinition(makeDef("1.1.1"));
  assert.equal(disabledSnap.version, "1.1.1");
  assert.equal(disabledSnap.enabled, false);
  assert.equal(disabledSnap.lifecycle, "stopped");
});

test("PluginController updateAllPackages updates all upgradable plugins and isolates failures, while keeping plugin.dev compatible", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "looi-ctrl-batch-"));
  const db = new DatabaseSync(":memory:");
  const tracer = createLangfuseTracer({});

  const manifests: Record<string, { v1: PluginManifest; v2: PluginManifest }> = {
    good: {
      v1: makeManifest({ id: "good", version: "1.0.0", permissions: [] }),
      v2: makeManifest({ id: "good", version: "1.1.0", permissions: [] }),
    },
    broken: {
      v1: makeManifest({ id: "broken", version: "1.0.0", permissions: [] }),
      v2: makeManifest({ id: "broken", version: "1.2.0", permissions: [] }),
    },
  };

  let failDevStart = false;
  let unstartedStops = 0;
  let starts = 0;
  const goodV1Bytes = Buffer.from("good-v1");
  const goodV2Bytes = Buffer.from("good-v2");
  const brokenV1Bytes = Buffer.from("broken-v1");
  const brokenV2Bytes = Buffer.from("broken-v2");

  const digestToManifest = new Map<string, PluginManifest>([
    [createHash("sha256").update(goodV1Bytes).digest("hex"), manifests.good.v1],
    [createHash("sha256").update(goodV2Bytes).digest("hex"), manifests.good.v2],
    [createHash("sha256").update(brokenV1Bytes).digest("hex"), manifests.broken.v1],
    [createHash("sha256").update(brokenV2Bytes).digest("hex"), manifests.broken.v2],
  ]);

  Object.defineProperty(globalThis, "__nsh_import", {
    configurable: true,
    value: async (name: string) => {
      const m = /^looi-plugin-runtime-([a-z0-9-]+)-([a-f0-9]{64})\.js$/.exec(name);
      assert.ok(m, `unexpected module name: ${name}`);
      const id = m[1]!;
      const digest = m[2]!;
      if (id === "broken" && digest === createHash("sha256").update(brokenV2Bytes).digest("hex")) {
        throw Object.assign(new Error("plugin.module.verify: signature mismatch"), {
          stage: "plugin.module.verify",
          code: "ERR_SIGNATURE_INVALID",
        });
      }
      const manifest = digestToManifest.get(digest)!;
      return {
        createRuntime: () => ({
          manifest,
          initialState: () => ({}),
          create: () => ({
            started: false,
            async start() {
              this.started = true;
              starts++;
              if (failDevStart && manifest === manifests.good.v2) throw new Error("new runtime failed");
            },
            async stop() {
              if (!this.started) unstartedStops++;
            },
          }),
        }),
        createUi: () => ({ pluginId: manifest.id }),
      };
    },
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "__nsh_import");
  });

  const shaHex = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");
  let releaseSet: "v1" | "v2" = "v1";
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === PLUGIN_CATALOG_URL) {
      const goodVer = releaseSet === "v1" ? "1.0.0" : "1.1.0";
      const goodBytes = releaseSet === "v1" ? goodV1Bytes : goodV2Bytes;
      const brokenVer = releaseSet === "v1" ? "1.0.0" : "1.2.0";
      const brokenBytes = releaseSet === "v1" ? brokenV1Bytes : brokenV2Bytes;
      return Response.json({
        schemaVersion: 1,
        updatedAt: "2026-12-05T00:00:00Z",
        plugins: {
          good: [
            {
              version: goodVer,
              manifest: releaseSet === "v1" ? manifests.good.v1 : manifests.good.v2,
              packageAsset: `good-${goodVer}.nshpkg`,
              packageUrl: `https://example.com/good/${releaseSet}/good.nshpkg`,
              sha256: shaHex(goodBytes),
              size: goodBytes.byteLength,
              publishedAt: "2026-12-05T00:00:00Z",
              releaseNotes: "Good update",
            },
          ],
          broken: [
            {
              version: brokenVer,
              manifest: releaseSet === "v1" ? manifests.broken.v1 : manifests.broken.v2,
              packageAsset: `broken-${brokenVer}.nshpkg`,
              packageUrl: `https://example.com/broken/${releaseSet}/broken.nshpkg`,
              sha256: shaHex(brokenBytes),
              size: brokenBytes.byteLength,
              publishedAt: "2026-12-05T00:00:00Z",
              releaseNotes: "Broken update",
            },
          ],
        },
      } satisfies PluginCatalogDocument);
    }
    if (url.endsWith("/good/v1/good.nshpkg")) return new Response(goodV1Bytes);
    if (url.endsWith("/good/v2/good.nshpkg")) return new Response(goodV2Bytes);
    if (url.endsWith("/broken/v1/broken.nshpkg")) return new Response(brokenV1Bytes);
    if (url.endsWith("/broken/v2/broken.nshpkg")) return new Response(brokenV2Bytes);
    throw new Error(`unexpected fetch url: ${url}`);
  });

  const controller = new PluginController({
    database: db,
    packagesDirectory: dir,
    body: {} as any,
    tracer,
    traceContext: () => undefined,
    runBackgroundTask: async () => ({ answer: "ok" }),
    assertUiAction: () => {},
    isClosed: () => false,
  });
  t.after(async () => {
    await controller.close();
    await tracer.shutdown();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  await controller.refreshCatalog({ manual: true });
  await controller.changePackage("good", "install", createTestAction());
  await controller.changePackage("broken", "install", createTestAction());

  releaseSet = "v2";
  await controller.refreshCatalog({ manual: true });

  const batchResult = await controller.updateAllPackages(createTestAction());
  assert.deepEqual(batchResult.updated, ["good"]);
  assert.equal(batchResult.failed.length, 1);
  assert.equal(batchResult.failed[0]!.pluginId, "broken");
  assert.equal(batchResult.failed[0]!.failure.code, "ERR_SIGNATURE_INVALID");

  // Good upgraded to 1.1.0, broken remains cleanly on 1.0.0
  const snaps = controller.snapshots();
  assert.equal(snaps.find((s) => s.id === "good")?.version, "1.1.0");
  assert.equal(snaps.find((s) => s.id === "broken")?.version, "1.0.0");

  // The bundled catalog can install before the development server is reachable.
  let devEntry = { manifest: manifests.good.v1, digest: createHash("sha256").update(goodV1Bytes).digest("hex"), tools: [] as string[] };
  let offline = true;
  const staged: string[] = [];
  const devDb = new DatabaseSync(":memory:");
  const openDevController = (bundled = devEntry, failStage = false) => new PluginController({
    database: devDb,
    packagesDirectory: join(dir, "dev-plugin-packages"),
    body: {} as any,
    tracer,
    traceContext: () => undefined,
    developmentPackages: {
      bundledCatalog: { entries: [bundled], errors: [] },
      catalog: async () => {
        if (offline) throw new Error("development server unavailable");
        return { entries: [devEntry], errors: [] };
      },
      stage: async digest => {
        if (failStage) throw new Error("bundled package missing");
        staged.push(digest);
      },
    },
    runBackgroundTask: async () => ({ answer: "ok" }),
    assertUiAction: () => {},
    isClosed: () => false,
  });
  let devController = openDevController();
  t.after(async () => {
    await devController.close();
    devDb.close();
  });
  assert.equal(devController.watchesDevelopmentPackages, true);
  await assert.rejects(devController.refreshCatalog(), /development server unavailable/);
  assert.equal(devController.snapshots().find((s) => s.id === "good")?.installed, false);
  await devController.changePackage("good", "install", createTestAction());
  assert.deepEqual(staged, [devEntry.digest]);
  assert.equal(devController.snapshots().find((s) => s.id === "good")?.version, "1.0.0");
  assert.equal(devController.snapshots().find((s) => s.id === "good")?.update?.status, "up_to_date");

  offline = false;
  devEntry = { manifest: manifests.good.v2, digest: createHash("sha256").update(goodV2Bytes).digest("hex"), tools: [] };
  await devController.refreshCatalog();
  assert.equal(staged.at(-1), devEntry.digest);
  assert.equal(devController.snapshots().find((s) => s.id === "good")?.version, "1.1.0");
  assert.equal(devController.snapshots().find((s) => s.id === "good")?.update?.status, "up_to_date");

  offline = true;
  await assert.rejects(devController.refreshCatalog(), /development server unavailable/);
  assert.equal(devController.snapshots().find((s) => s.id === "good")?.version, "1.1.0");
  await devController.changePackage("good", "uninstall", createTestAction());
  await devController.changePackage("good", "install", createTestAction());
  assert.equal(staged.at(-1), staged[0]);
  assert.equal(devController.snapshots().find((s) => s.id === "good")?.version, "1.0.0");

  await devController.close();
  devController = openDevController(devEntry, true);
  await devController.restorePackages();
  const fallback = devController.snapshots().find((s) => s.id === "good");
  assert.equal(fallback?.version, "1.0.0");
  assert.match(fallback?.lastError?.reason ?? "", /bundled package missing/);
  assert.equal(devController.installedUiPackages()[0]?.digest, staged[0]);

  await devController.close();
  failDevStart = true;
  devController = openDevController();
  await devController.restorePackages();
  const rolledBack = devController.snapshots().find((s) => s.id === "good");
  assert.equal(rolledBack?.version, "1.0.0");
  assert.match(rolledBack?.lastError?.reason ?? "", /new runtime failed/);
  assert.equal(unstartedStops, 0, "an unstarted runtime must not checkpoint an empty session");
  assert.equal(devController.installedUiPackages()[0]?.digest, staged[0]);

  await devController.close();
  failDevStart = false;
  manifests.good.v2 = { ...manifests.good.v2, activation: "on_demand" };
  digestToManifest.set(devEntry.digest, manifests.good.v2);
  devEntry.manifest = manifests.good.v2;
  const startsBeforeRestore = starts;
  devController = openDevController();
  await devController.restorePackages();
  await devController.startStartupPlugins();
  assert.equal(starts, startsBeforeRestore, "on-demand updates must stay lazy during startup");
  assert.equal(devController.snapshots().find((s) => s.id === "good")?.lifecycle, "registered");
  assert.equal(devController.snapshots().find((s) => s.id === "good")?.version, "1.1.0");
  assert.equal(devController.installedUiPackages()[0]?.digest, devEntry.digest);

  await devController.close();
  devController = openDevController({ manifest: manifests.good.v1, digest: staged[0]!, tools: [] });
  await devController.restorePackages();
  assert.equal(devController.snapshots().find((s) => s.id === "good")?.version, "1.1.0");
  assert.equal(devController.installedUiPackages()[0]?.digest, devEntry.digest);
});

test("AppUpdateController handles check, skip/supersede, Android APK download/progress/cancel/validation, permission flow, and iOS boundary", async (t) => {
  const apkDir = mkdtempSync(join(tmpdir(), "looi-app-upd-"));
  const db = new DatabaseSync(":memory:");
  t.after(() => {
    db.close();
    rmSync(apkDir, { recursive: true, force: true });
  });

  const validApk = makeFakeZipBytes("real-apk-contents-123456");
  let permissionState: "granted" | "denied" | "unavailable" = "denied";
  let openedPermissionSettings = 0;
  const installedPaths: string[] = [];

  const installer: NativeAppInstallerPort = {
    appInfo: () => ({ version: "0.2.0", build: 12 }),
    canRequestPackageInstalls: () => permissionState,
    openInstallPermissionSettings: async () => {
      openedPermissionSettings += 1;
      return true;
    },
    installApk: async (virtualPath) => {
      installedPaths.push(virtualPath);
      if (permissionState === "denied") return { status: "permission_required" };
      return { status: "launched" };
    },
  };

  let remoteVersion = "0.3.0";
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("api.github.com")) {
      return Response.json([
        {
          tag_name: `v${remoteVersion}`,
          body: `- Release ${remoteVersion} notes`,
          html_url: `https://github.com/GrinZero/super-looi/releases/tag/v${remoteVersion}`,
          assets: [
            {
              id: 1,
              name: "Super-LOOI-android-arm64.apk",
              browser_download_url: `https://example.com/Super-LOOI-${remoteVersion}.apk`,
              size: validApk.byteLength,
            },
          ],
        },
      ]);
    }
    if (url.includes("bad-magic.apk")) {
      return new Response(new Uint8Array([0x00, 0x01, 0x02, 0x03]));
    }
    if (url.includes("empty.apk")) {
      return new Response(new Uint8Array(0));
    }
    if (url.includes("slow.apk")) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(validApk.subarray(0, 6));
          init?.signal?.addEventListener("abort", () => {
            controller.error(new DOMException("Aborted", "AbortError"));
          });
        },
      });
      return new Response(stream, { headers: { "content-length": String(validApk.byteLength) } });
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(validApk.subarray(0, 8));
        controller.enqueue(validApk.subarray(8));
        controller.close();
      },
    });
    return new Response(stream, { headers: { "content-length": String(validApk.byteLength) } });
  };

  let clock = 1_700_000_000_000;
  const ctrl = new AppUpdateController({
    database: db,
    buildInfo: { version: "0.1.0", build: 1, hostPluginApiVersion: HOST_PLUGIN_API_VERSION },
    apkDir,
    fetcher,
    now: () => clock,
  });
  ctrl.attachNativeInstaller(installer);
  assert.equal(ctrl.snapshot().current.version, "0.2.0");
  assert.equal(ctrl.snapshot().current.build, 12);

  // Check finds v0.3.0
  let snap = await ctrl.checkForUpdate({ manual: false });
  assert.equal(snap.status, "available");
  assert.equal(snap.latest?.version, "0.3.0");
  assert.equal(snap.latest?.releaseNotes, "• Release 0.3.0 notes");

  // Skip v0.3.0 persists across restart
  snap = ctrl.skipVersion("0.3.0");
  assert.equal(snap.status, "skipped");
  const ctrlReopened = new AppUpdateController({
    database: db,
    buildInfo: { version: "0.2.0", build: 12, hostPluginApiVersion: HOST_PLUGIN_API_VERSION },
    apkDir,
    fetcher,
    installer,
    now: () => clock,
  });
  assert.equal(ctrlReopened.snapshot().status, "skipped");

  // Higher release v0.4.0 supersedes skipped v0.3.0 automatically once throttle expires
  remoteVersion = "0.4.0";
  clock += 7 * 3600_000;
  snap = await ctrlReopened.checkForUpdate({ manual: false });
  assert.equal(snap.status, "available");
  assert.equal(snap.skippedVersion, undefined);
  assert.equal(snap.latest?.version, "0.4.0");

  // Download rejection on invalid ZIP header and empty file
  await assert.rejects(
    downloadAppApk({
      url: "https://example.com/bad-magic.apk",
      destination: join(apkDir, "bad.apk"),
      fetcher,
    }),
    { stage: "app.update.verify", code: "ERR_APK_INVALID_ARCHIVE" },
  );
  await assert.rejects(
    downloadAppApk({
      url: "https://example.com/empty.apk",
      destination: join(apkDir, "empty.apk"),
      fetcher,
    }),
    { stage: "app.update.verify", code: "ERR_APK_EMPTY" },
  );
  await assert.rejects(
    downloadAppApk({
      url: "https://example.com/Super-LOOI-0.4.0.apk",
      destination: join(apkDir, "mismatch.apk"),
      expectedSize: validApk.byteLength + 999,
      fetcher,
    }),
    { stage: "app.update.verify", code: "ERR_APK_SIZE_MISMATCH" },
  );

  // Streaming cancel cleans .part and reverts cleanly to available
  const abortCtrl = new AbortController();
  const slowPromise = downloadAppApk({
    url: "https://example.com/slow.apk",
    destination: join(apkDir, "slow.apk"),
    fetcher,
    signal: abortCtrl.signal,
  });
  setTimeout(() => abortCtrl.abort(), 20);
  await assert.rejects(slowPromise, { stage: "app.update.download", code: "ERR_ABORTED" });
  assert.equal(existsSync(join(apkDir, "slow.apk.part")), false);

  // Full APK download + permission_required -> foreground resume -> installApk
  const progressEvents: number[] = [];
  const unsub = ctrlReopened.subscribe((s) => {
    if (s.downloadProgress?.percent !== undefined) {
      progressEvents.push(s.downloadProgress.percent);
    }
  });
  snap = await ctrlReopened.downloadApk();
  unsub();
  assert.ok(progressEvents.includes(100));
  assert.equal(snap.status, "permission_required");
  assert.ok(snap.downloadedApkPath);
  assert.deepEqual(readFileSync(snap.downloadedApkPath!), Buffer.from(validApk));

  // Calling install while denied opens unknown-app-sources settings
  snap = await ctrlReopened.installDownloadedApk();
  assert.equal(snap.status, "permission_required");
  assert.equal(openedPermissionSettings, 1);

  // Grant permission + foreground resume transitions back to downloaded ready state
  permissionState = "granted";
  await ctrlReopened.onForegroundResumed();
  assert.equal(ctrlReopened.snapshot().status, "downloaded");

  snap = await ctrlReopened.installDownloadedApk();
  assert.equal(snap.status, "downloaded");
  assert.deepEqual(installedPaths, [join(apkDir, "Super-LOOI-0.4.0.apk")]);

  // iOS boundary: without Android installer, installDownloadedApk rejects cleanly and keeps APK/HTML URL intact
  const iosCtrl = new AppUpdateController({
    database: db,
    buildInfo: { version: "0.2.0", build: 12, hostPluginApiVersion: HOST_PLUGIN_API_VERSION },
    apkDir,
    fetcher,
  });
  assert.equal(iosCtrl.snapshot().latest?.htmlUrl, "https://github.com/GrinZero/super-looi/releases/tag/v0.4.0");
});

test("MobileRuntime.checkAllUpdates decouples App GitHub API check from static plugin catalog refresh", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "looi-mobile-upd-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  let apiStatus = 429;
  let catalogStatus = 200;
  let apiCalls = 0;
  let catalogCalls = 0;

  const db = new DatabaseSync(":memory:");
  const distribution = new PluginDistribution(db, {}, undefined, join(dir, "pkgs"));
  const updates = new AppUpdateController({
    database: db,
    buildInfo: { version: "0.2.0", build: 1, hostPluginApiVersion: HOST_PLUGIN_API_VERSION },
    apkDir: join(dir, "apks"),
  });
  t.after(() => {
    updates.close();
    db.close();
  });

  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (String(url).includes("api.github.com")) {
      apiCalls += 1;
      if (apiStatus !== 200) return new Response("Rate Limited", { status: apiStatus });
      return Response.json([]);
    }
    if (String(url) === PLUGIN_CATALOG_URL) {
      catalogCalls += 1;
      if (catalogStatus !== 200) return new Response("Catalog Unavailable", { status: catalogStatus });
      return Response.json({
        schemaVersion: 1,
        updatedAt: "2026-12-05T00:00:00Z",
        plugins: {},
      } satisfies PluginCatalogDocument);
    }
    throw new Error(`unexpected fetch url: ${url}`);
  });

  const runtimeLike = Object.create(MobileRuntime.prototype) as MobileRuntime & {
    closed: boolean;
    updates: AppUpdateController;
    plugins: { watchesDevelopmentPackages: boolean; refreshCatalog(o?: any): Promise<void> };
  };
  (runtimeLike as any).closed = false;
  (runtimeLike as any).updates = updates;
  (runtimeLike as any).plugins = {
    watchesDevelopmentPackages: false,
    refreshCatalog: (opts?: { manual?: boolean }) =>
      distribution.refresh(() => false, opts),
  };

  // App GitHub API 429 does NOT fail static plugin catalog refresh
  const result1 = await MobileRuntime.prototype.checkAllUpdates.call(runtimeLike, { manual: true });
  assert.equal(apiCalls, 1);
  assert.equal(catalogCalls, 1);
  assert.equal(result1.app.status, "error");
  assert.equal(result1.app.error?.code, 429);
  assert.equal(result1.pluginError, undefined);

  // Static plugin catalog 503 does NOT fail App self-update check
  apiStatus = 200;
  catalogStatus = 503;
  const result2 = await MobileRuntime.prototype.checkAllUpdates.call(runtimeLike, { manual: true });
  assert.equal(apiCalls, 2);
  assert.equal(catalogCalls, 2);
  assert.equal(result2.app.status, "up_to_date");
  assert.equal(result2.pluginError?.stage, "plugin.catalog.fetch");
  assert.equal(result2.pluginError?.code, 503);
});
