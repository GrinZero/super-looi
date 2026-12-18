import { BridgeProtocolError } from "./errors.js";
import {
  MOBILE_EMBODIED_METHODS,
  type EmbodiedBodyPulseAction,
  type EmbodiedCameraDimension,
  type EmbodiedCameraFacing,
  type EmbodiedTeleopInboundMessage,
  type MobileEmbodiedMethod,
} from "./embodied-messages.js";

const MAX_SDP_BYTES = 128 * 1024;
const MAX_ICE_CANDIDATE_LEN = 2048;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const VALID_BODY_PULSE_ACTIONS: ReadonlySet<string> = new Set<EmbodiedBodyPulseAction>([
  "head_up",
  "head_center",
  "head_down",
  "head_set",
  "forward",
  "backward",
  "turn_left",
  "turn_right",
  "move",
  "light_on",
  "light_off",
  "light_set",
  "read_power",
  "stop",
]);

function normalizeFacing(raw: unknown, stage: string): EmbodiedCameraFacing {
  if (raw === undefined) return "front";
  if (raw === "front" || raw === "back") return raw;
  throw new BridgeProtocolError({
    stage,
    code: "ERR_INVALID_PARAMS",
    reason: `Parameter "facing" must be "front" or "back", got ${String(raw)}`,
  });
}

function normalizeOptionalFacing(raw: unknown, stage: string): EmbodiedCameraFacing | undefined {
  if (raw === undefined) return undefined;
  return normalizeFacing(raw, stage);
}

function normalizeDimension(raw: unknown, stage: string, fallback: EmbodiedCameraDimension = 640): EmbodiedCameraDimension {
  if (raw === undefined) return fallback;
  if (raw === 320 || raw === 640 || raw === 1280) return raw;
  throw new BridgeProtocolError({
    stage,
    code: "ERR_INVALID_PARAMS",
    reason: `Parameter "maxDimension" must be 320, 640, or 1280, got ${String(raw)}`,
  });
}

function normalizeOptionalDimension(raw: unknown, stage: string): EmbodiedCameraDimension | undefined {
  if (raw === undefined) return undefined;
  return normalizeDimension(raw, stage);
}

function requireFiniteNumber(
  raw: unknown,
  key: string,
  min: number,
  max: number,
  stage: string,
): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new BridgeProtocolError({
      stage,
      code: "ERR_INVALID_PARAMS",
      reason: `Parameter "${key}" must be a finite number between ${min} and ${max}`,
    });
  }
  if (raw < min || raw > max) {
    throw new BridgeProtocolError({
      stage,
      code: "ERR_INVALID_PARAMS",
      reason: `Parameter "${key}" must be between ${min} and ${max}, got ${raw}`,
    });
  }
  return raw;
}

function optionalFiniteNumber(
  raw: unknown,
  key: string,
  min: number,
  max: number,
  stage: string,
): number | undefined {
  if (raw === undefined) return undefined;
  return requireFiniteNumber(raw, key, min, max, stage);
}

function optionalBoolean(raw: unknown, key: string, stage: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "boolean") {
    throw new BridgeProtocolError({
      stage,
      code: "ERR_INVALID_PARAMS",
      reason: `Parameter "${key}" must be a boolean`,
    });
  }
  return raw;
}

function requireSessionId(raw: unknown, stage: string): string {
  if (typeof raw !== "string" || !SAFE_SESSION_ID_RE.test(raw.trim())) {
    throw new BridgeProtocolError({
      stage,
      code: "ERR_INVALID_PARAMS",
      reason: 'Parameter "sessionId" must be a non-empty identifier (1..128 safe chars)',
    });
  }
  return raw.trim();
}

function optionalSessionId(raw: unknown, stage: string): string | undefined {
  if (raw === undefined) return undefined;
  return requireSessionId(raw, stage);
}

function requireSdp(raw: unknown, stage: string): string {
  if (typeof raw !== "string" || !raw.trim() || raw.length > MAX_SDP_BYTES || !raw.includes("v=0")) {
    throw new BridgeProtocolError({
      stage,
      code: "ERR_INVALID_PARAMS",
      reason: 'Parameter "sdp" must be a valid non-empty SDP string (<= 128KB)',
    });
  }
  return raw;
}

export function isMobileEmbodiedMethod(method: string): method is MobileEmbodiedMethod {
  return MOBILE_EMBODIED_METHODS.has(method);
}

