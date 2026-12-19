import type { HomeControlCommand, JsonObject, JsonValue } from "@super-looi/contracts";
import type { ApplianceControlPrimitive } from "./types.js";

export type ValueValidationMode = "strict" | "clamp";

export type HomeControlValidationErrorCode =
  | "ERR_READONLY_METRIC"
  | "ERR_UNCONTROLLABLE"
  | "ERR_INVALID_TARGET_VALUE"
  | "ERR_VALUE_OUT_OF_RANGE"
  | "ERR_UNKNOWN_OPTION";

export interface ConvertedHomeCommand {
  readonly command: HomeControlCommand;
  readonly actualTargetValue: boolean | number | string | null;
}

export class HomeControlValidationError extends Error {
  readonly stage = "home.command_conversion" as const;
  readonly code: HomeControlValidationErrorCode;
  readonly reason: string;

  constructor(code: HomeControlValidationErrorCode, reason: string) {
    super(reason);
    this.name = "HomeControlValidationError";
    this.code = code;
    this.reason = reason;
  }
}

export function quantizeRangeValue(value: number, min: number, max: number, step: number): number {
  const safeStep = step > 0 && Number.isFinite(step) ? step : 1;
  if (!Number.isFinite(min) || !Number.isFinite(max) || max < min) {
    return Number(value.toFixed(8));
  }
  const steps = Math.min(
    Math.floor((max - min) / safeStep + 1e-9),
    Math.max(0, Math.round((value - min) / safeStep)),
  );
  return Number((min + steps * safeStep).toFixed(8));
}

function toJsonObject(input?: Record<string, unknown>): JsonObject {
  if (!input) return {};
  const result: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) {
      result[key] = value as JsonValue;
    }
  }
  return result;
}

function normalizeChoiceToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s·\-_/()（）]+/g, "");
}

