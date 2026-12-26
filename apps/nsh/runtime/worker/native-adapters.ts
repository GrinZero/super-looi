/**
 * Adapts Runtime VM #2's direct Rust `__looi_native_sync` / `__looi_native_async`
 * bindings into the exact TypeScript port interfaces consumed by MobileRuntime & VoiceRuntime.
 */

import type { Vault } from "../vault.js";
import type { FastPathAudioEvent, VoiceAudioPort } from "../voice/types.js";
import type { DevelopmentPackages } from "../plugins/distribution.js";

declare const __looi_native_sync: (service: string, method: string, argsJson?: string) => string;
declare const __looi_native_async: (service: string, method: string, argsJson?: string) => Promise<string>;
declare const __looi_ui_request: (method: string, payloadJson: string) => Promise<string>;
declare const __looi_has_dev_plugins: boolean;
declare const __looi_bundled_dev_catalog: string | null | undefined;
declare const __looi_fetch_dev_catalog: () => Promise<string>;
declare const __looi_stage_dev_plugin: (digest: string, tool: boolean) => Promise<string>;

const EMPTY_U8 = new Uint8Array(0);

function decodeB64(b64: string): Uint8Array {
  if (!b64) return EMPTY_U8;
  const buf = Buffer.from(b64, "base64");
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function encodeB64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function normalizeCascadedEvent(ev: Record<string, any>): any {
  return {
    kind: ev.kind ?? "",
    pcm: typeof ev.pcm === "string" && ev.pcm.length > 0 ? decodeB64(ev.pcm) : EMPTY_U8,
    durationMs: typeof ev.durationMs === "number" ? ev.durationMs : 0,
    rms: typeof ev.rms === "number" ? ev.rms : 0,
    text: typeof ev.text === "string" ? ev.text : "",
    isEndpoint: ev.isEndpoint === true,
    stage: typeof ev.stage === "string" ? ev.stage : "",
    reason: typeof ev.reason === "string" ? ev.reason : "",
    utteranceId: typeof ev.utteranceId === "string" ? ev.utteranceId : "",
    charOffset: typeof ev.charOffset === "number" ? ev.charOffset : 0,
    charLength: typeof ev.charLength === "number" ? ev.charLength : 0,
    cancelled: ev.cancelled === true,
  };
}

function normalizeFastpathEvent(ev: Record<string, any>): FastPathAudioEvent {
  return {
    kind: typeof ev.kind === "string" ? ev.kind : "",
    utteranceId: typeof ev.utteranceId === "string" ? ev.utteranceId : "",
    actionKind: typeof ev.actionKind === "string" ? ev.actionKind : "",
    entityId: typeof ev.entityId === "string" ? ev.entityId : "",
    controlId: typeof ev.controlId === "string" ? ev.controlId : "",
    valueJson: typeof ev.valueJson === "string" ? ev.valueJson : "",
    topKJson: typeof ev.topKJson === "string" ? ev.topKJson : "",
    confidence: typeof ev.confidence === "number" ? ev.confidence : 0,
    earlyExit: ev.earlyExit === true,
    rewindFromSample16k: typeof ev.rewindFromSample16k === "number" ? ev.rewindFromSample16k : 0,
    generation: typeof ev.generation === "number" ? ev.generation : 0,
    reason: typeof ev.reason === "string" ? ev.reason : "",
  };
}

function makeStructuredNativeError(service: string, method: string, rawError: string): Error {
  const err = new Error(rawError);
  const bracketed = /^\[([^\s\]]+)(?:\s+([^\]]+))?\]\s*(.*)$/.exec(rawError);
  const coded = /^([A-Z][A-Z0-9_]{2,}):\s*(.*)$/.exec(rawError);
  (err as any).stage = bracketed?.[1] ?? `native.${service}.${method}`;
  if (bracketed?.[2]) {
    (err as any).code = bracketed[2];
  } else if (coded?.[1]) {
    (err as any).code = coded[1];
  }
  (err as any).reason = bracketed?.[3] ?? coded?.[2] ?? rawError;
  return err;
}

