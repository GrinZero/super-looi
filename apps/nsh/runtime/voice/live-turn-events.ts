import type { SessionRuntime } from "./live-session.js";
import { randomUUID } from "node:crypto";
import { replyTextLanguage } from "@super-looi/runtime/agent/language";
import { type VoiceConversationMessage } from "@super-looi/runtime/telemetry";
import type { NormalizedRealtimeEvent } from "./protocol.js";
import { matchDeterministicPanelCommand } from "./tools/intelligent-ui.js";
import { type RealtimeItem } from "@openai/agents-realtime";
import { logVoiceDiag } from "./echo-diag.js";

export async function handleTurnEvent(this: SessionRuntime, normalized: NormalizedRealtimeEvent, responseId: string): Promise<boolean> {
  if (normalized.kind === "text_delta") {
    if (
      !this.transcriptTurnOpen ||
      (responseId &&
        this.transcriptResponseId &&
        responseId !== this.transcriptResponseId)
    ) {
      this.transcript = "";
      this.transcriptTurnOpen = true;
      this.transcriptResponseId = responseId;
    }
    this.transcript = normalized.snapshot
      ? normalized.delta
      : this.transcript + normalized.delta;
    this.publish({ transcript: this.transcript });
  } else if (normalized.kind === "text_done") {
    this.transcript = String(normalized.text ?? this.transcript);
    this.transcriptTurnOpen = false;
    this.transcriptResponseId = responseId;
    this.publish({ transcript: this.transcript });
    const language = replyTextLanguage(
      this.transcript,
      this.conversationLanguage,
    );
    if (language !== this.conversationLanguage) {
      this.conversationLanguage = language;
      this.continuingLanguage = true;
      await this.syncInstructions();
    }
  } else if (
    normalized.kind === "user_speech_started" ||
    normalized.kind === "user_transcription_started"
  ) {
    this.options.onWakeAudioObserved?.({ speechDetected: true });
    const audioStatus = this.options.audio.status();
    this.lastAudioStatus = audioStatus;
    const audiblePlayback =
      this.phase === "speaking" ||
      this.audioPipeline.hasPendingOutputFrames ||
      audioStatus.queuedPlaybackMs > 0;
    const isMoss = this.options.protocol.providerId === "moss";
    const isNewUtterance =
      normalized.kind === "user_speech_started" ||
      this.turnActivity !== "user_speaking";
    if (isNewUtterance) {
      ++this.utteranceSeq;
      ++this.ingressSeq;
      this.activeUserTurnId = `u_${this.ingressSeq}`;
      // Clear restricted notice tool lock ONLY when a genuine new user utterance begins.
      this.restrictedUntilNextUserTurn = false;
      this.pendingRestrictedNoticeResponse = false;
      this.dropCancelledOnUserTurnNotices();
      this.utteranceReceiver = this.muted ? undefined : this.options.transcriptReceiver?.();
      if (normalized.itemId && !this.transcriptReceivers.has(normalized.itemId)) {
        this.transcriptReceivers.set(normalized.itemId, this.utteranceReceiver);
      }
      this.currentUtteranceTranscript = "";
      this.pendingAutoResponseCancel = false;
      this.fastPathTurnResolved = false;
      if (this.purpose === "conversation" && !this.muted && this.options.fastPathEnabled) {
        this.fastPathHoldActive = true;
        try {
          this.options.audio.setFastpathHold?.(true);
        } catch {
          this.fastPathHoldActive = false;
        }
      }
      if (this.turnWaterfallNote) {
        this.turnWaterfallNote = "";
        void this.syncInstructions().catch((error) => {
          this.failWithCause("context.update", error);
        });
      }
      // MOSS is full duplex; speech_started alone does not interrupt active speech.
      logVoiceDiag(
        "speech_started",
        {
          provider: this.options.protocol.providerId,
          itemId: normalized.itemId ?? "",
          responseId: this.responseId,
          audiblePlayback,
          interruptedSpeaking: !isMoss && audiblePlayback,
          utteranceSeq: this.utteranceSeq,
        },
        this.lastAudioStatus,
      );
      this.options.onUserSpeechStarted?.({
        interruptedSpeaking: !isMoss && audiblePlayback,
      });
    }
    this.turnActivity = "user_speaking";
    this.pauseTurnTimers();
    this.startUserSpeakingWatchdog();
    // MOSS is full duplex; only its explicit interruption events stop playback.
    if (
      !isMoss &&
      (audiblePlayback || Boolean(this.responseId))
    ) {
      this.interrupt("server_vad");
    }
  } else if (normalized.kind === "user_transcription_update") {
    this.userTranscript = normalized.text.slice(-1024);
    this.currentUtteranceTranscript = normalized.text.trim().slice(-1024);
    this.publish({ userTranscript: this.userTranscript, error: "" });
    if (this.turnActivity === "user_speaking") {
      this.startUserSpeakingWatchdog();
    }
  } else if (normalized.kind === "user_speech_stopped") {
    if (this.fastPathHoldActive && !this.fastPathHitPending) {
      this.fastPathHoldActive = false;
      try {
        this.options.audio.setFastpathHold?.(false);
      } catch {}
    }
    if (normalized.itemId && !normalized.transcriptionFinal && !this.transcriptReceivers.has(normalized.itemId)) {
      this.transcriptReceivers.set(normalized.itemId, this.utteranceReceiver);
    }
    this.options.onConversationActivity?.();
    if (normalized.transcript && normalized.transcript.trim()) {
      this.currentUtteranceTranscript = normalized.transcript.trim().slice(-1024);
      this.userTranscript = this.currentUtteranceTranscript;
      this.publish({ userTranscript: this.userTranscript, error: "" });
    }
    logVoiceDiag(
      "speech_stopped",
      {
        provider: this.options.protocol.providerId,
        itemId: normalized.itemId ?? "",
        responseId: this.responseId,
        transcriptionFinal: normalized.transcriptionFinal === true,
        transcriptLen: normalized.transcript?.trim().length ?? 0,
      },
      this.lastAudioStatus,
    );
    if (
      this.purpose === "conversation" &&
      normalized.transcriptionFinal === true
    ) {
      const isDuplicateItem = Boolean(
        normalized.itemId && normalized.itemId === this.lastEvaluatedItemId,
      );
      if (!isDuplicateItem) {
        if (normalized.itemId) {
          this.lastEvaluatedItemId = normalized.itemId;
        }
        if (this.evaluatedUtteranceSeq === this.utteranceSeq) {
          ++this.utteranceSeq;
        }
        const utterance = this.currentUtteranceTranscript;
        if (this.fastPathTurnResolved) {
          this.fastPathTurnResolved = false;
          if (normalized.itemId) this.transcriptReceivers.delete(normalized.itemId);
          return false;
        }
        if (utterance && this.evaluatedUtteranceSeq !== this.utteranceSeq) {
          const seq = this.utteranceSeq;
          this.evaluatedUtteranceSeq = seq;
          const receiver = normalized.itemId && this.transcriptReceivers.has(normalized.itemId)
            ? this.transcriptReceivers.get(normalized.itemId)
            : this.utteranceReceiver;
          if (normalized.itemId) this.transcriptReceivers.delete(normalized.itemId);
          if (this.utteranceReceiver === receiver) this.utteranceReceiver = undefined;
          if (receiver || this.options.evaluateVoiceUserTurn) {
            const guard = receiver?.(normalized.transcript?.trim() || utterance)
              ? { spokenReply: undefined }
              : await this.options.evaluateVoiceUserTurn?.(utterance);
            if (this.disposed || seq !== this.utteranceSeq) return false;
            if (guard) {
              if (this.turnWaterfallNote) {
                this.turnWaterfallNote = "";
                void this.syncInstructions().catch((error) => {
                  this.failWithCause("context.update", error);
                });
              }
              const hadActiveResponse =
                this.responseInProgress ||
                this.phase === "speaking" ||
                this.audioPipeline.bufferedOutputBytes > 0 ||
                this.options.audio.status().queuedPlaybackMs > 0;
              this.silenceSince = Date.now();
              this.turnActivity = "waiting_user";
              this.applyInterrupt("manual", { preservePluginServo: true });
              const spokenReply = guard.spokenReply?.trim();
              if (!hadActiveResponse && !spokenReply) {
                this.pendingAutoResponseCancel = true;
              }
              if (spokenReply) {
                this.enqueueNotice({
                  id: `guard_${randomUUID()}`,
                  spokenText: spokenReply,
                  delivery: "interrupt",
                });
              } else if (!this.discardOutput && this.toolsRunning === 0) {
                this.resumeWaiting();
              }
              return false;
            }
          }
          const panelCmd = matchDeterministicPanelCommand(utterance);
          if (panelCmd && this.options.intelligentUi) {
            const turnId = this.activeUserTurnId || `u_${this.ingressSeq || seq}`;
            const outcome = await this.executeDeterministicPanelCommand(
              panelCmd,
              turnId,
              this.ingressSeq,
            );
            if (this.disposed || seq !== this.utteranceSeq) return false;
            if (outcome.executed) {
              const hadActiveResponse =
                this.responseInProgress ||
                this.phase === "speaking" ||
                this.audioPipeline.bufferedOutputBytes > 0 ||
                this.options.audio.status().queuedPlaybackMs > 0;
              this.silenceSince = Date.now();
              this.turnActivity = "waiting_user";
              this.applyInterrupt("manual", { preservePluginServo: true });
              if (!hadActiveResponse) {
                this.pendingAutoResponseCancel = true;
              }
              if (outcome.spokenText && !this.muted) {
                this.enqueueNotice({
                  id: `iui_cmd_${randomUUID()}`,
                  spokenText: outcome.spokenText,
                  delivery: "interrupt",
                  verbatim: true,
                });
              } else if (!this.discardOutput && this.toolsRunning === 0) {
                this.resumeWaiting();
              }
              return false;
            }
          }
          let fastPathEnrichBlocks: string[] = [];
          if (!receiver && this.options.intentRouter) {
            const fpDecision = await this.options.intentRouter.routeTurn({
              utterance,
              channel: "voice",
              generation: this.options.getAudioGeneration?.() ?? 0,
              signal: this.sessionAbortController.signal,
            });
            if (this.disposed || seq !== this.utteranceSeq) return false;
            if (fpDecision.mode === "handled") {
              if (this.turnWaterfallNote) {
                this.turnWaterfallNote = "";
                void this.syncInstructions().catch((error) => {
                  this.failWithCause("context.update", error);
                });
              }
              const hadActiveResponse =
                this.responseInProgress ||
                this.phase === "speaking" ||
                this.audioPipeline.bufferedOutputBytes > 0 ||
                this.options.audio.status().queuedPlaybackMs > 0;
              this.silenceSince = Date.now();
              this.turnActivity = "waiting_user";
              this.applyInterrupt("manual", { preservePluginServo: true });
              const spokenReply = fpDecision.spokenReply?.trim();
              if (!hadActiveResponse) {
                this.pendingAutoResponseCancel = true;
              }
              if (spokenReply) {
                if (this.options.audio.speakSystemTts) {
                  try {
                    this.options.audio.speakSystemTts(
                      `fp_${randomUUID()}`,
                      spokenReply,
                      this.conversationLanguage,
                    );
                  } catch {
                    this.enqueueNotice({
                      id: `fastpath_${randomUUID()}`,
                      spokenText: spokenReply,
                      delivery: "interrupt",
                      verbatim: true,
                    });
                  }
                } else {
                  this.enqueueNotice({
                    id: `fastpath_${randomUUID()}`,
                    spokenText: spokenReply,
                    delivery: "interrupt",
                    verbatim: true,
                  });
                }
              }
              if (!this.discardOutput && this.toolsRunning === 0) {
                this.resumeWaiting();
              }
              return false;
            }
            if (fpDecision.mode === "enrich") {
              fastPathEnrichBlocks = fpDecision.contextBlocks
                .map((block) => block.text.trim())
                .filter(Boolean);
            }
          }
          if (this.options.assembleVoiceTurn || fastPathEnrichBlocks.length > 0) {
            const draft = this.options.assembleVoiceTurn
              ? await this.options.assembleVoiceTurn(utterance)
              : { contextBlocks: [], ephemeralImages: [] };
            if (this.disposed || seq !== this.utteranceSeq) return false;
            const baseNotes =
              fastPathEnrichBlocks.length > 0
                ? fastPathEnrichBlocks
                : this.turnWaterfallNote
                  ? [this.turnWaterfallNote]
                  : [];
            const nextWaterfall = [
              ...baseNotes,
              ...draft.contextBlocks.map((block) => block.text.trim()),
            ]
              .filter(Boolean)
              .join("\n");
            if (nextWaterfall !== this.turnWaterfallNote) {
              this.turnWaterfallNote = nextWaterfall;
              await this.syncInstructions();
              if (this.disposed || seq !== this.utteranceSeq) return false;
            }
          }
        }
      }
    }
    if (this.turnActivity === "user_speaking") {
      this.silenceSince = Date.now();
      this.turnActivity = "awaiting_reply";
      this.pauseTurnTimers();
      this.startAwaitingTimer();
    }
  } else if (normalized.kind === "user_transcription_failed") {
    if (normalized.itemId) this.transcriptReceivers.delete(normalized.itemId);
    if (this.options.transcriptReceiver?.()) {
      this.failWithCause("asr.realtime", new Error(normalized.message || "user_transcription_failed"));
      return false;
    }
    if (this.turnActivity === "user_speaking") {
      this.silenceSince = Date.now();
    }
    if (
      this.phase !== "speaking" &&
      this.toolsRunning === 0 &&
      !this.dispatchingNotice
    ) {
      this.resumeWaiting();
    }
  } else if (normalized.kind === "response_done") {
    const wasToolCallTurn = Boolean(
      responseId && this.toolCallResponseIds.delete(responseId),
    );
    this.responseInProgress = false;
    this.serverResponseDone = true;
    if (this.phase === "speaking") {
      // Guarantees `tick()` drains back to `listening` even if `audio_done` was omitted.
      this.outputStreamDone = true;
      this.speakingDrainStartedAt ||= Date.now();
    } else {
      this.responseId = "";
      this.turnId = "";
      if (this.dispatchingNotice && this.activeSpokenNotice) {
        this.noticeResponseFinishedDuringDispatch = true;
      } else if (this.activeSpokenNotice) {
        const completedNotice = this.activeSpokenNotice;
        this.activeSpokenNotice = undefined;
        this.activeSpokenNoticePcmBytes = 0;
        this.activeSpokenNoticeAudioChunks = 0;
        // Keep `restrictedUntilNextUserTurn` intact across secondary responses until next user speech.
        this.resolveSpokenNotice(completedNotice, {
          completed: false,
          interruptedReason: "empty_audio_stream",
          error: {
            stage: "voice.live.proactive",
            code: "ERR_TTS_EMPTY_AUDIO",
            reason: "Realtime proactive response ended without emitting playable PCM audio",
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
      }
      if (
        this.toolsRunning === 0 &&
        !this.dispatchingNotice &&
        this.turnActivity !== "user_speaking" &&
        !wasToolCallTurn
      ) {
        this.silenceSince = Date.now();
        this.resumeWaiting();
      }
    }
  } else if (normalized.kind === "tool_calls") {
    const isRestrictedTurn = Boolean(
      this.restrictedUntilNextUserTurn ||
        this.pendingRestrictedNoticeResponse ||
        this.activeSpokenNotice?.disallowTools ||
        this.activeSpokenNotice?.kind === "iui_choice" ||
        this.activeSpokenNotice?.kind === "iui_failure" ||
        (responseId && this.restrictedNoticeResponseIds.has(responseId)),
    );
    if (responseId) {
      if (isRestrictedTurn) {
        this.markRestrictedNoticeResponse(responseId);
        this.transport.blockContinuationForResponse(responseId);
        this.restrictedUntilNextUserTurn = true;
        this.pendingRestrictedNoticeResponse = false;
      } else {
        this.bindResponseToCurrentTurn(responseId);
      }
      if (this.toolCallResponseIds.size >= 128) {
        const oldest = this.toolCallResponseIds.values().next().value;
        if (oldest !== undefined) this.toolCallResponseIds.delete(oldest);
      }
      this.toolCallResponseIds.add(responseId);
    }
    for (const call of normalized.calls) {
      this.recordToolCallResponse(call.callId, responseId, isRestrictedTurn);
    }
    if (this.turnActivity === "waiting_user") {
      this.turnActivity = "awaiting_reply";
    }
    this.pauseTurnTimers();
    if (normalized.calls.length === 0) {
      this.startAwaitingTimer();
    }
  } else if (normalized.kind === "error") {
    return true; // SDK forwards the provider's original failure to the App.
  }
  return true;
}

export function publishHistory(this: SessionRuntime, history: RealtimeItem[]): void {
  if (this.disposed) return;
  const messages: VoiceConversationMessage[] = [];
  let skipPairedVerbatimAssistant = false;
  for (const item of history) {
    if (
      item.type !== "message" ||
      (item.role !== "user" && item.role !== "assistant")
    )
      continue;
    const content = item.content
      .map((part) =>
        "transcript" in part
          ? (part.transcript ?? "")
          : "text" in part
            ? part.text
            : "",
      )
      .join("");
    if (item.role === "user") {
      if (content.startsWith("[Verbatim Announcement]")) {
        skipPairedVerbatimAssistant = true;
        continue;
      }
      skipPairedVerbatimAssistant = false;
    } else if (skipPairedVerbatimAssistant) {
      skipPairedVerbatimAssistant = false;
      continue;
    }
    if (content) messages.push({ role: item.role, content });
  }
  this.options.onConversation?.(messages);
}

export function enterSpeaking(this: SessionRuntime, responseId: string): void {
  this.pauseTurnTimers();
  this.outputStreamDone = false;
  this.speakingLastActivityAt = Date.now();
  this.speakingDrainStartedAt = 0;
  this.audioStartedResponseId = responseId;
  this.phase = "speaking";
  logVoiceDiag(
    "response_audio_started",
    {
      provider: this.options.protocol.providerId,
      responseId,
    },
    this.lastAudioStatus,
  );
  this.publish({ phase: "speaking", error: "" });
}
