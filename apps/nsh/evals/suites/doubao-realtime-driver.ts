import { Buffer } from "node:buffer";
import {
  createDoubaoDuplexV3Protocol,
  type NormalizedRealtimeEvent,
  type RealtimeProtocolAdapter,
  type VoiceToolSchema,
} from "@super-looi/runtime/voice";
import type { ProactiveSpeakOutcome, ProactiveSpeechEvidence } from "@super-looi/runtime/proactive";
import type { LangfuseTracer, TraceContext } from "@super-looi/runtime/telemetry";

export class DoubaoInfraWsError extends Error {
  readonly stage = "eval.doubao.ws";
  readonly code = "ERR_INFRA_VOICE_WS";
  constructor(message: string) {
    super(message);
    this.name = "DoubaoInfraWsError";
  }
}

/**
 * Minimal WebSocket-like transport seam so production runs use real Node WebSocket
 * against `wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue` while
 * unit tests can drive deterministic protocol frames with zero network calls.
 */
export interface DoubaoWsTransport {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  onOpen(handler: () => void): void;
  onMessage(handler: (data: string | Uint8Array) => void): void;
  onError(handler: (reason: string) => void): void;
  onClose(handler: (code: number, reason: string) => void): void;
}

export type DoubaoWsFactory = (
  url: string,
  headers: Record<string, string>,
) => DoubaoWsTransport;

export function createNodeDoubaoWsFactory(): DoubaoWsFactory {
  return (url, headers) => {
    const ws = new WebSocket(url, { headers } as unknown as string[]);
    return {
      get readyState() {
        return ws.readyState;
      },
      send(data: string) {
        ws.send(data);
      },
      close() {
        try {
          ws.close();
        } catch {
          // ignore
        }
      },
      onOpen(handler) {
        ws.addEventListener("open", () => handler());
      },
      onMessage(handler) {
        ws.addEventListener("message", (ev) => {
          if (typeof ev.data === "string") {
            handler(ev.data);
          } else if (ev.data instanceof ArrayBuffer) {
            handler(new Uint8Array(ev.data));
          } else if (ArrayBuffer.isView(ev.data)) {
            handler(new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength));
          }
        });
      },
      onError(handler) {
        ws.addEventListener("error", (ev) => {
          const msg =
            ev && typeof ev === "object" && "message" in ev && typeof ev.message === "string"
              ? ev.message
              : "WebSocket transport error";
          handler(msg);
        });
      },
      onClose(handler) {
        ws.addEventListener("close", (ev) => {
          handler(ev.code ?? 1006, ev.reason || "");
        });
      },
    };
  };
}

export interface DoubaoToolInvocation {
  readonly callId: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly rawArgumentsJson: string;
}

export interface DoubaoAudioTurnResult {
  readonly asrTranscript: string;
  readonly assistantText: string;
  readonly toolCalls: readonly DoubaoToolInvocation[];
  readonly audioOutBytes: number;
  readonly audioChunks: number;
  readonly firstAudioMs?: number;
  readonly latencyMs: number;
}

export interface DoubaoClientConnectOptions {
  readonly apiKey: string;
  readonly instructions: string;
  readonly tools: readonly VoiceToolSchema[];
  readonly model?: string;
  readonly baseUrl?: string;
  readonly voiceId?: string;
  readonly connectTimeoutMs?: number;
  readonly tracer?: LangfuseTracer;
  readonly traceContext?: TraceContext;
  readonly wsFactory?: DoubaoWsFactory;
}

interface ActiveTurnState {
  readonly mode: "user_audio" | "proactive_speech";
  readonly startedAt: number;
  readonly paceMs: number;
  readonly abortController: AbortController;
  audioInputFinishedAt?: number;
  asrFinal: string;
  asrLatest: string;
  textBuf: string;
  textDone: string;
  audioOutBytes: number;
  audioChunks: number;
  firstAudioMs?: number;
  toolCalls: DoubaoToolInvocation[];
  pendingToolPromises: Promise<void>[];
  awaitingPostToolResponse: boolean;
  onToolCall?: (call: DoubaoToolInvocation) => Promise<unknown>;
  sawResponseOrAudio: boolean;
  settled: boolean;
  settleTimer?: ReturnType<typeof setTimeout>;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  resolve: () => void;
  reject: (err: Error) => void;
}

