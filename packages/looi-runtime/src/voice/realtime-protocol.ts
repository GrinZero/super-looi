import { Buffer } from "node:buffer";

export type RealtimeProviderId = "doubao" | "openai" | "moss" | (string & {});
export type VoiceToolSchema = { type: "function"; name: string; description: string; parameters: Record<string, unknown> };
export type RealtimeInterruptContext = {
  trigger: "manual" | "server_vad";
  responseId?: string;
  turnId?: string;
  responseInProgress: boolean;
  cancelEventId?: string;
  playback?: { itemId: string; contentIndex: number; playedMs: number };
};
export type NormalizedRealtimeEvent =
  | { kind: "session_attached"; sessionId?: string; followUpMessages: Record<string, unknown>[] }
  | { kind: "session_ready"; sessionId?: string; sessionConfig?: Record<string, unknown> }
  | { kind: "user_speech_started"; itemId?: string }
  | { kind: "user_transcription_started"; itemId?: string }
  /** The latest full user transcript, including recognition revisions. */
  | { kind: "user_transcription_update"; text: string; itemId?: string }
  | { kind: "user_speech_stopped"; transcript?: string; itemId?: string; transcriptionFinal?: boolean }
  | { kind: "user_transcription_failed"; message?: string; itemId?: string }
  | { kind: "response_started"; responseId: string; turnId?: string }
  | { kind: "audio_started"; responseId: string; turnId?: string; itemId?: string; contentIndex?: number }
  | {
      kind: "audio_delta";
      responseId: string;
      turnId?: string;
      chunkId?: string;
      durationMs?: number;
      pcmBase64: string;
      pcmBytes?: Uint8Array;
      itemId?: string;
      contentIndex?: number;
    }
  | { kind: "audio_done"; responseId: string; turnId?: string; itemId?: string; contentIndex?: number; statusCode?: string }
  | { kind: "audio_stop"; responseId: string; turnId?: string; reason?: string }
  | { kind: "text_delta"; responseId: string; turnId?: string; delta: string; snapshot?: boolean }
  | { kind: "text_done"; responseId: string; turnId?: string; text: string }
  | { kind: "tool_calls"; responseId: string; turnId?: string; final?: boolean; calls: Array<{ callId: string; name: string; argumentsJson: string }> }
  | { kind: "tool_output_confirmed"; callId: string; itemId?: string; followUpMessages: Record<string, unknown>[] }
  | { kind: "response_cancelled"; responseId: string; turnId?: string; text?: string; reason?: string }
  | { kind: "response_done"; responseId: string; turnId?: string; usage?: Record<string, number> }
  | { kind: "error"; message: string; code?: string; responseId?: string; clientEventId?: string }
  | { kind: "ignored"; rawType: string };

export type RealtimeProactiveSpeech = {
  spokenText: string;
  instructions?: string;
  readonly verbatim?: boolean;
  readonly interrupt?: boolean;
  readonly eventId?: string;
};

export interface RealtimeProtocolAdapter {
  readonly providerId: RealtimeProviderId;
  readonly model: string;
  readonly inputSampleRate: 16000 | 24000;
  readonly outputSampleRate: 24000;
  /** Whether this protocol/model natively supports client-initiated proactive speech pushes. */
  readonly supportsProactiveSpeech?: boolean;
  connectTarget(apiKey: string): { url: string; headers: Record<string, string> };
  createHandshakeMessages(tools: VoiceToolSchema[], options?: { voiceId?: string; instructions?: string; purpose?: "conversation" | "preview" }): Record<string, unknown>[];
  encodeInstructionsUpdate(instructions: string): Record<string, unknown>;
  encodeProactiveSpeech(speech: RealtimeProactiveSpeech): Record<string, unknown>[];
  encodePreviewSpeech?(sampleText: string): Record<string, unknown>[];
  encodeAudioAppend(pcm16k: Uint8Array): Record<string, unknown> | Uint8Array;
  encodeMute(muted: boolean): Record<string, unknown> | null;
  encodeToolReply(callId: string, output: unknown): Record<string, unknown>[];
  encodeInterrupt(context: RealtimeInterruptContext): Record<string, unknown>[];
  encodePlaybackChunkCompleted?(chunk: { responseId: string; turnId: string; chunkId: string }): Record<string, unknown> | null;
  encodePlaybackCompleted?(turn: { responseId: string; turnId: string }): Record<string, unknown> | null;
  encodePlaybackStopped?(turn: { responseId: string; turnId: string; playedMs: number; reason?: string }): Record<string, unknown> | null;
  encodeSessionClose(): Record<string, unknown> | null;
  parseServerEvent(event: Record<string, unknown> | Uint8Array): NormalizedRealtimeEvent;
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const toBase64 = (bytes: Uint8Array): string =>
  Buffer.isBuffer(bytes)
    ? bytes.toString("base64")
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
const div3Round = (sum: number): number => {
  const u = sum + 98305;
  return ((u * 21845 + ((u * 11) >> 5)) >>> 16) - 32768;
};

const CACHED_PCM_BASE64 = Symbol("pcmBase64");

class MossAudioDeltaEvent {
  readonly kind = "audio_delta" as const;
  readonly responseId: string;
  readonly turnId?: string;
  readonly chunkId?: string;
  readonly itemId?: string;
  readonly durationMs?: number;
  readonly pcmBytes: Uint8Array;
  declare readonly pcmBase64: string;
  [CACHED_PCM_BASE64]?: string;

