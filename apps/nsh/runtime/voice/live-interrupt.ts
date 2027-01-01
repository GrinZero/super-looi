import type { SessionRuntime } from "./live-session.js";
import { randomUUID } from "node:crypto";
import { logVoiceDiag } from "./echo-diag.js";

const CANCEL_ACK_DEADLINE_MS = 4_000;

export function applyMute(this: SessionRuntime, value: boolean): void {
  if (this.disposed) return;
  this.muted = value;
  if (!value) {
    this.idleHoldUntilMs = 0;
  } else {
    this.stopWakePreCapture();
    this.preCaptureActive = false;
  }
  this.options.audio.setMuted(value);
  this.audioPipeline.clearCapture();
  this.publish({ muted: value });
  if (this.phase !== "listening" && this.phase !== "speaking") {
    return;
  }
  if (
    value &&
    this.phase === "listening" &&
    this.turnActivity === "user_speaking" &&
    this.toolsRunning === 0 &&
    !this.dispatchingNotice &&
    !this.discardOutput
  ) {
    this.silenceSince = Date.now();
    this.resumeWaiting();
  }
  const frame = this.options.protocol.encodeMute(value);
  if (frame) {
    void this.send(frame).catch((error) => {
      this.failWithCause("microphone.mute", error);
    });
  }
}

export function applyInterrupt(
  this: SessionRuntime,
  trigger: "manual" | "server_vad" = "manual",
  options?: { preservePluginServo?: boolean; cancelNotice?: boolean; responsePending?: boolean },
): void {
  if (
    this.disposed ||
    (this.phase !== "listening" && this.phase !== "speaking")
  )
    return;
  if (this.activeSpokenNotice) {
    const active = this.activeSpokenNotice;
    this.activeSpokenNotice = undefined;
    this.activeSpokenNoticePcmBytes = 0;
    this.activeSpokenNoticeAudioChunks = 0;
    this.resolveSpokenNotice(active, {
      completed: false,
      interruptedReason: trigger,
    });
  }
  if (!options?.cancelNotice) {
    if ((trigger === "server_vad" || options?.preservePluginServo) && this.options.stopVoiceMotion) {
      void this.options.stopVoiceMotion().catch(() => {});
    } else {
      void this.options.controlBody?.("stop").catch(() => {});
    }
  }
  if (this.discardOutput) return;

  const interruptStatus = this.options.audio.status();
  this.lastAudioStatus = interruptStatus;
  const queuedMs = interruptStatus.queuedPlaybackMs;
  const responseInProgress = this.responseInProgress || Boolean(options?.responsePending);
  if (
    this.phase !== "speaking" &&
    queuedMs <= 0 &&
    this.audioPipeline.bufferedOutputBytes === 0 &&
    !responseInProgress
  ) {
    this.transcript = "";
    this.transcriptTurnOpen = false;
    this.transcriptResponseId = "";
    this.publish({ transcript: "" });
    return;
  }

  // On Doubao, once `response.done` has already arrived (`serverResponseDone`),
  // the server has no active response left to cancel; clear local buffered audio only.
  if (
    this.options.protocol.providerId === "doubao" &&
    this.serverResponseDone
  ) {
    this.audioPipeline.clearOutput(this.options.audio);
    this.options.onAudioLevel?.(0);
    this.outputStreamDone = false;
    this.serverResponseDone = false;
    this.responseInProgress = false;
    this.responseId = "";
    this.phase = "listening";
    this.transcript = "";
    this.transcriptTurnOpen = false;
    this.transcriptResponseId = "";
    this.publish({ phase: "listening", transcript: "" });
    this.silenceSince = Date.now();
    if (!options?.cancelNotice && this.turnActivity !== "user_speaking") {
      this.resumeWaiting();
    }
    return;
  }

  const playback = this.audioPipeline.playedPosition(queuedMs);
  logVoiceDiag(
    "interrupt",
    {
      provider: this.options.protocol.providerId,
      trigger,
      responseId: this.responseId,
      itemId: playback?.itemId ?? "",
      playedMs: playback ? Math.max(0, Math.floor(playback.playedMs)) : 0,
      queuedMs: Math.round(queuedMs * 10) / 10,
      responseInProgress,
    },
    interruptStatus,
  );
  this.flushStoppedPlayback(this.responseId, this.turnId);
  const cancelEventId =
    trigger === "manual" &&
    responseInProgress &&
    this.options.protocol.providerId !== "doubao" &&
    this.options.protocol.providerId !== "moss"
      ? `cancel_${randomUUID()}`
      : undefined;
  const frames = this.options.protocol.encodeInterrupt({
    trigger,
    responseId: this.responseId,
    responseInProgress,
    cancelEventId,
    playback,
  });

  const waitForMossRun = options?.cancelNotice && this.options.protocol.providerId === "moss" &&
    !this.serverResponseDone && !this.responseId;
  this.discardOutput = this.options.protocol.providerId === "doubao" ||
    Boolean(cancelEventId) || Boolean(waitForMossRun);
  this.cancelEventId = cancelEventId ?? "";
  this.markResponseCancelled(this.responseId);

  this.audioPipeline.clearOutput(this.options.audio);
  this.options.onAudioLevel?.(0);
  this.outputStreamDone = false;
  this.speakingLastActivityAt = 0;
  this.speakingDrainStartedAt = 0;
  if (this.options.protocol.providerId === "moss") {
    this.responseInProgress = false;
    this.serverResponseDone = false;
    if (!this.discardOutput) {
      this.responseId = "";
      this.turnId = "";
    }
  }
  this.phase = "listening";
  this.transcript = "";
  this.transcriptTurnOpen = false;
  this.transcriptResponseId = "";
  this.publish({ phase: "listening", transcript: "" });

  if (this.discardOutput) {
    if (this.deadlineTimer) clearTimeout(this.deadlineTimer);
    this.deadlineTimer = setTimeout(() => {
      this.failWithCause("response.interrupt", {
        code: "ETIMEDOUT",
        message: waitForMossRun
          ? "No MOSS run and turn identifiers arrived before the interruption deadline"
          : "The voice provider did not acknowledge the interruption before the deadline",
      });
    }, CANCEL_ACK_DEADLINE_MS);
  } else if (
    !options?.cancelNotice &&
    this.toolsRunning === 0 &&
    !this.dispatchingNotice &&
    this.turnActivity !== "user_speaking"
  ) {
    this.silenceSince = Date.now();
    this.resumeWaiting();
  }

  for (const frame of frames) {
    void this.send(frame).catch((error) => {
      this.failWithCause("response.interrupt", error);
    });
  }
}