const PCM_FRAME_BYTES_40MS = 1280; // 16kHz * 2B * 0.04s
const PCM_STREAM_PACE_MS = 36; // Near real-time 40ms pacing matching live microphone capture
const SILENCE_FRAME_40MS = Buffer.alloc(PCM_FRAME_BYTES_40MS);

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Production-protocol Doubao Duplex V3 Realtime driver (`model: 1.2.6.1`,
 * `wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue`) for live
 * 16kHz PCM audio evaluation and real 24kHz PCM proactive playback measurement.
 */
export class DoubaoRealtimeEvalClient {
  private readonly protocol: RealtimeProtocolAdapter;
  private ws?: DoubaoWsTransport;
  private sessionId = "";
  private closed = false;
  private lastWsError?: string;
  private activeTurn?: ActiveTurnState;
  private turnQueue: Promise<void> = Promise.resolve();
  private readonly seenToolCallIds = new Set<string>();
  private tracer?: LangfuseTracer;
  private rootTraceContext?: TraceContext;

  private runSerializedTurn<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.turnQueue.then(fn, fn);
    this.turnQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  constructor(options?: { readonly model?: string; readonly baseUrl?: string }) {
    this.protocol = createDoubaoDuplexV3Protocol({
      model: options?.model || "1.2.6.1",
      baseUrl: options?.baseUrl,
    });
  }

  get model(): string {
    return this.protocol.model;
  }

  get remoteSessionId(): string {
    return this.sessionId;
  }