function unwrap<T>(raw: string, service = "native", method = "call"): T {
  const parsed = JSON.parse(raw) as { value?: T; error?: string };
  if (parsed.error !== undefined) {
    throw makeStructuredNativeError(service, method, parsed.error);
  }
  return parsed.value as T;
}

function callSync<T>(service: string, method: string, args?: Record<string, unknown>): T {
  return unwrap<T>(
    __looi_native_sync(service, method, args ? JSON.stringify(args) : undefined),
    service,
    method,
  );
}

async function callAsync<T>(service: string, method: string, args?: Record<string, unknown>): Promise<T> {
  return unwrap<T>(
    await __looi_native_async(service, method, args ? JSON.stringify(args) : undefined),
    service,
    method,
  );
}

export async function requestUiModal<T = unknown>(
  method: string,
  payload: Record<string, unknown> = {},
): Promise<T> {
  return unwrap<T>(await __looi_ui_request(method, JSON.stringify(payload)));
}

export function createWorkerDevelopmentPackages(): DevelopmentPackages | undefined {
  if (!__looi_has_dev_plugins) return undefined;
  return {
    bundledCatalog: __looi_bundled_dev_catalog
      ? JSON.parse(__looi_bundled_dev_catalog)
      : undefined,
    catalog: async () => JSON.parse(unwrap<string>(await __looi_fetch_dev_catalog())),
    stage: async (digest: string, tool: boolean) => {
      unwrap(await __looi_stage_dev_plugin(digest, tool));
    },
  };
}

export function createWorkerVault(): Vault {
  // JS-owned slots (all except "camera", which native XiaomiCameraHost also writes) are cached
  // write-through in VM #2 to avoid crossing QuickJS->Rust JSON on every LLM/TTS turn.
  const cache = new Map<string, string>();
  return {
    get: (key: string) => {
      if (key !== "camera") {
        const hit = cache.get(key);
        if (hit !== undefined) return hit;
      }
      const value = callSync<string>("vault", "get", { key });
      if (key !== "camera") cache.set(key, value);
      return value;
    },
    set: (key: string, value: string) => {
      callSync<void>("vault", "set", { key, value });
      if (key !== "camera") cache.set(key, value);
    },
    remove: (key: string) => {
      callSync<void>("vault", "remove", { key });
      if (key !== "camera") cache.set(key, "");
    },
  };
}