export function primitiveToHomeCommand(
  primitive: ApplianceControlPrimitive,
  targetValue?: unknown,
  options?: { readonly mode?: ValueValidationMode },
): ConvertedHomeCommand {
  const mode: ValueValidationMode = options?.mode ?? "strict";

  if (primitive.kind === "metric") {
    throw new HomeControlValidationError(
      "ERR_READONLY_METRIC",
      `只读指标 "${primitive.label}" (${primitive.id}) 不支持控制写入`,
    );
  }

  if (primitive.kind === "action") {
    return {
      command: {
        entity_id: primitive.entityId,
        domain: primitive.domain,
        service: primitive.service,
        service_data: toJsonObject(primitive.serviceData),
      },
      actualTargetValue: null,
    };
  }

  if (!primitive.controllable) {
    throw new HomeControlValidationError(
      "ERR_UNCONTROLLABLE",
      `控制项 "${primitive.label}" (${primitive.id}) 当前不可控`,
    );
  }

  if (primitive.kind === "toggle") {
    if (typeof targetValue !== "boolean") {
      throw new HomeControlValidationError(
        "ERR_INVALID_TARGET_VALUE",
        `开关控制 "${primitive.label}" 需要明确的布尔目标值 (true/false)`,
      );
    }
    const service = targetValue
      ? (primitive.serviceOn ?? "turn_on")
      : (primitive.serviceOff ?? "turn_off");
    const serviceData = toJsonObject(
      targetValue ? primitive.serviceDataOn : primitive.serviceDataOff,
    );
    return {
      command: {
        entity_id: primitive.entityId,
        domain: primitive.domain,
        service,
        service_data: serviceData,
      },
      actualTargetValue: targetValue,
    };
  }

  if (primitive.kind === "range") {
    if (typeof targetValue !== "number" || !Number.isFinite(targetValue)) {
      throw new HomeControlValidationError(
        "ERR_INVALID_TARGET_VALUE",
        `数值控制 "${primitive.label}" 需要有效的有限数字目标值`,
      );
    }

    const { min, max, step } = primitive;
    if (mode === "strict" && (targetValue < min || targetValue > max)) {
      throw new HomeControlValidationError(
        "ERR_VALUE_OUT_OF_RANGE",
        `"${primitive.label}" 目标值 ${targetValue}${primitive.unit ?? ""} 超出允许范围 [${min}, ${max}]`,
      );
    }

    const clamped =
      mode === "clamp" ? Math.min(max, Math.max(min, targetValue)) : targetValue;
    const quantized = quantizeRangeValue(clamped, min, max, step);

    if (
      (primitive.id === "brightness" || primitive.parameterKey === "brightness_pct") &&
      primitive.domain === "light"
    ) {
      const clampedPct = Math.max(1, Math.min(100, Math.round(quantized)));
      const brightnessByte = Math.max(
        1,
        Math.min(255, Math.round((clampedPct / 100) * 255)),
      );
      return {
        command: {
          entity_id: primitive.entityId,
          domain: "light",
          service: "turn_on",
          service_data: { brightness: brightnessByte },
        },
        actualTargetValue: clampedPct,
      };
    }

    if (
      (primitive.id === "color_temp" || primitive.parameterKey === "color_temp_kelvin") &&
      primitive.domain === "light"
    ) {
      const kelvin = Math.round(quantized);
      return {
        command: {
          entity_id: primitive.entityId,
          domain: "light",
          service: "turn_on",
          service_data: { color_temp_kelvin: kelvin },
        },
        actualTargetValue: kelvin,
      };
    }

    return {
      command: {
        entity_id: primitive.entityId,
        domain: primitive.domain,
        service: primitive.service,
        service_data: { [primitive.parameterKey]: quantized },
      },
      actualTargetValue: quantized,
    };
  }

  // kind === "choice"
  if (typeof targetValue !== "string" && typeof targetValue !== "number") {
    throw new HomeControlValidationError(
      "ERR_INVALID_TARGET_VALUE",
      `选项控制 "${primitive.label}" 需要字符串或数字选项值`,
    );
  }

  const rawText = String(targetValue).trim();
  if (!rawText) {
    throw new HomeControlValidationError(
      "ERR_UNKNOWN_OPTION",
      `选项控制 "${primitive.label}" 目标值为空`,
    );
  }

  const lowerText = rawText.toLowerCase();
  const normalizedText = normalizeChoiceToken(rawText);

  const matched =
    primitive.options.find((opt) => opt.value === rawText) ??
    primitive.options.find((opt) => opt.value.trim().toLowerCase() === lowerText) ??
    primitive.options.find((opt) => opt.label.trim() === rawText) ??
    primitive.options.find((opt) => opt.label.trim().toLowerCase() === lowerText) ??
    primitive.options.find((opt) => normalizeChoiceToken(opt.label) === normalizedText) ??
    primitive.options.find((opt) => normalizeChoiceToken(opt.value) === normalizedText);

  if (!matched) {
    const available = primitive.options.map((o) => `${o.label}(${o.value})`).join(", ");
    throw new HomeControlValidationError(
      "ERR_UNKNOWN_OPTION",
      `"${primitive.label}" 不支持选项 "${rawText}"，可选值: [${available}]`,
    );
  }

  const useNumericPayload =
    primitive.parameterKey === "percentage" || primitive.service === "set_percentage";
  if (useNumericPayload) {
    const numVal = Number(matched.value);
    if (!Number.isFinite(numVal)) {
      throw new HomeControlValidationError(
        "ERR_INVALID_TARGET_VALUE",
        `"${primitive.label}" 选项 "${matched.value}" 无法转换为有效数值`,
      );
    }
    return {
      command: {
        entity_id: primitive.entityId,
        domain: primitive.domain,
        service: primitive.service,
        service_data: { [primitive.parameterKey]: numVal },
      },
      actualTargetValue: numVal,
    };
  }

  return {
    command: {
      entity_id: primitive.entityId,
      domain: primitive.domain,
      service: primitive.service,
      service_data: { [primitive.parameterKey]: matched.value },
    },
    actualTargetValue: matched.value,
  };
}
