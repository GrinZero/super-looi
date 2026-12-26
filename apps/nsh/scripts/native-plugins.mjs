import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  mkdtempSync,
  rmSync,
  copyFileSync,
  cpSync,
  statSync,
} from "node:fs";
import { basename, dirname, resolve, join, delimiter } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { linuxCache, linuxRootfs, iosRootfs } from "./prepare-linux-shell.mjs";
import { cache as sherpaCache } from "./prepare-sherpa-kws.mjs";

const app = resolve(import.meta.dirname, ".."),
  bin = join(app, "scripts/native-bin");
const androidJavaDir = join(app, "native/android/com/superlooi/nsh");
const androidLicensesDir = join(app, "native/linux/licenses");
export const ANDROID_NATIVE_AAR_PATH = join(app, ".nsh/android/super-looi-native.aar");

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  if (result.status !== 0)
    throw new Error(
      `${command} native plugin failed: ${result.stderr ?? result.error ?? result.status}`,
    );
  return result.stdout;
}

export function resolveAndroidSdk(env = process.env) {
  const sdk =
    env.ANDROID_HOME ??
    env.ANDROID_SDK_ROOT ??
    join(homedir(), "Library/Android/sdk");
  if (!existsSync(join(sdk, "build-tools")))
    throw new Error("Android SDK build-tools directory is missing");
  const versions = readdirSync(join(sdk, "build-tools"))
    .filter((version) =>
      existsSync(join(sdk, "build-tools", version, "apksigner")),
    )
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (!versions.length)
    throw new Error("Android SDK has no complete build-tools installation");
  const version = versions.at(-1);
  return {
    sdk,
    versions,
    tools: join(sdk, "build-tools", version),
    androidJar: join(sdk, "platforms/android-35/android.jar"),
  };
}

/**
 * Compile Super LOOI's Android Java sources and package them with native `.so`
 * libraries and Linux assets into a deterministic `.aar` consumed by NSH `android.libraries`.
 */
