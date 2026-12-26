import assert from "node:assert/strict";
import test from "node:test";
import {
  LOCAL_TTS_LANGUAGES,
  LOCAL_TTS_PACKS,
  LOCAL_TTS_SAMPLE_RATE,
  LocalTtsRuntime,
  detectLocalTtsLanguage,
  enqueueLocalPcm,
  localTtsVoicesForLanguage,
  splitTtsSentences,
  type LocalTtsAudioPort,
  type LocalTtsDownloadStatus,
  type LocalTtsLoadResult,
  type LocalTtsModelStatus,
  type LocalTtsNativePort,
  type LocalTtsOpResult,
  type LocalTtsPackStatus,
  type LocalTtsSnapshot,
  type LocalTtsStoragePort,
  type LocalTtsSynthResult,
} from "../runtime/local-tts.ts";

function createMemoryStorage(): LocalTtsStoragePort {
  const data = new Map<string, string>();
  return {
    get: (key: string) => data.get(key) ?? null,
    set: (key: string, value: string) => {
      data.set(key, value);
    },
  };
}

function createFakeAudio(
  options: { drainPerPollMs?: number; maxQueueMs?: number; failStartCount?: number } = {},
) {
  const drainPerPollMs = options.drainPerPollMs ?? 1200;
  const maxQueueMs = options.maxQueueMs ?? 5000;
  let remainingStartFailures = options.failStartCount ?? 0;
  let state: "idle" | "running" | "error" = "idle";
  let queuedMs = 0;
  let error = "";
  const events: string[] = [];
  const enqueuedChunks: Array<{ bytes: number; rate: number }> = [];

  const port: LocalTtsAudioPort = {
    start(capture: boolean) {
      events.push(`start:${capture}`);
      if (remainingStartFailures > 0) {
        remainingStartFailures -= 1;
        state = "error";
        error = "Audio session busy";
        throw new Error(error);
      }
      state = "running";
      error = "";
    },
    enqueue(pcm: Uint8Array, sampleRate: number) {
      if (state !== "running") throw new Error("Voice audio is not running");
      if (sampleRate !== LOCAL_TTS_SAMPLE_RATE) {
        throw new Error("Expected bounded 24000 Hz mono PCM16LE");
      }
      const chunkMs = (pcm.length / 2 / LOCAL_TTS_SAMPLE_RATE) * 1000;
      if (queuedMs + chunkMs > maxQueueMs + 0.5) {
        throw new Error("Voice playback queue is full");
      }
      queuedMs += chunkMs;
      enqueuedChunks.push({ bytes: pcm.length, rate: sampleRate });
    },
    clearPlayback() {
      events.push("clearPlayback");
      queuedMs = 0;
    },
    stop() {
      events.push("stop");
      state = "idle";
      queuedMs = 0;
    },
    status() {
      const snapshot = { state, queuedPlaybackMs: queuedMs, error };
      if (state === "running" && queuedMs > 0) {
        queuedMs = Math.max(0, queuedMs - drainPerPollMs);
      }
      return snapshot;
    },
  };

  return {
    port,
    events,
    enqueuedChunks,
    fail(message: string) {
      state = "error";
      error = message;
    },
    externalStop() {
      state = "idle";
    },
    setRunningExternally() {
      state = "running";
    },
    queuedMs: () => queuedMs,
  };
}

