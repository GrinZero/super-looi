import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fsPromises from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { generateThinkingTonePcm24k, sanitizeSpeakableText, SpeechChunker } from "../runtime/voice/cascaded/chunker.js";
import { CASCADED_MODEL_MANIFESTS, CascadedModelError, CascadedModelManager, closeWriteStream, type ModelManifest } from "../runtime/voice/cascaded/model-manager.js";
import { overWords } from "../runtime/voice/cascaded/turn-words.js";

const sha256Hex = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

function dftMagnitude(pcm: Uint8Array, startSample: number, sampleCount: number, freqHz: number, sampleRate = 24000): number {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let re = 0, im = 0;
  const omega = (2 * Math.PI * freqHz) / sampleRate;
  for (let i = 0; i < sampleCount; i++) {
    const sample = view.getInt16((startSample + i) * 2, true) / 32768;
    re += sample * Math.cos(omega * i);
    im -= sample * Math.sin(omega * i);
  }
  return Math.hypot(re, im);
}

async function createTempDir(t: TestContext): Promise<string> {
  const dir = await fsPromises.mkdtemp(join(os.tmpdir(), "cascaded-model-test-"));
  t.after(() => fsPromises.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function startTestServer(t: TestContext, handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return `http://127.0.0.1:${addr.port}`;
}

test("overWords classifies Chinese and English backchannels, stop words, reduplications, and speech", () => {
  for (const text of [
    "嗯", "嗯嗯嗯", "嗯哼", "哦", "哦哦", "好的", "好的好的", "对", "对对", "是的",
    "行", "明白", "明白明白", "yeah", "yeah yeah", "uh-huh", "uh huh", "ok", "ok ok",
    "okay", "right", "got it", "mm-hmm", "嗯！", "（好的）", "OK, got it.", "嗯，好的。", "", "   ...？！ ",
  ]) assert.equal(overWords(text), "backchannel", `expected backchannel for ${JSON.stringify(text)}`);
  for (const text of [
    "停", "停停", "停下", "停一下", "闭嘴", "别说了", "安静", "等一下", "打住",
    "stop", "stop stop", "quiet", "be quiet", "shut up", "hold on", "停！", "Stop...", "Shut up!", "嗯，停下！", "ok, stop",
  ]) assert.equal(overWords(text), "stop", `expected stop for ${JSON.stringify(text)}`);
  for (const text of [
    "今天天气怎么样", "好的，帮我打开客厅的灯", "嗯，明天早上八点提醒我开会", "好不好", "行不行", "对不对",
    "停止播放音乐", "停下来帮我查一下日程", "stop talking about that and check my mail", "right now I want to know the time", "okay what is the weather today",
  ]) assert.equal(overWords(text), "speech", `expected speech for ${JSON.stringify(text)}`);
});

test("sanitizeSpeakableText strips Markdown cleanly while preserving labels and identifiers", () => {
  const input = [
    "### 今日总结",
    "- 第一项：**重点内容** 与 *斜体* 和 ~~删除~~",
    "2. 查看 [文档链接](https://example.com/path?a=1) 和 ![图标](https://img.example/a.png)",
    "> 调用 `delegate_task` 检查 _status_ 与 1,000 条记录",
    "```ts",
    "const x = 1;",
    "```",
  ].join("\n");

  const sanitized = sanitizeSpeakableText(input);
  assert.equal(
    sanitized,
    [
      "今日总结",
      "第一项：重点内容 与 斜体 和 删除",
      "查看 文档链接 和 图标",
      "调用 delegate_task 检查 status 与 1,000 条记录",
      "const x = 1;",
    ].join("\n"),
  );
  assert.ok(!sanitized.includes("https://"));
  assert.ok(!sanitized.includes("```"));
  assert.ok(!sanitized.includes("**"));
});

test("SpeechChunker splits first chunk at >=8 non-ws chars and protects numeric/URL punctuation", () => {
  const chunker = new SpeechChunker();
  assert.deepEqual(chunker.push("你好，"), []);
  const first = chunker.push("今天天气真的很不错，我们出发吧。");
  assert.deepEqual(first, ["你好，今天天气真的很不错，"]);

  chunker.reset();
  const numericTokens = ["圆周率是3", ".", "14", "，现在是3", ":", "30", "，共有1", ",", "000", "个版本v1", ".", "2", "，请核对。"];
  const emitted: string[] = [];
  for (const tok of numericTokens) emitted.push(...chunker.push(tok));
  emitted.push(...chunker.flush());

  assert.equal(emitted[0], "圆周率是3.14，");
  assert.equal(emitted.join(""), "圆周率是3.14，现在是3:30，共有1,000个版本v1.2，请核对。");

  chunker.reset();
  const linkEmitted: string[] = [];
  for (const tok of ["请点击[这里", "查看](https:", "//example.com:8080/a,b.html)", "，这里有详细介绍。"]) {
    linkEmitted.push(...chunker.push(tok));
  }
  linkEmitted.push(...chunker.flush());
  assert.equal(linkEmitted[0], "请点击这里查看，");
  assert.equal(linkEmitted.join(""), "请点击这里查看，这里有详细介绍。");
});

test("SpeechChunker emits subsequent chunks between 120 and 300 chars on natural boundaries", () => {
  const chunker = new SpeechChunker();
  const sentence = "这是一个用来测试流式语音分句长度的完整中文句子，包含自然的逗号和句号。"; // 35 chars
  const longText = "第一句已经超过八个字了，".concat(sentence.repeat(10));
  const out: string[] = [];
  for (let i = 0; i < longText.length; i += 7) {
    out.push(...chunker.push(longText.slice(i, i + 7)));
  }
  out.push(...chunker.flush());

  assert.equal(out[0], "第一句已经超过八个字了，");
  assert.ok(out.length >= 3);
  for (let i = 1; i < out.length - 1; i++) {
    assert.ok(out[i]!.length >= 120 && out[i]!.length <= 300, `chunk ${i} length=${out[i]!.length}`);
  }
  assert.equal(out.join(""), longText);
});

test("generateThinkingTonePcm24k produces 24kHz mono PCM16LE E5->B5 chime at -20 dBFS", () => {
  const pcm = generateThinkingTonePcm24k();
  assert.equal(pcm.byteLength % 2, 0);
  const sampleCount = pcm.byteLength / 2;
  assert.ok(sampleCount > 24000 * 0.25 && sampleCount < 24000 * 0.6);

  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let peak = 0;
  for (let i = 0; i < sampleCount; i++) {
    peak = Math.max(peak, Math.abs(view.getInt16(i * 2, true)));
  }
  // -20 dBFS = 0.1 * 32767 = 3276.7
  assert.ok(peak > 2800 && peak <= 3280, `unexpected peak ${peak}`);
  assert.ok(Math.abs(view.getInt16(0, true)) < 50, "attack should start near zero");
  assert.ok(Math.abs(view.getInt16((sampleCount - 1) * 2, true)) < 50, "release should end near zero");

  const firstHalfSamples = Math.round(24000 * 0.14);
  const e5InFirst = dftMagnitude(pcm, 0, firstHalfSamples, 659.25);
  const b5InFirst = dftMagnitude(pcm, 0, firstHalfSamples, 987.77);
  assert.ok(e5InFirst > b5InFirst * 5, "first note must be E5 (659.25 Hz)");

  const secondStart = Math.round(24000 * 0.16);
  const secondLen = sampleCount - secondStart;
  const e5InSecond = dftMagnitude(pcm, secondStart, secondLen, 659.25);
  const b5InSecond = dftMagnitude(pcm, secondStart, secondLen, 987.77);
  assert.ok(b5InSecond > e5InSecond * 5, "second note must be B5 (987.77 Hz)");
});

test("locked manifests match exact byte totals, SHA-256 lengths, and verified ModelScope URLs", () => {
  const sv = CASCADED_MODEL_MANIFESTS.sensevoice;
  assert.equal(sv.files.length, 3);
  assert.equal(sv.files.reduce((s, f) => s + f.bytes, 0), sv.totalBytes);
  assert.equal(sv.totalBytes, 241_357_257);
  assert.ok(sv.files[2]!.url.includes("/v4/silero_vad.onnx"));

  const zf = CASCADED_MODEL_MANIFESTS.zipformer;
  const ws = CASCADED_MODEL_MANIFESTS["whisper-small"];
  const wt = CASCADED_MODEL_MANIFESTS["whisper-turbo"];
  for (const file of [...sv.files, ...ws.files, ...wt.files, ...zf.files]) {
    assert.match(file.sha256, /^[a-f0-9]{64}$/, file.filename);
  }
  assert.equal(ws.files.length, 3);
  assert.equal(ws.files.reduce((s, f) => s + f.bytes, 0), ws.totalBytes);
  assert.equal(ws.totalBytes, 375_485_327);
  assert.ok(ws.files.every((f) => f.url.includes("huggingface.co/csukuangfj/sherpa-onnx-whisper-small/")));
  assert.equal(wt.files.length, 3);
  assert.equal(wt.files.reduce((s, f) => s + f.bytes, 0), wt.totalBytes);
  assert.equal(wt.totalBytes, 1_036_613_791);
  assert.ok(wt.files.every((f) => f.url.includes("huggingface.co/csukuangfj/sherpa-onnx-whisper-turbo/")));
  assert.equal(zf.files.length, 4);
  assert.equal(zf.files.reduce((s, f) => s + f.bytes, 0), zf.totalBytes);
  assert.equal(zf.totalBytes, 198_270_793);
  assert.ok(zf.files.every((f) => f.url.includes("pkufool/") && f.fallbackUrl?.includes("huggingface.co/csukuangfj/")));
});

test("CascadedModelManager downloads, resumes via Range, and swaps atomically via staging", async (t) => {
  const baseDir = await createTempDir(t);
  const fileA = Buffer.alloc(16 * 1024, 0x41);
  const fileB = Buffer.from("tokens-payload-verified");
  const rangeHeaders: Array<string | undefined> = [];

  const baseUrl = await startTestServer(t, (req, res) => {
    const body = req.url?.startsWith("/a") ? fileA : fileB;
    const range = req.headers.range;
    rangeHeaders.push(typeof range === "string" ? range : undefined);
    const match = typeof range === "string" ? /^bytes=(\d+)-$/.exec(range) : null;
    if (match) {
      const start = Number(match[1]);
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${body.byteLength - 1}/${body.byteLength}`,
        "Content-Length": String(body.byteLength - start),
      });
      res.end(body.subarray(start));
      return;
    }
    res.writeHead(200, { "Content-Length": String(body.byteLength) });
    res.end(body);
  });

  const manifest: ModelManifest = {
    id: "sensevoice",
    label: "Test SenseVoice",
    totalBytes: fileA.byteLength + fileB.byteLength,
    files: [
      { filename: "model.int8.onnx", bytes: fileA.byteLength, sha256: sha256Hex(fileA), url: `${baseUrl}/a` },
      { filename: "tokens.txt", bytes: fileB.byteLength, sha256: sha256Hex(fileB), url: `${baseUrl}/b` },
    ],
  };

  // Pre-seed partial `.part` file to verify Range resume.
  const stageDir = join(baseDir, ".staging", "sensevoice");
  await fsPromises.mkdir(stageDir, { recursive: true });
  await fsPromises.writeFile(join(stageDir, "model.int8.onnx.part"), fileA.subarray(0, 4096));

  const manager = new CascadedModelManager({
    baseDir,
    diskSpaceMarginBytes: 1024,
    manifests: { sensevoice: manifest },
  });

  const partial = await manager.status("sensevoice");
  assert.equal(partial.state, "partial");
  assert.equal(partial.installedBytes, 4096);

  const progressEvents: number[] = [];
  const ready = await manager.download("sensevoice", {
    onProgress: (p) => progressEvents.push(p.percent),
  });

  assert.equal(ready.state, "ready");
  assert.equal(ready.missingBytes, 0);
  assert.equal(rangeHeaders[0], "bytes=4096-");
  assert.equal((await manager.status("zipformer")).state, "not_installed");
  assert.ok(progressEvents.at(-1) === 100);
  assert.equal(await fsPromises.stat(stageDir).catch(() => null), null, "staging dir must be swapped cleanly");
  assert.deepEqual(await fsPromises.readFile(join(manager.modelDir("sensevoice"), "model.int8.onnx")), fileA);
  assert.deepEqual(await fsPromises.readFile(join(manager.modelDir("sensevoice"), "tokens.txt")), fileB);
});

test("CascadedModelManager enforces disk space, stall timeout, HTTP error redaction, and fallback URL", async (t) => {
  const baseDir = await createTempDir(t);
  const payload = Buffer.from("fallback-ok");
  const baseUrl = await startTestServer(t, (req, res) => {
    if (req.url?.startsWith("/stall")) {
      res.writeHead(200);
      res.write("partial-chunk");
      return; // intentionally leave open to trigger stall timeout
    }
    if (req.url?.startsWith("/fail")) {
      res.writeHead(503);
      res.end("unavailable");
      return;
    }
    res.writeHead(200, { "Content-Length": String(payload.byteLength) });
    res.end(payload);
  });

  const lowDiskManager = new CascadedModelManager({
    baseDir,
    diskSpaceMarginBytes: 100 * 1024 * 1024,
    statfs: async () => ({ bavail: 10, bsize: 4096 }),
    manifests: {
      sensevoice: {
        id: "sensevoice", label: "SV", totalBytes: payload.byteLength,
        files: [{ filename: "a.bin", bytes: payload.byteLength, sha256: sha256Hex(payload), url: `${baseUrl}/ok` }],
      },
    },
  });
  await assert.rejects(
    () => lowDiskManager.download("sensevoice"),
    (err: unknown) => err instanceof CascadedModelError && err.stage === "model.disk_space" && err.code === "ERR_INSUFFICIENT_DISK_SPACE",
  );

  const stallManager = new CascadedModelManager({
    baseDir, diskSpaceMarginBytes: 1024, stallTimeoutMs: 80,
    manifests: {
      sensevoice: { id: "sensevoice", label: "SV", totalBytes: 100, files: [{ filename: "stall.bin", bytes: 100, sha256: sha256Hex("x"), url: `${baseUrl}/stall` }] },
      zipformer: { id: "zipformer", label: "ZF", totalBytes: payload.byteLength, files: [{ filename: "secret.bin", bytes: payload.byteLength, sha256: sha256Hex(payload), url: `${baseUrl}/fail?token=my_super_secret` }] },
    },
  });

  await assert.rejects(
    () => stallManager.download("sensevoice"),
    (err: unknown) => err instanceof CascadedModelError && err.stage === "model.download" && err.code === "ERR_DOWNLOAD_STALL",
  );

  await assert.rejects(
    () => stallManager.download("zipformer"),
    (err: unknown) =>
      err instanceof CascadedModelError &&
      err.stage === "model.download" &&
      err.statusCode === 503 &&
      err.code === "HTTP_503" &&
      !err.message.includes("my_super_secret"),
  );

  const fallbackManager = new CascadedModelManager({
    baseDir,
    diskSpaceMarginBytes: 1024,
    manifests: {
      zipformer: {
        id: "zipformer", label: "ZF", totalBytes: payload.byteLength,
        files: [{ filename: "ok.bin", bytes: payload.byteLength, sha256: sha256Hex(payload), url: `${baseUrl}/fail`, fallbackUrl: `${baseUrl}/ok` }],
      },
    },
  });
  const res = await fallbackManager.download("zipformer");
  assert.equal(res.state, "ready");
});

test("CascadedModelManager rolls back SHA-256 mismatch, preserves existing model, and safely handles cancel + concurrent delete", async (t) => {
  const baseDir = await createTempDir(t);
  const good = Buffer.from("valid-model-bytes");
  const bad = Buffer.from("wrong-model-bytes");
  let serveBad = true;
  let releaseHold!: () => void;

  const baseUrl = await startTestServer(t, (req, res) => {
    if (req.url === "/trickle") {
      res.writeHead(200);
      res.write("head");
      const timer = setTimeout(() => res.end("tail"), 5000);
      releaseHold = () => { clearTimeout(timer); res.destroy(); };
      res.on("close", () => clearTimeout(timer));
      return;
    }
    const body = serveBad ? bad : good;
    res.writeHead(200, { "Content-Length": String(body.byteLength) });
    res.end(body);
  });

  // Pre-install a valid version first to confirm atomic replacement preserves it on failure.
  const finalDir = join(baseDir, "sensevoice");
  await fsPromises.mkdir(finalDir, { recursive: true });
  await fsPromises.writeFile(join(finalDir, "a.bin"), good);

  const manager = new CascadedModelManager({
    baseDir,
    diskSpaceMarginBytes: 1024,
    manifests: {
      sensevoice: {
        id: "sensevoice", label: "SV", totalBytes: good.byteLength,
        files: [{ filename: "a.bin", bytes: good.byteLength, sha256: sha256Hex("new-target-version"), url: `${baseUrl}/swap` }],
      },
      zipformer: {
        id: "zipformer", label: "ZF", totalBytes: 100,
        files: [{ filename: "t.bin", bytes: 100, sha256: sha256Hex("x"), url: `${baseUrl}/trickle` }],
      },
    },
  });

  await assert.rejects(
    () => manager.download("sensevoice"),
    (err: unknown) => err instanceof CascadedModelError && err.stage === "model.verify" && err.code === "ERR_CHECKSUM_MISMATCH",
  );
  // Existing installed model must still be intact, and corrupt `.part` must be removed.
  assert.deepEqual(await fsPromises.readFile(join(finalDir, "a.bin")), good);
  assert.equal(await fsPromises.stat(join(baseDir, ".staging", "sensevoice", "a.bin.part")).catch(() => null), null);

  // Cancel leaves `.part` intact for Range resume; concurrent delete removes everything.
  const cancelManager = new CascadedModelManager({
    baseDir,
    diskSpaceMarginBytes: 1024,
    manifests: {
      zipformer: {
        id: "zipformer", label: "ZF", totalBytes: 100,
        files: [{ filename: "t.bin", bytes: 100, sha256: sha256Hex("x"), url: `${baseUrl}/trickle` }],
      },
    },
  });

  const cancelFirstChunk = Promise.withResolvers<void>();
  const cancelDl = cancelManager.download("zipformer", {
    onProgress: () => cancelFirstChunk.resolve(),
  });
  await cancelFirstChunk.promise;
  await cancelManager.cancel("zipformer");
  await assert.rejects(
    () => cancelDl,
    (err: unknown) => err instanceof CascadedModelError && err.stage === "model.download" && err.code === "ERR_DOWNLOAD_CANCELLED",
  );
  releaseHold?.();
  assert.equal((await cancelManager.status("zipformer")).state, "partial");

  const deleteFirstChunk = Promise.withResolvers<void>();
  const dlPromise = cancelManager.download("zipformer", {
    onProgress: () => deleteFirstChunk.resolve(),
  });
  await deleteFirstChunk.promise;
  const deletePromise = cancelManager.delete("zipformer");
  await assert.rejects(
    () => dlPromise,
    (err: unknown) => err instanceof CascadedModelError && err.stage === "model.download" && err.code === "ERR_DOWNLOAD_CANCELLED",
  );
  await deletePromise;
  releaseHold?.();

  const statusAfterDelete = await cancelManager.status("zipformer");
  assert.equal(statusAfterDelete.state, "not_installed");
  assert.equal(await fsPromises.stat(join(baseDir, "zipformer")).catch(() => null), null);
  assert.equal(await fsPromises.stat(join(baseDir, ".staging", "zipformer")).catch(() => null), null);

  // Successful atomic replacement over an existing ready model.
  serveBad = false;
  const swapManager = new CascadedModelManager({
    baseDir,
    diskSpaceMarginBytes: 1024,
    manifests: {
      sensevoice: {
        id: "sensevoice", label: "SV", totalBytes: good.byteLength,
        files: [{ filename: "a.bin", bytes: good.byteLength, sha256: sha256Hex(good), url: `${baseUrl}/swap` }],
      },
    },
  });
  await fsPromises.writeFile(join(finalDir, "a.bin"), Buffer.from("older-version-xxx"));
  const swapped = await swapManager.download("sensevoice");
  assert.equal(swapped.state, "ready");
  assert.deepEqual(await fsPromises.readFile(join(finalDir, "a.bin")), good);
});

test("CascadedModelManager skips statfs on ERR_NOT_SUPPORTED while preserving real statfs failures", async (t) => {
  const baseDir = await createTempDir(t);
  const payload = Buffer.from("sandbox-statfs-ok");
  const baseUrl = await startTestServer(t, (_req, res) => {
    res.writeHead(200, { "Content-Length": String(payload.byteLength) });
    res.end(payload);
  });
  const manifest: ModelManifest = {
    id: "sensevoice", label: "SV", totalBytes: payload.byteLength,
    files: [{ filename: "a.bin", bytes: payload.byteLength, sha256: sha256Hex(payload), url: `${baseUrl}/ok` }],
  };
  const errDenied = new CascadedModelManager({
    baseDir, manifests: { sensevoice: manifest },
    statfs: async () => { throw Object.assign(new Error("permission denied"), { code: "EACCES" }); },
  });
  await assert.rejects(() => errDenied.download("sensevoice"), (e: unknown) => e instanceof CascadedModelError && e.stage === "model.disk_space" && e.code === "EACCES");
  const unsupported = new CascadedModelManager({
    baseDir, manifests: { sensevoice: manifest },
    statfs: async () => { throw Object.assign(new Error("statfs is unavailable in the mobile sandbox"), { code: "ERR_NOT_SUPPORTED" }); },
  });
  assert.equal((await unsupported.download("sensevoice")).state, "ready");
});

test("closeWriteStream resolves finish-only Writable streams and passes no callback to end()", async () => {
  const endCalls: unknown[][] = [];
  class FinishOnlyWritable extends EventEmitter {
    closed = false; writableFinished = false; errored: Error | null = null;
    end(...args: unknown[]) { endCalls.push(args); this.writableFinished = true; this.emit("finish"); return this; }
  }
  const stream = new FinishOnlyWritable();
  await closeWriteStream(stream as unknown as Writable);
  assert.equal(endCalls.length, 1);
  assert.equal(endCalls[0]!.length, 0);
  await closeWriteStream(stream as unknown as Writable);
  const failing = Object.assign(new EventEmitter(), {
    closed: false, writableFinished: false, errored: null as Error | null,
    end() { this.emit("error", new Error("disk write failed")); return this; },
  });
  await assert.rejects(() => closeWriteStream(failing as unknown as Writable), /disk write failed/);
});

test("CascadedModelManager delegates to native VoiceAudio downloader, preserves this, verifying state, and structured errors", async () => {
  let pollStep = 0;
  let mode: "ok" | "fail_verify" = "ok";
  let installed = false;
  class StrictNativeAudio {
    requestPermission = () => "granted"; start = () => {}; beginWake = () => 0; startWake = async () => true;
    stop = () => {}; enqueue = () => {}; clearPlayback = () => {}; setMuted = () => {};
    setCaptureMode = () => {}; playReadyCue = () => {}; drainCapture = () => [];
    status = () => ({ state: "idle", permission: "granted", error: "", queuedPlaybackMs: 0, captureMode: "idle", wakeWord: "", kwsReady: true });
    startModelDownload(reqJson: string) { if (!(this instanceof StrictNativeAudio)) throw new Error("Illegal invocation"); assert.ok(JSON.parse(reqJson).modelId === "sensevoice"); pollStep = 0; }
    pollModelDownload(id: string) {
      if (!(this instanceof StrictNativeAudio)) throw new Error("Illegal invocation");
      assert.equal(id, "sensevoice");
      pollStep++;
      if (pollStep === 1) return JSON.stringify({ state: "downloading", downloadedBytes: 120, totalBytes: 241_357_257, currentFile: "model.int8.onnx" });
      if (pollStep === 2) return JSON.stringify({ state: "verifying", downloadedBytes: 241_357_257, totalBytes: 241_357_257, currentFile: "model.int8.onnx" });
      if (mode === "fail_verify") return JSON.stringify({ state: "error", downloadedBytes: 0, totalBytes: 241_357_257, currentFile: "", error: { stage: "model.verify", code: "ERR_SHA256_MISMATCH", statusCode: 404, message: "bad hash https://u:p@host/x?token=sec123" } });
      installed = true;
      return JSON.stringify({ state: "ready", downloadedBytes: 241_357_257, totalBytes: 241_357_257, currentFile: "silero_vad.onnx" });
    }
    cancelModelDownload() { if (!(this instanceof StrictNativeAudio)) throw new Error("Illegal invocation"); }
    inspectModelDir(reqJson: string) {
      if (!(this instanceof StrictNativeAudio)) throw new Error("Illegal invocation");
      const req = JSON.parse(reqJson) as { files: Array<{ name: string; size: number }> };
      return JSON.stringify({ state: pollStep === 2 && !installed ? "verifying" : installed ? "ready" : "not_installed", installedBytes: installed ? 241_357_257 : 0, totalBytes: 241_357_257, missingBytes: installed ? 0 : 241_357_257, files: req.files.map((f) => ({ name: f.name, size: f.size, ready: installed, partBytes: 0 })) });
    }
    deleteModelDir(dir: string) { if (!(this instanceof StrictNativeAudio)) throw new Error("Illegal invocation"); assert.ok(dir.endsWith("/sensevoice")); installed = false; }
  }
  const manager = new CascadedModelManager({ baseDir: "/home/voice-models", audio: new StrictNativeAudio() });
  const seenStates: Array<string | undefined> = [];
  const res = await manager.download("sensevoice", { onProgress: (p) => seenStates.push(p.state) });
  assert.equal(res.state, "ready");
  assert.ok(seenStates.includes("verifying"));
  await manager.delete("sensevoice");
  assert.equal((await manager.status("sensevoice")).state, "not_installed");
  mode = "fail_verify";
  await assert.rejects(() => manager.download("sensevoice"), (e: unknown) => e instanceof CascadedModelError && e.stage === "model.verify" && e.code === "ERR_SHA256_MISMATCH" && e.statusCode === 404 && !e.message.includes("sec123"));
});
