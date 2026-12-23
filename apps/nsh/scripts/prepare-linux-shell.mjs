import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { loadBuildVariables } from "./build-env.mjs";

const app = resolve(import.meta.dirname, "..");
export const linuxLock = JSON.parse(readFileSync(join(app, "native/linux/sources.lock.json"), "utf8"));
export const linuxCache = join(homedir(), "Library/Caches/super-looi-debian");
const rootfsBuilder = join(app, "scripts/debian-rootfs.py");
const rootfsKey = createHash("sha256").update(readFileSync(rootfsBuilder))
  .update(linuxLock.debian.sha256).update(linuxLock.caCertificates.sha256)
  .update(JSON.stringify(linuxLock.packages ?? [])).digest("hex").slice(0, 16);
export const linuxRootfs = join(linuxCache, `debian-${rootfsKey}.tar.gz`);
export const iosRootfs = join(linuxCache, `ios/debian-${rootfsKey}.tar.gz`);
const upstream = join(linuxCache, "openminis");
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Linux Shell preparation failed: ${command} ${args.join(" ")} (${result.signal ?? result.status})`);
}
async function download(url, path, sha) {
  if (!existsSync(path)) run("curl", ["-fLsS", url, "-o", path]);
  if (createHash("sha256").update(readFileSync(path)).digest("hex") !== sha)
    throw new Error(`Linux Shell source digest mismatch: ${path}`);
}
export function checkElfAlignment(path) {
  const bytes = readFileSync(path);
  const offset = Number(bytes.readBigUInt64LE(32));
  const size = bytes.readUInt16LE(54), count = bytes.readUInt16LE(56);
  for (let i = 0; i < count; i++) {
    const p = offset + i * size;
    if (bytes.readUInt32LE(p) === 1 && Number(bytes.readBigUInt64LE(p + 48)) < 16384)
      throw new Error(`Android ELF PT_LOAD requires 16 KB alignment: ${path}`);
  }
}
export function resolveBrewPrefix(formulas, { run = spawnSync, exists = existsSync } = {}) {
  for (const formula of formulas) {
    const probed = run("brew", ["--prefix", formula], { encoding: "utf8" });
    const prefix = probed.status === 0 ? probed.stdout.trim() : "";
    if (prefix && exists(prefix)) return prefix;
    const fallback = ["/opt/homebrew/opt", "/usr/local/opt"]
      .map(base => join(base, formula))
      .find(exists);
    if (fallback) return fallback;
  }
  return join("/opt/homebrew/opt", formulas[0]);
}
export function resolveIosToolchainPaths(env = process.env, deps = {}) {
  const llvm = env.LLVM_BIN_DIR?.trim() || join(resolveBrewPrefix(["llvm", "llvm@20"], deps), "bin");
  const lld = env.LLD_BIN_DIR?.trim() || join(resolveBrewPrefix(["lld"], deps), "bin");
  const explicitArchive = env.LIBARCHIVE_PREFIX?.trim() || "";
  const archive = explicitArchive || resolveBrewPrefix(["libarchive"], deps);
  return { llvm, lld, archive, usesExplicitLibarchive: Boolean(explicitArchive) };
}
export async function prepareLinuxShell(target, buildEnvironment = process.env) {
  mkdirSync(linuxCache, { recursive: true });
  const ios = target === "ios" || target === "all";
  const android = target === "android" || target === "all";
  const toolchain = ios ? resolveIosToolchainPaths(buildEnvironment) : null;
  const lld = toolchain?.lld ?? "";
  const llvm = toolchain?.llvm ?? "";
  const archive = toolchain?.archive ?? "";
  for (const tool of ["git", "make", ...(ios ? ["meson", "ninja", "ld.lld"] : [])]) {
    const result = spawnSync("which", [tool], {
      encoding: "utf8",
      env: ios ? { ...process.env, PATH: `${lld}:${process.env.PATH}` } : process.env,
    });
    if (result.status !== 0) throw new Error(`Missing Linux Shell build prerequisite: ${tool}`);
  }
  if (ios && (!existsSync(join(llvm, "clang")) || !existsSync(join(archive, "lib/libarchive.dylib"))))
    throw new Error(`iSH requires LLVM clang (${llvm}) and libarchive (${archive})`);
  const ndk = buildEnvironment.ANDROID_NDK_HOME ?? join(homedir(), "Library/Android/sdk/ndk/28.2.13676358");
  if (android && !existsSync(join(ndk, "toolchains/llvm"))) throw new Error(`Missing Android NDK: ${ndk}`);
  if (!existsSync(join(upstream, ".git"))) {
    run("git", ["clone", "--no-checkout", "https://github.com/OpenMinis/OpenMinis.git", upstream]);
    run("git", ["checkout", "--detach", linuxLock.openminis], { cwd: upstream });
  }
  const rev = path => spawnSync("git", ["rev-parse", "HEAD"], { cwd: path, encoding: "utf8" }).stdout.trim();
  if (rev(upstream) !== linuxLock.openminis) throw new Error("OpenMinis cache revision mismatch");
  for (const name of [...(ios ? ["ish"] : []), ...(android ? ["proot"] : [])]) {
    run("git", ["submodule", "update", "--init", `deps/${name}`], { cwd: upstream });
    if (rev(join(upstream, "deps", name)) !== linuxLock[name]) throw new Error(`${name} revision mismatch`);
  }
  if (!existsSync(linuxRootfs)) run("python3", [rootfsBuilder, linuxCache, linuxRootfs]);
  mkdirSync(join(app, ".nsh/linux"), { recursive: true });
  if (android) {
    const destination = join(linuxCache, "android/jniLibs/arm64-v8a");
    mkdirSync(destination, { recursive: true });
    const proot = join(destination, "libproot.so");
    if (!existsSync(proot)) {
      await download(linuxLock.talloc.url, join(linuxCache, "talloc-2.4.2.tar.gz"), linuxLock.talloc.sha256);
      const build = join(upstream, "deps/build/proot-android");
      mkdirSync(build, { recursive: true });
      copyFileSync(join(linuxCache, "talloc-2.4.2.tar.gz"), join(build, "talloc-2.4.2.tar.gz"));
      // Keep the fixed upstream's standalone talloc build and loader pairing.
      const script = readFileSync(join(upstream, "deps/build_proot.sh"), "utf8")
        .replace("-Wl,-z,noexecstack -pie", "-Wl,-z,noexecstack -Wl,-z,max-page-size=16384 -pie");
      const patched = join(upstream, "deps/build_proot-looi.sh");
      writeFileSync(patched, script);
      run("bash", [patched], { env: { ...buildEnvironment, ANDROID_NDK_HOME: ndk } });
      copyFileSync(join(upstream, "src/android/app/src/main/jniLibs/arm64-v8a/libproot.so"), proot);
    }
    const loader = join(destination, "libproot-loader.so");
    await download(`https://raw.githubusercontent.com/OpenMinis/OpenMinis/${linuxLock.openminis}/${linuxLock.loader.path}`, loader, linuxLock.loader.sha256);
    checkElfAlignment(proot);
    checkElfAlignment(loader);
  }
  if (ios) {
    const ish = join(upstream, "deps/ish");
    for (const name of ["ish-app-process-lifetime.patch", "ish-arm64-halfword-lanes.patch", "ish-arm64-smov.patch", "ish-parent-death-signal.patch", "ish-debian-network.patch", "ish-fakefsify-utf8.patch"]) {
      const patch = join(app, "native/linux", name);
      const alreadyApplied = spawnSync("git", ["apply", "--reverse", "--check", patch], { cwd: ish, stdio: "ignore" }).status === 0;
      if (!alreadyApplied) run("git", ["apply", patch], { cwd: ish });
    }
    const env = { ...process.env, PATH: `${llvm}:${lld}:${process.env.PATH}`, PKG_CONFIG_PATH: `${archive}/lib/pkgconfig` };
    run("git", ["submodule", "update", "--init", "deps/libapps"], { cwd: ish });
    if (!existsSync(join(ish, "build-ios/libish.a")) || !existsSync(join(ish, "build-ios-sim/libish.a")))
      run("bash", [join(upstream, "deps/build_ish.sh"), "release", "--all"], { env });
    for (const build of ["build-ios", "build-ios-sim"])
      run("ninja", ["-C", build, "libish.a", "libish_emu.a"], { cwd: ish, env });
    // fakefsify is guest-arch independent, and ish-arm64 only ships guest-arm64 gadgets for arm64 hosts.
    const hostGuestArch = process.arch === "arm64" ? "arm64" : "x86";
    if (!existsSync(join(ish, "build-native/build.ninja"))) {
      // conda-forge libarchive and its transitive dylibs use @rpath; embed rpath on fakefsify only
      // so cross-compiled iOS libraries built by build_ish.sh stay untouched.
      const nativeEnv = toolchain?.usesExplicitLibarchive
        ? {
            ...env,
            LDFLAGS: [`-Wl,-rpath,${archive}/lib`, process.env.LDFLAGS].filter(Boolean).join(" "),
          }
        : env;
      run("meson", ["setup", "build-native", "--buildtype=release", "-Dlog=", "-Dkernel=ish", "-Dengine=asbestos", `-Dguest_arch=${hostGuestArch}`], { cwd: ish, env: nativeEnv });
    }
    run("ninja", ["-C", "build-native", "tools/fakefsify"], { cwd: ish, env });
    mkdirSync(join(linuxCache, "ios"), { recursive: true });
    if (!existsSync(iosRootfs)) {
      const stage = mkdtempSync(join(linuxCache, "ios/stage-"));
      try {
        const root = join(stage, "root");
        run(join(ish, "build-native/tools/fakefsify"), [linuxRootfs, root]);
        run("tar", ["-czf", join(stage, "root.tar.gz"), "-C", root, "."]);
        renameSync(join(stage, "root.tar.gz"), iosRootfs);
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
    }
  }
  return linuxCache;
}
if (process.argv[1] === import.meta.filename) await prepareLinuxShell(process.argv[2] ?? "all", { ...process.env, ...loadBuildVariables() });
