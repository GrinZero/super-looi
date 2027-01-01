import type { SessionRuntime } from "./live-session.js";
import { nativeAudioFailure } from "./failure.js";

const IDLE_SLEEP_MS = 12_000;
const MAX_TASK_KEEP_ALIVE_MS = 60_000;
const AWAITING_REPLY_TIMEOUT_MS = 12_000;
const SPEAKING_STREAM_STALL_MS = 20_000;
const SPEAKING_DRAIN_MAX_MS = 25_000;
const USER_SPEAKING_WATCHDOG_MS = 25_000;
const NOTICE_DRAIN_RETRY_MS = 250;
const TICK_INTERVAL_MS = 20;

export function tick(this: SessionRuntime): void {
  if (this.disposed) return;
  this.nextTickAt ??= performance.now();
  try {
    const status = this.options.audio.status();
    this.lastAudioStatus = status;
    if (status.state !== "running") {
      throw nativeAudioFailure(status);
    }
    if (this.purpose === "conversation" && this.options.audio.drainFastpathEvents) {
      const fpEvents = this.options.audio.drainFastpathEvents();
      if (fpEvents.length > 0) {
        this.handleFastpathEvents(fpEvents);
        if (this.disposed) return;
      }
    }
    const { peakLevel, captureFrameLevels, drained, completedChunks } = this.audioPipeline.step(
      this.options.audio,
      this.purpose === "preview" ? true : this.muted,
    );
    this.options.onAudioLevel?.(peakLevel);
    if (this.purpose === "conversation" && !this.muted && this.phase === "listening") {
      for (const rms of captureFrameLevels) {
        this.options.onWakeAudioObserved?.({ rms });
      }
    }
    for (const chunk of completedChunks) {
      const frame =
        this.options.protocol.encodePlaybackChunkCompleted?.(chunk);
      if (frame) {
        void this.send(frame).catch((error) =>
          this.failWithCause("playback.chunk.completed", error),
        );
      }
    }

    if (this.purpose !== "preview" && !this.muted && !this.audioWriting && !this.fastPathHoldActive) {
      // Catch up rewind packets (<= 4 frames/tick) and regular capture frames (<= 3 frames/tick)
      // while strictly keeping NativeRealtimeTransport pendingWrites < 6 (cap is 8).
      const pendingWrites = this.transport?.pendingWriteCount ?? 0;
      if (pendingWrites < 6) {
        this.audioWriting = true;
        const rewindQueue = this.fastPathRewindQueue;
        const hasRewind = Boolean(rewindQueue && rewindQueue.length > 0);
        const maxRewindBatch = Math.max(0, Math.min(4, 6 - pendingWrites));
        const maxCaptureBatch = Math.max(0, Math.min(3, 6 - pendingWrites));
        const batch: Uint8Array[] = [];
        if (hasRewind && rewindQueue) {
          while (batch.length < maxRewindBatch && rewindQueue.length > 0) {
            batch.push(rewindQueue.shift()!);
          }
          while (batch.length < maxRewindBatch && this.audioPipeline.captureQueueLength > 0) {
            const frame = this.audioPipeline.shiftCapture();
            if (!frame) break;
            batch.push(frame);
          }
        } else {
          while (batch.length < maxCaptureBatch && this.audioPipeline.captureQueueLength > 0) {
            const frame = this.audioPipeline.shiftCapture();
            if (!frame) break;
            batch.push(frame);
          }
        }
        if (batch.length === 0) {
          // Do not synthesize fallback silence while the native echo gate is holding an
          // undecided onset candidate; otherwise JS emits duplicate silence plus the committed batch.
          if (status.echoGateHolding) {
            this.audioWriting = false;
          } else {
            batch.push(this.audioPipeline.shiftCaptureOrSilence());
          }
        }
        if (batch.length > 0) {
          const sendBatch = async () => {
            for (const frame of batch) {
              if (this.disposed || this.muted) break;
              await this.sendAudio(frame);
            }
          };
          void sendBatch()
            .catch((error) => {
              this.failWithCause("audio.append", error);
            })
            .finally(() => {
              if (!this.disposed) this.audioWriting = false;
            });
        }
      }
    }

    let forcedDrain = false;
    if (this.phase === "speaking") {
      const nowMs = Date.now();
      if (!this.outputStreamDone) {
        if (
          this.speakingLastActivityAt > 0 &&
          nowMs - this.speakingLastActivityAt > SPEAKING_STREAM_STALL_MS &&
          drained
        ) {
          this.failWithCause(
            "response.stream.timeout",
            Object.assign(
              new Error(`Voice audio stream stalled for ${SPEAKING_STREAM_STALL_MS}ms`),
              { code: "ETIMEDOUT" },
            ),
          );
          this.scheduleTick();
          return;
        }
      } else if (!drained) {
        if (this.speakingDrainStartedAt === 0) {
          this.speakingDrainStartedAt = nowMs;
        } else if (nowMs - this.speakingDrainStartedAt > SPEAKING_DRAIN_MAX_MS) {
          this.audioPipeline.clearOutput(this.options.audio);
          this.options.onAudioLevel?.(0);
          this.speakingDrainStartedAt = 0;
          forcedDrain = true;
        }
      }
    }

    const effectiveDrained =
      forcedDrain ||
      drained ||
      (this.phase === "speaking" &&
        this.outputStreamDone &&
        this.audioPipeline.bufferedOutputBytes === 0 &&
        this.options.audio.status().queuedPlaybackMs <= 0);

    if (this.phase === "speaking" && this.outputStreamDone && effectiveDrained) {
      const doneTurn = this.audioDoneTurn ?? {
        responseId: this.responseId,
        turnId: this.turnId,
      };
      this.audioDoneTurn = undefined;
      if (doneTurn.responseId || doneTurn.turnId) {
        const frame =
          this.options.protocol.encodePlaybackCompleted?.(doneTurn);
        if (frame) {
          void this.send(frame).catch((error) =>
            this.failWithCause("playback.completed", error),
          );
        }
      }
      this.outputStreamDone = false;
      this.speakingLastActivityAt = 0;
      this.speakingDrainStartedAt = 0;
      this.serverResponseDone = false;
      this.responseInProgress = false;
      this.responseId = "";
      this.turnId = "";
      if (this.activeSpokenNotice) {
        const completedNotice = this.activeSpokenNotice;
        const pcmBytes = this.activeSpokenNoticePcmBytes;
        const audioChunks = this.activeSpokenNoticeAudioChunks;
        this.activeSpokenNotice = undefined;
        this.activeSpokenNoticePcmBytes = 0;
        this.activeSpokenNoticeAudioChunks = 0;
        if (pcmBytes <= 0) {
          this.resolveSpokenNotice(completedNotice, {
            completed: false,
            interruptedReason: "empty_audio_stream",
            error: {
              stage: "voice.live.proactive",
              code: "ERR_TTS_EMPTY_AUDIO",
              reason: "Realtime proactive response drained with 0 playable PCM bytes",
            },
            deliveryEvidence: {
              noticeId: completedNotice.id,
              pcmBytesEnqueued: 0,
              audioChunks: 0,
              naturalDrain: false,
              silentCompletion: true,
              interruptedReason: "empty_audio_stream",
            },
          });
        } else {
          this.resolveSpokenNotice(completedNotice, {
            completed: true,
            deliveryEvidence: {
              noticeId: completedNotice.id,
              pcmBytesEnqueued: pcmBytes,
              audioChunks,
              naturalDrain: true,
              silentCompletion: false,
            },
          });
        }
      }
      if (this.purpose === "preview") {
        void this.writeQueue.then(() => {
          if (!this.disposed) this.options.onSessionComplete();
        });
        return;
      }
      this.phase = "listening";
      this.publish({ phase: "listening" });
      this.silenceSince = Date.now();
      if (this.pendingAmbientSync) {
        this.pendingAmbientSync = false;
        void this.syncInstructions().catch((error) => {
          console.warn("Deferred ambient voice context sync failed", {
            stage: "voice.memory.sidecar.sync",
            reason: error instanceof Error ? error.message : String(error),
          });
        });
      }
      if (this.turnActivity !== "user_speaking" && this.toolsRunning === 0) {
        this.resumeWaiting();
      }
    } else if (
      this.phase === "listening" &&
      this.noticeQueue.length > 0 &&
      drained &&
      this.canDispatchNotice()
    ) {
      this.flushNoticeIfIdle();
    }

    this.scheduleTick();
  } catch (error) {
    const status = this.options.audio.status();
    const detail = error instanceof Error ? error.message : String(error);
    const cause = status.errorCode && status.error && detail.includes(status.error)
      ? nativeAudioFailure(status)
      : error;
    this.failWithCause("audio.pipeline", cause);
  }
}

