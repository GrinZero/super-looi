import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { MobileRuntime } from "../runtime/application.js";
import type { PluginDefinition } from "../runtime/plugins/contracts.js";
import { PluginHost } from "../runtime/plugins/host.js";
import { HOST_PLUGIN_API_VERSION } from "../runtime/plugins/shared-types.js";
import { AppUpdateController } from "../runtime/updates/index.js";

test("PluginHost reconciles waiting_dependency consumers back to active when provider upgrade fails and rolls back", async (t) => {
  const db = new DatabaseSync(":memory:");
  const host = new PluginHost(db, []);
  t.after(async () => {
    await host.close();
    db.close();
  });

  const makeProvider = (version: string, failStart = false): PluginDefinition<any, any> => ({
    manifest: {
      id: "provider-a",
      version,
      minHostApiVersion: HOST_PLUGIN_API_VERSION,
      category: "connectors",
      icon: "plug",
      author: { name: "Fixture" },
      permissions: [],
      provides: [{ id: "svc.shared", version }],
      name: { "zh-CN": "提供方", "en-US": "Provider" },
      summary: { "zh-CN": "共享服务", "en-US": "Shared service" },
    },
    initialState: () => ({}),
    create: (ctx) => ({
      async start() {
        if (failStart) {
          throw Object.assign(new Error("upgrade failed"), {
            stage: "provider-a.start",
            code: "ERR_START_FAILED",
          });
        }
        ctx.services.provide("svc.shared", { ping: () => "ok" });
      },
      async stop() {},
    }),
  });

  const consumerDef: PluginDefinition<any, any> = {
    manifest: {
      id: "consumer-b",
      version: "1.0.0",
      minHostApiVersion: HOST_PLUGIN_API_VERSION,
      category: "productivity",
      icon: "zap",
      author: { name: "Fixture" },
      permissions: [],
      dependencies: [{ service: "svc.shared", versionRange: "^1.0.0" }],
      name: { "zh-CN": "消费方", "en-US": "Consumer" },
      summary: { "zh-CN": "依赖 svc.shared", "en-US": "Needs svc.shared" },
    },
    initialState: () => ({}),
    create: () => ({ async start() {}, async stop() {} }),
  };

  await host.installDefinition(makeProvider("1.0.0"));
  await host.installDefinition(consumerDef);
  assert.equal(host.snapshot("provider-a").lifecycle, "active");
  assert.equal(host.snapshot("consumer-b").lifecycle, "active");

  await assert.rejects(host.installDefinition(makeProvider("1.2.0", true)), {
    code: "ERR_START_FAILED",
  });
  assert.equal(host.snapshot("provider-a").version, "1.0.0");
  assert.equal(host.snapshot("provider-a").lifecycle, "active");
  assert.equal(host.snapshot("consumer-b").lifecycle, "active");
});

test("MobileRuntime.checkAllUpdates refreshes stale plugin catalog even while App update check is still fresh", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "looi-stale-cat-"));
  const db = new DatabaseSync(":memory:");
  let clock = 1_700_000_000_000;
  const updates = new AppUpdateController({
    database: db,
    buildInfo: { version: "0.2.0", build: 1, hostPluginApiVersion: HOST_PLUGIN_API_VERSION },
    apkDir: join(dir, "apks"),
    now: () => clock,
    fetcher: async () => Response.json([]),
  });
  t.after(() => {
    updates.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  await updates.checkForUpdate({ preloadedReleases: [] });
  assert.equal(updates.isCheckFresh(), true);

  let apiFetchCount = 0;
  t.mock.method(globalThis, "fetch", async () => {
    apiFetchCount += 1;
    return Response.json([]);
  });

  let refreshCalled = 0;
  const runtimeLike = Object.create(MobileRuntime.prototype) as any;
  runtimeLike.closed = false;
  runtimeLike.updates = updates;
  runtimeLike.plugins = {
    watchesDevelopmentPackages: false,
    isCatalogFresh: () => false,
    refreshCatalog: async (opts?: { manual?: boolean }) => {
      assert.equal(opts?.manual, false);
      refreshCalled += 1;
    },
  };

  await runtimeLike.checkAllUpdates({ manual: false });
  assert.equal(apiFetchCount, 0);
  assert.equal(refreshCalled, 1);
});

test("AppUpdateController guards malformed native SemVer and captures permission settings failures", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "looi-ctrl-guard-"));
  const db = new DatabaseSync(":memory:");
  const ctrl = new AppUpdateController({
    database: db,
    buildInfo: { version: "0.2.0", build: 5, hostPluginApiVersion: HOST_PLUGIN_API_VERSION },
    apkDir: join(dir, "apks"),
  });
  t.after(() => {
    ctrl.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  ctrl.attachNativeInstaller({
    appInfo: () => ({ version: "1.0", build: 5 }),
    canRequestPackageInstalls: () => "denied",
    openInstallPermissionSettings: async () => {
      throw Object.assign(new Error("Activity not found"), {
        stage: "app.update.native.openInstallPermissionSettings",
        code: "ERR_ACTIVITY_NOT_FOUND",
      });
    },
    installApk: async () => ({ status: "permission_required" }),
  });

  const snapAfterBadVer = ctrl.snapshot();
  assert.equal(snapAfterBadVer.current.version, "0.2.0");
  assert.equal(snapAfterBadVer.error?.code, "ERR_PLUGIN_INVALID_SEMVER");

  const opened = await ctrl.openInstallPermissionSettings();
  assert.equal(opened, false);
  const snapAfterPermErr = ctrl.snapshot();
  assert.equal(snapAfterPermErr.status, "error");
  assert.equal(snapAfterPermErr.error?.code, "ERR_ACTIVITY_NOT_FOUND");
});