  async connect(options: DoubaoClientConnectOptions): Promise<void> {
    if (!options.apiKey.trim()) {
      throw new DoubaoInfraWsError("DOUBAO_API_KEY is missing or empty");
    }
    this.tracer = options.tracer;
    this.rootTraceContext = options.traceContext;
    const target = this.protocol.connectTarget(options.apiKey.trim());
    const factory = options.wsFactory ?? createNodeDoubaoWsFactory();
    const ws = factory(target.url, target.headers);
    this.ws = ws;

    const connectSpan = this.tracer?.start("voice.doubao.connect", "span", this.rootTraceContext, {
      "voice.provider": "doubao",
      "voice.model": this.protocol.model,
      "voice.channel": "doubao_duplex_v3_realtime",
    });

    await new Promise<void>((resolve, reject) => {
      let readySettled = false;
      const finishConnect = (err?: Error) => {
        if (readySettled) return;
        readySettled = true;
        clearTimeout(timer);
        if (err) {
          connectSpan?.end({
            "langfuse.observation.level": "ERROR",
            "langfuse.observation.status_message": err.message,
          });
          reject(err);
        } else {
          connectSpan?.end({
            "langfuse.observation.output": { sessionId: this.sessionId, model: this.protocol.model },
          });
          resolve();
        }
      };

      const timer = setTimeout(() => {
        finishConnect(
          new DoubaoInfraWsError(
            `Doubao Realtime handshake timed out after ${options.connectTimeoutMs ?? 12_000}ms`,
          ),
        );
      }, options.connectTimeoutMs ?? 12_000);
      (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();

      ws.onOpen(() => {
        try {
          const handshake = this.protocol.createHandshakeMessages([...options.tools], {
            instructions: options.instructions,
            ...(options.voiceId ? { voiceId: options.voiceId } : {}),
          });
          for (const frame of handshake) {
            ws.send(JSON.stringify(frame));
          }
        } catch (err) {
          finishConnect(
            new DoubaoInfraWsError(
              `Failed to send Doubao handshake: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
        }
      });

      ws.onMessage((raw) => {
        let parsed: NormalizedRealtimeEvent;
        try {
          const payload = typeof raw === "string" ? (JSON.parse(raw) as Record<string, unknown>) : raw;
          parsed = this.protocol.parseServerEvent(payload);
        } catch {
          return;
        }
        if (parsed.kind === "session_ready") {
          this.sessionId = parsed.sessionId ?? `doubao_${Date.now()}`;
          finishConnect();
          return;
        }
        if (parsed.kind === "error") {
          const detail = `Doubao provider error [${parsed.code ?? "ERR"}]: ${parsed.message}`;
          this.lastWsError = detail;
          if (!readySettled) {
            finishConnect(new DoubaoInfraWsError(detail));
            return;
          }
          this.failActiveTurn(new DoubaoInfraWsError(detail));
          return;
        }
        this.handleTurnServerEvent(parsed);
      });

      ws.onError((reason) => {
        const err = new DoubaoInfraWsError(`Doubao WebSocket error: ${reason}`);
        this.lastWsError = err.message;
        if (!readySettled) {
          finishConnect(err);
        } else {
          this.failActiveTurn(err);
        }
      });

      ws.onClose((code, reason) => {
        this.closed = true;
        if (!readySettled) {
          finishConnect(
            new DoubaoInfraWsError(`Doubao WebSocket closed during connect (${code}): ${reason}`),
          );
        } else if (this.activeTurn && !this.activeTurn.settled) {
          this.failActiveTurn(
            new DoubaoInfraWsError(
              this.lastWsError || `Doubao WebSocket closed unexpectedly (${code}): ${reason}`,
            ),
          );
        }
      });
    });
  }

  private scheduleTurnSettle(turn: ActiveTurnState, delayMs: number): void {
    if (turn.settled) return;
    if (turn.settleTimer) clearTimeout(turn.settleTimer);
    turn.settleTimer = setTimeout(() => {
      void this.tryFinalizeTurn(turn);
    }, delayMs);
    (turn.settleTimer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
  }

  private async tryFinalizeTurn(turn: ActiveTurnState): Promise<void> {
    if (turn.settled) return;
    if (turn.pendingToolPromises.length > 0) {
      await Promise.allSettled([...turn.pendingToolPromises]);
    }
    if (turn.settled) return;
    turn.settled = true;
    turn.abortController.abort();
    if (turn.settleTimer) clearTimeout(turn.settleTimer);
    if (turn.timeoutTimer) clearTimeout(turn.timeoutTimer);
    if (this.activeTurn === turn) {
      this.activeTurn = undefined;
    }
    turn.resolve();
  }

  private failActiveTurn(err: Error): void {
    const turn = this.activeTurn;
    if (!turn || turn.settled) return;
    turn.settled = true;
    turn.abortController.abort();
    if (turn.settleTimer) clearTimeout(turn.settleTimer);
    if (turn.timeoutTimer) clearTimeout(turn.timeoutTimer);
    this.activeTurn = undefined;
    turn.reject(err);
  }

  private handleTurnServerEvent(parsed: NormalizedRealtimeEvent): void {
    const turn = this.activeTurn;
    if (!turn || turn.settled) return;

    switch (parsed.kind) {
      case "user_transcription_update": {
        if (parsed.text) turn.asrLatest = parsed.text;
        break;
      }
      case "user_speech_stopped": {
        if (parsed.transcript) {
          turn.asrLatest = parsed.transcript;
          if (parsed.transcriptionFinal) {
            turn.asrFinal = parsed.transcript;
          }
        }
        break;
      }
      case "audio_started": {
        turn.sawResponseOrAudio = true;
        turn.awaitingPostToolResponse = false;
        if (turn.settleTimer) {
          clearTimeout(turn.settleTimer);
          turn.settleTimer = undefined;
        }
        break;
      }
      case "response_started": {
        turn.sawResponseOrAudio = true;
        if (turn.settleTimer) {
          clearTimeout(turn.settleTimer);
          turn.settleTimer = undefined;
        }
        break;
      }
      case "audio_delta": {
        turn.sawResponseOrAudio = true;
        turn.awaitingPostToolResponse = false;
        const bytes = parsed.pcmBase64 ? Buffer.from(parsed.pcmBase64, "base64").byteLength : 0;
        if (bytes > 0) {
          if (turn.firstAudioMs === undefined) {
            const refTime =
              turn.mode === "proactive_speech"
                ? turn.startedAt
                : turn.audioInputFinishedAt ?? turn.startedAt;
            turn.firstAudioMs = Math.max(1, Date.now() - refTime);
          }
          turn.audioOutBytes += bytes;
          turn.audioChunks += 1;
        }
        break;
      }
      case "text_delta": {
        turn.sawResponseOrAudio = true;
        turn.awaitingPostToolResponse = false;
        turn.textBuf += parsed.delta;
        break;
      }
      case "text_done": {
        turn.sawResponseOrAudio = true;
        turn.awaitingPostToolResponse = false;
        if (parsed.text) turn.textDone = parsed.text;
        break;
      }
      case "tool_calls": {
        turn.sawResponseOrAudio = true;
        turn.awaitingPostToolResponse = true;
        if (turn.settleTimer) {
          clearTimeout(turn.settleTimer);
          turn.settleTimer = undefined;
        }
        for (const call of parsed.calls) {
          if (call.callId && this.seenToolCallIds.has(call.callId)) continue;
          if (call.callId) this.seenToolCallIds.add(call.callId);

          let parsedArgs: Record<string, unknown> = {};
          try {
            const raw = JSON.parse(call.argumentsJson || "{}");
            if (raw && typeof raw === "object" && !Array.isArray(raw)) {
              parsedArgs = raw as Record<string, unknown>;
            }
          } catch {
            parsedArgs = { _raw: call.argumentsJson };
          }

          const invocation: DoubaoToolInvocation = {
            callId: call.callId || `doubao_tc_${Date.now()}`,
            name: call.name,
            arguments: parsedArgs,
            rawArgumentsJson: call.argumentsJson,
          };
          turn.toolCalls.push(invocation);

          const p = (async () => {
            let output: unknown = { ok: true };
            if (turn.onToolCall) {
              try {
                output = await turn.onToolCall(invocation);
              } catch (err) {
                output = {
                  status: "error",
                  error: err instanceof Error ? err.message : String(err),
                };
              }
            }
            if (this.ws && !this.closed && this.ws.readyState === 1) {
              const replyFrames = this.protocol.encodeToolReply(
                invocation.callId,
                typeof output === "string" ? output : JSON.stringify(output),
              );
              for (const frame of replyFrames) {
                this.ws.send(JSON.stringify(frame));
              }
            }
          })().finally(() => {
            if (!turn.settled && turn.awaitingPostToolResponse) {
              // Give Doubao time to either chain another tool call (e.g., list -> control)
              // or speak its follow-up answer after receiving the tool reply.
              this.scheduleTurnSettle(turn, turn.paceMs === 0 ? 400 : 6_000);
            }
          });
          turn.pendingToolPromises.push(p);
        }
        break;
      }
      case "audio_done":
      case "response_done": {
        if (turn.mode === "user_audio" && turn.audioInputFinishedAt === undefined) {
          // Never let a trailing `response.done` / `audio.done` from the prior turn
          // prematurely settle an in-progress user utterance while PCM is still streaming.
          break;
        }
        if (parsed.kind === "response_done" && turn.awaitingPostToolResponse) {
          // Ignore the tool-call turn's `response.done` so Doubao can emit post-tool audio or chained tool calls.
          break;
        }
        // Doubao signals end of spoken turn via `audio_done`; wait briefly for any in-flight tool callback or trailing frame.
        this.scheduleTurnSettle(
          turn,
          turn.mode === "proactive_speech" ? 250 : turn.paceMs === 0 ? 150 : 750,
        );
        break;
      }
      default:
        break;
    }
  }

  async runAudioTurn(options: {
    readonly pcm16k: Buffer;
    readonly onToolCall?: (call: DoubaoToolInvocation) => Promise<unknown>;
    readonly silenceTailMs?: number;
    readonly turnTimeoutMs?: number;
    readonly paceMs?: number;
    readonly traceContext?: TraceContext;
  }): Promise<DoubaoAudioTurnResult> {
    return this.runSerializedTurn(() => this.runAudioTurnInternal(options));
  }

  private async runAudioTurnInternal(options: {
    readonly pcm16k: Buffer;
    readonly onToolCall?: (call: DoubaoToolInvocation) => Promise<unknown>;
    readonly silenceTailMs?: number;
    readonly turnTimeoutMs?: number;
    readonly paceMs?: number;
    readonly traceContext?: TraceContext;
  }): Promise<DoubaoAudioTurnResult> {
    if (!this.ws || this.closed || this.ws.readyState !== 1) {
      throw new DoubaoInfraWsError("Doubao WebSocket is not open");
    }

    const startedAt = Date.now();
    const silenceTailMs = options.silenceTailMs ?? 2_800;
    const paceMs = options.paceMs ?? PCM_STREAM_PACE_MS;
    const turnTimeoutMs = options.turnTimeoutMs ?? 30_000;
    const span = this.tracer?.start(
      "voice.doubao.audio_turn",
      "generation",
      options.traceContext ?? this.rootTraceContext,
      {
        "langfuse.observation.model.name": `doubao-duplex-v3-${this.protocol.model}`,
        "voice.channel": "doubao_duplex_v3_realtime",
        "voice.pcm_in_bytes": options.pcm16k.byteLength,
        "voice.pcm_in_duration_ms": Math.round(options.pcm16k.byteLength / 32),
      },
    );

    let turnState!: ActiveTurnState;
    const turnAbort = new AbortController();
    const turnDone = new Promise<void>((resolve, reject) => {
      turnState = {
        mode: "user_audio",
        startedAt,
        paceMs,
        abortController: turnAbort,
        asrFinal: "",
        asrLatest: "",
        textBuf: "",
        textDone: "",
        audioOutBytes: 0,
        audioChunks: 0,
        toolCalls: [],
        pendingToolPromises: [],
        awaitingPostToolResponse: false,
        onToolCall: options.onToolCall,
        sawResponseOrAudio: false,
        settled: false,
        resolve,
        reject,
      };
      this.activeTurn = turnState;

      turnState.timeoutTimer = setTimeout(() => {
        if (!turnState.settled) {
          if (turnState.sawResponseOrAudio || turnState.asrFinal || turnState.asrLatest || turnState.toolCalls.length > 0) {
            void this.tryFinalizeTurn(turnState);
          } else {
            this.failActiveTurn(
              new DoubaoInfraWsError(
                `Doubao audio turn timed out after ${turnTimeoutMs}ms with no response`,
              ),
            );
          }
        }
      }, turnTimeoutMs);
      (turnState.timeoutTimer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
    });
    // Attach a no-op rejection handler immediately so a WebSocket disconnect/error
    // during async PCM/silence streaming never becomes an unhandledRejection before `await turnDone`.
    turnDone.catch(() => {});

    try {
      // Stream real 16kHz PCM speech frames at microphone cadence, then continuously pump 40ms
      // silence frames until the turn fully settles (matching live-tick.ts full-duplex mic capture
      // so Doubao always receives audio clock ticks after tool replies to chain tools or speak).
      for (let off = 0; off < options.pcm16k.byteLength; off += PCM_FRAME_BYTES_40MS) {
        if (this.closed || !this.ws || this.ws.readyState !== 1 || turnState.settled || turnAbort.signal.aborted) break;
        const chunk = options.pcm16k.subarray(
          off,
          Math.min(options.pcm16k.byteLength, off + PCM_FRAME_BYTES_40MS),
        );
        this.ws.send(JSON.stringify(this.protocol.encodeAudioAppend(chunk)));
        if (paceMs > 0) {
          await sleepAbortable(paceMs, turnAbort.signal);
        }
      }
      turnState.audioInputFinishedAt = Date.now();

      if (paceMs > 0) {
        const maxSilenceDeadline = Date.now() + Math.max(silenceTailMs, turnTimeoutMs - 1_500);
        while (
          !this.closed &&
          this.ws &&
          this.ws.readyState === 1 &&
          !turnState.settled &&
          !turnAbort.signal.aborted &&
          Date.now() < maxSilenceDeadline
        ) {
          this.ws.send(JSON.stringify(this.protocol.encodeAudioAppend(SILENCE_FRAME_40MS)));
          await sleepAbortable(paceMs, turnAbort.signal);
        }
      } else if (silenceTailMs > 0) {
        const silenceFrames = Math.ceil((silenceTailMs * 32) / PCM_FRAME_BYTES_40MS);
        for (let i = 0; i < silenceFrames; i++) {
          if (this.closed || !this.ws || this.ws.readyState !== 1 || turnState.settled || turnAbort.signal.aborted) break;
          this.ws.send(JSON.stringify(this.protocol.encodeAudioAppend(SILENCE_FRAME_40MS)));
        }
      }
      await turnDone;

      const result: DoubaoAudioTurnResult = {
        asrTranscript: (turnState.asrFinal || turnState.asrLatest).trim(),
        assistantText: (turnState.textDone || turnState.textBuf).trim(),
        toolCalls: [...turnState.toolCalls],
        audioOutBytes: turnState.audioOutBytes,
        audioChunks: turnState.audioChunks,
        ...(turnState.firstAudioMs !== undefined ? { firstAudioMs: turnState.firstAudioMs } : {}),
        latencyMs: Date.now() - startedAt,
      };
      span?.end({
        "voice.asr_transcript": result.asrTranscript,
        "voice.doubao_audio_out_bytes": result.audioOutBytes,
        ...(result.firstAudioMs !== undefined ? { "voice.first_audio_ms": result.firstAudioMs } : {}),
        "langfuse.observation.output": {
          asrTranscript: result.asrTranscript,
          assistantText: result.assistantText,
          toolCalls: result.toolCalls.map((c) => ({ name: c.name, args: c.arguments })),
          audioOutBytes: result.audioOutBytes,
          firstAudioMs: result.firstAudioMs,
        },
      });
      return result;
    } catch (err) {
      span?.end({
        "langfuse.observation.level": "ERROR",
        "langfuse.observation.status_message": err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  /**
   * Sends a proactive spoken announcement via `speech_text_buffer.commit` on the live
   * Doubao Duplex V3 Realtime session and measures real 24kHz PCM bytes & first-audio latency.
   */
  async speakProactive(options: {
    readonly noticeId: string;
    readonly spokenText: string;
    readonly timeoutMs?: number;
    readonly traceContext?: TraceContext;
  }): Promise<ProactiveSpeakOutcome> {
    return this.runSerializedTurn(() => this.speakProactiveInternal(options));
  }

  private async speakProactiveInternal(options: {
    readonly noticeId: string;
    readonly spokenText: string;
    readonly timeoutMs?: number;
    readonly traceContext?: TraceContext;
  }): Promise<ProactiveSpeakOutcome> {
    if (!this.ws || this.closed || this.ws.readyState !== 1) {
      return {
        completed: false,
        channel: "active_session",
        interruptedReason: "doubao_ws_closed",
        error: {
          stage: "eval.doubao.ws",
          code: "ERR_INFRA_VOICE_WS",
          reason: "Doubao Realtime WebSocket is closed before proactive speech delivery",
        },
        deliveryEvidence: {
          noticeId: options.noticeId,
          pcmBytesEnqueued: 0,
          audioChunks: 0,
          naturalDrain: false,
          silentCompletion: false,
          interruptedReason: "doubao_ws_closed",
        },
      };
    }

    const startedAt = Date.now();
    const span = this.tracer?.start(
      "voice.doubao.proactive_speak",
      "generation",
      options.traceContext ?? this.rootTraceContext,
      {
        "langfuse.observation.model.name": `doubao-duplex-v3-${this.protocol.model}`,
        "voice.channel": "doubao_duplex_v3_realtime",
        "voice.notice_id": options.noticeId,
        "langfuse.observation.input": { spokenText: options.spokenText },
      },
    );

    let turnState!: ActiveTurnState;
    const turnAbort = new AbortController();
    const turnDone = new Promise<void>((resolve, reject) => {
      turnState = {
        mode: "proactive_speech",
        startedAt,
        paceMs: 0,
        abortController: turnAbort,
        asrFinal: "",
        asrLatest: "",
        textBuf: "",
        textDone: "",
        audioOutBytes: 0,
        audioChunks: 0,
        toolCalls: [],
        pendingToolPromises: [],
        awaitingPostToolResponse: false,
        sawResponseOrAudio: false,
        settled: false,
        resolve,
        reject,
      };
      this.activeTurn = turnState;

      turnState.timeoutTimer = setTimeout(() => {
        if (!turnState.settled) {
          void this.tryFinalizeTurn(turnState);
        }
      }, options.timeoutMs ?? 15_000);
      (turnState.timeoutTimer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
    });
    turnDone.catch(() => {});

    try {
      const frames = this.protocol.encodeProactiveSpeech({ spokenText: options.spokenText });
      for (const frame of frames) {
        this.ws.send(JSON.stringify(frame));
      }
      await turnDone;

      const drainedMs = Date.now() - startedAt;
      const silentCompletion = turnState.audioOutBytes === 0;
      const evidence: ProactiveSpeechEvidence = {
        noticeId: options.noticeId,
        pcmBytesEnqueued: turnState.audioOutBytes,
        audioChunks: turnState.audioChunks,
        ...(turnState.firstAudioMs !== undefined ? { firstAudioMs: turnState.firstAudioMs } : {}),
        drainedMs,
        naturalDrain: !silentCompletion,
        silentCompletion,
        ...(silentCompletion ? { interruptedReason: "empty_audio_stream" } : {}),
      };
      span?.end({
        "voice.doubao_audio_out_bytes": turnState.audioOutBytes,
        ...(turnState.firstAudioMs !== undefined ? { "voice.first_audio_ms": turnState.firstAudioMs } : {}),
        "proactive.silent_completion": silentCompletion,
        ...(silentCompletion
          ? {
              "langfuse.observation.level": "ERROR",
              "langfuse.observation.status_message": "Doubao proactive speech produced 0 PCM bytes",
            }
          : {}),
        "langfuse.observation.output": {
          spokenText: turnState.textDone || turnState.textBuf || options.spokenText,
          deliveryEvidence: evidence,
        },
      });
      if (silentCompletion) {
        return {
          completed: false,
          channel: "active_session",
          interruptedReason: "empty_audio_stream",
          error: {
            stage: "voice.doubao.proactive",
            code: "ERR_TTS_EMPTY_AUDIO",
            reason: "Doubao proactive speech completed without emitting playable PCM audio",
          },
          deliveryEvidence: evidence,
        };
      }
      return {
        completed: true,
        channel: "active_session",
        deliveryEvidence: evidence,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      span?.end({
        "langfuse.observation.level": "ERROR",
        "langfuse.observation.status_message": msg,
      });
      return {
        completed: false,
        channel: "active_session",
        interruptedReason: "doubao_ws_error",
        error: {
          stage: "eval.doubao.ws",
          code: "ERR_INFRA_VOICE_WS",
          reason: msg,
        },
        deliveryEvidence: {
          noticeId: options.noticeId,
          pcmBytesEnqueued: turnState.audioOutBytes,
          audioChunks: turnState.audioChunks,
          naturalDrain: false,
          silentCompletion: false,
          interruptedReason: "doubao_ws_error",
        },
      };
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.activeTurn && !this.activeTurn.settled) {
      this.failActiveTurn(new DoubaoInfraWsError("Doubao Realtime client closed"));
    }
    try {
      if (this.ws && this.ws.readyState === 1) {
        const closeFrame = this.protocol.encodeSessionClose?.();
        if (closeFrame) this.ws.send(JSON.stringify(closeFrame));
      }
    } catch {
      // ignore
    }
    this.ws?.close();
  }
}
