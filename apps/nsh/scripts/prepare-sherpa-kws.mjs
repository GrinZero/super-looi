import { createHash } from "node:crypto";
import { copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export const version = "v2.0.3";
export const ortVersion = "1.28.2";
export const cache = join(homedir(), ".cache/super-looi/sherpa-onnx", version);

const sherpaRoot = "https://github.com/k2-fsa/sherpa-onnx/releases/download";
const ortRoot = "https://github.com/csukuangfj/onnxruntime-libs/releases/download";

const artifacts = {
  model: {
    url: `${sherpaRoot}/kws-models/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20.tar.bz2`,
    sha256: "68447f4fbc67e70eee3a93961f36e81e98f47aef73ce7e7ca00885c6cd3616a6",
    archive: "downloads/model.tar.bz2",
    format: "tar.bz2",
    destination: "model",
    expected: "model/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20/tokens.txt",
  },
  iosSherpa: {
    url: `${sherpaRoot}/xcframework/sherpa-onnx-${version}-ios-static.xcframework.zip`,
    sha256: "36603efc0908a18a3b4b5ec1a81a15accddbe9948720bf4d931ee14506f42481",
    archive: "downloads/sherpa-onnx-ios-static.xcframework.zip",
    format: "zip",
    destination: "ios/sherpa",
    expected: "ios/sherpa/sherpa-onnx.xcframework/ios-arm64/SherpaOnnxC.framework/SherpaOnnxC",
  },
  iosOrt: {
    url: `${ortRoot}/v${ortVersion}/onnxruntime-ios-static-xcframework-${ortVersion}.xcframework.zip`,
    sha256: "2c2299acbb461d26d4bac4bc85985d40e7c7177ed6072703ae0846d88b0b4599",
    archive: "downloads/onnxruntime-ios-static.xcframework.zip",
    format: "zip",
    destination: "ios/ort",
    expected: "ios/ort/onnxruntime.xcframework/ios-arm64/onnxruntime.framework/onnxruntime",
  },
  android: {
    url: `${sherpaRoot}/${version}/sherpa-onnx-${version}-android.tar.bz2`,
    sha256: "2a30b222abae6d5cf544df4a1c27944279449c25dbb9c755097189cb45db1df0",
    archive: "downloads/android.tar.bz2",
    format: "tar.bz2",
    destination: "android",
    expected: "android/jniLibs/arm64-v8a/libsherpa-onnx-c-api.so",
  },
  sileroVad: {
    url: "https://github.com/snakers4/silero-vad/raw/v6.2/src/silero_vad/data/silero_vad.onnx",
    sha256: "1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3",
    archive: "gate/silero_vad.onnx",
    format: "raw",
    expected: "gate/silero_vad.onnx",
  },
  smartTurn: {
    url: "https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/f766f81d/smart-turn-v3.2-cpu.onnx",
    sha256: "2bb026316b14a660486a75b1733cd3fbab8c2fd0314dc9af7be49f8cca967e4f",
    archive: "gate/smart-turn-v3.2-cpu.onnx",
    format: "raw",
    expected: "gate/smart-turn-v3.2-cpu.onnx",
  },
};

function digest(path) {
  const hash = createHash("sha256");
  return new Promise((resolve, reject) => {
    const source = createReadStream(path);
    source.on("data", (bytes) => hash.update(bytes));
    source.on("error", reject);
    source.on("end", () => resolve(hash.digest("hex")));
  });
}

function elfAligned(path) {
  const data = readFileSync(path);
  const le = data[5] === 1;
  const is64 = data[4] === 2;
  if (data.toString("ascii", 1, 4) !== "ELF" || !le) throw new Error(`Invalid ELF: ${path}`);
  const offset = is64 ? Number(data.readBigUInt64LE(32)) : data.readUInt32LE(28);
  const size = data.readUInt16LE(is64 ? 54 : 42);
  const count = data.readUInt16LE(is64 ? 56 : 44);
  for (let i = 0; i < count; i++) {
    const program = offset + i * size;
    if (data.readUInt32LE(program) !== 1) continue;
    const align = is64 ? Number(data.readBigUInt64LE(program + 48)) : data.readUInt32LE(program + 28);
    if (align < 16384) throw new Error(`Android PT_LOAD is not 16 KB aligned: ${path}`);
  }
}

async function ensureDownloaded(name, spec) {
  const filePath = join(cache, spec.archive);
  mkdirSync(dirname(filePath), { recursive: true });
  if (name === "model" && !existsSync(filePath)) {
    const legacy = join(homedir(), ".cache/super-looi/sherpa-onnx/v1.12.26/downloads/model.tar.bz2");
    if (existsSync(legacy) && (await digest(legacy)) === spec.sha256) {
      copyFileSync(legacy, filePath);
    }
  }
  if (!existsSync(filePath) || (await digest(filePath)) !== spec.sha256) {
    const partPath = `${filePath}.part`;
    rmSync(partPath, { force: true });
    const response = await fetch(spec.url);
    if (!response.ok || !response.body) {
      throw new Error(`Cannot download ${name} (${response.status}): ${spec.url}`);
    }
    await pipeline(Readable.fromWeb(response.body), createWriteStream(partPath));
    const got = await digest(partPath);
    if (got !== spec.sha256) {
      rmSync(partPath, { force: true });
      throw new Error(`${name} SHA256 mismatch: expected ${spec.sha256}, got ${got}`);
    }
    renameSync(partPath, filePath);
  }
  if (spec.format === "raw") return;
  const expectedPath = join(cache, spec.expected);
  if (existsSync(expectedPath)) return;
  const destination = join(cache, spec.destination);
  mkdirSync(destination, { recursive: true });
  const unpacked =
    spec.format === "tar.bz2"
      ? spawnSync("tar", ["-xjf", filePath, "-C", destination], { stdio: "inherit" })
      : spawnSync("unzip", ["-q", "-o", filePath, "-d", destination], { stdio: "inherit" });
  if (unpacked.status !== 0 || !existsSync(expectedPath)) {
    throw new Error(`Cannot unpack ${name} into ${destination}`);
  }
}

function prepareIosArchives() {
  const sherpaBase = join(cache, "ios/sherpa/sherpa-onnx.xcframework");
  const ortBase = join(cache, "ios/ort/onnxruntime.xcframework");
  const deviceOut = join(cache, "ios/derived/arm64-device-thin");
  mkdirSync(deviceOut, { recursive: true });
  const sherpaDevice = join(deviceOut, "libsherpa-onnx.a");
  if (!existsSync(sherpaDevice))
    copyFileSync(join(sherpaBase, "ios-arm64/SherpaOnnxC.framework/SherpaOnnxC"), sherpaDevice);
  // Rust requires an ar archive, even when the universal container has only one slice.
  const ortDevice = join(deviceOut, "libonnxruntime.a");
  if (!existsSync(ortDevice)) {
    const staged = `${ortDevice}.${process.pid}.tmp`;
    execFileSync("xcrun", ["lipo", "-thin", "arm64",
      join(ortBase, "ios-arm64/onnxruntime.framework/onnxruntime"), "-output", staged], { stdio: "inherit" });
    renameSync(staged, ortDevice);
  }
  for (const arch of ["arm64", "x86_64"]) {
    const output = join(cache, "ios/derived", `${arch}-sim`);
    mkdirSync(output, { recursive: true });
    for (const [lib, source] of [
      ["libsherpa-onnx.a", join(sherpaBase, "ios-arm64_x86_64-simulator/SherpaOnnxC.framework/SherpaOnnxC")],
      ["libonnxruntime.a", join(ortBase, "ios-arm64_x86_64-simulator/onnxruntime.framework/onnxruntime")],
    ]) {
      const outputFile = join(output, lib);
      if (existsSync(outputFile)) continue;
      const thin = spawnSync("xcrun", ["lipo", "-thin", arch, source, "-output", outputFile], { stdio: "inherit" });
      if (thin.status !== 0) throw new Error(`Cannot prepare ${arch} iOS simulator archive (${lib})`);
    }
  }
}

export async function prepareSherpaKws(target = "all") {
  const needed = ["model", "sileroVad", "smartTurn"];
  if (target === "all" || target === "ios") needed.push("iosSherpa", "iosOrt");
  if (target === "all" || target === "android") needed.push("android");
  await Promise.all(needed.map((name) => ensureDownloaded(name, artifacts[name])));
  if (needed.includes("iosSherpa")) {
    prepareIosArchives();
  }
  if (needed.includes("android")) {
    for (const abi of ["arm64-v8a", "armeabi-v7a", "x86_64"]) {
      for (const lib of ["libsherpa-onnx-c-api.so", "libonnxruntime.so"]) {
        elfAligned(join(cache, "android/jniLibs", abi, lib));
      }
    }
  }
  return cache;
}

if (process.argv[1] === import.meta.filename) {
  await prepareSherpaKws(process.argv[2] || "all");
}
