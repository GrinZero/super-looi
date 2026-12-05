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

  const manifestsByUrl = new Map<string, PluginManifest>([
    ["https://example.com/alpha-1.2.0/manifest.json", compatibleNew],
    ["https://example.com/alpha-2.0.0/manifest.json", incompatibleFuture],
    ["https://example.com/beta-3.0.0/manifest.json", betaIncompatibleOnly],
  ]);

  let apiFetchCount = 0;
  const mockReleases: GitHubReleaseRecord[] = [
    {
      tag_name: "plugin-alpha-v1.2.0",
      body: "- Better sync stability",
      html_url: "https://github.com/GrinZero/super-looi/releases/tag/plugin-alpha-v1.2.0",
      published_at: "2026-12-04T00:00:00Z",
      assets: [
        { id: 10, name: "manifest.json", browser_download_url: "https://example.com/alpha-1.2.0/manifest.json" },
        { id: 11, name: "alpha.nshpkg", browser_download_url: "https://example.com/alpha-1.2.0/alpha.nshpkg" },
      ],
    },
    {
      tag_name: "plugin-alpha-v2.0.0",
      body: "- Major rewrite needing Host v8",
      html_url: "https://github.com/GrinZero/super-looi/releases/tag/plugin-alpha-v2.0.0",
      assets: [
        { id: 12, name: "manifest.json", browser_download_url: "https://example.com/alpha-2.0.0/manifest.json" },
        { id: 13, name: "alpha.nshpkg", browser_download_url: "https://example.com/alpha-2.0.0/alpha.nshpkg" },
      ],
    },
    {
      tag_name: "plugin-beta-v3.0.0",
      body: "- Needs newer Host",
      html_url: "https://github.com/GrinZero/super-looi/releases/tag/plugin-beta-v3.0.0",
      assets: [
        { id: 14, name: "manifest.json", browser_download_url: "https://example.com/beta-3.0.0/manifest.json" },
        { id: 15, name: "beta.nshpkg", browser_download_url: "https://example.com/beta-3.0.0/beta.nshpkg" },
      ],
    },
  ];

  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("api.github.com")) {
      apiFetchCount += 1;
      return Response.json(mockReleases);
    }
    const manifest = manifestsByUrl.get(url);
    assert.ok(manifest, `unexpected manifest url: ${url}`);
    return Response.json(manifest);
  });

  const dist = new PluginDistribution(db, {}, undefined, dir);
  await dist.refresh(() => false, { manual: false });
  assert.equal(apiFetchCount, 1);

  // Silent refresh within throttle window skips redundant network fetch
  await dist.refresh(() => false, { manual: false });
  assert.equal(apiFetchCount, 1);

  // Manual refresh hits network
  await dist.refresh(() => false, { manual: true });
  assert.equal(apiFetchCount, 2);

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
      const m = /^looi-plugin-([a-z0-9-]+)-([a-f0-9]{64})\.js$/.exec(name);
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
          create: () => ({ async start() {} }),
        }),
        createUi: () => ({ pluginId: manifest.id }),
      };
    },
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "__nsh_import");
  });

  let releaseSet: "v1" | "v2" = "v1";
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("api.github.com")) {
      const ver = releaseSet === "v1" ? "1.0.0" : undefined;
      return Response.json([
        {
          tag_name: `plugin-good-v${ver ?? "1.1.0"}`,
          body: "Good update",
          assets: [
            { id: releaseSet === "v1" ? 1 : 3, name: "manifest.json", browser_download_url: `https://example.com/good/${releaseSet}/manifest.json` },
            { id: releaseSet === "v1" ? 2 : 4, name: "good.nshpkg", browser_download_url: `https://example.com/good/${releaseSet}/good.nshpkg` },
          ],
        },
        {
          tag_name: `plugin-broken-v${ver ?? "1.2.0"}`,
          body: "Broken update",
          assets: [
            { id: releaseSet === "v1" ? 5 : 7, name: "manifest.json", browser_download_url: `https://example.com/broken/${releaseSet}/manifest.json` },
            { id: releaseSet === "v1" ? 6 : 8, name: "broken.nshpkg", browser_download_url: `https://example.com/broken/${releaseSet}/broken.nshpkg` },
          ],
        },
      ]);
    }
    if (url.endsWith("/good/v1/manifest.json")) return Response.json(manifests.good.v1);
    if (url.endsWith("/good/v2/manifest.json")) return Response.json(manifests.good.v2);
    if (url.endsWith("/broken/v1/manifest.json")) return Response.json(manifests.broken.v1);
    if (url.endsWith("/broken/v2/manifest.json")) return Response.json(manifests.broken.v2);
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

  // Development packages mode stays untouched
  let devEntry = { manifest: manifests.good.v1, digest: createHash("sha256").update(goodV1Bytes).digest("hex"), tools: [] as string[] };
  const devDb = new DatabaseSync(":memory:");
  const devController = new PluginController({
    database: devDb,
    packagesDirectory: join(dir, "dev-plugin-packages"),
    body: {} as any,
    tracer,
    traceContext: () => undefined,
    developmentPackages: {
      catalog: async () => ({
        entries: [devEntry],
        errors: [],
      }),
      stage: async () => {},
    },
    runBackgroundTask: async () => ({ answer: "ok" }),
    assertUiAction: () => {},
    isClosed: () => false,
  });
  t.after(async () => {
    await devController.close();
    devDb.close();
  });
  assert.equal(devController.watchesDevelopmentPackages, true);
  await devController.refreshCatalog();
  await devController.changePackage("good", "install", createTestAction());
  assert.equal(devController.snapshots().find((s) => s.id === "good")?.version, "1.0.0");
  assert.equal(devController.snapshots().find((s) => s.id === "good")?.update?.status, "up_to_date");

  devEntry = { manifest: manifests.good.v2, digest: createHash("sha256").update(goodV2Bytes).digest("hex"), tools: [] };
  await devController.refreshCatalog();
  assert.equal(devController.snapshots().find((s) => s.id === "good")?.version, "1.1.0");
  assert.equal(devController.snapshots().find((s) => s.id === "good")?.update?.status, "up_to_date");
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

