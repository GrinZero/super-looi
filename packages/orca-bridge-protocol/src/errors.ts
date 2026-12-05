export const PROTOCOL_VERSION = 1 as const;
export const MAX_WORKSPACE_PREVIEW_BYTES = 4 * 1024 * 1024;
export const MAX_WORKSPACE_CHUNK_BYTES = 4 * 1024 * 1024;
export const MAX_WORKSPACE_DOWNLOAD_BYTES = 64 * 1024 * 1024;
export const MAX_TERMINAL_READ_LINES = 200;
export const HEARTBEAT_INTERVAL_MS = 15_000;
export const REPLAY_WINDOW_SIZE = 64;

export type DisconnectReason =
  | "offline_backgrounded"
  | "user_disconnect"
  | "unpaired"
  | "shutdown"
  | "protocol_error";

export interface BridgeError {
  readonly stage: string;
  readonly code: string;
  readonly reason: string;
  readonly retryable?: boolean;
}

export class BridgeProtocolError extends Error {
  readonly stage: string;
  readonly code: string;
  readonly reason: string;
  readonly retryable: boolean;

  constructor(err: BridgeError) {
    super(`[stage=${err.stage} code=${err.code}] ${err.reason}`);
    this.name = "BridgeProtocolError";
    this.stage = err.stage;
    this.code = err.code;
    this.reason = err.reason;
    this.retryable = Boolean(err.retryable);
  }

  toBridgeError(): BridgeError {
    return {
      stage: this.stage,
      code: this.code,
      reason: this.reason,
      ...(this.retryable ? { retryable: true } : {}),
    };
  }
}

export function extractBridgeError(
  error: unknown,
  defaultStage: string,
  defaultCode = "ERR_BRIDGE_UNKNOWN",
): BridgeError {
  if (error instanceof BridgeProtocolError) return error.toBridgeError();
  if (error && typeof error === "object") {
    const rec = error as Record<string, unknown>;
    const stage = typeof rec.stage === "string" && rec.stage.trim() ? rec.stage : defaultStage;
    const code =
      typeof rec.code === "string" || typeof rec.code === "number"
        ? String(rec.code)
        : defaultCode;
    const reason =
      typeof rec.reason === "string" && rec.reason.trim()
        ? rec.reason
        : error instanceof Error
          ? error.message
          : String(error);
    return {
      stage,
      code,
      reason,
      ...(rec.retryable === true ? { retryable: true } : {}),
    };
  }
  return {
    stage: defaultStage,
    code: defaultCode,
    reason: error instanceof Error ? error.message : String(error),
  };
}