export function validateTeleopDatagram(raw: unknown): EmbodiedTeleopInboundMessage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const seq = rec.seq;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) return null;
  if (rec.type === "body.stop") {
    return { type: "body.stop", seq };
  }
  if (rec.type === "servo.drive") {
    const speed = rec.speed;
    const turn = rec.turn;
    if (
      typeof speed !== "number" ||
      !Number.isFinite(speed) ||
      speed < -127 ||
      speed > 127 ||
      typeof turn !== "number" ||
      !Number.isFinite(turn) ||
      turn < -127 ||
      turn > 127
    ) {
      return null;
    }
    let ttlMs: number | undefined;
    if (rec.ttlMs !== undefined) {
      if (typeof rec.ttlMs !== "number" || !Number.isFinite(rec.ttlMs) || rec.ttlMs < 100 || rec.ttlMs > 2000) {
        return null;
      }
      ttlMs = Math.round(rec.ttlMs);
    }
    return {
      type: "servo.drive",
      seq,
      speed: Math.round(speed),
      turn: Math.round(turn),
      ...(ttlMs !== undefined ? { ttlMs } : {}),
    };
  }
  return null;
}

export function validateMobileEmbodiedCall(
  method: string,
  rawParams: Record<string, unknown> = {},
): { readonly method: MobileEmbodiedMethod; readonly params: Record<string, unknown> } {
  const stage = `protocol.embodied.validate(${method})`;
  if (!MOBILE_EMBODIED_METHODS.has(method)) {
    throw new BridgeProtocolError({
      stage,
      code: "ERR_UNKNOWN_METHOD",
      reason: `Unsupported mobile embodied method "${method}"`,
    });
  }
  if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
    throw new BridgeProtocolError({
      stage,
      code: "ERR_INVALID_PARAMS",
      reason: "Request params must be a plain object",
    });
  }

  const params: Record<string, unknown> = {};
  switch (method as MobileEmbodiedMethod) {
    case "mobile.embodied.status":
    case "mobile.body.stop":
      break;
    case "mobile.camera.capture": {
      params.facing = normalizeFacing(rawParams.facing, stage);
      params.maxDimension = normalizeDimension(rawParams.maxDimension, stage, 640);
      break;
    }
    case "mobile.webrtc.offer": {
      params.sessionId = requireSessionId(rawParams.sessionId, stage);
      params.sdp = requireSdp(rawParams.sdp, stage);
      params.facing = normalizeFacing(rawParams.facing, stage);
      params.maxDimension = normalizeDimension(rawParams.maxDimension, stage, 1280);
      const maxFps = optionalFiniteNumber(rawParams.maxFps, "maxFps", 1, 60, stage);
      params.maxFps = maxFps !== undefined ? Math.round(maxFps) : 30;
      params.audioReceive = optionalBoolean(rawParams.audioReceive, "audioReceive", stage) ?? true;
      params.audioSend = optionalBoolean(rawParams.audioSend, "audioSend", stage) ?? true;
      break;
    }
    case "mobile.webrtc.ice": {
      params.sessionId = requireSessionId(rawParams.sessionId, stage);
      const candidate = rawParams.candidate;
      if (typeof candidate !== "string" || candidate.length > MAX_ICE_CANDIDATE_LEN) {
        throw new BridgeProtocolError({
          stage,
          code: "ERR_INVALID_PARAMS",
          reason: `Parameter "candidate" must be a string (<= ${MAX_ICE_CANDIDATE_LEN} chars)`,
        });
      }
      params.candidate = candidate;
      if (rawParams.sdpMid !== undefined && rawParams.sdpMid !== null) {
        if (typeof rawParams.sdpMid !== "string" || rawParams.sdpMid.length > 64) {
          throw new BridgeProtocolError({
            stage,
            code: "ERR_INVALID_PARAMS",
            reason: 'Parameter "sdpMid" must be a string (<= 64 chars) or null',
          });
        }
        params.sdpMid = rawParams.sdpMid;
      }
      if (rawParams.sdpMLineIndex !== undefined && rawParams.sdpMLineIndex !== null) {
        params.sdpMLineIndex = Math.round(
          requireFiniteNumber(rawParams.sdpMLineIndex, "sdpMLineIndex", 0, 16, stage),
        );
      }
      break;
    }
    case "mobile.webrtc.reconfigure": {
      params.sessionId = requireSessionId(rawParams.sessionId, stage);
      const facing = normalizeOptionalFacing(rawParams.facing, stage);
      if (facing !== undefined) params.facing = facing;
      const maxDimension = normalizeOptionalDimension(rawParams.maxDimension, stage);
      if (maxDimension !== undefined) params.maxDimension = maxDimension;
      const maxFps = optionalFiniteNumber(rawParams.maxFps, "maxFps", 1, 60, stage);
      if (maxFps !== undefined) params.maxFps = Math.round(maxFps);
      const audioReceive = optionalBoolean(rawParams.audioReceive, "audioReceive", stage);
      if (audioReceive !== undefined) params.audioReceive = audioReceive;
      const audioSend = optionalBoolean(rawParams.audioSend, "audioSend", stage);
      if (audioSend !== undefined) params.audioSend = audioSend;
      const requestKeyframe = optionalBoolean(rawParams.requestKeyframe, "requestKeyframe", stage);
      if (requestKeyframe !== undefined) params.requestKeyframe = requestKeyframe;
      break;
    }
    case "mobile.webrtc.close": {
      const sessionId = optionalSessionId(rawParams.sessionId, stage);
      if (sessionId !== undefined) params.sessionId = sessionId;
      if (rawParams.reason !== undefined) {
        if (typeof rawParams.reason !== "string" || rawParams.reason.length > 256) {
          throw new BridgeProtocolError({
            stage,
            code: "ERR_INVALID_PARAMS",
            reason: 'Parameter "reason" must be a string (<= 256 chars)',
          });
        }
        params.reason = rawParams.reason;
      }
      break;
    }
    case "mobile.body.pulse": {
      const action = rawParams.action;
      if (typeof action !== "string" || !VALID_BODY_PULSE_ACTIONS.has(action)) {
        throw new BridgeProtocolError({
          stage,
          code: "ERR_INVALID_PARAMS",
          reason: `Parameter "action" must be a valid body pulse action, got ${String(action)}`,
        });
      }
      params.action = action;
      const durationMs = optionalFiniteNumber(rawParams.durationMs, "durationMs", 50, 5000, stage);
      if (durationMs !== undefined) params.durationMs = Math.round(durationMs);
      const headDegrees = optionalFiniteNumber(rawParams.headDegrees, "headDegrees", 0, 90, stage);
      if (headDegrees !== undefined) params.headDegrees = Math.round(headDegrees);
      const brightness = optionalFiniteNumber(rawParams.brightness, "brightness", 0, 100, stage);
      if (brightness !== undefined) params.brightness = Math.round(brightness);
      const speed = optionalFiniteNumber(rawParams.speed, "speed", -127, 127, stage);
      if (speed !== undefined) params.speed = Math.round(speed);
      const turn = optionalFiniteNumber(rawParams.turn, "turn", -127, 127, stage);
      if (turn !== undefined) params.turn = Math.round(turn);

      if (action === "head_set" && params.headDegrees === undefined) {
        throw new BridgeProtocolError({
          stage,
          code: "ERR_INVALID_PARAMS",
          reason: 'Action "head_set" requires numeric parameter "headDegrees" (0..90)',
        });
      }
      if (action === "light_set" && params.brightness === undefined) {
        throw new BridgeProtocolError({
          stage,
          code: "ERR_INVALID_PARAMS",
          reason: 'Action "light_set" requires numeric parameter "brightness" (0..100)',
        });
      }
      if (action === "move" && params.speed === undefined && params.turn === undefined) {
        throw new BridgeProtocolError({
          stage,
          code: "ERR_INVALID_PARAMS",
          reason: 'Action "move" requires at least one of "speed" or "turn"',
        });
      }
      break;
    }
    case "mobile.body.servo.drive": {
      params.speed = Math.round(requireFiniteNumber(rawParams.speed, "speed", -127, 127, stage));
      params.turn = Math.round(requireFiniteNumber(rawParams.turn, "turn", -127, 127, stage));
      const ttlMs = optionalFiniteNumber(rawParams.ttlMs, "ttlMs", 100, 2000, stage);
      params.ttlMs = ttlMs !== undefined ? Math.round(ttlMs) : 600;
      break;
    }
    case "mobile.motion.heading": {
      const resetHeadingDeg = optionalFiniteNumber(
        rawParams.resetHeadingDeg,
        "resetHeadingDeg",
        -360,
        360,
        stage,
      );
      if (resetHeadingDeg !== undefined) params.resetHeadingDeg = resetHeadingDeg;
      break;
    }
  }
  return { method: method as MobileEmbodiedMethod, params };
}