function createFakeHost(options: {
  supported?: boolean;
  installedPacks?: string[];
  studentManifestSid?: number;
  studentManifestLanguages?: string[];
  studentManifestError?: string;
  synthDurationMs?: number;
  loadDelayMs?: number;
  synthHandler?: (
    req: {
      text: string;
      sid: number;
      speed: number;
      lang?: string | null;
      numSteps?: number | null;
      silenceScale?: number | null;
    },
    generation: number,
    isCancelled: () => boolean,
  ) => Promise<LocalTtsSynthResult>;
} = {}) {
  const supported = options.supported ?? true;
  const installed = new Set(options.installedPacks ?? ["zh-vits-theresa", "supertonic-3-int8"]);
  let loadedPackId = "";
  let loadedFamily = "";
  let generation = 0;
  let download: LocalTtsDownloadStatus = {
    active: false,
    packId: "",
    stage: "",
    downloadedBytes: 0,
    totalBytes: 0,
    errorCode: "",
    errorReason: "",
  };
  const calls: string[] = [];
  const installCalls: Array<{
    packId: string;
    url: string;
    expectedSha256?: string | null;
    bearerToken?: string | null;
  }> = [];
  const synthCalls: Array<{
    packId: string;
    text: string;
    sid: number;
    speed: number;
    lang?: string | null;
  }> = [];

  const packFamily = (id: string) => (id === "supertonic-3-int8" ? "supertonic" : "vits");

  const port: LocalTtsNativePort = {
    supported: () => supported,
    storageDir: () => "/app/data/tts",
    listPacks(): LocalTtsPackStatus[] {
      return LOCAL_TTS_PACKS.map((spec) => {
        const isInstalled = installed.has(spec.id);
        const manifestError =
          spec.id === "looi-vits-zh" && isInstalled ? options.studentManifestError ?? null : null;
        return {
          id: spec.id,
          family: spec.family,
          installed: isInstalled,
          complete: isInstalled && !manifestError,
          missingFiles: isInstalled ? [] : ["model.onnx"],
          bytesOnDisk: isInstalled ? spec.approxBytes : 0,
          manifestSid:
            spec.id === "looi-vits-zh" && isInstalled && !manifestError
              ? (options.studentManifestSid ?? 0)
              : null,
          manifestSampleRate:
            spec.id === "looi-vits-zh" && isInstalled && !manifestError ? 22050 : null,
          manifestName:
            spec.id === "looi-vits-zh" && isInstalled && !manifestError ? "LOOI Student" : null,
          manifestVersion:
            spec.id === "looi-vits-zh" && isInstalled && !manifestError ? "1.0.0" : null,
          manifestLanguages:
            spec.id === "looi-vits-zh" && isInstalled && !manifestError
              ? (options.studentManifestLanguages ?? null)
              : null,
          manifestError,
        };
      });
    },
    downloadStatus: () => ({ ...download }),
    cancelDownload() {
      calls.push("cancelDownload");
      download = { ...download, active: false, stage: "error", errorCode: "ERR_LOCAL_TTS_CANCELLED" };
    },
    async installPack(
      packId: string,
      url: string,
      expectedSha256?: string | null,
      bearerToken?: string | null,
    ): Promise<LocalTtsOpResult> {
      calls.push(`install:${packId}:${url}:${expectedSha256 ?? ""}`);
      installCalls.push({ packId, url, expectedSha256, bearerToken });
      if (download.active) {
        return {
          ok: false,
          failure: {
            stage: "local_tts.pack.download",
            code: "ERR_LOCAL_TTS_DOWNLOAD_BUSY",
            reason: "Another model pack operation is already in progress",
          },
        };
      }
      download = {
        active: true,
        packId,
        stage: "downloading",
        downloadedBytes: 50_000,
        totalBytes: 100_000,
        errorCode: "",
        errorReason: "",
      };
      await new Promise((resolve) => setTimeout(resolve, 15));
      download = {
        ...download,
        downloadedBytes: 90_000,
      };
      await new Promise((resolve) => setTimeout(resolve, 15));
      installed.add(packId);
      download = {
        active: false,
        packId,
        stage: "ready",
        downloadedBytes: 100_000,
        totalBytes: 100_000,
        errorCode: "",
        errorReason: "",
      };
      return { ok: true, failure: null };
    },
    async removePack(packId: string): Promise<LocalTtsOpResult> {
      calls.push(`remove:${packId}`);
      installed.delete(packId);
      if (loadedPackId === packId) {
        loadedPackId = "";
        loadedFamily = "";
      }
      return { ok: true, failure: null };
    },
    modelStatus(): LocalTtsModelStatus {
      return {
        loaded: Boolean(loadedPackId),
        packId: loadedPackId,
        family: loadedFamily,
        sampleRate: loadedPackId === "supertonic-3-int8" ? 44100 : loadedPackId ? 22050 : 0,
        numSpeakers:
          loadedPackId === "supertonic-3-int8"
            ? 10
            : loadedPackId === "zh-vits-theresa"
              ? 804
              : loadedPackId
                ? 1
                : 0,
        speaking: false,
      };
    },
    async loadModel(packId: string): Promise<LocalTtsLoadResult> {
      calls.push(`load:${packId}`);
      if (options.loadDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.loadDelayMs));
      }
      if (!supported) {
        return {
          ok: false,
          packId,
          family: "",
          sampleRate: 0,
          numSpeakers: 0,
          failure: {
            stage: "local_tts.host",
            code: "ERR_LOCAL_TTS_UNSUPPORTED_HOST",
            reason: "Local TTS engine is only enabled on iOS",
          },
        };
      }
      if (!installed.has(packId)) {
        return {
          ok: false,
          packId,
          family: "",
          sampleRate: 0,
          numSpeakers: 0,
          failure: {
            stage: "local_tts.pack.resolve",
            code: "ERR_LOCAL_TTS_PACK_NOT_INSTALLED",
            reason: `Local TTS pack '${packId}' is not installed`,
          },
        };
      }
      loadedPackId = packId;
      loadedFamily = packFamily(packId);
      return {
        ok: true,
        packId,
        family: loadedFamily,
        sampleRate: packId === "supertonic-3-int8" ? 44100 : 22050,
        numSpeakers: packId === "supertonic-3-int8" ? 10 : packId === "zh-vits-theresa" ? 804 : 1,
        manifestSid: packId === "looi-vits-zh" ? (options.studentManifestSid ?? 0) : null,
        manifestSampleRate: packId === "looi-vits-zh" ? 22050 : null,
        failure: null,
      };
    },
    async unloadModel(): Promise<LocalTtsModelStatus> {
      calls.push("unload");
      loadedPackId = "";
      loadedFamily = "";
      return port.modelStatus();
    },
    cancel(): number {
      generation += 1;
      calls.push(`cancel:${generation}`);
      return generation;
    },
    async synthesize(text, sid, speed, lang, numSteps, silenceScale): Promise<LocalTtsSynthResult> {
      const myGen = generation;
      synthCalls.push({ packId: loadedPackId, text, sid, speed, lang });
      if (options.synthHandler) {
        return options.synthHandler(
          { text, sid, speed, lang, numSteps, silenceScale },
          myGen,
          () => generation !== myGen,
        );
      }
      const durationMs = options.synthDurationMs ?? 300;
      const samples = Math.round((LOCAL_TTS_SAMPLE_RATE * durationMs) / 1000);
      return {
        ok: true,
        cancelled: false,
        pcm24k: new Uint8Array(samples * 2),
        sampleRate: LOCAL_TTS_SAMPLE_RATE,
        nativeSampleRate: loadedPackId === "supertonic-3-int8" ? 44100 : 22050,
        durationMs,
        synthMs: 42,
        rtf: 42 / durationMs,
        failure: null,
      };
    },
  };

  return { port, calls, installCalls, synthCalls, installed };
}

