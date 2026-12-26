import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// Match NSH's simulator-first selection for both device names and UDIDs.
export function isIosSimulatorDevice(device) {
  const { devices } = JSON.parse(execFileSync("xcrun", [
    "simctl", "list", "devices", "available", "--json",
  ], { encoding: "utf8" }));
  return Object.entries(devices).some(([runtime, entries]) =>
    runtime.includes("SimRuntime.iOS") && entries.some(
      (item) => item.isAvailable && (item.name === device || item.udid === device),
    ),
  );
}

export function iosBundleId(configuredId, applicationIdentifier) {
  const bundleId = applicationIdentifier.slice(applicationIdentifier.indexOf(".") + 1);
  return bundleId.includes("*") ? configuredId : bundleId;
}

export function runIosDevice({ binary, app, env, device, identity, profile, releaseLto }) {
  const { name, id: configuredId } = JSON.parse(readFileSync(resolve(app, "nsh.json"), "utf8"));
  // Match NSH run's single-profile selection without importing certificates into Keychain.
  const plist = execFileSync("openssl", [
    "smime", "-verify", "-noverify", "-inform", "DER", "-in", resolve(profile),
  ]);
  const applicationIdentifier = execFileSync("plutil", [
    "-extract", "Entitlements.application-identifier", "raw", "-",
  ], { input: plist, encoding: "utf8" }).trim();
  const id = iosBundleId(configuredId, applicationIdentifier);
  const out = resolve(app, ".nsh/ios-device");
  const buildEnv = releaseLto ? env : {
    ...env,
    CARGO_PROFILE_RUNNER_LTO: env.CARGO_PROFILE_RUNNER_LTO ?? "off",
    CARGO_PROFILE_RUNNER_CODEGEN_UNITS: env.CARGO_PROFILE_RUNNER_CODEGEN_UNITS ?? "16",
    CARGO_PROFILE_RUNNER_INCREMENTAL: env.CARGO_PROFILE_RUNNER_INCREMENTAL ?? "true",
  };
  const packaged = spawnSync(binary, [
    "package", app, "--target", "ios", "--out", out,
    "--sign", identity, "--profile", resolve(profile), "--id", id,
  ], { cwd: app, env: buildEnv, stdio: "inherit" });
  if (packaged.status !== 0) return packaged;
  const options = { cwd: app, env, stdio: "inherit" };
  const installed = spawnSync("xcrun", [
    "devicectl", "device", "install", "app", "--device", device, resolve(out, name + ".app"),
  ], options);
  if (installed.status !== 0) return installed;
  return spawnSync("xcrun", [
    "devicectl", "device", "process", "launch", "--device", device, "--terminate-existing", id,
  ], options);
}