  constructor(
    responseId: string,
    turnId: string | undefined,
    chunkId: string | undefined,
    durationMs: number,
    pcmBytes: Uint8Array,
  ) {
    this.responseId = responseId;
    this.turnId = turnId;
    this.chunkId = chunkId;
    this.itemId = chunkId;
    this.durationMs = durationMs;
    this.pcmBytes = pcmBytes;
  }
}

Object.defineProperty(MossAudioDeltaEvent.prototype, "pcmBase64", {
  enumerable: true,
  configurable: true,
  get(this: MossAudioDeltaEvent): string {
    return (this[CACHED_PCM_BASE64] ??= toBase64(this.pcmBytes));
  },
});

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? value as Record<string, unknown> : {};
const string = (value: unknown): string => typeof value === "string" ? value : "";
const reply = (output: unknown): string => typeof output === "string" ? output : JSON.stringify(output);
const responseId = (event: Record<string, unknown>): string =>
  string(event.response_id) || string(object(event.response).id);
const audioIdentity = (event: Record<string, unknown>) => ({
  ...(string(event.item_id) ? { itemId: string(event.item_id) } : {}),
  ...(typeof event.content_index === "number" ? { contentIndex: event.content_index } : {}),
});

/** Every emitted frame is independent; no adapter state is shared between sessions. */
export function createDoubaoDuplexV3Protocol(options: { instructions?: string; model?: string; baseUrl?: string } = {}): RealtimeProtocolAdapter {
  const model = options.model || "1.2.6.1";
  return {
    providerId: "doubao", model, inputSampleRate: 16000, outputSampleRate: 24000, supportsProactiveSpeech: true,
    connectTarget: (apiKey) => ({
      url: options.baseUrl || "wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue",
      headers: { "X-Api-Key": apiKey },
    }),
    createHandshakeMessages: (tools, sessionOptions) => [{
      type: "session.create",
      session: {
        model, instructions: sessionOptions?.instructions ?? options.instructions ?? "", tools,
        audio: {
          input: { format: { type: "pcm", rate: 16000 } },
          output: { format: { type: "pcm_s16le", rate: 24000 }, voice: sessionOptions?.voiceId || "zh_female_vv_jupiter_bigtts" },
        },
      },
      extension: {
        tts: { extra: { max_length_to_filter_parenthesis: 100 } },
        asr: { extra: { end_smooth_window_ms: 2500, enable_custom_vad: true } },
      },
    }],
    encodeInstructionsUpdate: (instructions) => ({ type: "session.update", session: { instructions } }),
    encodeProactiveSpeech: ({ spokenText, instructions }) => {
      const frames: Record<string, unknown>[] = [];
      if (instructions !== undefined) {
        frames.push({ type: "session.update", session: { instructions } });
      }
      const clean = spokenText.trim();
      if (clean) {
        frames.push({ type: "speech_text_buffer.commit", text: clean });
      }
      return frames;
    },
    encodePreviewSpeech: (sampleText) => {
      const clean = sampleText.trim();
      return clean ? [{ type: "speech_text_buffer.commit", text: clean }] : [];
    },
    encodeAudioAppend: (pcm) => ({ type: "input_audio_buffer.append", audio: toBase64(pcm) }),
    encodeMute: (muted) => ({ type: muted ? "input_audio_mute.commit" : "input_audio_unmute.commit" }),
    encodeToolReply: (callId, output) => [{ type: "conversation.item.create", items: [{ call_id: callId, role: "tool", content: [{ type: "input_text", text: reply(output) }] }] }],
    encodeInterrupt: () => [{ type: "response.cancel" }],
    encodeSessionClose: () => ({ type: "session.close" }),
    parseServerEvent(event) {
      if (event instanceof Uint8Array) return { kind: "ignored", rawType: "binary" };
      const type = string(event.type), id = responseId(event);
      switch (type) {
        case "session.created": return { kind: "session_ready", sessionId: string(object(event.session).id) || undefined };
        case "response.created": return { kind: "response_started", responseId: id };
        case "response.output_audio.started": return { kind: "audio_started", responseId: id };
        case "response.output_audio.delta": return { kind: "audio_delta", responseId: id, pcmBase64: string(event.delta) };
        case "response.output_audio.done": return { kind: "audio_done", responseId: id, statusCode: String(event.status_code ?? "") };
        case "response.output_text.delta": return { kind: "text_delta", responseId: id, delta: string(event.delta) };
        case "response.output_text.done": return { kind: "text_done", responseId: id, text: string(event.text) };
        case "input_audio_buffer.speech_started": return { kind: "user_speech_started", ...(event.item_id ? { itemId: string(event.item_id) } : {}) };
        case "conversation.item.input_audio_transcription.started": return { kind: "user_transcription_started", ...(event.item_id ? { itemId: string(event.item_id) } : {}) };
        // Doubao's delta contains the full current hypothesis, not an append-only fragment.
        case "conversation.item.input_audio_transcription.delta": return { kind: "user_transcription_update", text: string(event.delta), itemId: string(event.item_id) || undefined };
        case "input_audio_buffer.committed":
        case "input_audio_buffer.speech_stopped": return { kind: "user_speech_stopped", itemId: string(event.item_id) || undefined };
        case "conversation.item.input_audio_transcription.completed": return { kind: "user_speech_stopped", transcript: string(event.text) || undefined, itemId: string(event.item_id) || undefined, transcriptionFinal: true };
        case "conversation.item.input_audio_transcription.failed": return { kind: "user_transcription_failed", itemId: string(event.item_id) || undefined };
        case "response.function_call_arguments.done": {
          const items = Array.isArray(event.items) ? event.items.slice(0, 8) : [event];
          return { kind: "tool_calls", responseId: id, calls: items.map((item) => object(item)).map((item) => ({ callId: string(item.call_id), name: string(item.name), argumentsJson: string(item.arguments) })) };
        }
        case "response.canceled":
        case "response.cancelled": return { kind: "response_cancelled", responseId: id };
        case "response.done": return object(event.response).status === "cancelled" ? { kind: "response_cancelled", responseId: id } : { kind: "response_done", responseId: id };
        case "error":
        case "session.error": return { kind: "error", message: string(object(event.error).message) || "Provider error", code: string(object(event.error).code) || undefined, clientEventId: string(object(event.error).event_id) || undefined };
        default: return { kind: "ignored", rawType: type };
      }
    },
  };
}

/** Linear interpolation preserves 20 ms frame duration (320 samples -> 480). */
export function resamplePcm16To24k(pcm: Uint8Array): Uint8Array {
  const count = pcm.byteLength >> 1;
  const targetCount = Math.floor((count * 3) / 2);
  if (targetCount <= 0) return new Uint8Array(0);
  if (IS_LITTLE_ENDIAN && (pcm.byteOffset & 1) === 0) {
    const src = new Int16Array(pcm.buffer, pcm.byteOffset, count);
    const dst = new Int16Array(targetCount);
    let sIdx = 0;
    let dIdx = 0;
    while (sIdx + 2 < count) {
      const s0 = src[sIdx]!;
      const s1 = src[sIdx + 1]!;
      const s2 = src[sIdx + 2]!;
      dst[dIdx] = s0;
      dst[dIdx + 1] = div3Round(s0 + (s1 << 1));
      dst[dIdx + 2] = div3Round((s1 << 1) + s2);
      sIdx += 2;
      dIdx += 3;
    }
    if (sIdx + 1 < count) {
      const s0 = src[sIdx]!;
      const s1 = src[sIdx + 1]!;
      dst[dIdx] = s0;
      dst[dIdx + 1] = div3Round(s0 + (s1 << 1));
      dst[dIdx + 2] = s1;
    } else if (sIdx < count) {
      dst[dIdx] = src[sIdx]!;
    }
    return new Uint8Array(dst.buffer);
  }
  const result = new Uint8Array(targetCount * 2);
  const source = new DataView(pcm.buffer, pcm.byteOffset, count * 2);
  const output = new DataView(result.buffer);
  for (let i = 0; i < targetCount; i++) {
    const position = (i * 2) / 3;
    const left = Math.floor(position);
    const right = Math.min(count - 1, left + 1);
    const sample =
      source.getInt16(left * 2, true) * (1 - (position - left)) +
      source.getInt16(right * 2, true) * (position - left);
    output.setInt16(i * 2, Math.round(sample), true);
  }
  return result;
}

/** 2:1 box-filter decimation converts 48 kHz mono PCM16LE to 24 kHz mono PCM16LE. */
export function downsamplePcm48To24k(pcm: Uint8Array): Uint8Array {
  const count = pcm.byteLength >> 1;
  const targetCount = count >> 1;
  if (targetCount <= 0) return new Uint8Array(0);
  if (IS_LITTLE_ENDIAN && (pcm.byteOffset & 1) === 0) {
    const src = new Int16Array(pcm.buffer, pcm.byteOffset, targetCount * 2);
    const dst = new Int16Array(targetCount);
    for (let i = 0, j = 0; i < targetCount; i++, j += 2) {
      dst[i] = (src[j]! + src[j + 1]! + 1) >> 1;
    }
    return new Uint8Array(dst.buffer);
  }
  const result = new Uint8Array(targetCount * 2);
  const source = new DataView(pcm.buffer, pcm.byteOffset, count * 2);
  const output = new DataView(result.buffer);
  for (let i = 0; i < targetCount; i++) {
    const left = source.getInt16(i * 4, true);
    const right = source.getInt16(i * 4 + 2, true);
    output.setInt16(i * 2, (left + right + 1) >> 1, true);
  }
  return result;
}

const truncateUnicode = (text: string, maxChars: number): string => {
  if (text.length <= maxChars) return text;
  let count = 0;
  let index = 0;
  while (index < text.length && count < maxChars) {
    const code = text.codePointAt(index)!;
    index += code > 0xffff ? 2 : 1;
    count += 1;
  }
  return index >= text.length ? text : text.slice(0, index);
};

export function createOpenAiRealtimeProtocol(options: { instructions?: string; model?: string; baseUrl?: string; providerId?: RealtimeProviderId } = {}): RealtimeProtocolAdapter {
  const model = options.model || "gpt-realtime";
  return {
    providerId: options.providerId || "openai", model, inputSampleRate: 24000, outputSampleRate: 24000, supportsProactiveSpeech: true,
    connectTarget: (apiKey) => ({
      url: `${options.baseUrl || "wss://api.openai.com/v1/realtime"}${(options.baseUrl || "").includes("?") ? "&" : "?"}model=${encodeURIComponent(model)}`,
      headers: { Authorization: `Bearer ${apiKey}` },
    }),
    createHandshakeMessages: (tools, sessionOptions) => [{
      type: "session.update", session: {
        type: "realtime", output_modalities: ["audio"], instructions: sessionOptions?.instructions ?? options.instructions ?? "",
        tools, audio: {
          input: { format: { type: "audio/pcm", rate: 24000 }, transcription: { model: "gpt-4o-mini-transcribe" }, turn_detection: sessionOptions?.purpose === "preview" ? null : { type: "server_vad" } },
          output: { format: { type: "audio/pcm", rate: 24000 }, voice: sessionOptions?.voiceId || "marin" },
        },
      },
    }],
    encodeInstructionsUpdate: (instructions) => ({ type: "session.update", session: { type: "realtime", instructions } }),
    encodeProactiveSpeech: ({ spokenText, instructions, verbatim }) => {
      const frames: Record<string, unknown>[] = [];
      if (instructions !== undefined) {
        frames.push({ type: "session.update", session: { type: "realtime", instructions } });
      }
      const clean = spokenText.trim();
      if (clean) {
        const promptText = verbatim
          ? `[Verbatim Announcement] Read this announcement aloud word-for-word without paraphrasing, summarizing, or adding questions: ${clean}`
          : `[Background Task Update] Deliver this update naturally and concisely to the user in the current conversation language: ${clean}`;
        frames.push(
          {
            type: "conversation.item.create",
            item: {
              type: "message",
              role: "user",
              content: [
                {
                  type: "input_text",
                  text: promptText,
                },
              ],
            },
          },
          { type: "response.create" },
        );
      }
      return frames;
    },
    encodePreviewSpeech: (sampleText) => {
      const clean = sampleText.trim();
      if (!clean) return [];
      return [
        {
          type: "conversation.item.create",
          item: {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: `Please read the following sample line verbatim without extra commentary: ${clean}`,
              },
            ],
          },
        },
        { type: "response.create" },
      ];
    },
    encodeAudioAppend: (pcm) => ({ type: "input_audio_buffer.append", audio: toBase64(resamplePcm16To24k(pcm)) }),
    encodeMute: (muted) => muted ? { type: "input_audio_buffer.clear" } : null,
    encodeToolReply: (callId, output) => [
      { type: "conversation.item.create", item: { type: "function_call_output", call_id: callId, output: reply(output) } },
      { type: "response.create" },
    ],
    encodeInterrupt(context) {
      const frames: Record<string, unknown>[] = [];
      if (context.playback) frames.push({ type: "conversation.item.truncate", item_id: context.playback.itemId, content_index: context.playback.contentIndex, audio_end_ms: Math.max(0, Math.floor(context.playback.playedMs)) });
      if (context.trigger === "manual" && context.responseInProgress) frames.push({ type: "response.cancel", ...(context.cancelEventId ? { event_id: context.cancelEventId } : {}) });
      return frames;
    },
    encodeSessionClose: () => null,
    parseServerEvent(event) {
      if (event instanceof Uint8Array) return { kind: "ignored", rawType: "binary" };
      const type = string(event.type), id = responseId(event), identity = audioIdentity(event);
      switch (type) {
        case "session.updated": {
          const session = object(event.session);
          const input = object(object(session.audio).input);
          const hasConfig = "turn_detection" in input || "noise_reduction" in input || "transcription" in input;
          let sessionConfig: Record<string, unknown> | undefined;
          if (hasConfig) {
            const safe: Record<string, unknown> = {};
            if (input.turn_detection === null) {
              safe.turn_detection = null;
            } else if (input.turn_detection && typeof input.turn_detection === "object") {
              const td = object(input.turn_detection);
              const tdSafe: Record<string, unknown> = {};
              for (const k of ["type", "eagerness"] as const) {
                if (typeof td[k] === "string") tdSafe[k] = td[k];
              }
              for (const k of ["threshold", "prefix_padding_ms", "silence_duration_ms"] as const) {
                if (typeof td[k] === "number" && Number.isFinite(td[k])) tdSafe[k] = td[k];
              }
              for (const k of ["create_response", "interrupt_response"] as const) {
                if (typeof td[k] === "boolean") tdSafe[k] = td[k];
              }
              safe.turn_detection = tdSafe;
            }
            if (input.noise_reduction === null) {
              safe.noise_reduction = null;
            } else if (input.noise_reduction && typeof input.noise_reduction === "object") {
              const nr = object(input.noise_reduction);
              safe.noise_reduction = typeof nr.type === "string" ? { type: nr.type } : {};
            }
            if (input.transcription && typeof input.transcription === "object") {
              const tr = object(input.transcription);
              safe.transcription = typeof tr.model === "string" ? { model: tr.model } : {};
            }
            sessionConfig = safe;
          }
          return {
            kind: "session_ready",
            sessionId: string(session.id) || undefined,
            ...(sessionConfig ? { sessionConfig } : {}),
          };
        }
        case "response.created": return { kind: "response_started", responseId: id };
        case "response.content_part.added": return object(event.part).type === "audio" ? { kind: "audio_started", responseId: id, ...identity } : { kind: "ignored", rawType: type };
        case "response.output_audio.delta":
        case "response.audio.delta": return { kind: "audio_delta", responseId: id, pcmBase64: string(event.delta), ...identity };
        case "response.output_audio.done":
        case "response.audio.done": return { kind: "audio_done", responseId: id, ...identity };
        case "response.output_audio_transcript.delta":
        case "response.audio_transcript.delta":
        case "response.output_text.delta": return { kind: "text_delta", responseId: id, delta: string(event.delta) };
        case "response.output_audio_transcript.done":
        case "response.audio_transcript.done":
        case "response.output_text.done": return { kind: "text_done", responseId: id, text: string(event.transcript) || string(event.text) };
        case "input_audio_buffer.speech_started": return { kind: "user_speech_started", ...(event.item_id ? { itemId: string(event.item_id) } : {}) };
        case "input_audio_buffer.speech_stopped":
        case "input_audio_buffer.committed": return { kind: "user_speech_stopped", itemId: string(event.item_id) || undefined };
        case "conversation.item.input_audio_transcription.completed": return { kind: "user_speech_stopped", transcript: string(event.transcript) || undefined, itemId: string(event.item_id) || undefined, transcriptionFinal: true };
        case "conversation.item.input_audio_transcription.failed": return { kind: "user_transcription_failed", message: string(object(event.error).message), itemId: string(event.item_id) || undefined };
        case "response.function_call_arguments.done": return { kind: "tool_calls", responseId: id, calls: [{ callId: string(event.call_id), name: string(event.name), argumentsJson: string(event.arguments) }] };
        case "response.done": {
          const response = object(event.response);
          if (response.status === "cancelled") return { kind: "response_cancelled", responseId: id };
          if (response.status === "failed") {
            const detailError = object(object(response.status_details).error);
            return {
              kind: "error",
              message: string(detailError.message) || "Response generation failed",
              code: string(detailError.code),
              clientEventId: "",
            };
          }
          const usage = object(response.usage);
          return { kind: "response_done", responseId: id, usage: Object.fromEntries(Object.entries(usage).filter(([, value]) => typeof value === "number")) as Record<string, number> };
        }
        case "error": return { kind: "error", message: string(object(event.error).message) || "Provider error", code: string(object(event.error).code), clientEventId: string(object(event.error).event_id) };
        default: return { kind: "ignored", rawType: type };
      }
    },
  };
}