export function createWorkerVoiceAudio(): VoiceAudioPort {
  return {
    requestPermission: () => callSync<string>("audio", "requestPermission"),
    start: (capture: boolean) => callSync<void>("audio", "start", { capture }),
    beginWake: () => callSync<number>("audio", "beginWake"),
    startWake: (generation: number, resumeFocus?: boolean) =>
      callAsync<boolean>("audio", "startWake", { generation, resumeFocus }),
    stop: () => callSync<void>("audio", "stop"),
    enqueue: (pcm: Uint8Array, sampleRate: number) =>
      callSync<void>("audio", "enqueue", { pcmBase64: encodeB64(pcm), sampleRate }),
    enqueueCue: (pcm: Uint8Array, sampleRate: number) =>
      callSync<void>("audio", "enqueueCue", { pcmBase64: encodeB64(pcm), sampleRate }),
    clearPlayback: () => callSync<void>("audio", "clearPlayback"),
    setMuted: (muted: boolean) => callSync<void>("audio", "setMuted", { muted }),
    setAecMode: (mode: string) => callSync<void>("audio", "setAecMode", { mode }),
    setCaptureMode: (mode: string) => callSync<void>("audio", "setCaptureMode", { mode }),
    playReadyCue: () => callSync<void>("audio", "playReadyCue"),
    playWakeSoftCue: () => callSync<void>("audio", "playWakeSoftCue"),
    playWakeAckPcm: (pcm: Uint8Array, sampleRate: number) =>
      callSync<void>("audio", "playWakeAckPcm", { pcmBase64: encodeB64(pcm), sampleRate }),
    playDockCue: (docked: boolean) => callSync<void>("audio", "playDockCue", { docked }),
    setCascadedConfig: (configJson: string) =>
      callSync<void>("audio", "setCascadedConfig", { configJson }),
    setWakeDoaEnabled: (enabled: boolean) =>
      callSync<void>("audio", "setWakeDoaEnabled", { enabled }),
    takeWakeDoa: (wakeSeq: number) => callSync<any>("audio", "takeWakeDoa", { wakeSeq }),
    setPlaybackGain: (gainLinear: number, rampMs?: number) =>
      callSync<void>("audio", "setPlaybackGain", { gainLinear, rampMs }),
    drainCascadedEvents: () => {
      const items = callSync<Array<Record<string, any>>>("audio", "drainCascadedEvents");
      return items.map(normalizeCascadedEvent);
    },
    pollCascadedTick: () => {
      const snap = callSync<Record<string, any>>("audio", "pollCascadedTick");
      const rawEvents = Array.isArray(snap.events) ? snap.events : [];
      return {
        state: typeof snap.state === "string" ? snap.state : "idle",
        error: typeof snap.error === "string" ? snap.error : "",
        errorCode: typeof snap.errorCode === "string" ? snap.errorCode : "",
        queuedPlaybackMs: typeof snap.queuedPlaybackMs === "number" ? snap.queuedPlaybackMs : 0,
        events: rawEvents.length > 0 ? rawEvents.map(normalizeCascadedEvent) : [],
      };
    },
    prewarmLocalAsr: () => callSync<void>("audio", "prewarmLocalAsr"),
    releaseCascadedModelMemory: () => callAsync<void>("audio", "releaseCascadedModelMemory"),
    transcribeLocal: (wavOrPcm: Uint8Array, sampleRate: number) =>
      callAsync<string>("audio", "transcribeLocal", {
        pcmBase64: encodeB64(wavOrPcm),
        sampleRate,
      }),
    awaitLocalAsr: (utteranceId: string) =>
      callAsync<string>("audio", "awaitLocalAsr", { utteranceId }),
    cancelLocalAsr: (utteranceId: string) =>
      callSync<void>("audio", "cancelLocalAsr", { utteranceId }),
    takeLocalAsrMetrics: () => callSync<string>("audio", "takeLocalAsrMetrics"),
    speakSystemTts: (utteranceId: string, text: string, lang: string) =>
      callSync<void>("audio", "speakSystemTts", { utteranceId, text, lang }),
    stopSystemTts: () => callSync<void>("audio", "stopSystemTts"),
    startModelDownload: (requestJson: string) =>
      callSync<void>("audio", "startModelDownload", { requestJson }),
    pollModelDownload: (modelId: string) =>
      callSync<string>("audio", "pollModelDownload", { modelId }),
    cancelModelDownload: (modelId: string) =>
      callSync<void>("audio", "cancelModelDownload", { modelId }),
    inspectModelDir: (requestJson: string) =>
      callSync<string>("audio", "inspectModelDir", { requestJson }),
    deleteModelDir: (virtualDir: string) =>
      callSync<void>("audio", "deleteModelDir", { virtualDir }),
    setFastpathModel: (bytesOrBase64: Uint8Array | string) => {
      const bytesBase64 =
        typeof bytesOrBase64 === "string" ? bytesOrBase64 : encodeB64(bytesOrBase64);
      callSync<void>("audio", "setFastpathModel", { bytesBase64 });
    },
    pushFastpathIndex: (indexJson: string) =>
      callSync<void>("audio", "pushFastpathIndex", { indexJson }),
    setFastpathHold: (enabled: boolean) =>
      callSync<void>("audio", "setFastpathHold", { enabled }),
    drainFastpathEvents: () => {
      const items = callSync<Array<Record<string, any>>>("audio", "drainFastpathEvents");
      return items.map(normalizeFastpathEvent);
    },
    takeWakeRewindPackets: (fromSample16k: number) => {
      const packets = callSync<Array<Record<string, any>>>("audio", "takeWakeRewindPackets", {
        fromSample16k,
      });
      return packets.map((p) => ({
        pcm: typeof p.pcm === "string" ? decodeB64(p.pcm) : EMPTY_U8,
        timestampMs: typeof p.timestampMs === "number" ? p.timestampMs : 0,
        sampleRate: typeof p.sampleRate === "number" ? p.sampleRate : 16_000,
      }));
    },
    drainCapture: () => {
      const packets = callSync<Array<Record<string, any>>>("audio", "drainCapture");
      return packets.map((p) => ({
        ...p,
        pcm: typeof p.pcm === "string" ? decodeB64(p.pcm) : new Uint8Array(0),
      })) as any;
    },
    status: () => callSync<any>("audio", "status"),
  };
}

