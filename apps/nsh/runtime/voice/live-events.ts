import type { SessionRuntime } from "./live-session.js";
import type { NormalizedRealtimeEvent } from "./protocol.js";
import { nativeAudioFailure } from "./failure.js";
import { logVoiceDiag } from "./echo-diag.js";

export async function handleEvent(
  this: SessionRuntime,
  normalized: NormalizedRealtimeEvent,
  event: Record<string, unknown> | Uint8Array,
): Promise<boolean> {
  if (this.disposed) return false;
  const responseId = "responseId" in normalized ? normalized.responseId ?? "" : "";
  if (
    responseId && this.cancelledResponses.has(responseId) &&
    (!this.discardOutput || responseId !== this.responseId)
  ) {
    return false;
  }
  if (responseId && responseId !== this.responseId && !this.discardOutput) {
    this.turnId = "";
  }
  if (!this.discardOutput && "turnId" in normalized && normalized.turnId !== undefined) {
    this.turnId = normalized.turnId;
  }

  if (this.discardOutput && this.options.protocol.providerId === "moss") {
    if (normalized.kind === "audio_stop") {
      this.finishResponseCancellation(responseId);
      return false;
    }
    if (normalized.kind === "audio_started" || normalized.kind === "audio_delta") {
      if (responseId) {
        this.flushStoppedPlayback(
          responseId,
          normalized.turnId !== undefined ? normalized.turnId : this.turnId,
        );
        this.finishResponseCancellation(responseId);
      }
      return false;
    }
  }

  if (
    this.purpose === "conversation" && !this.discardOutput && !this.muted &&
    (normalized.kind === "audio_stop" || normalized.kind === "response_cancelled") &&
    normalized.reason === "playback_timeout"
  ) {
    this.publish({ error: "@looi:runtimeProviderPlaybackTimedOut" });
  }
  if (normalized.kind === "response_cancelled") {
    if (this.discardOutput) {
      this.finishResponseCancellation(responseId);
      return false;
    }
    const cancelled = this.activeSpokenNotice;
    if (cancelled) {
      this.activeSpokenNotice = undefined;
      this.pendingRestrictedNoticeResponse = false;
      this.resolveSpokenNotice(cancelled, {
        completed: false,
        interruptedReason: normalized.reason ? `provider.response_cancelled: ${normalized.reason}` : "response_cancelled",
      });
    }
    if (this.purpose === "preview" && !this.discardOutput) {
      this.failWithCause("provider.response_cancelled", {
        message: normalized.reason || "Provider cancelled preview response",
        code: normalized.reason,
        responseId,
        turnId: normalized.turnId ?? this.turnId,
      });
      return false;
    }
    this.responseInProgress = false;
    this.serverResponseDone = false;
    if (responseId) this.toolCallResponseIds.delete(responseId);
    if (normalized.text && !cancelled?.voiceOnly) {
      this.transcript = normalized.text;
      this.transcriptTurnOpen = false;
      this.transcriptResponseId = responseId;
      this.publish({ transcript: this.transcript });
    }
    if (this.options.protocol.encodePlaybackStopped) {
      if (
        this.phase === "speaking" ||
        this.audioPipeline.bufferedOutputBytes > 0 ||
        this.options.audio.status().queuedPlaybackMs > 0
      ) {
        this.flushStoppedPlayback(
          responseId || this.responseId,
          normalized.turnId !== undefined ? normalized.turnId : this.turnId,
        );
        this.audioPipeline.clearOutput(this.options.audio);
        this.options.onAudioLevel?.(0);
        this.outputStreamDone = false;
        this.phase = "listening";
        this.publish({ phase: "listening" });
      }
      this.responseId = "";
      this.turnId = "";
      if (
        this.toolsRunning === 0 &&
        !this.dispatchingNotice &&
        this.turnActivity !== "user_speaking"
      ) {
        this.silenceSince = Date.now();
        this.resumeWaiting();
      }
    } else if (this.phase === "speaking") {
      this.outputStreamDone = true;
      this.speakingDrainStartedAt ||= Date.now();
    } else if (
      this.toolsRunning === 0 &&
      !this.dispatchingNotice &&
      this.turnActivity !== "user_speaking"
    ) {
      this.responseId = "";
      this.turnId = "";
      this.silenceSince = Date.now();
      this.resumeWaiting();
    }
  }
  if (normalized.kind === "response_done") {
    this.responseInProgress = false;
    if (this.discardOutput) {
      this.finishResponseCancellation(responseId);
      return false;
    }
  }
  if (
    normalized.kind === "error" &&
    normalized.clientEventId &&
    (normalized.code === "response_cancel_not_active" || normalized.message === "no active response")
  ) {
    if (normalized.clientEventId === this.cancelEventId) {
      this.finishResponseCancellation(this.responseId);
      return false;
    }
    if (normalized.clientEventId === this.lastSettledCancelEventId) return false;
  }
  if (
    this.discardOutput &&
    !(event instanceof Uint8Array) &&
    String(event.type ?? event.action ?? event.event ?? "").startsWith("response.")
  ) {
    return false;
  }
  if (responseId) {
    if (this.discardOutput) return false;
    this.responseId = responseId;
  }

  if (normalized.kind === "session_ready") {
    if (this.phase !== "connecting") return false;
    if (this.deadlineTimer) clearTimeout(this.deadlineTimer);
    this.deadlineTimer = undefined;
    this.stopWakePreCapture();
    this.sessionReadyAt = Date.now();
    const audio = this.options.audio;
    try {
      const status = audio.status();
      this.lastAudioStatus = status;
      logVoiceDiag(
        "session_updated",
        {
          provider: this.options.protocol.providerId,
          sessionId: normalized.sessionId ?? "",
          fromWakeWord: this.options.fromWakeWord,
          ...(normalized.sessionConfig ? { sessionConfig: normalized.sessionConfig } : {}),
        },
        status,
      );
      if (status.errorCode) throw nativeAudioFailure(status);
      if (this.purpose === "preview") {
        if (status.state !== "running") audio.start(false);
      } else if (this.preCaptureActive) {
        if (this.muted) {
          this.audioPipeline.clearCapture();
          audio.setMuted(true);
        } else {
          // Keep the already-running unmuted conversation stream and drain final pre-captured packets
          // without calling `setMuted(false)` (which clears native capture buffers in Rust).
          const { frameLevels, bufferedFrames } = this.audioPipeline.drainPreCapture(audio, false);
          this.preCapturedFrames = bufferedFrames;
          for (const rms of frameLevels) {
            this.options.onWakeAudioObserved?.({ rms });
          }
        }
      } else {
        audio.setCaptureMode("conversation");
        audio.setMuted(this.muted);
        this.options.onWakeCaptureReady?.();
      }
    } catch (error) {
      const status = audio.status();
      this.failWithCause("audio.start", status.errorCode ? nativeAudioFailure(status) : error);
      return true;
    }
    this.preCaptureActive = false;
    if (this.purpose === "conversation" && this.connectStartedAt > 0) {
      const totalReadyMs = Math.max(0, this.sessionReadyAt - this.connectStartedAt);
      const wsConnectMs = this.wsConnectedAt ? Math.max(0, this.wsConnectedAt - this.connectStartedAt) : undefined;
      const handshakeSendMs =
        this.wsConnectedAt && this.handshakeSentAt
          ? Math.max(0, this.handshakeSentAt - this.wsConnectedAt)
          : undefined;
      const serverReadyMs = this.handshakeSentAt
        ? Math.max(0, this.sessionReadyAt - this.handshakeSentAt)
        : undefined;
      this.options.tracer
        ?.start(
          "voice.startup",
          "span",
          { traceId: "", traceName: "voice.startup", sessionId: this.sessionId },
          {
            "voice.provider": this.options.protocol.providerId,
            "voice.from_wake_word": this.options.fromWakeWord,
            "voice.startup.total_ready_ms": totalReadyMs,
            ...(wsConnectMs !== undefined ? { "voice.startup.ws_connect_ms": wsConnectMs } : {}),
            ...(handshakeSendMs !== undefined ? { "voice.startup.handshake_send_ms": handshakeSendMs } : {}),
            ...(serverReadyMs !== undefined ? { "voice.startup.server_ready_ms": serverReadyMs } : {}),
            "voice.startup.pre_captured_frames": this.preCapturedFrames,
            "voice.startup.prewarmed_socket": this.usedPrewarmedSocket,
          },
          this.connectStartedAt,
        )
        .end();
    }
    if (this.purpose === "preview") {
      const sample = this.previewSample();
      const previewFrames = this.options.protocol.encodePreviewSpeech
        ? this.options.protocol.encodePreviewSpeech(sample)
        : this.options.protocol.encodeProactiveSpeech({ spokenText: sample });
      this.phase = "speaking";
      this.muted = true;
      this.responseInProgress = true;
      this.serverResponseDone = false;
      this.outputStreamDone = false;
      this.transcript = sample;
      this.publish({
        phase: "speaking",
        muted: false,
        transcript: sample,
        purpose: "preview",
        activeVoiceId: this.options.voiceId,
      });
      for (const frame of previewFrames) {
        void this.transport.write(frame).catch((error) => {
          this.failWithCause("websocket.write", error);
        });
      }
      this.tick();
      return true;
    }
    this.turnActivity = "waiting_user";
    this.silenceSince = Date.now();
    this.phase = "listening";
    if (this.muted || this.options.protocol.providerId === "moss") {
      const micFrame = this.options.protocol.encodeMute(this.muted);
      if (micFrame) {
        void this.transport.write(micFrame).catch((error) => {
          this.failWithCause("microphone.mute", error);
        });
      }
    }
    this.publish({
      phase: "listening",
      muted: this.muted,
      purpose: "conversation",
      activeVoiceId: this.options.voiceId,
    });
    if (this.pendingInstructionSync) {
      const syncStage = this.pendingInstructionSyncStage;
      this.pendingInstructionSync = false;
      try {
        await this.syncInstructions();
      } catch (error) {
        this.failWithCause(syncStage, error);
        return true;
      }
      if (this.disposed) return true;
    }
    if (!this.flushNoticeIfIdle()) {
      this.startIdleTimer();
    }
    this.tick();
  } else if (normalized.kind === "response_started") {
    if (
      this.pendingAutoResponseCancel &&
      !this.dispatchingNotice &&
      !this.activeSpokenNotice
    ) {
      this.pendingAutoResponseCancel = false;
      this.responseInProgress = true;
      this.serverResponseDone = false;
      this.responseId = responseId;
      this.applyInterrupt("manual", { preservePluginServo: true });
      return false;
    }
    this.responseInProgress = true;
    this.serverResponseDone = false;
    if (responseId) {
      if (
        this.restrictedUntilNextUserTurn ||
        this.pendingRestrictedNoticeResponse ||
        this.activeSpokenNotice?.disallowTools ||
        this.activeSpokenNotice?.kind === "iui_choice" ||
        this.activeSpokenNotice?.kind === "iui_failure"
      ) {
        this.markRestrictedNoticeResponse(responseId);
        this.transport.blockContinuationForResponse(responseId);
        this.restrictedUntilNextUserTurn = true;
        this.pendingRestrictedNoticeResponse = false;
      } else {
        this.bindResponseToCurrentTurn(responseId);
      }
    }
  } else if (normalized.kind === "audio_started") {
    if (responseId && (this.pendingRestrictedNoticeResponse || this.restrictedUntilNextUserTurn)) {
      this.markRestrictedNoticeResponse(responseId);
      this.transport.blockContinuationForResponse(responseId);
      this.restrictedUntilNextUserTurn = true;
      this.pendingRestrictedNoticeResponse = false;
    }
    if (
      this.pendingAutoResponseCancel &&
      !this.dispatchingNotice &&
      !this.activeSpokenNotice
    ) {
      this.pendingAutoResponseCancel = false;
      this.responseInProgress = true;
      this.serverResponseDone = false;
      this.responseId = responseId;
      this.applyInterrupt("manual", { preservePluginServo: true });
      return false;
    }
    this.responseInProgress = true;
    this.serverResponseDone = false;
    this.audioPipeline.trackAudioItem(
      normalized.itemId,
      normalized.contentIndex,
    );
    this.enterSpeaking(responseId);
  } else if (normalized.kind === "audio_delta" && !this.discardOutput) {
    if (
      this.pendingAutoResponseCancel &&
      !this.dispatchingNotice &&
      !this.activeSpokenNotice
    ) {
      this.pendingAutoResponseCancel = false;
      this.responseInProgress = true;
      this.serverResponseDone = false;
      this.responseId = responseId;
      this.applyInterrupt("manual", { preservePluginServo: true });
      return false;
    }
    this.responseInProgress = true;
    this.serverResponseDone = false;
    if (!this.firstReplyAudioAt && this.connectStartedAt > 0) {
      this.firstReplyAudioAt = Date.now();
    }
    if (
      this.audioStartedResponseId !== responseId ||
      this.phase !== "speaking"
    ) {
      this.enterSpeaking(responseId);
    }
    this.speakingLastActivityAt = Date.now();
    this.speakingDrainStartedAt = 0;
    const activeTurnId =
      normalized.turnId !== undefined ? normalized.turnId : this.turnId;
    const bytesBefore = this.audioPipeline.bufferedOutputBytes;
    const result = normalized.pcmBytes
      ? this.audioPipeline.appendOutputPcm(
          normalized.pcmBytes,
          normalized.itemId,
          normalized.contentIndex,
          {
            responseId,
            turnId: activeTurnId,
            chunkId: normalized.chunkId,
          },
        )
      : this.audioPipeline.appendOutputBase64(
          normalized.pcmBase64,
          normalized.itemId,
          normalized.contentIndex,
          {
            responseId,
            turnId: activeTurnId,
            chunkId: normalized.chunkId,
          },
        );
    const appendedBytes = Math.max(0, this.audioPipeline.bufferedOutputBytes - bytesBefore);
    if (result === "ok" && appendedBytes > 0 && this.activeSpokenNotice) {
      this.activeSpokenNoticePcmBytes += appendedBytes;
      this.activeSpokenNoticeAudioChunks += 1;
    }
    if (result === "overflow") {
      this.interrupt();
      this.publish({
        error: "@looi:runtimePlaybackStoppedBecauseTheReplyWasTooLong",
      });
    }
  } else if (normalized.kind === "audio_done") {
    this.outputStreamDone = true;
    this.speakingDrainStartedAt ||= Date.now();
    this.audioDoneTurn = {
      responseId: responseId || this.responseId,
      turnId: normalized.turnId !== undefined ? normalized.turnId : this.turnId,
    };
    if (
      this.phase !== "speaking" &&
      this.audioPipeline.isDrained(this.options.audio)
    ) {
      const doneTurn = this.audioDoneTurn;
      this.audioDoneTurn = undefined;
      if (doneTurn.responseId || doneTurn.turnId) {
        const frame =
          this.options.protocol.encodePlaybackCompleted?.(doneTurn);
        if (frame) {
          await this.send(frame);
        }
      }
    }
  } else if (normalized.kind === "audio_stop") {
    const stoppedNotice = this.activeSpokenNotice;
    if (stoppedNotice) {
      this.activeSpokenNotice = undefined;
      this.activeSpokenNoticePcmBytes = 0;
      this.activeSpokenNoticeAudioChunks = 0;
      this.resolveSpokenNotice(stoppedNotice, {
        completed: false,
        interruptedReason: normalized.reason ? `provider.audio_stop: ${normalized.reason}` : "audio_stop",
      });
    }
    if (this.purpose === "preview") {
      this.failWithCause("provider.audio_stop", {
        message: normalized.reason || "Provider stopped preview audio",
        code: normalized.reason,
        responseId,
        turnId: normalized.turnId ?? this.turnId,
      });
      return false;
    }
    this.flushStoppedPlayback(
      responseId || this.responseId,
      normalized.turnId !== undefined ? normalized.turnId : this.turnId,
    );
    if (stoppedNotice?.voiceOnly) {
      // MOSS may send response.interrupted with partial text after response.audio.stop.
      this.markResponseCancelled(responseId || this.responseId);
      this.responseId = "";
      this.turnId = "";
    }
    this.audioPipeline.clearOutput(this.options.audio);
    this.options.onAudioLevel?.(0);
    this.outputStreamDone = false;
    this.speakingLastActivityAt = 0;
    this.speakingDrainStartedAt = 0;
    this.responseInProgress = false;
    this.serverResponseDone = false;
    if (this.phase === "speaking") {
      this.phase = "listening";
      this.publish({ phase: "listening" });
    }
    if (
      this.toolsRunning === 0 &&
      !this.dispatchingNotice &&
      this.turnActivity !== "user_speaking"
    ) {
      this.silenceSince = Date.now();
      this.resumeWaiting();
    }
  } else {
    return this.handleTurnEvent(normalized, responseId);
  }
  return true;
}