export function createMossLiveProtocol(options: { instructions?: string; model?: string; baseUrl?: string; personaPrompt?: string } = {}): RealtimeProtocolAdapter {
  const model = options.model || "moss-live-1.1";
  const defaultPersonaPrompt =
    options.personaPrompt ||
    "You are LOOI, a playful, warm, and capable desktop robot companion.";
  const truncatedPersonaPrompt = truncateUnicode(defaultPersonaPrompt, 8000);
  let pendingHandshake: {
    tools: VoiceToolSchema[];
    voiceId?: string;
    instructions: string;
    purpose: "conversation" | "preview";
  } = {
    tools: [],
    instructions: options.instructions ?? "",
    purpose: "conversation",
  };
  let currentSessionId: string | undefined;
  let currentRunId = "";
  let currentTurnId = "";
  let downstreamSampleRate: 16000 | 24000 | 48000 = 24000;
  let pendingAudioContext:
    | {
        responseId: string;
        turnId: string;
        chunkId: string;
        durationMs?: number;
      }
    | undefined;

  return {
    providerId: "moss",
    model,
    inputSampleRate: 16000,
    outputSampleRate: 24000,
    supportsProactiveSpeech: true,
    connectTarget: (apiKey) => ({
      url: `${options.baseUrl || "wss://api.mosi.cn/v1/realtime"}${(options.baseUrl || "").includes("?") ? "&" : "?"}model=${encodeURIComponent(model)}`,
      headers: { Authorization: `Bearer ${apiKey.trim()}` },
    }),
    createHandshakeMessages(tools, sessionOptions) {
      pendingHandshake = {
        tools: sessionOptions?.purpose === "preview" ? [] : tools,
        voiceId: sessionOptions?.voiceId?.trim() || undefined,
        instructions: sessionOptions?.instructions ?? options.instructions ?? "",
        purpose: sessionOptions?.purpose ?? "conversation",
      };
      currentSessionId = undefined;
      currentRunId = "";
      currentTurnId = "";
      downstreamSampleRate = 24000;
      pendingAudioContext = undefined;
      return [{ action: "attach_session", session_id: null }];
    },
    encodeInstructionsUpdate: (instructions) => ({
      action: "session.update",
      session: {
        instructions: truncateUnicode(instructions, 16000),
      },
    }),
    encodeProactiveSpeech: ({ spokenText, instructions, verbatim, interrupt, eventId }) => {
      const frames: Record<string, unknown>[] = [];
      if (instructions !== undefined) {
        frames.push({
          action: "session.update",
          session: {
            instructions: truncateUnicode(instructions, 16000),
          },
        });
      }
      const clean = spokenText.trim();
      if (clean) {
        const responsePayload =
          verbatim === false
            ? {
                instructions: truncateUnicode(clean, 4000),
                interrupt: Boolean(interrupt),
              }
            : {
                speech: truncateUnicode(clean, 2000),
                interrupt: Boolean(interrupt),
              };
        frames.push({
          action: "response.create",
          ...(eventId ? { event_id: eventId } : {}),
          response: responsePayload,
        });
      }
      return frames;
    },
    encodePreviewSpeech: (sampleText) => {
      const clean = sampleText.trim();
      return clean
        ? [
            {
              action: "response.create",
              response: {
                speech: truncateUnicode(clean, 2000),
                interrupt: false,
              },
            },
          ]
        : [];
    },
    encodeAudioAppend: (pcm16k) => pcm16k,
    encodeMute: (muted) => ({ action: "mic_state", enabled: !muted }),
    encodeToolReply: (callId, output) => [
      {
        action: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: callId,
          output: reply(output),
        },
      },
    ],
    encodeInterrupt: (context) => {
      if (context.trigger !== "manual" || !context.responseInProgress) return [];
      return [
        {
          action: "response.cancel",
          ...(context.responseId ? { run_id: context.responseId } : {}),
        },
      ];
    },
    encodePlaybackChunkCompleted: ({ responseId, turnId, chunkId }) =>
      responseId && chunkId
        ? {
            action: "playback.chunk.completed",
            run_id: responseId,
            turn_id: turnId ?? "",
            chunk_id: chunkId,
          }
        : null,
    encodePlaybackCompleted: ({ responseId, turnId }) =>
      responseId
        ? {
            action: "playback.completed",
            run_id: responseId,
            turn_id: turnId ?? "",
          }
        : null,
    encodePlaybackStopped: ({ responseId, turnId, playedMs, reason }) =>
      responseId
        ? {
            action: "playback.stopped",
            run_id: responseId,
            turn_id: turnId ?? "",
            played_audio_ms: Math.max(0, Math.round(playedMs)),
            ...(reason ? { reason } : {}),
          }
        : null,
    encodeSessionClose: () => ({ action: "session.close" }),
    parseServerEvent(event) {
      if (event instanceof Uint8Array) {
        const ctx = pendingAudioContext;
        const pcm24k =
          downstreamSampleRate === 48000 && ctx?.durationMs === undefined
            ? downsamplePcm48To24k(event)
            : downstreamSampleRate === 16000
              ? resamplePcm16To24k(event)
              : event;
        const resolvedResponseId = ctx?.responseId || currentRunId;
        const resolvedTurnId = ctx !== undefined ? ctx.turnId : currentTurnId;
        const resolvedChunkId = ctx?.chunkId || undefined;
        const durationMs = ctx?.durationMs ?? Math.round(pcm24k.byteLength / 48);
        return new MossAudioDeltaEvent(
          resolvedResponseId,
          resolvedTurnId,
          resolvedChunkId,
          durationMs,
          pcm24k,
        );
      }

      const action = string(event.action) || string(event.type);
      const data = event.data && typeof event.data === "object" ? object(event.data) : event;
      const runId = string(data.run_id) || string(data.response_id) || string(object(data.response).id);
      const hasExplicitTurn = "turn_id" in data || "source_turn" in data || "turn" in data;
      const turnId = string(data.turn_id) || string(data.source_turn) || string(data.turn);
      const isOutputEvent = action.startsWith("response.") || action.startsWith("output.");
      if (isOutputEvent) {
        const isNewRun = Boolean(runId && runId !== currentRunId);
        if (isNewRun) {
          currentRunId = runId;
          currentTurnId = turnId;
        } else {
          if (runId) currentRunId = runId;
          if (hasExplicitTurn) currentTurnId = turnId;
        }
      }

      switch (action) {
        case "session_attached": {
          currentSessionId = string(data.session_id) || undefined;
          const followUpMessages: Record<string, unknown>[] = [
            {
              action: "media.configure",
              output_audio: {
                format: "pcm16",
                sample_rate: 24000,
              },
            },
          ];
          if (pendingHandshake.voiceId) {
            followUpMessages.push({
              action: "change_voice",
              voice_name: pendingHandshake.voiceId,
            });
          }
          followUpMessages.push({
            action: "session.update",
            session: {
              persona: {
                name: "LOOI",
                prompt: truncatedPersonaPrompt,
              },
              instructions: truncateUnicode(pendingHandshake.instructions, 16000),
              tools: pendingHandshake.tools,
            },
          });
          return {
            kind: "session_attached",
            sessionId: currentSessionId,
            followUpMessages,
          };
        }
        case "media.configured": {
          const err = string(data.error);
          if (err) {
            return {
              kind: "error",
              code: "media_configure_failed",
              message: `media.configured: ${err}`,
            };
          }
          const rate = Number(object(data.output_audio).sample_rate);
          if (rate === 16000 || rate === 24000 || rate === 48000) {
            downstreamSampleRate = rate;
          }
          return { kind: "ignored", rawType: action };
        }
        case "voice_changed":
          return { kind: "ignored", rawType: action };
        case "session.updated": {
          const err = string(data.error);
          if (err) {
            return {
              kind: "error",
              code: "session_update_failed",
              message: `session.updated: ${err}`,
            };
          }
          return {
            kind: "session_ready",
            sessionId: currentSessionId,
          };
        }
        case "client_context.updated": {
          const err = string(data.error);
          if (data.accepted === false || err) {
            return {
              kind: "error",
              code: "client_context_failed",
              message: `client_context.updated: ${err || "rejected"}`,
            };
          }
          return { kind: "ignored", rawType: action };
        }
        case "input.speech.started":
          return { kind: "user_speech_started", ...(turnId ? { itemId: turnId } : {}) };
        case "input.speech.stopped":
          return { kind: "user_speech_stopped", itemId: turnId || undefined };
        case "input.transcript.updated":
        case "input.transcript.revised":
          return {
            kind: "user_transcription_update",
            text: string(data.text),
            itemId: turnId || undefined,
          };
        case "input.transcript.done":
          return {
            kind: "user_speech_stopped",
            transcript: string(data.text) || undefined,
            itemId: turnId || undefined,
            transcriptionFinal: true,
          };
        case "output.transcript.updated":
          return {
            kind: "text_delta",
            responseId: runId || currentRunId,
            turnId: turnId || currentTurnId || undefined,
            delta: string(data.text),
            snapshot: true,
          };
        case "output.transcript.done":
          return {
            kind: "text_done",
            responseId: runId || currentRunId,
            turnId: turnId || currentTurnId || undefined,
            text: string(data.text),
          };
        case "response.created":
          return {
            kind: "response_started",
            responseId: runId || currentRunId,
            turnId: hasExplicitTurn ? turnId : currentTurnId || undefined,
          };
        case "response.audio.started":
          return {
            kind: "audio_started",
            responseId: runId || currentRunId,
            turnId: hasExplicitTurn ? turnId : currentTurnId,
          };
        case "response.audio.context":
          pendingAudioContext = {
            responseId: runId || currentRunId,
            turnId: hasExplicitTurn ? turnId : currentTurnId,
            chunkId: string(data.chunk_id),
            ...(typeof data.duration_ms === "number" ? { durationMs: data.duration_ms } : {}),
          };
          return { kind: "ignored", rawType: action };
        case "response.audio.done":
          return {
            kind: "audio_done",
            responseId: runId || currentRunId,
            turnId: hasExplicitTurn ? turnId : currentTurnId,
          };
        case "response.audio.stop":
          pendingAudioContext = undefined;
          return {
            kind: "audio_stop",
            responseId: runId || currentRunId,
            turnId: hasExplicitTurn ? turnId : currentTurnId,
            reason: string(data.reason) || undefined,
          };
        case "response.interrupted":
          pendingAudioContext = undefined;
          return {
            kind: "response_cancelled",
            responseId: runId || currentRunId,
            turnId: hasExplicitTurn ? turnId : currentTurnId,
            text: string(data.text) || undefined,
            reason: string(data.reason) || undefined,
          };
        case "response.ended": {
          pendingAudioContext = undefined;
          const status = string(data.status);
          if (status === "failed") {
            return {
              kind: "error",
              code: "response_failed",
              responseId: runId || currentRunId || undefined,
              message: `MOSS-Live response failed (run_id=${runId || currentRunId || "unknown"})`,
            };
          }
          if (status === "aborted") {
            return {
              kind: "response_cancelled",
              responseId: runId || currentRunId,
              turnId: hasExplicitTurn ? turnId : currentTurnId,
              reason: "aborted",
            };
          }
          return {
            kind: "response_done",
            responseId: runId || currentRunId,
            turnId: hasExplicitTurn ? turnId : currentTurnId,
          };
        }
        case "response.function_call_arguments.done":
          return {
            kind: "tool_calls",
            turnId: turnId || undefined,
            responseId: runId || currentRunId,
            calls: [
              {
                callId: string(data.call_id) || string(data.item_id),
                name: string(data.name),
                argumentsJson: string(data.arguments),
              },
            ],
          };
        case "response.done": {
          const response = object(data.response);
          const outputs = Array.isArray(response.output) ? response.output : [];
          const calls = outputs
            .map((item) => object(item))
            .filter((item) => string(item.type) === "function_call" && string(item.call_id) && string(item.name))
            .map((item) => ({
              callId: string(item.call_id),
              name: string(item.name),
              argumentsJson: string(item.arguments),
            }));
          if (calls.length > 0) {
            return {
              kind: "tool_calls",
              final: true,
              turnId: turnId || undefined,
              responseId: string(response.id) || runId || currentRunId,
              calls,
            };
          }
          return { kind: "ignored", rawType: action };
        }
        case "conversation.item.created": {
          const item = object(data.item);
          const callId = string(item.call_id);
          if (string(item.type) === "function_call_output" && callId) {
            return {
              kind: "tool_output_confirmed",
              callId,
              itemId: string(item.id) || undefined,
              followUpMessages: [
                {
                  action: "response.create",
                  response: {
                    call_ids: [callId],
                  },
                },
              ],
            };
          }
          return { kind: "ignored", rawType: action };
        }
        case "error":
        case "voice.error": {
          const errObj = data.error && typeof data.error === "object" ? object(data.error) : data;
          const code = string(errObj.code) || (action === "voice.error" ? "voice_error" : "moss_error");
          const message = string(errObj.message) || string(data.message) || "MOSS-Live error";
          return {
            kind: "error",
            code,
            message,
            clientEventId: string(errObj.client_event_id),
          };
        }
        default:
          return { kind: "ignored", rawType: action };
      }
    },
  };
}

export function resolveRealtimeProtocol(config: { providerId?: RealtimeProviderId; instructions?: string; model?: string; baseUrl?: string } = {}): RealtimeProtocolAdapter {
  if (config.providerId === "moss" || config.providerId === "moss-live") {
    return createMossLiveProtocol(config);
  }
  return config.providerId && config.providerId !== "doubao"
    ? createOpenAiRealtimeProtocol({ ...config, providerId: config.providerId })
    : createDoubaoDuplexV3Protocol(config);
}