test("catalog exposes 7 languages with 2 female + 2 male presets each and looi-vits-zh student slot", () => {
  assert.deepEqual(
    LOCAL_TTS_LANGUAGES.map((l) => l.code),
    ["zh", "en", "de", "fr", "ja", "it", "ko"],
  );
  for (const lang of LOCAL_TTS_LANGUAGES) {
    const voices = localTtsVoicesForLanguage(lang.code);
    const females = voices.filter((v) => v.gender === "female");
    const males = voices.filter((v) => v.gender === "male");
    assert.ok(females.length >= 2, `${lang.code} should have at least 2 female voices`);
    assert.ok(males.length >= 2, `${lang.code} should have at least 2 male voices`);
  }
  const zhVoices = localTtsVoicesForLanguage("zh");
  const student = zhVoices.find((v) => v.packId === "looi-vits-zh");
  assert.ok(student, "zh voices should include looi-vits-zh student slot");
  assert.equal(student.sid, 0);

  const supertonicPack = LOCAL_TTS_PACKS.find((p) => p.id === "supertonic-3-int8");
  assert.equal(
    supertonicPack?.expectedSha256,
    "82fa96f91c4ef8abaae3a14a3f4153facf88bed821d1f7331cec2700f432c427",
  );
});

test("splitTtsSentences cleans markdown, preserves quotes/decimals/surrogates, and splits multilingual text", () => {
  const input = [
    "## Summary",
    "今天气温 **3.14** 度！去看 [天气预报](https://example.com) 吧？",
    "Hello *Dr.* Smith. Value is 2.50 USD! Ready?",
    "```ts\nconst hidden = 1;\n```",
    "「こんにちは。」次の文。",
    "« Bonjour ! » Dit-il.",
  ].join("\n");
  const chunks = splitTtsSentences(input);
  assert.deepEqual(chunks, [
    "Summary",
    "今天气温 3.14 度！",
    "去看 天气预报 吧？",
    "Hello Dr. Smith.",
    "Value is 2.50 USD!",
    "Ready?",
    "「こんにちは。」",
    "次の文。",
    "« Bonjour ! »",
    "Dit-il.",
  ]);
  assert.deepEqual(splitTtsSentences("   ...   \n\t  "), []);

  // Guard against maxChars <= 0 and UTF-16 surrogate pair splitting.
  const emojiText = "你好".repeat(8) + "😀😀😀😀" + "世界".repeat(8);
  const splitEmoji = splitTtsSentences(emojiText, 0);
  assert.ok(splitEmoji.length >= 2);
  for (const part of splitEmoji) {
    assert.equal(part.includes("\uFFFD"), false);
    assert.equal(Buffer.from(part, "utf8").toString("utf8"), part);
  }
});

test("single-model switching loads zh-vits-theresa then switches to supertonic-3-int8 with lang", async () => {
  const storage = createMemoryStorage();
  const audio = createFakeAudio();
  const host = createFakeHost();
  const runtime = new LocalTtsRuntime({
    host: host.port,
    audio: audio.port,
    storage,
    pollIntervalMs: 5,
  });

  const zhRes = await runtime.speak("你好世界。今天天气真好。");
  assert.equal(zhRes.completed, true);
  assert.equal(zhRes.sentencesSpoken, 2);
  assert.equal(host.calls.filter((c) => c === "load:zh-vits-theresa").length, 1);
  assert.equal(host.synthCalls.length, 2);
  assert.equal(host.synthCalls[0]?.packId, "zh-vits-theresa");
  assert.equal(host.synthCalls[0]?.lang, undefined);

  // Speaking again with the same pack reuses the resident engine without reloading.
  await runtime.speak("第二句测试。");
  assert.equal(host.calls.filter((c) => c === "load:zh-vits-theresa").length, 1);

  // Switching to German M1 switches to supertonic-3-int8 with sid=5 and lang="de".
  runtime.configure({ language: "de", voiceId: "de-m1" });
  const deRes = await runtime.speak("Guten Tag! Wie geht es dir?");
  assert.equal(deRes.completed, true);
  assert.equal(host.calls.filter((c) => c === "load:supertonic-3-int8").length, 1);
  assert.equal(host.synthCalls.at(-1)?.packId, "supertonic-3-int8");
  assert.equal(host.synthCalls.at(-1)?.sid, 5);
  assert.equal(host.synthCalls.at(-1)?.lang, "de");
  assert.ok(runtime.snapshot().lastFirstChunkMs !== null);
  assert.ok(runtime.snapshot().lastRtf !== null);
});

test("student slot looi-vits-zh reads sid from manifest and preserves manifest parse errors", async () => {
  const host = createFakeHost({
    installedPacks: ["looi-vits-zh"],
    studentManifestSid: 0,
  });
  const runtime = new LocalTtsRuntime({
    host: host.port,
    audio: createFakeAudio().port,
    storage: createMemoryStorage(),
    pollIntervalMs: 5,
  });
  runtime.configure({ language: "zh", voiceId: "looi-zh-student" });

  const res = await runtime.speak("你好，我是露伊。");
  assert.equal(res.completed, true);
  assert.equal(host.calls.filter((c) => c === "load:looi-vits-zh").length, 1);
  assert.equal(host.synthCalls[0]?.sid, 0);

  // Corrupt manifest.json preserves stage/code/reason rather than reporting missing files.
  const badManifestHost = createFakeHost({
    installedPacks: ["looi-vits-zh"],
    studentManifestError: "Invalid looi-vits-zh/manifest.json: expected value at line 1",
  });
  const badRuntime = new LocalTtsRuntime({
    host: badManifestHost.port,
    audio: createFakeAudio().port,
    storage: createMemoryStorage(),
    pollIntervalMs: 5,
  });
  badRuntime.configure({ language: "zh", voiceId: "looi-zh-student" });
  const badRes = await badRuntime.speak("你好");
  assert.equal(badRes.completed, false);
  assert.equal(badRes.failure?.stage, "local_tts.pack.manifest");
  assert.equal(badRes.failure?.code, "ERR_LOCAL_TTS_INVALID_MANIFEST");
  assert.match(badRes.failure?.reason ?? "", /manifest\.json/);
});