export function createWorkerLocalTtsHost() {
  return {
    supported: () => callSync<boolean>("local_tts", "supported"),
    storageDir: () => callSync<string>("local_tts", "storageDir"),
    listPacks: () => callSync<any[]>("local_tts", "listPacks"),
    downloadStatus: () => callSync<any>("local_tts", "downloadStatus"),
    cancelDownload: () => callSync<void>("local_tts", "cancelDownload"),
    installPack: (
      packId: string,
      url: string,
      expectedSha256?: string,
      bearerToken?: string | null,
    ) =>
      callAsync<any>("local_tts", "installPack", {
        packId,
        url,
        expectedSha256,
        ...(bearerToken ? { bearerToken } : {}),
      }),
    removePack: (packId: string) => callAsync<any>("local_tts", "removePack", { packId }),
    modelStatus: () => callSync<any>("local_tts", "modelStatus"),
    loadModel: (packId: string) => callAsync<any>("local_tts", "loadModel", { packId }),
    unloadModel: () => callAsync<any>("local_tts", "unloadModel"),
    cancel: () => callSync<number>("local_tts", "cancel"),
    synthesize: async (
      text: string,
      sid: number,
      speed: number,
      lang?: string,
      numSteps?: number,
      silenceScale?: number,
    ) => {
      const raw = await callAsync<any>("local_tts", "synthesize", {
        text,
        sid,
        speed,
        lang,
        numSteps,
        silenceScale,
      });
      return {
        ...raw,
        pcm24k: decodeB64(raw.pcm24kBase64 ?? ""),
      };
    },
  };
}

export function createWorkerBleHost() {
  return {
    permission: () => callSync<string>("ble", "permission"),
    requestPermission: () => callSync<string>("ble", "requestPermission"),
    startScan: () => callSync<void>("ble", "startScan"),
    stopScan: () => callSync<void>("ble", "stopScan"),
    scannedDevices: () => callSync<any[]>("ble", "scannedDevices"),
    connect: (deviceId: string) => callSync<void>("ble", "connect", { deviceId }),
    disconnect: () => callSync<void>("ble", "disconnect"),
    subscribe: (characteristic: string) => callSync<void>("ble", "subscribe", { characteristic }),
    write: (characteristic: string, hexPayload: string, withResponse: boolean) =>
      callSync<void>("ble", "write", { characteristic, hexPayload, withResponse }),
    read: (characteristic: string) => callSync<void>("ble", "read", { characteristic }),
    drainEvents: () => callSync<any[]>("ble", "drainEvents"),
    status: () => callSync<any>("ble", "status"),
  };
}

export const phoneDriver: import("../phone/driver.js").PhoneDriver = command =>
  callSync("phone", "dispatch", { ...command });