export function prepareAndroidNativeLibrary(env = process.env) {
  const { androidJar } = resolveAndroidSdk(env);
  if (!existsSync(androidJar))
    throw new Error(`Android platform jar is missing: ${androidJar}`);

  const javaFiles = readdirSync(androidJavaDir)
    .filter((name) => name.endsWith(".java"))
    .sort()
    .map((name) => join(androidJavaDir, name));
  if (!javaFiles.length)
    throw new Error(`No Android Java sources found under ${androidJavaDir}`);

  const builderScript = join(app, "native/android/build_aar.py");
  const stamp = createHash("sha256");
  stamp.update(androidJar);
  stamp.update(readFileSync(builderScript));
  stamp.update(readFileSync(join(app, "native/android/looi_phone.xml")));
  for (const file of javaFiles) {
    stamp.update(`java:${basename(file)}\0`);
    stamp.update(readFileSync(file));
    stamp.update("\0");
  }
  const statFingerprint = (path, required) => {
    if (!existsSync(path)) {
      if (required) throw new Error(`Missing Android native AAR input: ${path}`);
      return;
    }
    const st = statSync(path);
    stamp.update(`${path}:${st.size}:${Math.trunc(st.mtimeMs)}\n`);
  };
  for (const abi of ["arm64-v8a", "armeabi-v7a", "x86_64"]) {
    const abiDir = join(sherpaCache, "android/jniLibs", abi);
    if (!existsSync(abiDir)) {
      if (abi === "arm64-v8a")
        throw new Error(`Missing sherpa-onnx jniLibs directory: ${abiDir}`);
      continue;
    }
    for (const library of ["libonnxruntime.so", "libsherpa-onnx-c-api.so"]) {
      statFingerprint(join(abiDir, library), true);
    }
  }
  for (const library of ["libproot.so", "libproot-loader.so"]) {
    statFingerprint(join(linuxCache, "android/jniLibs/arm64-v8a", library), true);
  }
  statFingerprint(linuxRootfs, true);
  for (const name of readdirSync(androidLicensesDir).sort()) {
    const file = join(androidLicensesDir, name);
    if (!statSync(file).isFile()) continue;
    stamp.update(`license:${name}\0`);
    stamp.update(readFileSync(file));
    stamp.update("\0");
  }

  const stampPath = `${ANDROID_NATIVE_AAR_PATH}.stamp`;
  const digest = stamp.digest("hex");
  if (
    existsSync(ANDROID_NATIVE_AAR_PATH) &&
    existsSync(stampPath) &&
    readFileSync(stampPath, "utf8") === digest
  ) {
    return ANDROID_NATIVE_AAR_PATH;
  }

  mkdirSync(dirname(ANDROID_NATIVE_AAR_PATH), { recursive: true });
  const work = mkdtempSync(join(dirname(ANDROID_NATIVE_AAR_PATH), "looi-aar-"));
  try {
    const classes = join(work, "classes");
    mkdirSync(classes);
    run(
      "javac",
      [
        "-source",
        "8",
        "-target",
        "8",
        "-encoding",
        "UTF-8",
        "-classpath",
        androidJar,
        "-d",
        classes,
        ...javaFiles,
      ],
      { env },
    );
    run(
      "python3",
      [
        "-B",
        builderScript,
        "--classes-dir",
        classes,
        "--out",
        ANDROID_NATIVE_AAR_PATH,
        "--sherpa-cache",
        sherpaCache,
        "--linux-cache",
        linuxCache,
        "--linux-rootfs",
        linuxRootfs,
        "--licenses-dir",
        androidLicensesDir,
      ],
      { env },
    );
    writeFileSync(stampPath, digest);
    return ANDROID_NATIVE_AAR_PATH;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Prepare target-specific native build inputs (Android AAR and iOS pre-sign asset hook). */
export function nativePluginEnvironment(buildVariables = {}, targets = {}) {
  const env = { ...process.env, ...buildVariables, LOOI_SHERPA_CACHE_DIR: sherpaCache, LOOI_LINUX_CACHE_DIR: linuxCache, LOOI_LINUX_ROOTFS: linuxRootfs };
  if (env.JAVA_HOME)
    env.PATH = join(env.JAVA_HOME, "bin") + delimiter + env.PATH;
  if (targets.ios || targets.iosSimulator) {
    env.PATH = bin + delimiter + env.PATH;
  }
  if ((targets.ios || targets.iosSimulator) && targets.iosDevelopment) {
    // Only force re-signing when an existing development host lacks the patched rootfs or licenses.
    const needsPatch = (targetDir) => {
      if (!existsSync(targetDir)) return false;
      const rootfs = join(targetDir, "debian-fakefs.tar.gz");
      if (!existsSync(rootfs) || !existsSync(iosRootfs)) return true;
      if (statSync(rootfs).size !== statSync(iosRootfs).size) return true;
      return (
        !existsSync(join(targetDir, "ThirdPartyLicenses/LinuxShell")) ||
        !existsSync(join(targetDir, "ThirdPartyLicenses/XiaomiCamera"))
      );
    };
    for (const targetDir of [".nsh/ios/NshDev.app", ".nsh/ios-device/NshDev.app", ".nsh/test/ios/ios/NshDev.app"]) {
      const resolved = join(app, targetDir);
      if (needsPatch(resolved)) {
        rmSync(join(resolved, "_CodeSignature"), { recursive: true, force: true });
      }
    }
  }
  if (!targets.android) return env;
  // Build the deterministic AAR before invoking `nsh` so `android.libraries`
  // supplies Java bytecode, JNI libs, and Linux assets natively.
  prepareAndroidNativeLibrary(env);
  return env;
}

export function patchIosApp(target) {
  const archive = iosRootfs;
  if (!existsSync(archive)) throw new Error("Prepare iSH rootfs before packaging iOS");
  rmSync(join(target, "alpine-fakefs.tar.gz"), { force: true });
  copyFileSync(archive, join(target, "debian-fakefs.tar.gz"));
  rmSync(join(target, "LinuxTools"), { recursive: true, force: true });
  cpSync(join(app,"native/linux/licenses"),join(target,"ThirdPartyLicenses/LinuxShell"),{recursive:true});
  cpSync(join(app,"native/licenses/xiaomi-camera"),join(target,"ThirdPartyLicenses/XiaomiCamera"),{recursive:true});
}

export function signIos(args) {
  const target = args.at(-1);
  if (target?.endsWith(".app") && existsSync(join(target, "Info.plist")))
    patchIosApp(target);
  const result = spawnSync("/usr/bin/codesign", args, { stdio: "inherit" });
  process.exitCode = result.status ?? 1;
}

export const ANDROID_RELEASE_SIGNER_SHA256 =
  "6f1bc9c9ba675e8002a9b38b541c744af31cf0c5aa9ebf9aff156bb1b3915ded";

const SIGNER_SHA256_LINE =
  /^(?:Signer (?:#\d+|\([^\r\n]+\))|V\d+(?:\.\d+)? (?:Hybrid (?:Classical|PQC) )?Signer(?: #\d+)?:(?: \([^\r\n]+\))?) certificate SHA-256 digest: ([0-9a-fA-F]{64})\r?$/gm;

/** Parse primary APK signer SHA-256 certificate digests from `apksigner verify --print-certs`. */
export function parseAndroidSignerSha256Digests(report) {
  return [...report.matchAll(SIGNER_SHA256_LINE)].map((match) =>
    match[1].toLowerCase(),
  );
}

/** Verify an `apksigner verify --print-certs` report matches the single expected release signer. */
export function verifyAndroidReleaseSignerReport(
  report,
  expected = ANDROID_RELEASE_SIGNER_SHA256,
) {
  const fingerprints = parseAndroidSignerSha256Digests(report);
  if (fingerprints.length !== 1 || fingerprints[0] !== expected.toLowerCase()) {
    throw new Error(`Android release signer mismatch: ${report.trim()}`);
  }
  return fingerprints[0];
}

/** Verify a packaged release APK with the real Android SDK `apksigner`. */
export function verifyAndroidReleaseApk(
  apkPath,
  env = process.env,
  expected = ANDROID_RELEASE_SIGNER_SHA256,
) {
  const { tools } = resolveAndroidSdk(env);
  const report = run(
    join(tools, "apksigner"),
    ["verify", "--print-certs", apkPath],
    { env },
  );
  return verifyAndroidReleaseSignerReport(report, expected);
}