export function scheduleTick(this: SessionRuntime): void {
  if (this.disposed) return;
  const now = performance.now();
  if (this.nextTickAt === undefined || now - this.nextTickAt > 200) this.nextTickAt = now;
  const intervals = Math.max(1, Math.floor((now - this.nextTickAt) / TICK_INTERVAL_MS) + 1);
  this.nextTickAt += intervals * TICK_INTERVAL_MS;
  this.tickTimer = setTimeout(() => this.tick(), Math.max(0, this.nextTickAt - now));
}

export async function sendAudio(this: SessionRuntime, frame: Uint8Array): Promise<void> {
  const payload =
    frame.byteOffset === 0 &&
    frame.byteLength === frame.buffer.byteLength &&
    frame.buffer instanceof ArrayBuffer
      ? frame.buffer
      : frame.slice().buffer;
  this.session.sendAudio(payload);
  await this.writeQueue;
}

export function pauseTurnTimers(this: SessionRuntime): void {
  if (this.idleTimer) clearTimeout(this.idleTimer);
  if (this.awaitingTimer) clearTimeout(this.awaitingTimer);
  if (this.userSpeakingTimer) clearTimeout(this.userSpeakingTimer);
  this.idleTimer = undefined;
  this.awaitingTimer = undefined;
  this.userSpeakingTimer = undefined;
}