export function createWorkerScheduleHost() {
  return {
    permissionStatus: () => callSync<string>("schedule", "permissionStatus"),
    requestPermission: () => callAsync<string>("schedule", "requestPermission"),
    exactAlarmStatus: () => callSync<any>("schedule", "exactAlarmStatus"),
    openExactAlarmSettings: () => callSync<boolean>("schedule", "openExactAlarmSettings"),
    syncUpcomingAlarms: (alarmsJson: string) =>
      callSync<any>("schedule", "syncUpcomingAlarms", { alarmsJson }),
    cancelAlarm: (ruleId: string) => callSync<boolean>("schedule", "cancelAlarm", { ruleId }),
    syncQuietHours: (quietSnapshotJson: string) =>
      callSync<void>("schedule", "syncQuietHours", { quietSnapshotJson }),
    postNotification: (payloadJson: string) =>
      callSync<string>("schedule", "postNotification", { payloadJson }),
    setAndroidKeepAlive: (
      active: boolean,
      hasRunningCheck: boolean,
      nextTriggerAtMs?: number | null,
    ) =>
      callSync<any>("schedule", "setAndroidKeepAlive", {
        active,
        hasRunningCheck,
        ...(nextTriggerAtMs != null ? { nextTriggerAtMs } : {}),
      }),
    beginIosBackgroundGrace: (label: string) =>
      callSync<string>("schedule", "beginIosBackgroundGrace", { label }),
    endIosBackgroundGrace: (handle: string) =>
      callSync<void>("schedule", "endIosBackgroundGrace", { handle }),
    drainEvents: () => callSync<any[]>("schedule", "drainEvents"),
    setForeground: (active: boolean) => callSync<void>("schedule", "setForeground", { active }),
  };
}

export function createWorkerCalendarHost() {
  return {
    permissionStatus: () => callSync<string>("calendar", "permissionStatus"),
    requestPermission: () => callAsync<string>("calendar", "requestPermission"),
    openSettings: () => callAsync<boolean>("calendar", "openSettings"),
    listCalendars: () => callAsync<string>("calendar", "listCalendars"),
    listEvents: (queryJson: string) => callAsync<string>("calendar", "listEvents", { queryJson }),
    createEvent: (inputJson: string) => callAsync<string>("calendar", "createEvent", { inputJson }),
    updateEvent: (eventId: string, patchJson: string) =>
      callAsync<string>("calendar", "updateEvent", { eventId, patchJson }),
    deleteEvent: (eventId: string, calendarId: string) =>
      callAsync<void>("calendar", "deleteEvent", { eventId, calendarId }),
    setObserving: (enabled: boolean) => callSync<void>("calendar", "setObserving", { enabled }),
    takeChangeCount: () => callSync<number>("calendar", "takeChangeCount"),
  };
}

export function createWorkerDeviceCameraHost() {
  return {
    permission: () => callSync<string>("device_camera", "permission"),
    requestPermission: () => callAsync<string>("device_camera", "requestPermission"),
    openSession: (facing: string, maxDimension: number, maxFps: number, sessionId: string) =>
      callAsync<string>("device_camera", "openSession", {
        facing,
        maxDimension,
        maxFps,
        sessionId,
      }),
    openSample: (facing: string, maxDimension: number, maxFps: number, sessionId: string) =>
      callAsync<string>("device_camera", "openSample", {
        facing,
        maxDimension,
        maxFps,
        sessionId,
      }),
    reconfigureSession: (sessionId: string, maxDimension: number, maxFps: number) =>
      callSync<void>("device_camera", "reconfigureSession", { sessionId, maxDimension, maxFps }),
    status: (sessionId: string) => callSync<string>("device_camera", "status", { sessionId }),
    captureFrame: async (sessionId: string, maxDimension: number, afterSeq: number) => {
      const frame = await callAsync<Record<string, any>>("device_camera", "captureFrame", {
        sessionId,
        maxDimension,
        afterSeq,
      });
      return {
        ...frame,
        jpeg: typeof frame.jpeg === "string" ? decodeB64(frame.jpeg) : new Uint8Array(0),
      };
    },
    captureFaces: (sessionId: string, afterSeq: number) =>
      callAsync<any>("device_camera", "captureFaces", { sessionId, afterSeq }),
    captureCroppedPortrait: (
      sessionId: string,
      x: number,
      y: number,
      width: number,
      height: number,
      portraitId: string,
      maxDimension: number,
      jpegQuality: number,
    ) =>
      callAsync<any>("device_camera", "captureCroppedPortrait", {
        sessionId,
        x,
        y,
        width,
        height,
        portraitId,
        maxDimension,
        jpegQuality,
      }),
    deletePortrait: (portraitIdOrUri: string) =>
      callSync<boolean>("device_camera", "deletePortrait", { portraitIdOrUri }),
    cameraHfovDeg: (facing: string) => callSync<number>("device_camera", "cameraHfovDeg", { facing }),
    closeSession: (sessionId: string) => callSync<void>("device_camera", "closeSession", { sessionId }),
    setForeground: (active: boolean) => callSync<void>("device_camera", "setForeground", { active }),
    stopAll: () => callSync<void>("device_camera", "stopAll"),
  };
}