export function markResponseCancelled(this: SessionRuntime, responseId: string): void {
  if (!responseId) return;
  this.cancelledResponses.add(responseId);
  this.toolCallResponseIds.delete(responseId);
  const oldest = this.cancelledResponses.values().next().value;
  if (this.cancelledResponses.size > 128 && oldest !== undefined) {
    this.cancelledResponses.delete(oldest);
  }
}

export function finishResponseCancellation(this: SessionRuntime, responseId: string): void {
  this.markResponseCancelled(responseId);
  if (this.deadlineTimer) clearTimeout(this.deadlineTimer);
  this.deadlineTimer = undefined;
  if (this.cancelEventId) this.lastSettledCancelEventId = this.cancelEventId;
  this.cancelEventId = "";
  this.discardOutput = false;
  this.responseInProgress = false;
  this.serverResponseDone = false;
  this.responseId = "";
  this.turnId = "";
  if (this.toolsRunning === 0 && this.turnActivity !== "user_speaking") {
    this.silenceSince = Date.now();
    this.resumeWaiting();
  }
}

export function flushStoppedPlayback(
  this: SessionRuntime,
  fallbackResponseId = this.responseId,
  fallbackTurnId = this.turnId,
): void {
  const queuedMs = this.options.audio.status().queuedPlaybackMs;
  const progress = this.audioPipeline.stopProgress(queuedMs);
  const canSend = Boolean(this.socket && this.phase !== "connecting");
  for (const chunk of progress.completedChunks) {
    const frame = this.options.protocol.encodePlaybackChunkCompleted?.(chunk);
    if (frame && canSend) {
      void this.send(frame).catch(() => {});
    }
  }
  const stoppedResponseId =
    progress.stopped?.responseId || fallbackResponseId;
  const stoppedTurnId = progress.stopped?.turnId || fallbackTurnId;
  const playedMs = progress.stopped?.playedMs ?? 0;
  if (stoppedResponseId || stoppedTurnId) {
    const frame = this.options.protocol.encodePlaybackStopped?.({
      responseId: stoppedResponseId,
      turnId: stoppedTurnId,
      playedMs,
    });
    if (frame && canSend) {
      void this.send(frame).catch(() => {});
    }
  }
  this.audioDoneTurn = undefined;
}
