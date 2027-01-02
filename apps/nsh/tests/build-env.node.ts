import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { isIosSimulatorBuild, isLangfuseRunning, loadRuntimeVariables } from "../scripts/build-env.mjs";
import {
  buildNshCliCargoArgs,
  hasValidDevCliStamp,
  isHuacnleeCargo,
  resolveCargoBinary,
} from "../scripts/prepare-dev-cli.mjs";
import { resolveNshCandidates } from "../scripts/resolve-nsh.js";
import { iosBundleId } from "../scripts/ios-device.mjs";

test("iOS uses the explicit provisioning ID or keeps the configured ID for wildcards", () => {
  assert.equal(iosBundleId("com.app.dev", "TEAM.org.custom.looi"), "org.custom.looi");
  assert.equal(iosBundleId("com.app.dev", "TEAM.com.app.*"), "com.app.dev");
  assert.equal(iosBundleId("com.app.dev", "TEAM.*"), "com.app.dev");
});

test("Android debug telemetry follows collector availability", async () => {
  const server = createServer((request, response) => {
    assert.equal(request.url, "/api/public/health");
    response.writeHead(200).end('{"status":"OK"}');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const values = {
    LANGFUSE_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    LANGFUSE_PUBLIC_KEY: "test-public",
    LANGFUSE_SECRET_KEY: "test-secret",
  };
  try {
    assert.equal(await isLangfuseRunning(values), true);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
  assert.equal(await isLangfuseRunning(values), false);
});

test("ordinary and release bundles omit Langfuse secret even with debug env enabled", () => {
  const before = { ...process.env };
  try {
    process.env.LOOI_DEBUG_TELEMETRY = "1";
    process.env.LANGFUSE_SECRET_KEY = "test-secret";
    process.env.LANGFUSE_PUBLIC_KEY = "test-public";
    process.env.LANGFUSE_BASE_URL = "http://localhost:3000";
    assert.equal(loadRuntimeVariables().LANGFUSE_SECRET_KEY, "");
    assert.equal(loadRuntimeVariables({ release: true, debugTelemetry: true }).LANGFUSE_SECRET_KEY, "");
    assert.equal(loadRuntimeVariables({ debugTelemetry: true }).LANGFUSE_SECRET_KEY, "test-secret");
  } finally {
    process.env = before;
  }
});

test("simulator proxy is explicit and omitted from device and ordinary builds", () => {
  const before = process.env.LOOI_SIMULATOR_PROXY;
  try {
    process.env.LOOI_SIMULATOR_PROXY = "http://127.0.0.1:18888";
    assert.equal(loadRuntimeVariables({ simulator: true, release: true }).LOOI_CODEX_PROXY, "http://127.0.0.1:18888");
    assert.equal(loadRuntimeVariables({ release: true }).LOOI_CODEX_PROXY, "");
    assert.equal(loadRuntimeVariables().LOOI_CODEX_PROXY, "");
  } finally {
    if (before === undefined) delete process.env.LOOI_SIMULATOR_PROXY;
    else process.env.LOOI_SIMULATOR_PROXY = before;
  }
});

test("physical iOS packaging excludes simulator proxy without a device argument", () => {
  assert.equal(isIosSimulatorBuild("package", "ios", undefined), false);
  assert.equal(isIosSimulatorBuild("package", "ios-simulator", undefined), true);
  assert.equal(isIosSimulatorBuild("run", "ios", "device-udid"), false);
  assert.equal(isIosSimulatorBuild("dev", "ios", undefined), true);
  assert.equal(isIosSimulatorBuild("package", "android", undefined), false);
});

test("resolveCargoBinary prefers cargo compiler-artifact executable over shared target-dir", () => {
  const dir = mkdtempSync(join(tmpdir(), "looi-dev-cli-test-"));
  try {
    const overlay = join(dir, "overlay");
    const sharedTarget = join(dir, "shared-target");
    mkdirSync(join(overlay, "target/debug"), { recursive: true });
    mkdirSync(join(sharedTarget, "debug"), { recursive: true });
    const overlayBin = join(overlay, "target/debug/nsh");
    const sharedBin = join(sharedTarget, "debug/nsh");
    writeFileSync(overlayBin, "new");
    writeFileSync(sharedBin, "old");

    const jsonOutput = [
      JSON.stringify({ reason: "compiler-artifact", target: { name: "nsh-engine" }, executable: null }),
      JSON.stringify({ reason: "compiler-artifact", target: { name: "nsh" }, executable: overlayBin }),
      JSON.stringify({ reason: "build-finished", success: true }),
    ].join("\n");
    assert.equal(resolveCargoBinary(jsonOutput, overlay, sharedTarget), overlayBin);
    // Fallback without JSON still prefers overlay/target/debug/nsh (huacnlee/cargo) over stale shared target
    assert.equal(resolveCargoBinary("", overlay, sharedTarget), overlayBin);
    // Custom targetName support (e.g. qjs_runner) and missing sharedTarget fallback
    const runnerJson = JSON.stringify({
      reason: "compiler-artifact",
      target: { name: "qjs_runner" },
      executable: "/custom/path/qjs_runner",
    });
    assert.equal(resolveCargoBinary(runnerJson, overlay, undefined, "qjs_runner"), "/custom/path/qjs_runner");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildNshCliCargoArgs omits --target-dir on huacnlee/cargo and keeps it for stock cargo", () => {
  assert.equal(
    isHuacnleeCargo("cargo 1.102.0 (50f80389b 2026-12-25) (huacnlee/cargo 0.103.0-6, https://huacnlee.github.io/cargo/)"),
    true,
  );
  assert.equal(isHuacnleeCargo("cargo 1.99.1 (5f94df478 2026-08-27)"), false);
  assert.deepEqual(buildNshCliCargoArgs("/tmp/shared-target", true), [
    "build",
    "--locked",
    "-p",
    "nsh-cli",
    "--message-format=json-render-diagnostics",
  ]);
  assert.deepEqual(buildNshCliCargoArgs("/tmp/shared-target", false), [
    "build",
    "--locked",
    "-p",
    "nsh-cli",
    "--target-dir",
    "/tmp/shared-target",
    "--message-format=json-render-diagnostics",
  ]);
});

test("resolveNshCandidates checks checkout target first and includes CARGO_TARGET_DIR when configured", () => {
  const checkout = "/tmp/nsh-checkout";
  assert.deepEqual(resolveNshCandidates(checkout, undefined), ["/tmp/nsh-checkout/target/debug/nsh"]);
  assert.deepEqual(resolveNshCandidates(checkout, "/tmp/custom-target"), [
    "/tmp/nsh-checkout/target/debug/nsh",
    "/tmp/custom-target/debug/nsh",
  ]);
  assert.deepEqual(resolveNshCandidates(checkout, "/tmp/nsh-checkout/target"), [
    "/tmp/nsh-checkout/target/debug/nsh",
  ]);
});

test("hasValidDevCliStamp invalidates missing or mismatched cached dev-cli stamps", () => {
  const dir = mkdtempSync(join(tmpdir(), "looi-dev-cli-stamp-"));
  try {
    const stampPath = join(dir, ".dev-cli-stamp.json");
    const expected = { digest: "858c18d2cf46", overlay: "/tmp/overlay", revision: "98b97b1" };
    assert.equal(hasValidDevCliStamp(stampPath, expected), false);
    writeFileSync(stampPath, JSON.stringify({ ...expected, digest: "559d712e9f50" }));
    assert.equal(hasValidDevCliStamp(stampPath, expected), false);
    writeFileSync(stampPath, JSON.stringify(expected));
    assert.equal(hasValidDevCliStamp(stampPath, expected), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
