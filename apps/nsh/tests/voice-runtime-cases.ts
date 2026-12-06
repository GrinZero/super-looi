import {
  VoiceRuntime,
  type VoiceAudioPort,
  type VoiceSocket,
} from "../runtime/voice.js";
function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 25));
export async function verifyVoiceRuntime() {
  let state = "idle",
    permission = "granted",
    starts = 0,
    stops = 0,
    playback = 0,
    requests = 0,
    taskCalls = 0;
  let captureMode = "idle";
  let maxPlaybackFrame = 0,
    fullQueueChecks = 0;
  const audio: VoiceAudioPort = {
    beginWake: () => 0, startWake: async () => { audio.setCaptureMode("kws"); return true; },
    requestPermission: () => {
      requests++;
      return permission;
    },
    start: () => {
      starts++;
      state = "running";
      captureMode = "conversation";
    },
    setCaptureMode: (mode) => {
      if (state !== "running") audio.start(true);
      captureMode = mode;
    },
    playReadyCue: () => {},
    stop: () => {
      stops++;
      state = "idle";
      captureMode = "idle";
    },
    enqueue: (pcm) => {
      maxPlaybackFrame = Math.max(maxPlaybackFrame, pcm.length);
      playback += pcm.length;
    },
    clearPlayback: () => {
      playback = 0;
    },
    setMuted: () => {},
    drainCapture: () => [],
    status: () => ({
      state,
      permission,
      error: "",
      queuedPlaybackMs: fullQueueChecks-- > 0 ? 5000 : playback > 0 ? 10 : 0,
      captureMode,
      wakeWord: "",
      kwsReady: true,
    }),
  };
  const slots = new Map<string, string>();
  const vault = {
    get: (key: string) => slots.get(key) ?? "",
    set: (key: string, value: string) => {
      slots.set(key, value);
    },
    remove: (key: string) => {
      slots.delete(key);
    },
  };
  const writes: Record<string, any>[] = [];
  let reader: ((value: string | null) => void) | undefined;
  const incoming: string[] = [];
  let socketClosed = false;
  const socket: VoiceSocket = {
    read: () =>
      incoming.length
        ? Promise.resolve(incoming.shift()!)
        : socketClosed
          ? Promise.resolve(null)
          : new Promise((resolve) => {
              reader = resolve;
            }),
    write: async (value) => {
      writes.push(JSON.parse(value));
    },
    close: async () => {
      socketClosed = true;
      reader?.(null);
      reader = undefined;
    },
  };
  const event = (value: unknown) => {
    const raw = JSON.stringify(value);
    if (reader) {
      const resolve = reader;
      reader = undefined;
      resolve(raw);
    } else incoming.push(raw);
  };
  let finishTask!: (value: string) => void;
  let defaultLanguage: "zh-CN" | "en-US" = "zh-CN";
  const voice = new VoiceRuntime({
    defaultLanguage: () => defaultLanguage,
    vault,
    audio,
    connect: async (url, options) => {
      check(
        url.startsWith("wss://openspeech.bytedance.com/"),
        "wrong voice endpoint",
      );
      check(
        options.headers["X-Api-Key"] === "TEST_ONLY_VOICE",
        "missing native handshake key",
      );
      return socket;
    },
    onState: () => {},
    requestTask: async () => {
      taskCalls++;
      return new Promise((resolve) => {
        finishTask = resolve;
      });
    },
    cancelTask: () => {},
  });
  check(voice.snapshot().wakeEnabled === true, "wake-up did not default to enabled");
  let rejected = false;
  try {
    await voice.start();
  } catch {
    rejected = true;
  }
  check(rejected && starts === 0, "missing key opened microphone");
  voice.setWakeEnabled(false);
  voice.configure("TEST_ONLY_VOICE");
  voice.configureVoiceId("S_LooiWarm");
  check(
    slots.has("voice") &&
      !JSON.stringify(voice.configuration()).includes("TEST_ONLY") &&
      voice.configuration().voiceId === "S_LooiWarm" &&
      JSON.parse(slots.get("voice") || "{}").voiceId === "S_LooiWarm",
    "voice credentials escaped public config",
  );
  permission = "denied";
  await voice.start();
  check(
    requests === 1 && starts === 0 && voice.snapshot().phase === "permission",
    "permission denial started audio",
  );
  permission = "granted";
  defaultLanguage = "en-US";
  await voice.start();
  check(
    starts === 0 && writes[0]?.type === "session.create",
    "capture started before provider ready",
  );
  check(writes[0]?.session?.audio?.output?.voice === "S_LooiWarm", "custom voice ID missing from Doubao handshake");
  check(writes[0]?.session?.instructions.includes("A new conversation defaults to English"), "new voice session ignored the latest UI language");
  const tools = writes[0]?.session?.tools;
  check(
    Array.isArray(tools) &&
      tools.length === 1 &&
      tools[0]?.name === "delegate_task" &&
      tools[0]?.parameters?.properties?.prompt?.type === "string" &&
      tools[0]?.parameters?.required?.includes("prompt") &&
      tools[0]?.parameters?.additionalProperties === false,
    "voice tool schemas were not sent with the session",
  );
  event({ type: "session.created" });
  await settle();
  check(
    Number(starts) === 1 && voice.snapshot().phase === "listening",
    "session did not start native capture",
  );
  event({ type: "response.output_text.done", text: "太阳从东方升起。" });
  await settle();
  const languageUpdates = () => writes.filter(item => item.type === "session.update");
  check(languageUpdates().length === 1 && languageUpdates()[0].session.instructions.includes("current conversation language is Simplified Chinese"), "completed Chinese reply did not update conversation language");
  check(Object.keys(languageUpdates()[0].session).join() === "instructions", "language update changed voice or tools");
  event({ type: "response.output_text.done", text: "太阳从东方升起。" });
  await settle();
  check(languageUpdates().length === 1, "same-language reply repeated session update");
  const longReply = `回复开头${"太阳从东方升起。".repeat(600)}回复结尾`;
  event({ type: "response.output_text.delta", delta: longReply.slice(0, 2000) });
  event({ type: "response.output_text.delta", delta: longReply.slice(2000) });
  await settle();
  check(voice.snapshot().transcript === longReply, "streaming voice reply lost its opening text");
  event({ type: "response.output_text.done", text: longReply });
  await settle();
  check(voice.snapshot().transcript === longReply, "finished voice reply lost its opening text");
  event({ type: "response.output_text.done", text: 'The Chinese word “你好” means hello.' });
  await settle();
  check(languageUpdates().length === 2 && languageUpdates()[1].session.instructions.includes("current conversation language is English"), "English reply with quoted Chinese did not restore English");
  event({ type: "input_audio_buffer.speech_started" });
  event({ type: "conversation.item.input_audio_transcription.delta", delta: "今天有什么" });
  event({ type: "conversation.item.input_audio_transcription.completed", text: "今天有什么安排？" });
  await settle();
  check(
    voice.snapshot().userTranscript === "今天有什么安排？",
    "user ASR transcript was not exposed in voice state",
  );
  event({ type: "conversation.item.input_audio_transcription.started", item_id: "speech-2" });
  for (const text of ["说", "说", "说一句话", "说一句话给", "说一句话给我", "说一句话给我听听", "说一句话给我听听"]) {
    event({ type: "conversation.item.input_audio_transcription.delta", item_id: "speech-2", delta: text });
    await settle();
    check(voice.snapshot().userTranscript === text, "Doubao full ASR hypothesis was appended instead of replaced");
  }
  event({ type: "conversation.item.input_audio_transcription.completed", item_id: "speech-2", text: "说一句话给我听听。" });
  await settle();
  check(voice.snapshot().userTranscript === "说一句话给我听听。", "Doubao final text did not replace the partial hypothesis");
  event({ type: "conversation.item.input_audio_transcription.started", item_id: "speech-3" });
  for (const text of ["在", "再", "再说", "再说再说"]) {
    event({ type: "conversation.item.input_audio_transcription.delta", item_id: "speech-3", delta: text });
    await settle();
    check(voice.snapshot().userTranscript === text, "ASR revision or intentional repetition was lost across turns");
  }
  event({ type: "conversation.item.input_audio_transcription.completed", item_id: "speech-3", text: "再说再说。" });
  await settle();
  check(voice.snapshot().userTranscript === "再说再说。", "next ASR turn retained the previous utterance");
  check(
    !writes.some((item) => item.type === "response.cancel"),
    "normal user speech cancelled an idle response",
  );
  event({ type: "response.output_audio.delta", delta: "AAAAAA==" });
  await settle();
  check(playback === 4, "audio was not delivered");
  voice.interrupt();
  await settle();
  check(
    Number(playback) === 0 &&
      writes.some((item) => item.type === "response.cancel"),
    "barge-in did not clear and cancel",
  );
  event({ type: "response.output_audio.delta", delta: "AAAAAA==" });
  await settle();
  check(playback === 0, "obsolete speech played after interruption");
  event({ type: "response.output_audio.started" });
  event({ type: "response.output_audio.delta", delta: "AAAAAA==" });
  event({ type: "response.output_text.done", text: "obsolete" });
  await settle();
  check(
    playback === 0 && !voice.snapshot().transcript.includes("obsolete"),
    "obsolete started frame bypassed cancellation",
  );
  event({ type: "response.canceled" });
  await settle();
  fullQueueChecks = 4;
  event({ type: "response.output_audio.delta", delta: "AAAA".repeat(3200) });
  await new Promise((resolve) => setTimeout(resolve, 100));
  check(
    Number(playback) === 9600 && maxPlaybackFrame <= 4800,
    "native playback backpressure was ignored or PCM was not chunked",
  );
  const beforeInterrupts = writes.filter(
    (item) => item.type === "response.cancel",
  ).length;
  fullQueueChecks = 100;
  event({ type: "response.output_audio.started" });
  event({ type: "response.output_audio.delta", delta: "AAAA".repeat(3200) });
  event({ type: "input_audio_buffer.speech_started" });
  await settle();
  check(
    writes.filter((item) => item.type === "response.cancel").length ===
      beforeInterrupts + 1 && Number(playback) === 0,
    "saturated playback blocked incoming ASR interruption",
  );
  fullQueueChecks = 0;
  event({ type: "response.canceled" });
  await settle();
  voice.mute(true);
  await settle();
  check(
    voice.snapshot().muted &&
      writes.some((item) => item.type === "input_audio_mute.commit"),
    "mute not propagated",
  );
  const tool = {
    type: "response.function_call_arguments.done",
    call_id: "voice_task_1",
    name: "delegate_task",
    arguments: JSON.stringify({ prompt: "打开演示灯" }),
  };
  event(tool);
  event(tool);
  await settle();
  check(taskCalls === 1, "duplicate voice call executed twice");
  voice.stop();
  finishTask("late result");
  await settle();
  check(
    !writes.some((item) => item.type === "conversation.item.create"),
    "closed voice replayed a late task result",
  );
  check(
    socketClosed && state === "idle" && stops > 0,
    "stop retained native session",
  );
  voice.configureVoiceId("");
  check(voice.configuration().voiceId === "" && !JSON.parse(slots.get("voice") || "{}").voiceId, "default voice was not restored");
  voice.close();

  // Saving a new ID while a socket connects must not change the session already starting.
  let resolveVoiceConnect!: (socket: VoiceSocket) => void;
  const delayedWrites: Record<string, any>[] = [];
  const switching = new VoiceRuntime({
    vault,
    audio,
    connect: () => new Promise((resolve) => { resolveVoiceConnect = resolve; }),
    onState: () => {},
    requestTask: async () => "",
    cancelTask: () => {},
  });
  switching.configureVoiceId("S_First");
  const connecting = switching.start();
  await settle();
  switching.configureVoiceId("S_Second");
  resolveVoiceConnect({
    read: async () => JSON.stringify({ type: "session.error", error: { message: "speaker permission denied" } }),
    write: async (value) => { delayedWrites.push(JSON.parse(value)); },
    close: async () => {},
  });
  await connecting;
  check(delayedWrites[0]?.session?.audio?.output?.voice === "S_First", "connecting session changed voice ID");
  await settle();
  check(switching.snapshot().error.includes('"stage":"provider.error"') && switching.snapshot().error.includes("speaker permission denied"), "invalid voice ID lost the provider's actual rejection reason");
  switching.close();

  // Close while connect is still unresolved: a late socket must be disposed.
  let finishConnect!: (socket: VoiceSocket) => void,
    lateClosed = false;
  const late = new VoiceRuntime({
    vault,
    audio,
    connect: () =>
      new Promise((resolve) => {
        finishConnect = resolve;
      }),
    onState: () => {},
    requestTask: async () => "",
    cancelTask: () => {},
  });
  const opening = late.start();
  await settle();
  late.stop();
  finishConnect({
    read: async () => null,
    write: async () => {},
    close: async () => {
      lateClosed = true;
    },
  });
  await opening;
  await settle();
  check(
    lateClosed && late.snapshot().phase === "idle",
    "late handshake revived closed session",
  );
  late.close();

  const corrupt = new VoiceRuntime({
    vault: { ...vault, get: () => "broken" },
    audio,
    connect: async () => socket,
    onState: () => {},
    requestTask: async () => "",
    cancelTask: () => {},
  });
  check(
    !corrupt.configuration().hasKey && corrupt.snapshot().phase === "error",
    "corrupt voice config did not remain repairable",
  );
  corrupt.setWakeEnabled(false);
  corrupt.configure("TEST_ONLY_VOICE");
  corrupt.close();

  for (const operation of ["mute", "interrupt"] as const) {
    let rejectOld!: (error: Error) => void;
    let connections = 0;
    const reconnect = new VoiceRuntime({
      vault,
      audio,
      onState: () => {},
      requestTask: async () => "",
      cancelTask: () => {},
      connect: async () => {
        const first = connections++ === 0;
        let ready = false,
          readDone: ((value: null) => void) | undefined;
        return {
          read: async () => {
            if (!ready) {
              ready = true;
              return JSON.stringify({ type: "session.created" });
            }
            return new Promise<null>((resolve) => {
              readDone = resolve;
            });
          },
          write: async (raw: string) => {
            const type = JSON.parse(raw).type;
            if (
              first &&
              (type === "input_audio_mute.commit" || type === "response.cancel")
            )
              await new Promise<void>((_, reject) => {
                rejectOld = reject;
              });
          },
          close: async () => {
            readDone?.(null);
          },
        };
      },
    });
    await reconnect.start();
    await settle();
    if (operation === "mute") reconnect.mute(true);
    else {
      audio.enqueue(new Uint8Array(4), 24000);
      reconnect.interrupt();
    }
    await settle();
    reconnect.stop();
    await reconnect.start();
    await settle();
    rejectOld(new Error("late old write failure"));
    await settle();
    check(
      reconnect.snapshot().phase === "listening",
      "old control-write rejection stopped a new voice session",
    );
    reconnect.close();
  }

  // Preview mode: no microphone permission request, empty tools, commits sample text,
  // never appends input audio, and ends cleanly when playback drains without prompting permission.
  const previewWrites: Record<string, any>[] = [];
  let previewReader: ((value: string | null) => void) | undefined;
  const previewIncoming: string[] = [];
  let previewClosed = false;
  const previewEvent = (value: unknown) => {
    const raw = JSON.stringify(value);
    if (previewReader) {
      const resolve = previewReader;
      previewReader = undefined;
      resolve(raw);
    } else previewIncoming.push(raw);
  };
  permission = "undetermined";
  const requestsBeforePreview = requests;
  const previewStates: Array<{ phase: string; purpose?: string }> = [];
  const previewRuntime = new VoiceRuntime({
    vault,
    audio,
    onState: (snapshot) => { previewStates.push(snapshot); },
    connect: async () => ({
      read: () =>
        previewIncoming.length
          ? Promise.resolve(previewIncoming.shift()!)
          : previewClosed
            ? Promise.resolve(null)
            : new Promise((resolve) => {
                previewReader = resolve;
              }),
      write: async (raw) => {
        previewWrites.push(JSON.parse(raw));
      },
      close: async () => {
        previewClosed = true;
        previewReader?.(null);
        previewReader = undefined;
      },
    }),
  });
  previewRuntime.setWakeEnabled(true, { autoStandby: false });
  previewStates.length = 0;
  await previewRuntime.preview({
    voiceId: "S_PreviewDraft",
    sampleText: "你好，我是 LOOI。",
  });
  check(
    previewStates.every((snapshot) => snapshot.phase !== "idle"),
    "starting preview briefly exposed idle and could restart wake",
  );
  check(
    requests === requestsBeforePreview,
    "preview requested microphone permission",
  );
  check(
    previewWrites[0]?.type === "session.create" &&
      previewWrites[0]?.session?.audio?.output?.voice === "S_PreviewDraft" &&
      Array.isArray(previewWrites[0]?.session?.tools) &&
      previewWrites[0]?.session?.tools.length === 0,
    "preview handshake did not use draft voiceId or empty tools",
  );
  previewEvent({ type: "session.created" });
  await settle();
  check(
    previewRuntime.snapshot().purpose === "preview" &&
      previewRuntime.snapshot().phase === "speaking" &&
      previewWrites.some(
        (item) =>
          item.type === "speech_text_buffer.commit" &&
          item.text === "你好，我是 LOOI。",
      ) &&
      !previewWrites.some((item) => item.type === "input_audio_buffer.append"),
    "preview session did not commit sample text or sent microphone capture",
  );
  previewEvent({ type: "response.output_audio.delta", delta: "AAAAAA==" });
  previewEvent({ type: "response.output_audio.done" });
  await settle();
  audio.clearPlayback();
  await new Promise((resolve) => setTimeout(resolve, 40));
  check(
    previewRuntime.snapshot().phase === "idle" &&
      previewRuntime.snapshot().purpose === undefined &&
      previewRuntime.snapshot().transcript === "" &&
      requests === requestsBeforePreview,
    "preview completion did not return to idle, left preview transcript behind, or prompted for microphone permission",
  );
  check(
    previewRuntime.configuration().keyHint === "••••••••OICE",
    "voice configuration did not expose masked tail keyHint",
  );
  previewRuntime.clearCredentials();
  check(
    !previewRuntime.configuration().hasKey &&
      !previewRuntime.configuration().keyHint,
    "clearCredentials did not remove voice key",
  );
  previewRuntime.close();
}
