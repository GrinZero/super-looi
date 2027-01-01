import type { SessionRuntime } from "./live-session.js";
import type { VoiceProactiveNotice } from "./types.js";

const MAX_NOTICE_QUEUE = 8;

export function resolveSpokenNotice(
  this: SessionRuntime,
  notice: VoiceProactiveNotice | undefined,
  result: {
    readonly completed: boolean;
    readonly interruptedReason?: string;
    readonly error?: import("@super-looi/runtime/proactive").ProactiveFailure;
    readonly deliveryEvidence?: import("@super-looi/runtime/proactive").ProactiveSpeechEvidence;
  },
): void {
  if (!notice || !notice.onResult || this.resolvedNoticeCallbacks.has(notice)) return;
  this.resolvedNoticeCallbacks.add(notice);
  try {
    notice.onResult(result);
  } catch {
    // Isolate plugin callback exceptions.
  }
}

export function enqueueNotice(this: SessionRuntime, notice: VoiceProactiveNotice): void {
  if (this.disposed || !notice.spokenText.trim()) {
    this.resolveSpokenNotice(notice, {
      completed: false,
      interruptedReason: this.disposed ? "session_disposed" : "empty_speech",
    });
    return;
  }
  if (this.seenNoticeIds.has(notice.id)) {
    this.resolveSpokenNotice(notice, {
      completed: false,
      interruptedReason: "duplicate_notice_id",
    });
    return;
  }
  if (notice.respectQuietHours && this.options.isQuietHoursNow?.()) {
    if (notice.contextNote) {
      this.updateContextNote(notice.contextNote, true);
    }
    if (this.phase !== "speaking" && !this.responseInProgress) {
      this.audioPipeline.clearOutput(this.options.audio);
      this.options.onAudioLevel?.(0);
    }
    this.resolveSpokenNotice(notice, {
      completed: false,
      interruptedReason: "quiet_hours_suppressed",
    });
    return;
  }
  if (this.seenNoticeIds.size >= 128) {
    const oldest = this.seenNoticeIds.values().next().value;
    if (oldest !== undefined) this.seenNoticeIds.delete(oldest);
  }
  this.seenNoticeIds.add(notice.id);
  if (this.noticeQueue.length >= MAX_NOTICE_QUEUE) {
    const evicted = this.noticeQueue.shift();
    this.resolveSpokenNotice(evicted, {
      completed: false,
      interruptedReason: "queue_overflow",
    });
  }
  if (notice.delivery === "interrupt") {
    this.noticeQueue.unshift(notice);
    const wasAwaitingUnstartedResponse =
      this.turnActivity === "awaiting_reply" &&
      !this.responseInProgress &&
      !this.dispatchingNotice;
    if (
      this.phase === "speaking" ||
      this.responseInProgress ||
      this.dispatchingNotice ||
      wasAwaitingUnstartedResponse ||
      this.audioPipeline.bufferedOutputBytes > 0 ||
      this.options.audio.status().queuedPlaybackMs > 0
    ) {
      this.applyInterrupt("manual", { preservePluginServo: true });
    }
    if (wasAwaitingUnstartedResponse) {
      this.pendingAutoResponseCancel = true;
    }
    if (!this.discardOutput && this.turnActivity !== "user_speaking" && this.toolsRunning === 0) {
      this.turnActivity = "waiting_user";
      this.flushNoticeIfIdle();
    }
    return;
  }
  this.noticeQueue.push(notice);
  this.flushNoticeIfIdle();
}

export function cancelNotice(
  this: SessionRuntime,
  notice: VoiceProactiveNotice,
  interruptedReason = "speech_cancelled",
  failure?: import("@super-looi/runtime/proactive").ProactiveFailure,
): void {
  const queuedIndex = this.noticeQueue.indexOf(notice);
  if (queuedIndex >= 0) {
    this.noticeQueue.splice(queuedIndex, 1);
    this.resolveSpokenNotice(notice, {
      completed: false,
      interruptedReason,
      ...(failure
        ? {
            error: failure,
            deliveryEvidence: {
              noticeId: notice.id,
              pcmBytesEnqueued: 0,
              audioChunks: 0,
              naturalDrain: false,
              silentCompletion: false,
              interruptedReason,
            },
          }
        : {}),
    });
    return;
  }
  if (this.activeSpokenNotice !== notice) return;

  const pcmBytes = this.activeSpokenNoticePcmBytes;
  const audioChunks = this.activeSpokenNoticeAudioChunks;
  this.activeSpokenNotice = undefined;
  this.activeSpokenNoticePcmBytes = 0;
  this.activeSpokenNoticeAudioChunks = 0;
  if (this.noticeResponseRequested) {
    const responsePending = !this.responseInProgress && !this.serverResponseDone;
    this.applyInterrupt("manual", { cancelNotice: true, responsePending });
  }
  this.resolveSpokenNotice(notice, {
    completed: false,
    interruptedReason,
    ...(failure
      ? {
          error: failure,
          deliveryEvidence: {
            noticeId: notice.id,
            pcmBytesEnqueued: pcmBytes,
            audioChunks,
            naturalDrain: false,
            silentCompletion: false,
            interruptedReason,
          },
        }
      : {}),
  });
  if (!this.discardOutput && this.turnActivity !== "user_speaking" && this.toolsRunning === 0) {
    this.resumeWaiting();
  }
}