export function createWorkerEmbodiedWebRtcHost() {
  return {
    acceptOffer: (params: Record<string, unknown>) =>
      callAsync<any>("embodied_webrtc", "acceptOffer", params),
    addIceCandidate: (params: Record<string, unknown>) =>
      callAsync<{ readonly accepted: boolean }>("embodied_webrtc", "addIceCandidate", params),
    reconfigure: (params: Record<string, unknown>) =>
      callAsync<any>("embodied_webrtc", "reconfigure", params),
    close: (params?: Record<string, unknown>) =>
      callAsync<any>("embodied_webrtc", "close", params ?? {}),
    status: () => callSync<any>("embodied_webrtc", "status"),
    sendTelemetry: (sessionId: string, payloadJson: string) =>
      callSync<boolean>("embodied_webrtc", "sendTelemetry", { sessionId, payloadJson }),
    nextEvent: (sessionId: string, timeoutMs = 5_000) =>
      callAsync<any>("embodied_webrtc", "nextEvent", { sessionId, timeoutMs }),
  };
}

export function createWorkerDeviceMotionHost() {
  return {
    availability: () => callSync<string>("device_motion", "availability"),
    startSession: (rateHz: number, sessionId: string) =>
      callAsync<string>("device_motion", "startSession", { rateHz, sessionId }),
    startSample: (rateHz: number, sessionId: string) =>
      callAsync<string>("device_motion", "startSample", { rateHz, sessionId }),
    status: (sessionId: string) => callSync<string>("device_motion", "status", { sessionId }),
    latestSample: (sessionId: string) =>
      callSync<any>("device_motion", "latestSample", { sessionId }),
    readNextSample: (sessionId: string, afterSeq: number) =>
      callAsync<any>("device_motion", "readNextSample", { sessionId, afterSeq }),
    resetHeading: (sessionId: string, headingDeg: number) =>
      callSync<any>("device_motion", "resetHeading", { sessionId, headingDeg }),
    pushSampleQuaternion: (
      sessionId: string,
      qw: number,
      qx: number,
      qy: number,
      qz: number,
      monotonicMs: number,
    ) =>
      callSync<any>("device_motion", "pushSampleQuaternion", {
        sessionId,
        qw,
        qx,
        qy,
        qz,
        monotonicMs,
      }),
    stopSession: (sessionId: string) =>
      callSync<void>("device_motion", "stopSession", { sessionId }),
    setForeground: (active: boolean) =>
      callSync<void>("device_motion", "setForeground", { active }),
    stopAll: () => callSync<void>("device_motion", "stopAll"),
  };
}

export function createWorkerLanRoomHost() {
  return {
    openRoom: (requestedId: string, preferredPort?: number) =>
      callAsync<any>("lan_room", "openRoom", {
        requestedId,
        ...(preferredPort !== undefined ? { preferredPort } : {}),
      }),
    openLoopbackRoom: (requestedId: string) =>
      callAsync<any>("lan_room", "openLoopbackRoom", { requestedId }),
    nextRequest: (roomId: string) => callAsync<any>("lan_room", "nextRequest", { roomId }),
    respondRequest: (
      roomId: string,
      requestId: string,
      status: number,
      contentType: string,
      cacheControl: string,
      body: string,
    ) =>
      callSync<void>("lan_room", "respondRequest", {
        roomId,
        requestId,
        status,
        contentType,
        cacheControl,
        body,
      }),
    notifyRevision: (roomId: string, revision: number) =>
      callSync<void>("lan_room", "notifyRevision", { roomId, revision }),
    refreshAddresses: (roomId: string) =>
      callSync<any>("lan_room", "refreshAddresses", { roomId }),
    closeRoom: (roomId: string) => callSync<void>("lan_room", "closeRoom", { roomId }),
    setForeground: (active: boolean) => callSync<void>("lan_room", "setForeground", { active }),
    stopAll: () => callSync<void>("lan_room", "stopAll"),
  };
}

