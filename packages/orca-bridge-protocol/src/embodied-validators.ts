import { BridgeProtocolError } from "./errors.js";
import {
  MOBILE_EMBODIED_METHODS,
  type EmbodiedBodyPulseAction,
  type EmbodiedCameraDimension,
  type EmbodiedCameraFacing,
  type MobileEmbodiedMethod,
} from "./embodied-messages.js";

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

function normalizeDimension(raw: unknown, stage: string): EmbodiedCameraDimension {
  if (raw === undefined) return 640;
  if (raw === 320 || raw === 640 || raw === 1280) return raw;
  throw new BridgeProtocolError({
    stage,
    code: "ERR_INVALID_PARAMS",
    reason: `Parameter "maxDimension" must be 320, 640, or 1280, got ${String(raw)}`,
  });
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

export function isMobileEmbodiedMethod(method: string): method is MobileEmbodiedMethod {
  return MOBILE_EMBODIED_METHODS.has(method);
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
    case "mobile.camera.stream.stop":
    case "mobile.body.stop":
      break;
    case "mobile.camera.capture": {
      params.facing = normalizeFacing(rawParams.facing, stage);
      params.maxDimension = normalizeDimension(rawParams.maxDimension, stage);
      break;
    }
    case "mobile.camera.stream.start": {
      params.facing = normalizeFacing(rawParams.facing, stage);
      params.maxDimension = normalizeDimension(rawParams.maxDimension, stage);
      const maxFps = optionalFiniteNumber(rawParams.maxFps, "maxFps", 1, 15, stage);
      params.maxFps = maxFps !== undefined ? Math.round(maxFps) : 5;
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