test("streams an 8-second sentence in 200 ms chunks with 5s VoiceAudio backpressure", async () => {
  const audio = createFakeAudio({ drainPerPollMs: 600, maxQueueMs: 5000 });
  const host = createFakeHost({ synthDurationMs: 8000 });
  const runtime = new LocalTtsRuntime({
    host: host.port,
    audio: audio.port,
    storage: createMemoryStorage(),
    pollIntervalMs: 2,
  });

  const res = await runtime.speak("这是一段长达八秒的本地合成测试句子。");
  assert.equal(res.completed, true);
  assert.equal(audio.enqueuedChunks.length, 40);
  for (const chunk of audio.enqueuedChunks) {
    assert.equal(chunk.rate, 24_000);
    assert.equal(chunk.bytes, 9_600);
  }
  assert.deepEqual(audio.events.slice(0, 1), ["start:false"]);
  assert.equal(audio.events.at(-1), "stop");
});

test("stop cancels mid-sentence, overlapping speak preempts cleanly, and idle stop does not clear shared audio", async () => {
  const audio = createFakeAudio({ drainPerPollMs: 500 });
  let releaseFirst!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let firstGate!: () => void;
  const waitFirst = new Promise<void>((resolve) => {
    firstGate = resolve;
  });
  let callIndex = 0;

  const host = createFakeHost({
    async synthHandler(_req, _gen, isCancelled) {
      callIndex += 1;
      if (callIndex === 1) {
        releaseFirst();
        await waitFirst;
        return {
          ok: true,
          cancelled: isCancelled(),
          pcm24k: isCancelled() ? new Uint8Array(0) : new Uint8Array(9_600),
          sampleRate: 24_000,
          nativeSampleRate: 22_050,
          durationMs: 200,
          synthMs: 20,
          rtf: 0.1,
        };
      }
      return {
        ok: true,
        cancelled: false,
        pcm24k: new Uint8Array(9_600),
        sampleRate: 24_000,
        nativeSampleRate: 22_050,
        durationMs: 200,
        synthMs: 20,
        rtf: 0.1,
      };
    },
  });

  const runtime = new LocalTtsRuntime({
    host: host.port,
    audio: audio.port,
    storage: createMemoryStorage(),
    pollIntervalMs: 5,
  });

  // Calling stop() while idle must NOT touch shared VoiceAudio playback queue.
  runtime.stop();
  assert.equal(audio.events.length, 0);

  const firstPromise = runtime.speak("第一句话还没说完。第二句话不应该播。");
  await firstStarted;
  const secondPromise = runtime.speak("新的播报立即抢占。");
  firstGate();

  const [firstResult, secondResult] = await Promise.all([firstPromise, secondPromise]);
  assert.equal(firstResult.completed, false);
  assert.equal(firstResult.cancelled, true);
  assert.equal(secondResult.completed, true);
  assert.equal(audio.enqueuedChunks.length, 1);
  assert.ok(host.calls.some((c) => c.startsWith("cancel:")));
  assert.ok(audio.events.includes("clearPlayback"));
});

test("recovers after transient audio start error and reports external stop during drain as error", async () => {
  // 1. First audio.start(false) fails -> leaves VoiceAudio in error state; retry recovers cleanly.
  const flakyAudio = createFakeAudio({ failStartCount: 1 });
  const host = createFakeHost();
  const runtime = new LocalTtsRuntime({
    host: host.port,
    audio: flakyAudio.port,
    storage: createMemoryStorage(),
    pollIntervalMs: 5,
  });
  const first = await runtime.speak("首次启动失败。");
  assert.equal(first.completed, false);
  assert.equal(first.failure?.code, "ERR_LOCAL_TTS_AUDIO_START");

  const retry = await runtime.speak("重试后恢复播放。");
  assert.equal(retry.completed, true);

  // 2. External audio stop during playback drain must NOT be reported as completed: true.
  const stoppedAudio = createFakeAudio({ drainPerPollMs: 50 });
  const drainRuntime = new LocalTtsRuntime({
    host: createFakeHost({ synthDurationMs: 2000 }).port,
    audio: stoppedAudio.port,
    storage: createMemoryStorage(),
    pollIntervalMs: 5,
  });
  setTimeout(() => stoppedAudio.externalStop(), 10);
  const interrupted = await drainRuntime.speak("外部停止播放测试。");
  assert.equal(interrupted.completed, false);
  assert.equal(interrupted.failure?.code, "ERR_LOCAL_TTS_AUDIO_STOPPED");
});

