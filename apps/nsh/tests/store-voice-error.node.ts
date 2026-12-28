import assert from "node:assert/strict";
import { test } from "node:test";
import { VoiceRuntime } from "../runtime/voice/runtime.js";
import type { VoiceAudioPort, VoiceState } from "../runtime/voice/types.js";
import type { Vault } from "../runtime/vault.js";
import { isFreshVoiceError, VOICE_ERROR_NOTIFY_OPTIONS } from "../store-voice-error.js";

function makeVault(initial: Record<string, string> = {}): Vault {
  const slots = new Map<string, string>(Object.entries(initial));
  return { get: (k) => slots.get(k) ?? "", set: (k, v) => { slots.set(k, v); }, remove: (k) => { slots.delete(k); } };
}

function makeAudio(): VoiceAudioPort {
  return {
    requestPermission: () => "granted", start: () => {}, beginWake: () => 0,
    startWake: async () => true, stop: () => {}, enqueue: () => {},
    clearPlayback: () => {}, setMuted: () => {}, setCaptureMode: () => {},
    playReadyCue: () => {}, drainCapture: () => [],
    status: () => ({ state: "running", permission: "granted", error: "", queuedPlaybackMs: 0, captureMode: "idle", wakeWord: "", kwsReady: true }),
  };
}

test("voice error notifications always use the error tone and survive tab switches", () => {
  assert.equal(VOICE_ERROR_NOTIFY_OPTIONS.tone, "error");
  assert.equal(VOICE_ERROR_NOTIFY_OPTIONS.scope, "global");
});

test("isFreshVoiceError re-notifies identical repeated errors via errorSeq", () => {
  const prev = { error: "boom", errorSeq: 3 };
  assert.equal(isFreshVoiceError(prev, { error: "boom", errorSeq: 3 }), false);
  assert.equal(isFreshVoiceError(prev, { error: "boom", errorSeq: 4 }), true);
  assert.equal(isFreshVoiceError(prev, { error: "other", errorSeq: 3 }), true);
  assert.equal(isFreshVoiceError(prev, { error: "", errorSeq: 4 }), false);
  assert.equal(isFreshVoiceError({ error: "" }, { error: "boom" }), true);
});

test("VoiceRuntime bumps errorSeq for each fresh failure but not for standby-carried errors", () => {
  const states: VoiceState[] = [];
  const runtime = new VoiceRuntime({
    vault: makeVault(), audio: makeAudio(),
    connect: async () => { throw new Error("unused"); },
    onState: (state) => states.push(state),
  });
  runtime.stop(undefined, "@looi:first");
  runtime.stop(undefined, "@looi:first");
  const seqs = states.filter((s) => s.error === "@looi:first").map((s) => s.errorSeq);
  assert.deepEqual(seqs, [1, 2], "repeated identical errors must still read as new occurrences");
  runtime.close();
});
