import type { RealtimeProtocolAdapter } from "../voice/realtime-protocol.js";
import type { LangfuseTracer, Observation, TraceContext } from "./langfuse.js";

interface Socket {
  readonly closeCode?: number | null;
  readonly closeReason?: string | null;
  read(): Promise<string | Uint8Array | null>;
  write(value: string | Uint8Array): Promise<void>;
  close(): Promise<void>;
}
export interface VoiceConversationMessage {
  role: "user" | "assistant";
  content: string;
}
export interface ObservedVoiceSocket extends Socket {
  finalizeSession(reason?: string, failure?: VoiceSessionFailure): void;
  getToolTraceContext(callId: string): TraceContext | undefined;
  recordToolOutput(callId: string, output: unknown): TraceContext | undefined;
  takeContinuationContext(responseId: string, callIds: string[]): TraceContext | undefined;
  setResponseTraceContext(context?: TraceContext, callIds?: string[]): () => void;
}
export interface VoiceSessionFailure {
  stage: string;
  code?: string;
  message: string;
}
const bytes = (base64: string) => Math.max(0, Math.floor(base64.length * 3 / 4) - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0));

/** The socket seam folds frame traffic into one observation per user turn/response. */
export function observeVoiceSocket(socket: Socket, options: {
  tracer: LangfuseTracer;
  protocol: RealtimeProtocolAdapter;
  sessionId: string;
  fromWakeWord: boolean;
  connectStartedAt?: number;
  /** Completed transcripts, in turn order, also collected when export is disabled. */
  onConversation?: (messages: VoiceConversationMessage[]) => void;
}): ObservedVoiceSocket {
  const { tracer, protocol } = options;
  const started = options.connectStartedAt ?? Date.now();
  const root = tracer.start("voice.session", "span", { traceId: "", traceName: "voice.session", sessionId: options.sessionId }, {}, started);
  const handshake = tracer.start("realtime.handshake", "span", root.context, { "langfuse.observation.input": { providerId: protocol.providerId, model: protocol.model } }, started);
  let ready = false, closed = false, turns = 0, tools = 0;
  type Turn = { observation: Observation; order: number; frames: number; bytes: number; transcript: string; itemId?: string };
  let turn: Turn | undefined;
  const pendingTurns: Turn[] = [];
  type Reply = {
    id: string; observation: Observation; startedAt: number; order: number; turnOrder: number;
    firstAudio: number; frames: number; bytes: number; text: string; requestedSpeech: string;
  };
  const replies = new Map<string, Reply>();
  let currentReply: Reply | undefined;
  let nextResponseContext: TraceContext | undefined;
  let continuationIds: string[] | undefined;
  let sessionError: string | undefined;
  let cancelRequest: { eventId?: string; observation: Observation; reply?: Reply } | undefined;
  const transcripts: string[] = [], assistantTranscripts: string[] = [];
  const conversation: Array<{ role: "user" | "assistant"; content: string; order: number }> = [];
  const publishConversation = () => options.onConversation?.(
    [...conversation].sort((left, right) => left.order - right.order).map(({ role, content }) => ({ role, content })),
  );
  let eventOrder = 0;
  let latestTurnOrder = 0;
  let turnNumber = 0;
  const turnsById = new Map<string, Turn>();
  let pendingReplyTurn: Turn | undefined;
  const identifyTurn = (target: Turn, id?: string) => {
    if (id) {
      target.itemId = id;
      turnsById.set(id, target);
    }
  };
  const beginUserTurn = (id?: string) => {
    const observation = tracer.start("realtime.user_turn", "span", root.context, {
      "langfuse.observation.metadata.turn": ++turnNumber,
    });
    turn = { observation, order: ++eventOrder, frames: 0, bytes: 0, transcript: "" };
    latestTurnOrder = turn.order;
    identifyTurn(turn, id);
    pendingReplyTurn = turn;
  };
  const completedTurns = new Set<number>();
  const pendingResponses: Array<{ turnOrder: number; end: () => void }> = [];
  const flushResponses = () => {
    for (let index = 0; index < pendingResponses.length;) {
      if (pendingResponses[index].turnOrder && !completedTurns.has(pendingResponses[index].turnOrder)) { index++; continue; }
      pendingResponses.splice(index, 1)[0].end();
    }
  };
  const toolSpans = new Map<string, Observation>();
  const responseTools = new Map<string, { model: TraceContext; calls: Map<string, TraceContext> }>();
  const seenToolCalls = new Set<string>();
  const recordToolOutput = (callId: string, output: unknown): TraceContext | undefined => {
    const span = toolSpans.get(callId);
    if (!span) return;
    span.end({ "langfuse.observation.output": output });
    toolSpans.delete(callId);
    return span.context;
  };
  const finishTurn = (target: Turn, transcript?: string) => {
    const text = transcript || target.transcript;
    if (text) {
      transcripts.push(text);
      conversation.push({ role: "user", content: text, order: target.order });
    }
    target.observation.end({
      "langfuse.observation.output": text,
      "langfuse.observation.metadata.inputFrames": target.frames,
      "langfuse.observation.metadata.inputBytes": target.bytes,
      "langfuse.observation.metadata.audioDurationMs": target.frames * 20,
    });
    completedTurns.add(target.order);
    flushResponses();
    publishConversation();
    turns++;
  };
  const parkTurn = (itemId?: string) => {
    if (!turn) {
      if (itemId && pendingTurns.length) identifyTurn(pendingTurns[pendingTurns.length - 1], itemId);
      return;
    }
    identifyTurn(turn, itemId);
    pendingTurns.push(turn);
    turn = undefined;
    if (pendingTurns.length > 32) finishTurn(pendingTurns.shift()!);
  };
  const finishTranscript = (transcript: string, itemId?: string) => {
    const index = itemId ? pendingTurns.findIndex((item) => item.itemId === itemId) : -1;
    let target: Turn | undefined;
    if (index >= 0) target = pendingTurns.splice(index, 1)[0];
    else if (itemId && turn?.itemId === itemId) target = turn;
    else target = pendingTurns.shift() ?? turn;
    if (target === turn) turn = undefined;
    if (target) { identifyTurn(target, itemId); finishTurn(target, transcript); }
    else if (transcript) {
      transcripts.push(transcript);
      const order = latestTurnOrder && !completedTurns.has(latestTurnOrder) ? latestTurnOrder : ++eventOrder;
      conversation.push({ role: "user", content: transcript, order });
      completedTurns.add(order);
      flushResponses();
      publishConversation();
    }
  };
  // Provider IDs keep overlapping audio, tool batches and cancellations on their originating response.
  const ensureResponse = (id = "", turnId?: string): Reply => {
    const known = id ? replies.get(id) : currentReply;
    if (known) return known;
    const anonymous = replies.get("");
    if (id && anonymous) {
      replies.delete("");
      anonymous.id = id;
      replies.set(id, anonymous);
      return anonymous;
    }
    const source = turnId ? turnsById.get(turnId) ?? (!pendingReplyTurn?.itemId ? pendingReplyTurn : undefined) : pendingReplyTurn;
    const startedAt = Date.now();
    const observation = tracer.start("realtime.response", "generation", nextResponseContext ?? source?.observation.context ?? root.context, {
      "langfuse.observation.model.name": protocol.model,
      "langfuse.observation.metadata.voiceSessionTraceId": root.context.traceId,
      "langfuse.observation.metadata.inputKind": "observed_transcripts",
      ...(id ? { "langfuse.observation.metadata.responseId": id } : {}),
      ...(nextResponseContext && continuationIds ? { "langfuse.observation.metadata.sourceCallIds": continuationIds } : {}),
    }, startedAt);
    if (!nextResponseContext && source === pendingReplyTurn) pendingReplyTurn = undefined;
    nextResponseContext = undefined;
    continuationIds = undefined;
    const reply: Reply = { id, observation, startedAt, order: ++eventOrder, turnOrder: source?.order ?? latestTurnOrder,
      firstAudio: 0, frames: 0, bytes: 0, text: "", requestedSpeech: "" };
    replies.set(id, reply);
    currentReply = reply;
    return reply;
  };
  const findReply = (id?: string) => id ? replies.get(id) ?? replies.get("") : currentReply;
  const finishResponse = (reply: Reply | undefined, end: { cancelled?: boolean; code?: string; error?: string; stage?: string; usage?: Record<string, number>; interrupted?: boolean } = {}) => {
    if (!reply) return;
    const { observation, order, turnOrder, requestedSpeech, startedAt, firstAudio: completedAt, frames, bytes: outputBytes } = reply;
    const { cancelled = false, code: statusCode, error, stage: failureStage, usage } = end;
    replies.delete(reply.id);
    if (currentReply === reply) currentReply = [...replies.values()].at(-1);
    const output = reply.text || (frames > 0 ? requestedSpeech : "");
    const finishedAt = Date.now();
    if (output) {
      assistantTranscripts.push(output);
      conversation.push({ role: "assistant", content: output, order });
    }
    pendingResponses.push({ turnOrder, end: () => {
      const input = conversation.filter((message) => message.order < order).sort((left, right) => left.order - right.order)
        .map(({ role, content }) => ({ role, content }));
      observation.end({
        "langfuse.observation.input": input,
        "langfuse.observation.output": output ? [{ role: "assistant", content: output }] : [],
        ...(requestedSpeech ? { "langfuse.observation.metadata.requestedSpeech": requestedSpeech } : {}),
        ...(completedAt ? { "langfuse.observation.completion_start_time": completedAt, "langfuse.observation.metadata.ttfaMs": completedAt - startedAt } : {}),
        ...(usage ? { "langfuse.observation.usage_details": usage } : {}),
        "langfuse.observation.metadata.outputFrames": frames,
        "langfuse.observation.metadata.outputBytes": outputBytes,
        "langfuse.observation.metadata.audioDurationMs": Math.round(outputBytes / 48),
        "langfuse.observation.metadata.cancelled": cancelled,
        ...(end.interrupted ? { "langfuse.observation.metadata.interrupted": true } : {}),
        ...(error ? { "langfuse.observation.level": "ERROR", "langfuse.observation.status_message": error } : {}),
        ...(statusCode ? { "langfuse.observation.metadata.statusCode": statusCode } : {}),
        ...(failureStage ? { "langfuse.observation.metadata.failureStage": failureStage } : {}),
      }, finishedAt);
    } });
    flushResponses();
    publishConversation();
  };
  const finalizeSession = (reason = "close", failure?: VoiceSessionFailure) => {
    if (closed) return;
    closed = true;
    const failureAttributes = failure ? {
      "langfuse.observation.level": "ERROR",
      "langfuse.observation.status_message": failure.message,
      "langfuse.observation.metadata.failureStage": failure.stage,
      ...(failure.code ? { "langfuse.observation.metadata.errorCode": failure.code } : {}),
    } : {};
    if (failure) {
      sessionError = failure.message;
      tracer.start("realtime.error", "span", root.context).end(failureAttributes);
    }
    if (!ready) handshake.end({ "langfuse.observation.metadata.handshakeMs": Date.now() - started, ...failureAttributes });
    if (turn) finishTurn(turn);
    turn = undefined;
    for (const pending of pendingTurns) finishTurn(pending);
    pendingTurns.length = 0;
    for (const reply of replies.values()) finishResponse(reply, { code: failure?.code, error: failure?.message, stage: failure?.stage, interrupted: !failure });
    cancelRequest?.observation.end({ "langfuse.observation.output": { status: "interrupted" } });
    cancelRequest = undefined;
    for (const pending of pendingResponses) pending.end();
    pendingResponses.length = 0;
    for (const span of toolSpans.values()) span.end({ "langfuse.observation.output": { status: "interrupted" } });
    toolSpans.clear();
    responseTools.clear();
    turnsById.clear();
    conversation.sort((left, right) => left.order - right.order);
    const messages = conversation.map(({ role, content }) => ({ role, content }));
    const lastIsAssistant = messages.at(-1)?.role === "assistant";
    root.end({
      ...(sessionError ? { "langfuse.observation.level": "ERROR", "langfuse.observation.status_message": sessionError } : {}),
      ...failureAttributes,
      "langfuse.observation.input": lastIsAssistant ? messages.slice(0, -1) : messages,
      "langfuse.observation.output": lastIsAssistant ? [messages[messages.length - 1]] : [],
      "langfuse.observation.metadata.userTranscripts": transcripts,
      "langfuse.observation.metadata.inputKind": "observed_transcripts",
      "langfuse.observation.metadata.assistantTranscripts": assistantTranscripts,
      "langfuse.observation.metadata.turnsCount": turns,
      "langfuse.observation.metadata.toolCallsCount": tools,
      "langfuse.observation.metadata.closeReason": reason,
      "langfuse.observation.metadata.providerId": protocol.providerId,
      "langfuse.observation.metadata.model": protocol.model,
      "langfuse.observation.metadata.fromWakeWord": options.fromWakeWord,
    });
  };
  return {
    get closeCode() { return socket.closeCode; },
    get closeReason() { return socket.closeReason; },
    finalizeSession,
    getToolTraceContext: (callId) => toolSpans.get(callId)?.context,
    recordToolOutput,
    takeContinuationContext: (responseId, callIds) => {
      const batch = responseTools.get(responseId);
      responseTools.delete(responseId);
      return callIds.length === 1 ? batch?.calls.get(callIds[0]) : batch?.model;
    },
    setResponseTraceContext: (context, callIds) => {
      nextResponseContext = context;
      continuationIds = callIds;
      return () => {
        if (nextResponseContext === context) {
          nextResponseContext = undefined;
          continuationIds = undefined;
        }
      };
    },
    async read() {
      const raw = await socket.read();
      if (raw === null || closed) return raw;
      let event: Record<string, unknown> | Uint8Array;
      if (raw instanceof Uint8Array) {
        event = raw;
      } else if (typeof raw === "string") {
        try { event = JSON.parse(raw); } catch { return raw; }
      } else {
        return raw;
      }
      const normalized = protocol.parseServerEvent(event);
      switch (normalized.kind) {
        case "session_ready":
          if (!ready) { ready = true; handshake.end({ "langfuse.observation.metadata.handshakeMs": Date.now() - started }); }
          break;
        case "user_speech_started":
          if (!turn) beginUserTurn(normalized.itemId);
          break;
        case "user_transcription_started":
          if (!turn && !pendingTurns.length) beginUserTurn(normalized.itemId);
          break;
        case "user_transcription_update": {
          const target = (normalized.itemId && pendingTurns.find((item) => item.itemId === normalized.itemId)) || turn || pendingTurns[pendingTurns.length - 1];
          if (target) target.transcript = normalized.text;
          break;
        }
        case "user_speech_stopped":
          if (normalized.transcriptionFinal || normalized.transcript) finishTranscript(normalized.transcript || "", normalized.itemId);
          else parkTurn(normalized.itemId);
          break;
        case "user_transcription_failed": finishTranscript("", normalized.itemId); break;
        case "response_started":
        case "audio_started":
          parkTurn();
          ensureResponse(normalized.responseId, normalized.turnId);
          break;
        case "audio_delta": {
          const reply = ensureResponse(normalized.responseId, normalized.turnId);
          if (!reply.firstAudio) reply.firstAudio = Date.now();
          reply.frames++;
          reply.bytes += normalized.pcmBytes ? normalized.pcmBytes.byteLength : bytes(normalized.pcmBase64);
          break;
        }
        case "text_delta": {
          const reply = ensureResponse(normalized.responseId, normalized.turnId);
          reply.text = normalized.snapshot ? normalized.delta : reply.text + normalized.delta;
          break;
        }
        case "text_done": ensureResponse(normalized.responseId, normalized.turnId).text = normalized.text; break;
        case "tool_calls":
          for (const call of normalized.calls) {
            if (!call.callId || seenToolCalls.has(call.callId)) continue;
            seenToolCalls.add(call.callId);
            const model = ensureResponse(normalized.responseId, normalized.turnId).observation.context;
            const span = tracer.start("realtime.tool_call", "tool", model, {
              "langfuse.observation.input": { name: call.name, arguments: call.argumentsJson },
              "langfuse.observation.metadata.callId": call.callId,
              "langfuse.observation.metadata.responseId": normalized.responseId,
            });
            toolSpans.set(call.callId, span);
            if (protocol.providerId !== "doubao") {
              const batch = responseTools.get(normalized.responseId) ?? { model, calls: new Map<string, TraceContext>() };
              batch.calls.set(call.callId, span.context);
              responseTools.set(normalized.responseId, batch);
            }
            tools++;
          }
          if (normalized.final) finishResponse(findReply(normalized.responseId));
          break;
        case "audio_stop":
        case "response_cancelled": {
          const reply = findReply(normalized.responseId);
          tracer.start("realtime.interruption", "span", reply?.observation.context ?? root.context, {
            "langfuse.observation.input": event,
            "langfuse.observation.metadata.stage": `provider.${normalized.kind}`,
            "langfuse.observation.metadata.responseId": normalized.responseId,
            "langfuse.observation.metadata.turnId": normalized.turnId,
            "langfuse.observation.metadata.reason": normalized.reason,
          }).end();
          if (normalized.kind === "audio_stop") break;
          if (reply && normalized.text && !reply.text) reply.text = normalized.text;
          finishResponse(reply, { cancelled: true, code: normalized.reason });
          if (cancelRequest && cancelRequest.reply === reply) {
            cancelRequest.observation.end({ "langfuse.observation.output": event });
            cancelRequest = undefined;
          }
          break;
        }
        case "response_done": finishResponse(findReply(normalized.responseId), { usage: normalized.usage }); break;
        case "error":
          // LiveVoiceSession treats a matching cancel error as its cancellation receipt.
          if (normalized.clientEventId && normalized.clientEventId === cancelRequest?.eventId) {
            const cancelRequestReply = cancelRequest.reply;
            cancelRequest.observation.end({ "langfuse.observation.output": event });
            cancelRequest = undefined;
            finishResponse(cancelRequestReply, { cancelled: true });
            break;
          }
          sessionError = normalized.message;
          const failedReply = findReply(normalized.responseId) ?? (nextResponseContext ? ensureResponse(normalized.responseId) : undefined);
          if (failedReply) finishResponse(failedReply, { code: normalized.code, error: normalized.message, stage: "provider.error" });
          else tracer.start("realtime.error", "span", root.context, { "langfuse.observation.input": event }).end({
            "langfuse.observation.level": "ERROR", "langfuse.observation.status_message": normalized.message,
          });
          if (!ready) handshake.end({ "langfuse.observation.level": "ERROR", "langfuse.observation.status_message": normalized.message });
          break;
      }
      return raw;
    },
    async write(value) {
      await socket.write(value);
      if (!closed) {
        if (value instanceof Uint8Array) {
          if (turn) {
            turn.frames++;
            turn.bytes += value.byteLength;
          }
          return;
        }
        try {
          const event = JSON.parse(value);
          const frameType = String(event.type || event.action || "");
          if (frameType === "response.cancel") {
            cancelRequest?.observation.end({ "langfuse.observation.output": { status: "superseded" } });
            const reply = findReply(event.response_id || event.run_id);
            cancelRequest = { eventId: event.event_id, reply, observation: tracer.start("realtime.cancel", "span", reply?.observation.context ?? root.context, { "langfuse.observation.input": event }) };
          }
          if (frameType === "session.create" || frameType === "session.update") {
            tracer.start("realtime.context", "span", root.context, { "langfuse.observation.input": event }).end();
          }
          if (frameType === "speech_text_buffer.commit" && typeof event.text === "string" && event.text.trim()) {
            ensureResponse().requestedSpeech = event.text;
          }
          if (frameType === "session.commentary.append" && typeof event.content === "string" && event.content.trim()) {
            ensureResponse().requestedSpeech = event.content;
          }
          if (frameType === "response.create") {
            const requested =
              typeof event.response?.speech === "string" && event.response.speech.trim()
                ? event.response.speech
                : typeof event.response?.instructions === "string" && event.response.instructions.trim()
                  ? event.response.instructions
                  : "";
            if (requested) {
              ensureResponse().requestedSpeech = requested;
            }
          }
          if (frameType === "input_audio_buffer.append" && typeof event.audio === "string") {
            if (turn) {
              turn.frames++;
              turn.bytes += bytes(event.audio);
            }
          }
          if (frameType === "conversation.item.create") {
            const callId = String(event.item?.call_id || event.items?.[0]?.call_id || "");
            recordToolOutput(callId, event.item?.output ?? event.items?.[0]?.content);
          }
        } catch { /* Socket owns malformed frame errors. */ }
      }
    },
    async close() { finalizeSession(); await socket.close(); },
  };
}