export function takePendingNotices(this: SessionRuntime): VoiceProactiveNotice[] {
  return this.noticeQueue.splice(0);
}

export function canDispatchNotice(this: SessionRuntime): boolean {
  return (
    !this.disposed &&
    Boolean(this.socket) &&
    !this.dispatchingNotice &&
    this.phase === "listening" &&
    this.turnActivity === "waiting_user" &&
    !this.responseInProgress &&
    !this.discardOutput &&
    this.toolsRunning === 0 &&
    !this.transport.hasPendingContinuation &&
    !this.transport.isCreatePending &&
    this.audioPipeline.isDrained(this.options.audio)
  );
}

export function flushNoticeIfIdle(this: SessionRuntime): boolean {
  while (this.canDispatchNotice() && this.noticeQueue.length > 0) {
    const notice = this.noticeQueue.shift()!;
    if (notice.connectionId && notice.connectionId !== this.connectionId) {
      this.resolveSpokenNotice(notice, {
        completed: false,
        interruptedReason: "connection_changed",
      });
      continue;
    }
    if (notice.contextNote) {
      if (!this.options.getContextNote && !notice.skipContextLedger) {
        this.contextNote = notice.contextNote.trim();
      }
      this.agent.instructions = this.renderInstructions();
    }
    if (notice.suppressWhenMuted && this.muted) {
      if (notice.contextNote && this.socket && this.phase !== "connecting") {
        void this.syncInstructions().catch((error) => {
          this.failWithCause("context.update", error);
        });
      }
      this.resolveSpokenNotice(notice, {
        completed: false,
        interruptedReason: "muted_suppressed",
      });
      continue;
    }
    if (notice.respectQuietHours && this.options.isQuietHoursNow?.()) {
      if (notice.contextNote && this.socket && this.phase !== "connecting") {
        void this.syncInstructions().catch((error) => {
          this.failWithCause("context.update", error);
        });
      }
      this.audioPipeline.clearOutput(this.options.audio);
      this.options.onAudioLevel?.(0);
      this.resolveSpokenNotice(notice, {
        completed: false,
        interruptedReason: "quiet_hours_suppressed",
      });
      continue;
    }
    const frames = this.options.protocol.encodeProactiveSpeech({
      spokenText: notice.spokenText,
      instructions:
        notice.contextNote && !(notice.skipContextLedger && this.contextNoteSynced)
          ? this.renderInstructions()
          : undefined,
      verbatim: notice.verbatim,
      interrupt: notice.delivery === "interrupt",
    });
    if (frames.length === 0) {
      this.resolveSpokenNotice(notice, {
        completed: false,
        interruptedReason: "empty_speech",
      });
      continue;
    }

    this.activeSpokenNotice = notice;
    this.activeSpokenNoticePcmBytes = 0;
    this.activeSpokenNoticeAudioChunks = 0;
    if (notice.disallowTools || notice.kind === "iui_choice" || notice.kind === "iui_failure") {
      this.pendingRestrictedNoticeResponse = true;
      this.restrictedUntilNextUserTurn = true;
    }
    this.noticeResponseRequested = false;
    this.noticeResponseFinishedDuringDispatch = false;
    this.serverResponseDone = false;
    this.responseId = "";
    this.turnId = "";
    this.dispatchingNotice = true;
    this.pendingAutoResponseCancel = false;
    this.pauseTurnTimers();
    this.turnActivity = "awaiting_reply";
    this.silenceSince = Date.now();
    this.startAwaitingTimer();

    let speechTriggered = false;
    const delivery = notice.traceContext
      ? this.options.tracer?.start(
          "voice.delivery",
          "span",
          notice.traceContext,
          {
            "langfuse.observation.input": {
              noticeId: notice.id,
              spokenText: notice.spokenText,
              contextNote: notice.contextNote,
              frames,
            },
          },
        )
      : undefined;
    if (delivery) this.socket?.setResponseTraceContext?.(delivery.context);
    void (async () => {
      for (const frame of frames) {
        if (
          this.disposed ||
          this.turnActivity !== "awaiting_reply" ||
          this.discardOutput ||
          this.resolvedNoticeCallbacks.has(notice)
        ) {
          if (this.activeSpokenNotice === notice) {
            this.activeSpokenNotice = undefined;
            this.activeSpokenNoticePcmBytes = 0;
            this.activeSpokenNoticeAudioChunks = 0;
          }
          if (
            !this.disposed &&
            !speechTriggered &&
            !notice.onResult &&
            !this.resolvedNoticeCallbacks.has(notice)
          ) {
            this.noticeQueue.unshift(notice);
          } else {
            this.resolveSpokenNotice(notice, {
              completed: false,
              interruptedReason: this.disposed
                ? "session_disposed"
                : "interrupted_during_send",
            });
          }
          delivery?.end({
            "langfuse.observation.output": {
              status: "interrupted",
              speechTriggered,
            },
          });
          if (delivery) this.socket?.setResponseTraceContext?.();
          return;
        }
        const frameType = (frame as { type?: unknown }).type;
        const frameAction = (frame as { action?: unknown }).action;
        if (
          frameType === "speech_text_buffer.commit" ||
          frameType === "conversation.item.create" ||
          frameAction === "response.create" ||
          frameAction === "session.commentary.append"
        ) {
          speechTriggered = true;
          if (this.options.protocol.providerId === "doubao") {
            this.transcript = notice.spokenText;
            this.transcriptTurnOpen = false;
            this.transcriptResponseId = "";
            this.publish({ transcript: this.transcript });
          }
        }
        if (frame === frames.at(-1)) this.noticeResponseRequested = true;
        await this.send(frame);
      }
      delivery?.end({
        "langfuse.observation.output": {
          status: "sent",
          providerId: this.options.protocol.providerId,
        },
      });
    })()
      .catch((error) => {
        if (this.activeSpokenNotice === notice) {
          this.activeSpokenNotice = undefined;
          this.activeSpokenNoticePcmBytes = 0;
          this.activeSpokenNoticeAudioChunks = 0;
          this.pendingRestrictedNoticeResponse = false;
        }
        const errObj = error && typeof error === "object" ? (error as Record<string, unknown>) : undefined;
        const failure = errObj
          ? {
              stage: typeof errObj.stage === "string" ? errObj.stage : "notice.send",
              code:
                typeof errObj.code === "string" || typeof errObj.code === "number"
                  ? String(errObj.code)
                  : "E_SEND_FAILED",
              reason:
                typeof errObj.reason === "string"
                  ? errObj.reason
                  : error instanceof Error
                    ? error.message
                    : String(error),
            }
          : undefined;
        this.resolveSpokenNotice(notice, {
          completed: false,
          interruptedReason: "send_failed",
          ...(failure ? { error: failure } : {}),
        });
        if (delivery) this.socket?.setResponseTraceContext?.();
        delivery?.end({
          "langfuse.observation.level": "ERROR",
          "langfuse.observation.status_message": String(error),
        });
        this.failWithCause("notice.send", error);
      })
      .finally(() => {
        if (!this.disposed) {
          this.dispatchingNotice = false;
          if (this.noticeResponseFinishedDuringDispatch) {
            this.noticeResponseFinishedDuringDispatch = false;
            if (this.activeSpokenNotice === notice) {
              this.activeSpokenNotice = undefined;
              this.activeSpokenNoticePcmBytes = 0;
              this.activeSpokenNoticeAudioChunks = 0;
              this.resolveSpokenNotice(notice, {
                completed: false,
                interruptedReason: "empty_audio_stream",
                error: {
                  stage: "voice.live.proactive",
                  code: "ERR_TTS_EMPTY_AUDIO",
                  reason: "Realtime proactive response finished during dispatch with 0 playable PCM bytes",
                },
                deliveryEvidence: {
                  noticeId: notice.id,
                  pcmBytesEnqueued: 0,
                  audioChunks: 0,
                  naturalDrain: false,
                  silentCompletion: true,
                  interruptedReason: "empty_audio_stream",
                },
              });
            }
            if (
              this.phase !== "speaking" &&
              this.toolsRunning === 0 &&
              this.turnActivity !== "user_speaking"
            ) {
              this.silenceSince = Date.now();
              this.resumeWaiting();
            }
          } else if (this.turnActivity === "waiting_user") {
            this.flushNoticeIfIdle();
          }
        }
      });
    return true;
  }
  return false;
}