test("preserves structured failures for unsupported host, missing pack, audio error, and removePack while loading", async () => {
  // 1. Non-iOS host reports ERR_LOCAL_TTS_UNSUPPORTED_HOST without fake success.
  const unsupportedRuntime = new LocalTtsRuntime({
    host: createFakeHost({ supported: false }).port,
    audio: createFakeAudio().port,
    storage: createMemoryStorage(),
    pollIntervalMs: 5,
  });
  const unsupportedRes = await unsupportedRuntime.speak("Hello");
  assert.equal(unsupportedRes.completed, false);
  assert.equal(unsupportedRes.failure?.code, "ERR_LOCAL_TTS_UNSUPPORTED_HOST");
  assert.equal(unsupportedRes.failure?.stage, "local_tts.host");

  // 2. Missing pack reports ERR_LOCAL_TTS_PACK_NOT_INSTALLED.
  const emptyRuntime = new LocalTtsRuntime({
    host: createFakeHost({ installedPacks: [] }).port,
    audio: createFakeAudio().port,
    storage: createMemoryStorage(),
    pollIntervalMs: 5,
  });
  const missingRes = await emptyRuntime.speak("你好");
  assert.equal(missingRes.completed, false);
  assert.equal(missingRes.failure?.code, "ERR_LOCAL_TTS_PACK_NOT_INSTALLED");
  assert.equal(missingRes.failure?.stage, "local_tts.pack.resolve");

  // 3. Hardware audio failure preserves exact reason.
  const brokenAudio = createFakeAudio({ drainPerPollMs: 0 });
  const audioRuntime = new LocalTtsRuntime({
    host: createFakeHost({ synthDurationMs: 6000 }).port,
    audio: brokenAudio.port,
    storage: createMemoryStorage(),
    pollIntervalMs: 5,
  });
  setTimeout(() => brokenAudio.fail("AVAudioSession route lost"), 10);
  const audioErrRes = await audioRuntime.speak("音频故障测试。");
  assert.equal(audioErrRes.completed, false);
  assert.equal(audioErrRes.failure?.stage, "local_tts.playback");
  assert.match(audioErrRes.failure?.reason ?? "", /AVAudioSession route lost/);

  // 4. removePack during loadModel cancels in-flight speak cleanly instead of synthesizing on missing model.
  const slowLoadHost = createFakeHost({ loadDelayMs: 25 });
  const slowRuntime = new LocalTtsRuntime({
    host: slowLoadHost.port,
    audio: createFakeAudio().port,
    storage: createMemoryStorage(),
    pollIntervalMs: 5,
  });
  const speakDuringLoad = slowRuntime.speak("加载中被删除。");
  await new Promise((resolve) => setTimeout(resolve, 5));
  const removeRes = await slowRuntime.removePack("zh-vits-theresa");
  const loadOutcome = await speakDuringLoad;
  assert.equal(removeRes.ok, true);
  assert.equal(loadOutcome.cancelled, true);
  assert.equal(slowLoadHost.synthCalls.length, 0);
});

test("installPack polling survives concurrent busy call, configure validates language/voice, and preview respects preset sid", async () => {
  const storage = createMemoryStorage();
  const host = createFakeHost({ installedPacks: [] });
  const snapshots: LocalTtsSnapshot[] = [];

  const runtime1 = new LocalTtsRuntime({
    host: host.port,
    audio: createFakeAudio().port,
    storage,
    pollIntervalMs: 5,
    onState: (snap) => snapshots.push(snap),
  });

  // Invalid voiceId with valid language falls back to that language's default voice (never mismatched).
  runtime1.configure({ language: "de", voiceId: "nonexistent-voice" });
  assert.equal(runtime1.snapshot().preferences.language, "de");
  assert.equal(runtime1.snapshot().preferences.voiceId, "de-f1");

  runtime1.configure({
    readRepliesAloud: true,
    language: "zh",
    voiceId: "zh-f1",
    speed: 1.15,
    customZhSid: 42,
  });

  // Start download A and concurrently trigger download B (rejected busy): A's progress polling must continue.
  const installA = runtime1.installPack("zh-vits-theresa");
  const installB = runtime1.installPack("supertonic-3-int8");
  const [resA, resB] = await Promise.all([installA, installB]);
  assert.equal(resA.ok, true);
  assert.equal(resB.ok, false);
  assert.equal(resB.failure?.code, "ERR_LOCAL_TTS_DOWNLOAD_BUSY");
  assert.ok(snapshots.some((s) => s.download.downloadedBytes === 90_000));

  // Previewing explicit preset `zh-m1` uses preset sid=10 rather than preferences.customZhSid=42.
  const previewRes = await runtime1.preview({ voiceId: "zh-m1" });
  assert.equal(previewRes.completed, true);
  assert.equal(host.synthCalls.at(-1)?.sid, 10);

  // Regular speak() without explicit voiceId uses preferences.customZhSid=42.
  const speakRes = await runtime1.speak("使用自定义说话人编号。");
  assert.equal(speakRes.completed, true);
  assert.equal(host.synthCalls.at(-1)?.sid, 42);

  // Reopen runtime with the same storage: preferences survive.
  const runtime2 = new LocalTtsRuntime({
    host: host.port,
    audio: createFakeAudio().port,
    storage,
    pollIntervalMs: 5,
  });
  const prefs = runtime2.snapshot().preferences;
  assert.equal(prefs.readRepliesAloud, true);
  assert.equal(prefs.language, "zh");
  assert.equal(prefs.voiceId, "zh-f1");
  assert.equal(prefs.speed, 1.15);
  assert.equal(prefs.customZhSid, 42);

  // Dispose prevents subsequent speak / installPack from allocating native resources.
  runtime2.dispose();
  const afterDispose = await runtime2.speak("不会执行");
  assert.equal(afterDispose.failure?.code, "ERR_LOCAL_TTS_DISPOSED");
});

