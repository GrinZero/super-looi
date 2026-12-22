import type { VoiceAudioPort } from "./types.js";

export type VoiceAudioStatusSnapshot = ReturnType<VoiceAudioPort["status"]>;

export interface AudioDiagSummary {
  readonly route?: string;
  readonly captureMode: string;
  readonly queuedMs: number;
  readonly aecBackend?: string;
  readonly aecActive?: boolean;
  readonly aecSystemEnabled?: boolean;
  readonly aecBypassed?: boolean;
  readonly aecDelayMs?: number;
  readonly aecMeasuredDelayMs?: number;
  readonly aecErleDb?: number;
  readonly gateSuppressed?: boolean;
  readonly gateReason?: string;
  readonly gateHangoverMs?: number;
  readonly gateBargeIn?: boolean;
  readonly gateHolding?: boolean;
  readonly gateSuppressedFrames?: number;
  readonly gateBargeInCount?: number;
  readonly gateLastBargeInReason?: string;
  readonly echoRefRms?: number;
}

/** Projects a native `VoiceAudioStatus` snapshot into a compact, secret-free diagnostic object. */
export function summarizeAudioDiag(status: VoiceAudioStatusSnapshot | undefined): AudioDiagSummary | undefined {
  if (!status) return undefined;
  return {
    ...(status.route ? { route: status.route } : {}),
    captureMode: status.captureMode,
    queuedMs: Math.round(status.queuedPlaybackMs * 10) / 10,
    ...(status.aecBackend !== undefined ? { aecBackend: status.aecBackend } : {}),
    ...(status.aecActive !== undefined ? { aecActive: status.aecActive } : {}),
    ...(status.aecSystemEnabled !== undefined ? { aecSystemEnabled: status.aecSystemEnabled } : {}),
    ...(status.aecBypassed !== undefined ? { aecBypassed: status.aecBypassed } : {}),
    ...(status.aecDelayMs !== undefined ? { aecDelayMs: status.aecDelayMs } : {}),
    ...(status.aecMeasuredDelayMs !== undefined ? { aecMeasuredDelayMs: status.aecMeasuredDelayMs } : {}),
    ...(status.aecErleDb !== undefined ? { aecErleDb: Math.round(status.aecErleDb * 10) / 10 } : {}),
    ...(status.echoGateSuppressed !== undefined ? { gateSuppressed: status.echoGateSuppressed } : {}),
    ...(status.echoGateReason !== undefined ? { gateReason: status.echoGateReason } : {}),
    ...(status.echoGateHangoverMs !== undefined ? { gateHangoverMs: status.echoGateHangoverMs } : {}),
    ...(status.echoGateBargeInActive !== undefined ? { gateBargeIn: status.echoGateBargeInActive } : {}),
    ...(status.echoGateHolding !== undefined ? { gateHolding: status.echoGateHolding } : {}),
    ...(status.echoGateSuppressedFrames !== undefined ? { gateSuppressedFrames: status.echoGateSuppressedFrames } : {}),
    ...(status.echoGateBargeInCount !== undefined ? { gateBargeInCount: status.echoGateBargeInCount } : {}),
    ...(status.echoGateLastBargeInReason ? { gateLastBargeInReason: status.echoGateLastBargeInReason } : {}),
    ...(status.echoRefRms !== undefined ? { echoRefRms: Math.round(status.echoRefRms * 1000) / 1000 } : {}),
  };
}

/** Emit a structured diagnostic log reusing a caller-supplied read-only status snapshot (never polls `audio.status()`). */
export function logVoiceDiag(
  event: string,
  fields: Record<string, unknown>,
  statusSnapshot?: VoiceAudioStatusSnapshot,
): void {
  const diag = summarizeAudioDiag(statusSnapshot);
  console.info("[voice.diag]", {
    event,
    ts: Date.now(),
    ...fields,
    ...(diag ? { audio: diag } : {}),
  });
}