export function startUserSpeakingWatchdog(this: SessionRuntime): void {
  if (this.userSpeakingTimer) clearTimeout(this.userSpeakingTimer);
  this.userSpeakingTimer = setTimeout(() => {
    this.userSpeakingTimer = undefined;
    if (
      !this.disposed &&
      this.turnActivity === "user_speaking" &&
      this.phase === "listening" &&
      this.toolsRunning === 0 &&
      !this.dispatchingNotice &&
      !this.discardOutput
    ) {
      this.silenceSince = Date.now();
      this.resumeWaiting();
    }
  }, USER_SPEAKING_WATCHDOG_MS);
}

export function startIdleTimer(this: SessionRuntime): void {
  this.pauseTurnTimers();
  this.idleTimer = setTimeout(() => {
    if (
      this.disposed ||
      this.turnActivity !== "waiting_user" ||
      this.toolsRunning !== 0
    ) {
      return;
    }
    if (this.noticeQueue.length > 0) {
      if (this.flushNoticeIfIdle()) return;
      this.idleTimer = setTimeout(() => {
        if (!this.disposed && this.turnActivity === "waiting_user" && this.toolsRunning === 0) {
          if (!this.flushNoticeIfIdle()) {
            this.startIdleTimer();
          }
        }
      }, NOTICE_DRAIN_RETRY_MS);
      return;
    }
    if (this.options.transcriptReceiver?.()) {
      this.silenceSince = Date.now();
      this.startIdleTimer();
      return;
    }
    const elapsed = Date.now() - this.silenceSince;
    const remainingKeepAlive = MAX_TASK_KEEP_ALIVE_MS - elapsed;
    if (
      !this.muted &&
      this.options.taskBridge?.hasActiveTask &&
      remainingKeepAlive > 0
    ) {
      this.idleHoldUntilMs = Math.max(
        this.idleHoldUntilMs,
        Date.now() + Math.min(8_000, remainingKeepAlive),
      );
      this.startIdleTimer();
      return;
    }
    this.options.onSessionComplete();
  }, this.remainingSilenceMs());
}

export function startAwaitingTimer(this: SessionRuntime): void {
  if (this.awaitingTimer) clearTimeout(this.awaitingTimer);
  // Server-response timeout must stay bounded independently of idleHoldUntilMs so a long
  // broadcast keep-alive window never turns a stalled server reply into a multi-minute hang.
  this.awaitingTimer = setTimeout(() => {
    if (
      !this.disposed &&
      this.turnActivity === "awaiting_reply" &&
      this.toolsRunning === 0 &&
      this.phase === "listening"
    ) {
      if (this.activeSpokenNotice) {
        this.failWithCause(
          "response.timeout",
          Object.assign(
            new Error(`Voice provider did not respond within ${AWAITING_REPLY_TIMEOUT_MS}ms`),
            { code: "ETIMEDOUT" },
          ),
        );
        return;
      }
      if (this.options.transcriptReceiver?.()) {
        this.silenceSince = Date.now();
        this.resumeWaiting();
        return;
      }
      // MOSS may skip a reply to background speech. Give the next turn a full idle window.
      if (this.noticeQueue.length > 0 || this.options.protocol.providerId === "moss") {
        this.silenceSince = Date.now();
        this.resumeWaiting();
        return;
      }
      this.options.onSessionComplete();
    }
  }, AWAITING_REPLY_TIMEOUT_MS);
}

export function remainingSilenceMs(this: SessionRuntime): number {
  const idleBudget = this.options.idleSleepMs ?? IDLE_SLEEP_MS;
  const sinceSilence = idleBudget - (Date.now() - this.silenceSince);
  const untilHold = this.idleHoldUntilMs - Date.now();
  return Math.max(0, sinceSilence, untilHold);
}

export function resumeWaiting(this: SessionRuntime): void {
  this.turnActivity = "waiting_user";
  if (this.flushNoticeIfIdle()) return;
  this.startIdleTimer();
}

export function clearTimers(this: SessionRuntime): void {
  for (const timer of [
    this.tickTimer,
    this.preCaptureTimer,
    this.deadlineTimer,
    this.idleTimer,
    this.awaitingTimer,
    this.userSpeakingTimer,
  ]) {
    if (timer) clearTimeout(timer);
  }
  this.tickTimer = undefined;
  this.preCaptureTimer = undefined;
  this.deadlineTimer = undefined;
  this.idleTimer = undefined;
  this.awaitingTimer = undefined;
  this.userSpeakingTimer = undefined;
  this.preCaptureActive = false;
}