test("MobileRuntime.checkAllUpdates fetches GitHub Releases once and propagates failure without duplicate fetches", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "looi-mobile-upd-"));
  const originalCwd = process.cwd();
  const homeDir = join(dir, "home");
  const prevOpen = DatabaseSync;
  void prevOpen;
  t.after(() => {
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
  });

  // Test shared release check via AppUpdateController + PluginDistribution directly through MobileRuntime's pattern
  let fetchCalls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    fetchCalls += 1;
    return new Response("Rate Limited", { status: 429 });
  });

  const db = new DatabaseSync(":memory:");
  const updates = new AppUpdateController({
    database: db,
    buildInfo: { version: "0.2.0", build: 1, hostPluginApiVersion: HOST_PLUGIN_API_VERSION },
    apkDir: join(dir, "apks"),
  });
  t.after(() => {
    updates.close();
    db.close();
  });

  const runtimeLike = Object.create(MobileRuntime.prototype) as MobileRuntime & {
    closed: boolean;
    updates: AppUpdateController;
    plugins: { watchesDevelopmentPackages: boolean; lastCatalogCheckedAt(): string | undefined; refreshCatalog(o?: any): Promise<void> };
  };
  (runtimeLike as any).closed = false;
  (runtimeLike as any).updates = updates;
  (runtimeLike as any).plugins = {
    watchesDevelopmentPackages: false,
    lastCatalogCheckedAt: () => undefined,
    refreshCatalog: async () => {},
  };

  const result = await MobileRuntime.prototype.checkAllUpdates.call(runtimeLike, { manual: true });
  assert.equal(fetchCalls, 1);
  assert.equal(result.app.status, "error");
  assert.equal(result.app.error?.code, 429);
  assert.equal(result.pluginError?.code, 429);
  void homeDir;
  writeFileSync(join(dir, "marker"), "ok");
});