test("detectLocalTtsLanguage identifies German, Chinese, English, French, Japanese, Korean, and Italian accurately", () => {
  assert.equal(detectLocalTtsLanguage("Hallo, wie geht es dir heute?"), "de");
  assert.equal(detectLocalTtsLanguage("Ich möchte gerne eine Tasse Kaffee, bitte schön!"), "de");
  assert.equal(detectLocalTtsLanguage("Schließen Sie bitte die Tür."), "de");
  assert.equal(detectLocalTtsLanguage("你好，今天天气怎么样？"), "zh");
  assert.equal(detectLocalTtsLanguage("Hello, how are you doing today?"), "en");
  assert.equal(detectLocalTtsLanguage("Bonjour, comment allez-vous aujourd'hui ?"), "fr");
  assert.equal(detectLocalTtsLanguage("こんにちは、元気ですか？"), "ja");
  assert.equal(detectLocalTtsLanguage("안녕하세요, 오늘 날씨가 좋네요."), "ko");
  assert.equal(detectLocalTtsLanguage("Ciao, grazie mille, come stai oggi?"), "it");
  assert.equal(detectLocalTtsLanguage("Perché è così più bello?"), "it");
  // Short abbreviations or shared prepositions should not misroute to French/Italian.
  assert.equal(detectLocalTtsLanguage("20°C", "de"), "de");
  assert.equal(detectLocalTtsLanguage("In Berlin", "de"), "de");
  // Pure digits/symbols fall back to configured default language.
  assert.equal(detectLocalTtsLanguage("12345!", "de"), "de");
  assert.equal(detectLocalTtsLanguage("12345!", "zh"), "zh");
});

test("LocalTtsRuntime autoLanguage routes German/English/Chinese across installed packs without manual switching", async () => {
  const host = createFakeHost({
    installedPacks: ["zh-vits-theresa", "supertonic-3-int8"],
  });
  const audio = createFakeAudio();
  const runtime = new LocalTtsRuntime({
    host: host.port,
    audio: audio.port,
    storage: createMemoryStorage(),
    pollIntervalMs: 5,
  });

  // Default preferences start on zh-f1 with autoLanguage=true.
  assert.equal(runtime.snapshot().preferences.autoLanguage, true);
  assert.equal(runtime.snapshot().preferences.language, "zh");
  assert.equal(runtime.isReadyForSynthesis(), true);

  // German text automatically routes to supertonic-3-int8 with lang="de".
  const deRes = await runtime.synthesizePcm24k("Hallo, ich bin LOOI. Wie geht es dir heute?");
  assert.equal(deRes.ok, true);
  assert.equal(host.calls.filter((c) => c.startsWith("load:")).at(-1), "load:supertonic-3-int8");
  assert.equal(host.synthCalls.at(-1)?.lang, "de");
  assert.equal(host.synthCalls.at(-1)?.sid, 0);

  // Chinese text automatically routes back to zh-vits-theresa.
  const zhRes = await runtime.synthesizePcm24k("你好，今天的日程已经帮你整理好了。");
  assert.equal(zhRes.ok, true);
  assert.equal(host.calls.filter((c) => c.startsWith("load:")).at(-1), "load:zh-vits-theresa");
  assert.equal(host.synthCalls.at(-1)?.lang, undefined);

  // English text routes to supertonic-3-int8 with lang="en".
  const enRes = await runtime.synthesizePcm24k("Hello, how can I help you today?");
  assert.equal(enRes.ok, true);
  assert.equal(host.calls.filter((c) => c.startsWith("load:")).at(-1), "load:supertonic-3-int8");
  assert.equal(host.synthCalls.at(-1)?.lang, "en");

  // Disabling autoLanguage forces the manually selected language pack (zh-vits-theresa).
  runtime.configure({ autoLanguage: false, language: "zh", voiceId: "zh-f1" });
  const manualRes = await runtime.synthesizePcm24k("Hallo, wie geht es dir?");
  assert.equal(manualRes.ok, true);
  assert.equal(host.calls.filter((c) => c.startsWith("load:")).at(-1), "load:zh-vits-theresa");
  runtime.dispose();

  // Single-pack fallback: when only supertonic-3-int8 is installed, autoLanguage stays ready even if default language is zh.
  const multiOnlyHost = createFakeHost({ installedPacks: ["supertonic-3-int8"] });
  const multiOnly = new LocalTtsRuntime({
    host: multiOnlyHost.port,
    audio: createFakeAudio().port,
    storage: createMemoryStorage(),
    pollIntervalMs: 5,
  });
  assert.equal(multiOnly.isReadyForSynthesis(), true);
  assert.equal(multiOnly.snapshot().ready, true);
  assert.equal((await multiOnly.preview()).completed, true);
  assert.equal(multiOnlyHost.synthCalls.at(-1)?.lang, "en");
  const deOnlyRes = await multiOnly.synthesizePcm24k("Guten Tag, wie spät ist es?");
  assert.equal(deOnlyRes.ok, true);
  assert.equal(multiOnlyHost.calls.filter((c) => c.startsWith("load:")).at(-1), "load:supertonic-3-int8");
  assert.equal(multiOnlyHost.synthCalls.at(-1)?.lang, "de");
  multiOnly.configure({ voiceId: "looi-zh-student" });
  assert.equal((await multiOnly.preview()).completed, true);
  assert.equal(multiOnlyHost.synthCalls.at(-1)?.packId, "supertonic-3-int8");
  assert.equal((await multiOnly.synthesizePcm24k("你好")).ok, true);
  multiOnly.dispose();

  // Student-slot-only fallback: when only looi-vits-zh is installed, autoLanguage routes to looi-vits-zh instead of uninstalled zh-vits-theresa.
  const studentOnlyHost = createFakeHost({ installedPacks: ["looi-vits-zh"], studentManifestSid: 7 });
  const studentOnly = new LocalTtsRuntime({
    host: studentOnlyHost.port,
    audio: createFakeAudio().port,
    storage: createMemoryStorage(),
    pollIntervalMs: 5,
  });
  assert.equal(studentOnly.isReadyForSynthesis(), true);
  const studentRes = await studentOnly.synthesizePcm24k("你好，我是露伊。");
  assert.equal(studentRes.ok, true);
  assert.equal(studentOnlyHost.calls.filter((c) => c.startsWith("load:")).at(-1), "load:looi-vits-zh");
  assert.equal(studentOnlyHost.synthCalls.at(-1)?.sid, 7);
  studentOnly.dispose();
});

