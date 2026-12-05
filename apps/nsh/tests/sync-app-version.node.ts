import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  resolveAppBuildMetadata,
  syncAppManifestVersion,
} from "../scripts/sync-app-version.js";

test("resolveAppBuildMetadata syncs release tag vX.Y.Z and CI run number", () => {
  const resolved = resolveAppBuildMetadata(
    {
      GITHUB_REF_TYPE: "tag",
      GITHUB_REF_NAME: "v0.3.5",
      GITHUB_RUN_NUMBER: "42",
    },
    { version: "0.2.0", build: 1 },
  );
  assert.deepEqual(resolved, { version: "0.3.5", build: 42 });
});

test("resolveAppBuildMetadata ignores plugin tags and uses manifest version for branch builds", () => {
  const resolved = resolveAppBuildMetadata(
    {
      GITHUB_REF_TYPE: "tag",
      GITHUB_REF_NAME: "plugin-codex-v1.1.0",
      GITHUB_RUN_NUMBER: "17",
    },
    { version: "0.2.0", build: 1 },
  );
  assert.deepEqual(resolved, { version: "0.2.0", build: 17 });
});

test("resolveAppBuildMetadata prioritizes explicit LOOI_APP_VERSION and LOOI_APP_BUILD", () => {
  const resolved = resolveAppBuildMetadata(
    {
      GITHUB_REF_TYPE: "tag",
      GITHUB_REF_NAME: "v0.3.0",
      GITHUB_RUN_NUMBER: "10",
      LOOI_APP_VERSION: "v0.4.1",
      LOOI_APP_BUILD: "88",
    },
    { version: "0.2.0", build: 1 },
  );
  assert.deepEqual(resolved, { version: "0.4.1", build: 88 });
});

test("resolveAppBuildMetadata rejects malformed version or build number", () => {
  assert.throws(
    () => resolveAppBuildMetadata({ LOOI_APP_VERSION: "1.2" }, { version: "0.2.0", build: 1 }),
    /Invalid app SemVer/,
  );
  assert.throws(
    () => resolveAppBuildMetadata({ LOOI_APP_BUILD: "0" }, { version: "0.2.0", build: 1 }),
    /Invalid app build number/,
  );
});

test("syncAppManifestVersion updates nsh.json idempotently", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "looi-sync-ver-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifestPath = join(dir, "nsh.json");
  writeFileSync(
    manifestPath,
    JSON.stringify({ name: "Super LOOI", id: "com.superlooi.app", version: "0.2.0", build: 1 }, null, 2) + "\n",
  );

  const first = syncAppManifestVersion(manifestPath, {
    GITHUB_REF_TYPE: "tag",
    GITHUB_REF_NAME: "v0.3.0",
    GITHUB_RUN_NUMBER: "25",
  });
  assert.deepEqual(first, { version: "0.3.0", build: 25, changed: true });

  const written = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(written.version, "0.3.0");
  assert.equal(written.build, 25);

  const second = syncAppManifestVersion(manifestPath, {
    GITHUB_REF_TYPE: "tag",
    GITHUB_REF_NAME: "v0.3.0",
    GITHUB_RUN_NUMBER: "25",
  });
  assert.deepEqual(second, { version: "0.3.0", build: 25, changed: false });
});