export function createWorkerXiaomiCameraHost() {
  return {
    initialize: () => callAsync<string>("xiaomi_camera", "initialize"),
    login: (username: string, password: string, region: string) =>
      callAsync<string>("xiaomi_camera", "login", { username, password, region }),
    submit: (answer: string) => callAsync<string>("xiaomi_camera", "submit", { answer }),
    resumeLogin: () => callAsync<string>("xiaomi_camera", "resumeLogin"),
    refreshCaptcha: () => callAsync<string>("xiaomi_camera", "refreshCaptcha"),
    resendTicket: () => callAsync<string>("xiaomi_camera", "resendTicket"),
    cancelLogin: () => callSync<void>("xiaomi_camera", "cancelLogin"),
    logout: () => callAsync<void>("xiaomi_camera", "logout"),
    openPreview: (did: string) => callAsync<string>("xiaomi_camera", "openPreview", { did }),
    setPreviewAudio: (sessionId: string, enabled: boolean) =>
      callSync<void>("xiaomi_camera", "setPreviewAudio", { sessionId, enabled }),
    previewAudioState: (sessionId: string) =>
      callSync<string>("xiaomi_camera", "previewAudioState", { sessionId }),
    closePreview: (sessionId: string) =>
      callSync<void>("xiaomi_camera", "closePreview", { sessionId }),
    panTilt: (did: string, direction: string) =>
      callAsync<void>("xiaomi_camera", "panTilt", { did, direction }),
    beginCapture: (did: string) => callSync<string>("xiaomi_camera", "beginCapture", { did }),
    cancelCapture: (requestId: string) =>
      callSync<void>("xiaomi_camera", "cancelCapture", { requestId }),
    captureDevice: (requestId: string) =>
      callAsync<any>("xiaomi_camera", "captureDevice", { requestId }),
    status: (sessionId: string) => callSync<string>("xiaomi_camera", "status", { sessionId }),
    capture: (sessionId: string) => callAsync<any>("xiaomi_camera", "capture", { sessionId }),
    close: (sessionId: string) => callSync<void>("xiaomi_camera", "close", { sessionId }),
    stopAll: () => callSync<void>("xiaomi_camera", "stopAll"),
  };
}

export function createWorkerAppUpdateHost() {
  return {
    appInfo: () => {
      const raw = callSync<string>("update", "appInfo");
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw) as { version?: string; build?: number };
        if (typeof parsed.version === "string" && parsed.version.trim()) {
          return {
            version: parsed.version.trim(),
            build: typeof parsed.build === "number" && parsed.build >= 1 ? parsed.build : 1,
          };
        }
      } catch {
        return null;
      }
      return null;
    },
    canRequestPackageInstalls: () => {
      const state = callSync<string>("update", "canRequestPackageInstalls");
      return state === "granted" || state === "denied" ? state : ("unavailable" as const);
    },
    openInstallPermissionSettings: () =>
      callAsync<boolean>("update", "openInstallPermissionSettings"),
    installApk: async (virtualPath: string) => {
      const raw = await callAsync<string>("update", "installApk", { virtualPath });
      return JSON.parse(raw) as { status: "launched" | "permission_required" };
    },
  };
}

export function createWorkerMediaWebPlayerHost() {
  return {
    supported: () => callSync<boolean>("media_web_player", "supported"),
    loadHtml: (html: string, baseUrl: string) =>
      callSync<boolean>("media_web_player", "loadHtml", { html, baseUrl }),
    evalJs: (script: string) => callSync<boolean>("media_web_player", "evalJs", { script }),
    stop: () => callSync<boolean>("media_web_player", "stop"),
    openLogin: (url: string, title?: string) =>
      callSync<boolean>("media_web_player", "openLogin", { url, title }),
    closeLogin: () => callSync<boolean>("media_web_player", "closeLogin"),
    drainEventsJson: () => callSync<string>("media_web_player", "drainEventsJson"),
  };
}