test("student pack persists HF private repo URL and Vault bearer token and routes declared languages to student voice", async () => {
  const storage = createMemoryStorage();
  const secrets = new Map<string, string>();
  const secretStore = {
    get: (key: string) => secrets.get(key) ?? null,
    set: (key: string, value: string) => {
      secrets.set(key, value);
    },
    remove: (key: string) => {
      secrets.delete(key);
    },
  };
  const host = createFakeHost({
    installedPacks: ["zh-vits-theresa", "supertonic-3-int8"],
    studentManifestSid: 0,
    studentManifestLanguages: ["zh", "en", "de", "fr", "it", "ja", "ko"],
  });
  const runtime = new LocalTtsRuntime({
    host: host.port,
    audio: createFakeAudio().port,
    storage,
    secretStore,
    pollIntervalMs: 5,
  });

  assert.equal(runtime.snapshot().studentPackHasToken, false);

  const hfUrl = "https://huggingface.co/example/voice-pack/resolve/main/looi-vits-zh.tar.bz2";
  const firstInstall = await runtime.installPack("looi-vits-zh", {
    url: hfUrl,
    bearerToken: "hf_secret_read_token",
  });
  assert.equal(firstInstall.ok, true);
  assert.equal(host.installCalls.at(-1)?.url, hfUrl);
  assert.equal(host.installCalls.at(-1)?.bearerToken, "hf_secret_read_token");
  assert.equal(runtime.snapshot().preferences.studentPackUrl, hfUrl);
  assert.equal(runtime.snapshot().studentPackHasToken, true);
  // Raw token must never leak into snapshot JSON or plain preference storage.
  assert.ok(!JSON.stringify(runtime.snapshot()).includes("hf_secret_read_token"));
  assert.ok(!(storage.get("local-tts-preferences-v1") ?? "").includes("hf_secret_read_token"));

  // Subsequent update on the same origin reuses persisted URL + Vault token without requiring re-entry.
  const secondInstall = await runtime.installPack("looi-vits-zh");
  assert.equal(secondInstall.ok, true);
  assert.equal(host.installCalls.at(-1)?.url, hfUrl);
  assert.equal(host.installCalls.at(-1)?.bearerToken, "hf_secret_read_token");

  // Switching to a different host without an explicit token must NOT leak the stored HF token.
  const otherHostUrl = "https://mirror.example.com/looi-vits-zh.tar.bz2";
  const otherHostInstall = await runtime.installPack("looi-vits-zh", { url: otherHostUrl });
  assert.equal(otherHostInstall.ok, true);
  assert.equal(host.installCalls.at(-1)?.url, otherHostUrl);
  assert.equal(host.installCalls.at(-1)?.bearerToken, undefined);
  assert.equal(runtime.snapshot().studentPackHasToken, false);
  await runtime.installPack("looi-vits-zh");
  assert.equal(host.installCalls.at(-1)?.bearerToken, undefined);

  // Selecting looi-zh-student keeps looi-vits-zh for English/German when manifest declares those languages.
  runtime.configure({ autoLanguage: true, language: "zh", voiceId: "looi-zh-student" });
  const enRes = await runtime.synthesizePcm24k("Hello, I am your multilingual student voice.");
  assert.equal(enRes.ok, true);
  assert.equal(host.calls.filter((c) => c.startsWith("load:")).at(-1), "load:looi-vits-zh");

  const deRes = await runtime.synthesizePcm24k("Hallo, wie geht es dir heute?");
  assert.equal(deRes.ok, true);
  assert.equal(host.calls.filter((c) => c.startsWith("load:")).at(-1), "load:looi-vits-zh");
  assert.equal(host.synthCalls.at(-1)?.lang, "de");

  // Ambiguous spelled-out chunks immediately after a German chunk inherit "de" instead of flipping to "en".
  const spelledRes = await runtime.synthesizePcm24k("E N T S C H E I D E T, Komma, Leerzeichen");
  assert.equal(spelledRes.ok, true);
  assert.equal(host.synthCalls.at(-1)?.lang, "de");

  // Subsequent Chinese chunk resets Latin carryover and routes cleanly to "zh".
  const zhRes = await runtime.synthesizePcm24k("现在切回中文继续播报。");
  assert.equal(zhRes.ok, true);
  assert.equal(host.synthCalls.at(-1)?.lang, "zh");

  runtime.dispose();
});

test("local standby playback feeds eight seconds into a five-second queue", async () => {
  const audio = createFakeAudio({ maxQueueMs: 5000, drainPerPollMs: 150 });
  audio.port.start(false);
  const pcm = new Uint8Array(8 * LOCAL_TTS_SAMPLE_RATE * 2);
  const result = await enqueueLocalPcm(audio.port, pcm, () => false, { pollIntervalMs: 1 });
  assert.equal(result, null);
  assert.equal(audio.enqueuedChunks.reduce((n, chunk) => n + chunk.bytes, 0), pcm.length);
});

