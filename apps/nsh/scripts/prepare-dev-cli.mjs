import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, copyFileSync, symlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve, isAbsolute, basename } from "node:path";
import { homedir } from "node:os";

/** Detect whether the active `cargo` binary is `huacnlee/cargo` (which ignores `--target-dir`). */
export function isHuacnleeCargo(versionOutput) {
  if (typeof versionOutput === "string") {
    return versionOutput.includes("huacnlee/cargo");
  }
  const result = spawnSync("cargo", ["--version"], { encoding: "utf8" });
  return result.status === 0 && String(result.stdout ?? "").includes("huacnlee/cargo");
}

/** Build `cargo build` args for `nsh-cli`, omitting `--target-dir` on `huacnlee/cargo` to avoid warnings. */
export function buildNshCliCargoArgs(target, huacnleeCargo = isHuacnleeCargo()) {
  const args = ["build", "--locked", "-p", "nsh-cli"];
  if (!huacnleeCargo && target) {
    args.push("--target-dir", target);
  }
  args.push("--message-format=json-render-diagnostics");
  return args;
}

/** Extract the built executable path for `targetName` from `cargo build --message-format=json*` output. */
export function resolveCargoBinary(stdout, overlay, target, targetName = "nsh") {
  let executable;
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const message = JSON.parse(trimmed);
      if (
        message?.reason === "compiler-artifact" &&
        message?.target?.name === targetName &&
        typeof message?.executable === "string" &&
        message.executable.length > 0
      ) {
        executable = message.executable;
      }
    } catch {
      // Ignore non-JSON diagnostic lines.
    }
  }
  if (executable) return executable;
  const overlayBinary = resolve(overlay, "target/debug", targetName);
  if (existsSync(overlayBinary)) return overlayBinary;
  if (target) return resolve(target, "debug", targetName);
  return overlayBinary;
}

/** Validate that a cached dev-cli stamp matches the current overlay and patch digest. */
export function hasValidDevCliStamp(stampPath, expected) {
  if (!existsSync(stampPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(stampPath, "utf8"));
    return (
      parsed?.digest === expected.digest &&
      parsed?.overlay === expected.overlay &&
      parsed?.revision === expected.revision
    );
  } catch {
    return false;
  }
}

/** Prepare the pinned NSH toolchain shared by the mobile hosts. */
export function prepareDevCli(binary, revision) {
  const patches = ["dev-inputs.patch", "signed-plugin-modules.patch", "android-dev-identity.patch"].map(
    name => resolve(import.meta.dirname, "nsh-patches", name),
  );
  const hash = createHash("sha256");
  for (const patch of patches) hash.update(readFileSync(patch));
  const digest = hash.digest("hex").slice(0, 12);
  const source = resolve(homedir(), ".cache/super-looi/nsh", revision);
  const overlay = resolve(source, "../dev-cli", `${revision.slice(0, 7)}-${digest}`);
  const toolchain = { binary: resolve(overlay, "nsh"), source: overlay };
  const stampPath = resolve(overlay, ".dev-cli-stamp.json");
  if (existsSync(toolchain.binary) && hasValidDevCliStamp(stampPath, { digest, overlay, revision })) {
    return toolchain;
  }
  const run = (command, args, options = {}) => {
    const result = spawnSync(command, args, { stdio: "inherit", ...options });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${command} failed while preparing the NSH development toolchain (${result.signal ?? result.status})`);
    return result.stdout;
  };
  if (!existsSync(resolve(source, ".git"))) {
    mkdirSync(dirname(source), { recursive: true });
    run("git", ["clone", "--filter=blob:none", "--no-checkout", "https://github.com/longbridge/nsh", source]);
    run("git", ["checkout", "--detach", revision], { cwd: source });
  }
  const vcsInfo = resolve(overlay, "crates/nsh-cli/.cargo_vcs_info.json");
  if (!existsSync(vcsInfo)) {
    rmSync(overlay, { recursive: true, force: true });
    mkdirSync(overlay, { recursive: true });
    const archive = run("git", ["archive", revision], { cwd: source, stdio: ["ignore", "pipe", "inherit"], maxBuffer: 128 * 1024 * 1024 });
    run("tar", ["-xf", "-", "-C", overlay], { input: archive, stdio: ["pipe", "inherit", "inherit"] });
    run("git", ["apply", ...patches], { cwd: overlay });
    writeFileSync(vcsInfo, JSON.stringify({ git: { sha1: revision } }));
  }
  // Keep the configured CLI's existing Cargo artifacts warm.
  const target = process.env.CARGO_TARGET_DIR
    ? resolve(process.env.CARGO_TARGET_DIR)
    : isAbsolute(binary) && basename(dirname(binary)) === "debug"
      ? resolve(dirname(binary), "..")
      : resolve(source, "target");
  console.log("Preparing NSH development toolchain (first run after patch changes)");
  const cargoStdout = run(
    "cargo",
    buildNshCliCargoArgs(target),
    { cwd: overlay, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const builtBinary = resolveCargoBinary(cargoStdout, overlay, target);
  if (!existsSync(builtBinary)) {
    throw new Error(`Built NSH CLI binary missing at ${builtBinary}`);
  }
  const expectedManifestDir = resolve(overlay, "crates/nsh-cli");
  if (!readFileSync(builtBinary).includes(Buffer.from(expectedManifestDir))) {
    throw new Error(
      `Built NSH CLI at ${builtBinary} does not embed current overlay ${expectedManifestDir}; refusing stale binary`,
    );
  }
  const stagedBinary = resolve(overlay, `nsh.${process.pid}.tmp`);
  try {
    copyFileSync(builtBinary, stagedBinary);
    renameSync(stagedBinary, toolchain.binary);
    writeFileSync(stampPath, JSON.stringify({ digest, overlay, revision, builtBinary }) + "\n");
  } finally {
    rmSync(stagedBinary, { force: true });
  }
  return toolchain;
}

// nsh package uses the pinned SDK's Java runtime and rebuilds the native library
// from our patched Rust workspace. Its relocated CLI cannot discover classes.dex.
export function prepareAndroidRuntime(revision, dev, env) {
  if (env.NSH_RUNTIME) return;
  const checkout = resolve(homedir(), ".cache/super-looi/nsh", revision);
  const javaRuntime = resolve(checkout, "target/android", dev ? "debug-dev" : "debug");
  if (!existsSync(resolve(javaRuntime, "classes.dex"))) {
    const args = ["xtask", "android", "--dex-only"];
    if (dev) args.push("--dev");
    const result = spawnSync("cargo", args, { cwd: checkout, env, stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Android Java runtime build failed (${result.status ?? result.signal})`);
  }
  const runtime = resolve(checkout, "target/looi-runtime");
  mkdirSync(resolve(runtime, "android"), { recursive: true });
  const variant = resolve(runtime, "android", dev ? "dev" : "release");
  try { symlinkSync(javaRuntime, variant, "dir"); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  env.NSH_RUNTIME = runtime;
}
