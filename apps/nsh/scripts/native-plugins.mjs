import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
  mkdtempSync,
  rmSync,
  lstatSync,
  readlinkSync,
  unlinkSync,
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
const config = JSON.parse(
  readFileSync(join(app, "native/plugins.json"), "utf8"),
);
const iosInfoPlist =
  JSON.parse(readFileSync(join(app, "nsh.json"), "utf8")).ios?.infoPlist ?? {};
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
    env.NSH_REAL_ANDROID_SDK ??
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

/** App-local SDK overlay registers irreducible pre-sign hooks without editing NSH
 * or the installed SDK. */
export function nativePluginEnvironment(buildVariables = {}, targets = {}) {
  const env = { ...process.env, ...buildVariables, LOOI_SHERPA_CACHE_DIR: sherpaCache, LOOI_LINUX_CACHE_DIR: linuxCache, LOOI_LINUX_ROOTFS: linuxRootfs };
  if (env.JAVA_HOME)
    env.PATH = join(env.JAVA_HOME, "bin") + delimiter + env.PATH;
  if (targets.ios || targets.iosSimulator) {
    env.PATH = bin + delimiter + env.PATH;
    // Xcode 27+ iOS SDK links CoreMedia via @rpath/libswiftCoreMedia.dylib,
    // which requires /usr/lib/swift in LC_RPATH on iOS devices and simulators.
    const rpathFlag = "-Clink-arg=-Wl,-rpath,/usr/lib/swift";
    for (const key of [
      "CARGO_TARGET_AARCH64_APPLE_IOS_RUSTFLAGS",
      "CARGO_TARGET_AARCH64_APPLE_IOS_SIM_RUSTFLAGS",
    ]) {
      if (!env[key]?.includes(rpathFlag)) {
        env[key] = [env[key], rpathFlag].filter(Boolean).join(" ");
      }
    }
  }
  if (targets.iosSimulator) {
    if (targets.iosDevelopment) {
      // Only force re-signing when an existing development host lacks the patched rootfs or licenses.
      const needsPatch = (targetDir) => {
        if (!existsSync(targetDir)) return false;
        const rootfs = join(targetDir, "debian-fakefs.tar.gz");
        if (!existsSync(rootfs) || !existsSync(iosRootfs)) return true;
        if (statSync(rootfs).size !== statSync(iosRootfs).size) return true;
        const plistPath = join(targetDir, "Info.plist");
        if (
          existsSync(plistPath) &&
          readFileSync(plistPath, "utf8").includes("The app's web pages use the")
        ) {
          return true;
        }
        return (
          !existsSync(join(targetDir, "ThirdPartyLicenses/LinuxShell")) ||
          !existsSync(join(targetDir, "ThirdPartyLicenses/XiaomiCamera"))
        );
      };
      for (const targetDir of [".nsh/ios/NshDev.app", ".nsh/test/ios/ios/NshDev.app"]) {
        const resolved = join(app, targetDir);
        if (needsPatch(resolved)) {
          rmSync(join(resolved, "_CodeSignature"), { recursive: true, force: true });
        }
      }
    }
    const applicationIdentifier = targets.iosReleaseSimulator
      ? config.iosSimulator.releaseApplicationIdentifier
      : config.iosSimulator.applicationIdentifier;
    if (!applicationIdentifier)
      throw new Error("Missing simulator application identity");
    const content = `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>application-identifier</key><string>${applicationIdentifier}</string><key>keychain-access-groups</key><array><string>${applicationIdentifier}</string></array></dict></plist>`;
    const digest = createHash("sha256")
      .update(content)
      .digest("hex")
      .slice(0, 16);
    const entitlements = join(
      app,
      `.nsh/native-simulator-${digest}.entitlements`,
    );
    mkdirSync(dirname(entitlements), { recursive: true });
    if (!existsSync(entitlements)) writeFileSync(entitlements, content);
    // Match Xcode's Simulated.xcent section. A device entitlement signature
    // on an ad-hoc simulator host prevents launch on current simulators.
    env.CARGO_TARGET_AARCH64_APPLE_IOS_SIM_RUSTFLAGS = [
      env.CARGO_TARGET_AARCH64_APPLE_IOS_SIM_RUSTFLAGS,
      `-Clink-arg=-Wl,-sectcreate,__TEXT,__entitlements,${entitlements}`,
    ]
      .filter(Boolean)
      .join(" ");
  }
  if (!targets.android) return env;
  // MIoT's WebView intercepts the callback locally and requires Android to block its HTTP endpoint.
  env.NSH_DEV_ANDROID_LOOPBACK_CLEARTEXT = "1";
  // Build the deterministic AAR before invoking `nsh` so `android.libraries`
  // supplies Java bytecode, JNI libs, and Linux assets natively.
  prepareAndroidNativeLibrary(env);

  const pluginHash = createHash("sha256").update(JSON.stringify(config));
  for (const source of [
    "scripts/native-plugins.mjs",
    "native/android/merge_apk.py",
    "native/android/patch_manifest.py",
  ]) {
    pluginHash.update(readFileSync(join(app, source)));
  }
  const pluginStamp = join(app, ".nsh/android-plugin.stamp"),
    digest = pluginHash.digest("hex");
  if (!existsSync(pluginStamp) || readFileSync(pluginStamp, "utf8") !== digest) {
    for (const stamp of [".nsh/android/runtime.stamp", ".nsh/test/android/runtime.stamp"])
      rmSync(join(app, stamp), { force: true });
    mkdirSync(dirname(pluginStamp), { recursive: true });
    writeFileSync(pluginStamp, digest);
  }
  const { sdk, versions } = resolveAndroidSdk(env);
  const overlay = join(app, ".nsh/native-sdk");
  mkdirSync(overlay, { recursive: true });
  const link = (source, target) => {
    try {
      if (!lstatSync(target).isSymbolicLink())
        throw new Error("SDK overlay path is not a symlink");
      if (readlinkSync(target) === source) return;
      unlinkSync(target);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    symlinkSync(source, target);
  };
  const platformTools = join(overlay, "platform-tools");
  try {
    if (!lstatSync(platformTools).isSymbolicLink()) {
      rmSync(platformTools, { recursive: true, force: true });
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  for (const name of [
    "platforms",
    "ndk",
    "cmake",
    "cmdline-tools",
    "licenses",
    "emulator",
    "platform-tools",
  ])
    if (existsSync(join(sdk, name))) link(join(sdk, name), join(overlay, name));
  mkdirSync(join(overlay, "build-tools"), { recursive: true });
  for (const old of readdirSync(join(overlay, "build-tools"), {
    withFileTypes: true,
  }).filter((entry) => !versions.includes(entry.name)))
    rmSync(join(overlay, "build-tools", old.name), {
      recursive: true,
      force: true,
    });
  for (const version of versions) {
    const tools = join(overlay, "build-tools", version);
    mkdirSync(tools, { recursive: true });
    for (const name of readdirSync(join(sdk, "build-tools", version)))
      link(
        name === "apksigner"
          ? join(bin, "apksigner")
          : join(sdk, "build-tools", version, name),
        join(tools, name),
      );
  }
  return {
    ...env,
    ANDROID_HOME: overlay,
    ANDROID_SDK_ROOT: overlay,
    NSH_REAL_ANDROID_SDK: sdk,
  };
}

export function patchIosApp(target) {
  if (config.orientation !== "landscape")
    throw new Error("Unsupported app orientation");
  const archive = iosRootfs;
  if (!existsSync(archive)) throw new Error("Prepare iSH rootfs before packaging iOS");
  rmSync(join(target, "alpine-fakefs.tar.gz"), { force: true });
  copyFileSync(archive, join(target, "debian-fakefs.tar.gz"));
  rmSync(join(target, "LinuxTools"), { recursive: true, force: true });
  cpSync(join(app,"native/linux/licenses"),join(target,"ThirdPartyLicenses/LinuxShell"),{recursive:true});
  cpSync(join(app,"native/licenses/xiaomi-camera"),join(target,"ThirdPartyLicenses/XiaomiCamera"),{recursive:true});
  if (basename(target) === "NshDev.app") {
    const plist = join(target, "Info.plist");
    if (existsSync(plist)) {
      for (const key of ["NSMicrophoneUsageDescription", "NSCameraUsageDescription"]) {
        const value = iosInfoPlist[key];
        if (typeof value === "string" && value.length > 0) {
          run("plutil", ["-replace", key, "-string", value, plist]);
        }
      }
    }
  }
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

export function signAndroid(args) {
  const sdk = process.env.NSH_REAL_ANDROID_SDK;
  if (!sdk) throw new Error("Native plugin requires the original Android SDK");
  const { tools } = resolveAndroidSdk({ NSH_REAL_ANDROID_SDK: sdk });
  const target = args.at(-1);
  if (args[0] === "sign" && target?.endsWith(".apk") && existsSync(target))
    patchAndroidManifest(resolve(target), tools);
  const result = spawnSync(join(tools, "apksigner"), args, {
    stdio: "inherit",
  });
  process.exitCode = result.status ?? 1;
}

function patchAndroidManifest(apk, tools) {
  const work = mkdtempSync(join(dirname(apk), "looi-manifest-"));
  try {
    const badging = run(join(tools, "aapt2"), ["dump", "badging", apk]);
    const packageId = badging.match(/^package: name='([^']+)'/m)?.[1];
    if (!packageId) throw new Error("Unsupported Android package metadata");
    if (!["com.superlooi.app", "com.longbridge.nsh.host"].includes(packageId))
      throw new Error("Native plugin received an unrelated app");
    const merged = join(work, "merged.apk");
    // Stream large native debug libraries; never hold an APK in JS memory.
    run("python3", [
      "-B",
      join(app, "native/android/merge_apk.py"),
      apk,
      merged,
      config.orientation,
    ]);
    run(join(tools, "zipalign"), ["-P", "16", "-f", "4", merged, apk]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