test("local playback blocks wake before ending the active session and releases it after preview", async () => {
  const guard: boolean[] = [];
  const runtime = new LocalTtsRuntime({
    audio: createFakeAudio().port,
    host: createFakeHost().port,
    beforeStartAudio: () => guard.push(runtime.asCascadedTtsPort().isPlaybackActive()),
    pollIntervalMs: 5,
  });
  for (let i = 0; i < 2; i++) {
    assert.equal((await runtime.preview()).completed, true);
    assert.equal(runtime.asCascadedTtsPort().isPlaybackActive(), false);
  }
  assert.deepEqual(guard, [true, true]);
});

test("native cancellation during model replacement releases preview playback", async () => {
  const audio = createFakeAudio();
  const host = createFakeHost({
    async synthHandler() {
      return {
        ok: false, cancelled: true, pcm24k: new Uint8Array(),
        sampleRate: 24000, nativeSampleRate: 22050, durationMs: 0, synthMs: 0, rtf: 0,
      };
    },
  });
  const runtime = new LocalTtsRuntime({ audio: audio.port, host: host.port });
  assert.equal((await runtime.preview()).cancelled, true);
  assert.deepEqual(audio.events.slice(-2), ["clearPlayback", "stop"]);
  assert.equal(runtime.snapshot().phase, "idle");
});

test("manual and explicitly selected student voices pin the synthesis language", async () => {
  const host = createFakeHost({ installedPacks: ["looi-vits-zh"] });
  const runtime = new LocalTtsRuntime({ audio: createFakeAudio().port, host: host.port, pollIntervalMs: 5 });
  runtime.configure({ autoLanguage: false, language: "de", voiceId: "looi-de-student" });
  const text = "Hello, how are you today?";
  await runtime.speak(text);
  await runtime.synthesizePcm24k(text);
  runtime.configure({ autoLanguage: true });
  await runtime.synthesizePcm24k(text, { voiceId: "looi-fr-student" });
  assert.deepEqual(host.synthCalls.map((call) => call.lang), ["de", "de", "fr"]);
});

test("mixed replies switch packs per sentence without restarting playback", async () => {
  const host = createFakeHost();
  const audio = createFakeAudio();
  const runtime = new LocalTtsRuntime({ host: host.port, audio: audio.port, pollIntervalMs: 5 });
  const result = await runtime.speak("Bonjour, je suis LOOI. 你好，今天过得怎么样？");
  assert.equal(result.completed, true);
  assert.deepEqual(host.synthCalls.map((call) => [call.packId, call.lang]), [
    ["supertonic-3-int8", "fr"], ["zh-vits-theresa", undefined],
  ]);
  assert.deepEqual(audio.events, ["start:false", "stop"]);
});

test("replacing an installed model with identical manifest metadata changes the wake key", () => {
  const host = createFakeHost({ installedPacks: ["looi-vits-zh"] });
  const list = host.port.listPacks;
  let revision = "1";
  const runtime = new LocalTtsRuntime({
    host: { ...host.port, listPacks: () => list().map((pack) => ({ ...pack, installedRevision: revision })) },
    audio: createFakeAudio().port,
  });
  const port = runtime.asCascadedTtsPort();
  const original = port.voiceSignature();
  revision = "2";
  runtime.refresh();
  assert.notEqual(port.voiceSignature(), original);
});

test("rejects plaintext student sources before saving preferences or starting downloads", async () => {
  const host = createFakeHost();
  const runtime = new LocalTtsRuntime({ host: host.port, audio: createFakeAudio().port });
  const result = await runtime.installPack("looi-vits-zh", { url: "http://example.org/pack" });
  assert.equal(result.failure?.code, "ERR_LOCAL_TTS_INVALID_URL");
  assert.equal(host.installCalls.length, 0);
  assert.equal(runtime.snapshot().preferences.studentPackUrl, undefined);
});

test("a kanji-only sentence inherits Japanese within the reply, including for multilingual student speech", async () => {
  const host = createFakeHost({
    installedPacks: ["zh-vits-theresa", "supertonic-3-int8", "looi-vits-zh"],
    studentManifestLanguages: ["ja", "zh"],
  });
  const runtime = new LocalTtsRuntime({ host: host.port, audio: createFakeAudio().port, pollIntervalMs: 5 });
  const reply = "次は東京です。東京駅。それでは始めます。会議開始。";
  await runtime.speak(reply);
  assert.deepEqual(host.synthCalls.map((call) => call.lang), ["ja", "ja", "ja", "ja"]);
  await runtime.speak("早上好。");
  assert.equal(host.synthCalls.at(-1)?.packId, "zh-vits-theresa");
  runtime.configure({ voiceId: "looi-zh-student" });
  await runtime.speak(reply);
  assert.deepEqual(host.synthCalls.slice(-4).map((call) => call.lang), ["ja", "ja", "ja", "ja"]);
});

test("a Chinese translation after Japanese routes back to Chinese", async () => {
  const host = createFakeHost({
    installedPacks: ["zh-vits-theresa", "supertonic-3-int8", "looi-vits-zh"],
    studentManifestLanguages: ["ja", "zh"],
  });
  const runtime = new LocalTtsRuntime({ host: host.port, audio: createFakeAudio().port, pollIntervalMs: 5 });
  await runtime.speak("おはようございます。早上好。");
  assert.deepEqual(host.synthCalls.map((call) => call.packId), ["supertonic-3-int8", "zh-vits-theresa"]);
  runtime.configure({ voiceId: "looi-zh-student" });
  for (const reply of ["次は東京です。下一站是东京。", "原価と利益を混同しないでください。别把成本当成利润。"]) {
    await runtime.speak(reply);
    assert.deepEqual(host.synthCalls.slice(-2).map((call) => call.lang), ["ja", "zh"]);
  }
});
