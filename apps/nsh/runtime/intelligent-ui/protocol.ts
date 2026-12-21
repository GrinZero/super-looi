/**
 * Pure protocol types and runtime validators for Super-LOOI Intelligent UI v1.
 * Shared contract with Rust `apps/nsh/src/intelligent_ui/protocol.rs`.
 * No `nsh` or Node runtime imports allowed.
 */

export const PROTOCOL_VERSION = 1 as const;

export const ALLOWED_TOOLS = ["facts.summary"] as const;
export type AllowedTool = (typeof ALLOWED_TOOLS)[number];

export const PRIMITIVES = [
  "Panel",
  "Column",
  "Row",
  "Card",
  "Text",
  "Metric",
  "Button",
  "Slider",
  "Switch",
  "Segments",
  "List",
  "Progress",
  "Bars",
] as const;
export type Primitive = (typeof PRIMITIVES)[number];

export type Tone = "normal" | "muted" | "accent";
export type Gap = 4 | 8 | 12;
export type ButtonVariant = "primary" | "quiet";
export type EventName = "change" | "end" | "press";
export type ScalarValue = boolean | number | string;

export const IUI_LIMITS = {
  maxSourceBytes: 24 * 1024,
  maxTokens: 8192,
  maxAstDepth: 32,
  maxComponents: 12,
  maxHooks: 64,
  maxCallDepth: 12,
  maxMapItems: 16,
  maxTreeNodes: 128,
  maxTreeDepth: 10,
  maxInteractiveNodes: 16,
  maxSerializedTreeBytes: 48 * 1024,
  maxCheckpointBytes: 16 * 1024,
  maxKeyLength: 32,
  maxLabelScalars: 24,
  maxTextScalars: 160,
  maxUnitScalars: 8,
  maxSliderSteps: 1000,
  maxQueueItems: 8,
  maxQueueBytes: 128 * 1024,
  maxToolCallsPerSession: 4,
} as const;

export interface UiFailure {
  stage: string;
  code: string | number;
  reason: string;
  line?: number;
  column?: number;
  siteId?: number;
  cause?: UiFailure;
}

export interface Open {
  v: 1;
  sid: string;
  attempt: 0;
  allow: AllowedTool[];
}

export interface OpenReply {
  v: 1;
  sid: string;
  epoch: string;
}

export type StepBody =
  | { kind: "source"; attempt: 0 | 1; offset: number; chunk: string; eof: boolean }
  | {
      kind: "event";
      rev: number;
      eventSeq: number;
      id: string;
      binding: string;
      name: EventName;
      value?: ScalarValue;
    }
  | { kind: "result"; requestId: string; value?: { count: number }; error?: UiFailure }
  | { kind: "accept"; rev: number }
  | { kind: "reject"; rev: number }
  | { kind: "snapshot" };

export type Step = { v: 1; sid: string; epoch: string } & StepBody;

export interface SegmentOption {
  value: string;
  label: string;
}

export interface PanelProps {
  title: string;
}
export interface StackProps {
  gap?: Gap;
}
export interface CardProps {
  title?: string;
}
export interface TextProps {
  text: string;
  tone?: Tone;
  lines?: 1 | 2 | 3 | 4;
}
export interface MetricProps {
  label: string;
  value: string | number;
  unit?: string;
  tone?: Tone;
}
export interface ButtonProps {
  label: string;
  variant?: ButtonVariant;
  disabled?: boolean;
}
export interface SliderProps {
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  unit?: string;
  disabled?: boolean;
}
export interface SwitchProps {
  label: string;
  checked: boolean;
  disabled?: boolean;
}
export interface SegmentsProps {
  label: string;
  options: SegmentOption[];
  value: string;
  disabled?: boolean;
}
export interface ListProps {
  label?: string;
}
export interface ProgressProps {
  label: string;
  value: number;
}
export interface BarsProps {
  label: string;
  values: number[];
  labels: string[];
}

export type DataProps =
  | PanelProps
  | StackProps
  | CardProps
  | TextProps
  | MetricProps
  | ButtonProps
  | SliderProps
  | SwitchProps
  | SegmentsProps
  | ListProps
  | ProgressProps
  | BarsProps;

export interface UiNode {
  id: string;
  type: Primitive;
  key: string;
  props: DataProps;
  events: Partial<Record<EventName, string>>;
  children: UiNode[];
}

export type Op =
  | { op: "props"; id: string; props: DataProps; events: UiNode["events"] }
  | { op: "children"; id: string; children: UiNode[] };

export interface FrameBase {
  v: 1;
  sid: string;
  epoch: string;
  rev: number;
  baseRev: number;
  throughEvent: number;
  attempt: 0 | 1;
  final: boolean;
}

export type Frame = FrameBase & ({ kind: "tree"; root: UiNode } | { kind: "patch"; ops: Op[] });

export type Action =
  | { kind: "submit"; values: Record<string, ScalarValue> }
  | { kind: "invokeTool"; name: "facts.summary"; requestId: string; args: Record<string, never> }
  | { kind: "close" };

export type HostResponse<T> = { ok: true; result: T } | { ok: false; error: UiFailure };

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: UiFailure };

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const PRIMITIVE_SET = new Set<string>(PRIMITIVES);
const TOOL_SET = new Set<string>(ALLOWED_TOOLS);
const TONE_SET = new Set<string>(["normal", "muted", "accent"]);
const EVENT_NAME_SET = new Set<string>(["change", "end", "press"]);
const KEY_RE = /^[A-Za-z0-9_-]{1,32}$/;

function fail(stage: string, code: string, reason: string): { ok: false; error: UiFailure } {
  return { ok: false, error: { stage, code, reason } };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): string | null {
  const allow = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) return `forbidden key "${key}"`;
    if (!allow.has(key)) return `unknown field "${key}"`;
  }
  return null;
}

function scalarLength(s: string): number {
  let count = 0;
  for (const _ch of s) count += 1;
  return count;
}

function utf8ByteLength(s: string): number {
  let bytes = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

function isSafeNonNegativeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && Number.isSafeInteger(v) && v >= 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isNonEmptyString(v: unknown, maxBytes = 256): v is string {
  return typeof v === "string" && v.length > 0 && utf8ByteLength(v) <= maxBytes;
}

function isScalar(v: unknown): v is ScalarValue {
  if (typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (typeof v === "string") return scalarLength(v) <= IUI_LIMITS.maxTextScalars;
  return false;
}

function decimalPlaces(n: number): number {
  const s = n.toString().toLowerCase();
  const expIdx = s.indexOf("e");
  if (expIdx >= 0) {
    const mantissa = s.slice(0, expIdx);
    const exp = Number.parseInt(s.slice(expIdx + 1), 10);
    const dotIdx = mantissa.indexOf(".");
    const frac = dotIdx >= 0 ? mantissa.length - dotIdx - 1 : 0;
    return Math.max(0, frac - exp);
  }
  const dotIdx = s.indexOf(".");
  return dotIdx >= 0 ? s.length - dotIdx - 1 : 0;
}

function isAlignedStep(min: number, max: number, step: number, value: number): string | null {
  if (min >= max) return "slider min must be less than max";
  if (step <= 0) return "slider step must be greater than 0";
  if (value < min - 1e-9 || value > max + 1e-9) return "slider value out of range";
  const decimals = Math.min(9, Math.max(decimalPlaces(min), decimalPlaces(max), decimalPlaces(step), decimalPlaces(value)));
  const scale = 10 ** decimals;
  const sMin = Math.round(min * scale);
  const sMax = Math.round(max * scale);
  const sStep = Math.round(step * scale);
  const sVal = Math.round(value * scale);
  if (sStep <= 0) return "slider step precision underflow";
  const totalSpan = sMax - sMin;
  if (totalSpan / sStep > IUI_LIMITS.maxSliderSteps) {
    return `slider exceeds max ${IUI_LIMITS.maxSliderSteps} steps`;
  }
  if ((sVal - sMin) % sStep !== 0) {
    return "slider value is not aligned to step";
  }
  return null;
}

/**
 * Scan raw JSON text for duplicate object keys and forbidden prototype keys
 * before calling `JSON.parse`. Handles nested objects, arrays, and escapes.
 */
export function scanJsonDuplicateKeys(raw: string): string | null {
  const len = raw.length;
  let pos = 0;

  const skipWs = (): void => {
    while (pos < len) {
      const ch = raw.charCodeAt(pos);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13) pos += 1;
      else break;
    }
  };

  const readString = (): string | null => {
    if (raw.charCodeAt(pos) !== 34) return null;
    const start = pos;
    pos += 1;
    while (pos < len) {
      const ch = raw.charCodeAt(pos);
      if (ch === 92) {
        pos += 2;
        continue;
      }
      if (ch === 34) {
        pos += 1;
        try {
          return JSON.parse(raw.slice(start, pos)) as string;
        } catch {
          return null;
        }
      }
      pos += 1;
    }
    return null;
  };

  const parseValue = (depth: number): string | null => {
    if (depth > 32) return "JSON nesting depth exceeded";
    skipWs();
    if (pos >= len) return "unexpected end of JSON";
    const ch = raw.charCodeAt(pos);
    if (ch === 123) {
      // '{'
      pos += 1;
      const seen = new Set<string>();
      skipWs();
      if (pos < len && raw.charCodeAt(pos) === 125) {
        pos += 1;
        return null;
      }
      while (pos < len) {
        skipWs();
        const key = readString();
        if (key === null) return "expected JSON object key string";
        if (FORBIDDEN_KEYS.has(key)) return `forbidden key "${key}"`;
        if (seen.has(key)) return `duplicate key "${key}"`;
        seen.add(key);
        skipWs();
        if (raw.charCodeAt(pos) !== 58) return "expected ':' after JSON object key";
        pos += 1;
        const err = parseValue(depth + 1);
        if (err) return err;
        skipWs();
        const sep = raw.charCodeAt(pos);
        if (sep === 44) {
          pos += 1;
          continue;
        }
        if (sep === 125) {
          pos += 1;
          return null;
        }
        return "expected ',' or '}' in JSON object";
      }
      return "unterminated JSON object";
    }
    if (ch === 91) {
      // '['
      pos += 1;
      skipWs();
      if (pos < len && raw.charCodeAt(pos) === 93) {
        pos += 1;
        return null;
      }
      while (pos < len) {
        const err = parseValue(depth + 1);
        if (err) return err;
        skipWs();
        const sep = raw.charCodeAt(pos);
        if (sep === 44) {
          pos += 1;
          continue;
        }
        if (sep === 93) {
          pos += 1;
          return null;
        }
        return "expected ',' or ']' in JSON array";
      }
      return "unterminated JSON array";
    }
    if (ch === 34) {
      return readString() === null ? "invalid JSON string" : null;
    }
    while (pos < len) {
      const c = raw.charCodeAt(pos);
      if (c === 44 || c === 93 || c === 125 || c === 32 || c === 9 || c === 10 || c === 13) break;
      pos += 1;
    }
    return null;
  };

  const err = parseValue(0);
  if (err) return err;
  skipWs();
  if (pos !== len) return "trailing data after JSON value";
  return null;
}

export function parseStrictJson(raw: string): ValidationResult<unknown> {
  if (typeof raw !== "string") {
    return fail("protocol.json", "E_INVALID_TYPE", "expected JSON string");
  }
  const dupErr = scanJsonDuplicateKeys(raw);
  if (dupErr) {
    return fail("protocol.json", dupErr.includes("duplicate") ? "E_DUPLICATE_KEY" : "E_PROTO_POLLUTION", dupErr);
  }
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch (err) {
    return fail("protocol.json", "E_INVALID_JSON", err instanceof Error ? err.message : String(err));
  }
}

export function validateUiFailure(value: unknown, depth = 0): ValidationResult<UiFailure> {
  if (depth > 8) return fail("protocol.failure", "E_LIMIT_EXCEEDED", "failure cause depth exceeded");
  if (!isPlainRecord(value)) return fail("protocol.failure", "E_INVALID_TYPE", "failure must be an object");
  const extra = hasOnlyKeys(value, ["stage", "code", "reason", "line", "column", "siteId", "cause"]);
  if (extra) return fail("protocol.failure", "E_UNKNOWN_FIELD", extra);
  if (!isNonEmptyString(value.stage, 128)) return fail("protocol.failure", "E_INVALID_FIELD", "failure.stage must be non-empty string");
  if (!(isNonEmptyString(value.code, 64) || isFiniteNumber(value.code))) {
    return fail("protocol.failure", "E_INVALID_FIELD", "failure.code must be string or number");
  }
  if (typeof value.reason !== "string" || utf8ByteLength(value.reason) > 1024) {
    return fail("protocol.failure", "E_INVALID_FIELD", "failure.reason must be bounded string");
  }
  for (const field of ["line", "column", "siteId"] as const) {
    if (value[field] !== undefined && !isSafeNonNegativeInt(value[field])) {
      return fail("protocol.failure", "E_INVALID_FIELD", `failure.${field} must be non-negative integer`);
    }
  }
  if (value.cause !== undefined) {
    const causeRes = validateUiFailure(value.cause, depth + 1);
    if (!causeRes.ok) return causeRes;
  }
  return { ok: true, value: value as unknown as UiFailure };
}

export function validateOpen(value: unknown): ValidationResult<Open> {
  if (!isPlainRecord(value)) return fail("protocol.open", "E_INVALID_TYPE", "open must be an object");
  const extra = hasOnlyKeys(value, ["v", "sid", "attempt", "allow"]);
  if (extra) return fail("protocol.open", "E_UNKNOWN_FIELD", extra);
  if (value.v !== PROTOCOL_VERSION) return fail("protocol.open", "E_VERSION", "expected v=1");
  if (!isNonEmptyString(value.sid, 128)) return fail("protocol.open", "E_INVALID_FIELD", "sid must be non-empty string");
  if (value.attempt !== 0) return fail("protocol.open", "E_INVALID_FIELD", "open attempt must be 0");
  if (!Array.isArray(value.allow) || value.allow.length > ALLOWED_TOOLS.length) {
    return fail("protocol.open", "E_INVALID_FIELD", "allow must be bounded array");
  }
  const seen = new Set<string>();
  for (const item of value.allow) {
    if (typeof item !== "string" || !TOOL_SET.has(item)) {
      return fail("protocol.open", "E_FORBIDDEN_TOOL", `disallowed tool "${String(item)}"`);
    }
    if (seen.has(item)) return fail("protocol.open", "E_DUPLICATE_KEY", `duplicate allow "${item}"`);
    seen.add(item);
  }
  return { ok: true, value: value as unknown as Open };
}

export function validateStep(value: unknown): ValidationResult<Step> {
  if (!isPlainRecord(value)) return fail("protocol.step", "E_INVALID_TYPE", "step must be an object");
  if (value.v !== PROTOCOL_VERSION) return fail("protocol.step", "E_VERSION", "expected v=1");
  if (!isNonEmptyString(value.sid, 128)) return fail("protocol.step", "E_INVALID_FIELD", "sid must be non-empty string");
  if (!isNonEmptyString(value.epoch, 64)) return fail("protocol.step", "E_INVALID_FIELD", "epoch must be non-empty string");
  if (typeof value.kind !== "string") return fail("protocol.step", "E_INVALID_FIELD", "step.kind must be string");

  switch (value.kind) {
    case "source": {
      const extra = hasOnlyKeys(value, ["v", "sid", "epoch", "kind", "attempt", "offset", "chunk", "eof"]);
      if (extra) return fail("protocol.step", "E_UNKNOWN_FIELD", extra);
      if (value.attempt !== 0 && value.attempt !== 1) return fail("protocol.step", "E_INVALID_FIELD", "attempt must be 0 or 1");
      if (!isSafeNonNegativeInt(value.offset) || value.offset > IUI_LIMITS.maxSourceBytes) {
        return fail("protocol.step", "E_LIMIT_EXCEEDED", "offset out of range");
      }
      if (typeof value.chunk !== "string" || utf8ByteLength(value.chunk) > IUI_LIMITS.maxSourceBytes) {
        return fail("protocol.step", "E_LIMIT_EXCEEDED", "chunk out of range");
      }
      if (typeof value.eof !== "boolean") return fail("protocol.step", "E_INVALID_FIELD", "eof must be boolean");
      return { ok: true, value: value as unknown as Step };
    }
    case "event": {
      const extra = hasOnlyKeys(value, ["v", "sid", "epoch", "kind", "rev", "eventSeq", "id", "binding", "name", "value"]);
      if (extra) return fail("protocol.step", "E_UNKNOWN_FIELD", extra);
      if (!isSafeNonNegativeInt(value.rev) || value.rev < 1) return fail("protocol.step", "E_INVALID_FIELD", "rev must be >= 1");
      if (!isSafeNonNegativeInt(value.eventSeq) || value.eventSeq < 1) return fail("protocol.step", "E_INVALID_FIELD", "eventSeq must be >= 1");
      if (!isNonEmptyString(value.id, 64)) return fail("protocol.step", "E_INVALID_FIELD", "id must be non-empty string");
      if (!isNonEmptyString(value.binding, 128)) return fail("protocol.step", "E_INVALID_FIELD", "binding must be non-empty string");
      if (typeof value.name !== "string" || !EVENT_NAME_SET.has(value.name)) {
        return fail("protocol.step", "E_INVALID_FIELD", "invalid event name");
      }
      if (value.name === "press" && value.value !== undefined) {
        return fail("protocol.step", "E_INVALID_FIELD", "press event must not carry value");
      }
      if (value.value !== undefined && !isScalar(value.value)) {
        return fail("protocol.step", "E_INVALID_FIELD", "event.value must be finite scalar");
      }
      return { ok: true, value: value as unknown as Step };
    }
    case "result": {
      const extra = hasOnlyKeys(value, ["v", "sid", "epoch", "kind", "requestId", "value", "error"]);
      if (extra) return fail("protocol.step", "E_UNKNOWN_FIELD", extra);
      if (!isNonEmptyString(value.requestId, 128)) return fail("protocol.step", "E_INVALID_FIELD", "requestId must be non-empty string");
      const hasValue = value.value !== undefined;
      const hasError = value.error !== undefined;
      if (hasValue === hasError) return fail("protocol.step", "E_INVALID_FIELD", "result requires exactly one of value or error");
      if (hasValue) {
        if (!isPlainRecord(value.value)) return fail("protocol.step", "E_INVALID_FIELD", "result.value must be object");
        const vExtra = hasOnlyKeys(value.value, ["count"]);
        if (vExtra) return fail("protocol.step", "E_UNKNOWN_FIELD", vExtra);
        if (!isSafeNonNegativeInt(value.value.count)) return fail("protocol.step", "E_INVALID_FIELD", "result.value.count must be non-negative int");
      } else {
        const errRes = validateUiFailure(value.error);
        if (!errRes.ok) return errRes;
      }
      return { ok: true, value: value as unknown as Step };
    }
    case "accept":
    case "reject": {
      const extra = hasOnlyKeys(value, ["v", "sid", "epoch", "kind", "rev"]);
      if (extra) return fail("protocol.step", "E_UNKNOWN_FIELD", extra);
      if (!isSafeNonNegativeInt(value.rev) || value.rev < 1) return fail("protocol.step", "E_INVALID_FIELD", "rev must be >= 1");
      return { ok: true, value: value as unknown as Step };
    }
    case "snapshot": {
      const extra = hasOnlyKeys(value, ["v", "sid", "epoch", "kind"]);
      if (extra) return fail("protocol.step", "E_UNKNOWN_FIELD", extra);
      return { ok: true, value: value as unknown as Step };
    }
    default:
      return fail("protocol.step", "E_UNKNOWN_KIND", `unknown step kind "${value.kind}"`);
  }
}

function validateLabel(v: unknown, field: string): string | null {
  if (typeof v !== "string") return `${field} must be string`;
  const len = scalarLength(v);
  if (len === 0 || len > IUI_LIMITS.maxLabelScalars) {
    return `${field} must be 1..=${IUI_LIMITS.maxLabelScalars} unicode scalars`;
  }
  return null;
}

function validateUnit(v: unknown): string | null {
  if (v === undefined) return null;
  if (typeof v !== "string" || scalarLength(v) > IUI_LIMITS.maxUnitScalars) {
    return `unit must be <=${IUI_LIMITS.maxUnitScalars} unicode scalars`;
  }
  return null;
}

function validateTone(v: unknown): string | null {
  if (v === undefined) return null;
  if (typeof v !== "string" || !TONE_SET.has(v)) return `invalid tone "${String(v)}"`;
  return null;
}

function validateDisabled(v: unknown): string | null {
  if (v !== undefined && typeof v !== "boolean") return "disabled must be boolean";
  return null;
}

function validatePropsForType(type: Primitive, props: unknown): string | null {
  if (!isPlainRecord(props)) return "props must be object";
  switch (type) {
    case "Panel": {
      const extra = hasOnlyKeys(props, ["title"]);
      if (extra) return extra;
      return validateLabel(props.title, "Panel.title");
    }
    case "Column":
    case "Row": {
      const extra = hasOnlyKeys(props, ["gap"]);
      if (extra) return extra;
      if (props.gap !== undefined && props.gap !== 4 && props.gap !== 8 && props.gap !== 12) {
        return "gap must be 4, 8, or 12";
      }
      return null;
    }
    case "Card": {
      const extra = hasOnlyKeys(props, ["title"]);
      if (extra) return extra;
      return props.title === undefined ? null : validateLabel(props.title, "Card.title");
    }
    case "Text": {
      const extra = hasOnlyKeys(props, ["text", "tone", "lines"]);
      if (extra) return extra;
      if (typeof props.text !== "string" || scalarLength(props.text) > IUI_LIMITS.maxTextScalars) {
        return `Text.text must be <=${IUI_LIMITS.maxTextScalars} unicode scalars`;
      }
      const toneErr = validateTone(props.tone);
      if (toneErr) return toneErr;
      if (
        props.lines !== undefined &&
        props.lines !== 1 &&
        props.lines !== 2 &&
        props.lines !== 3 &&
        props.lines !== 4
      ) {
        return "Text.lines must be 1..=4";
      }
      return null;
    }
    case "Metric": {
      const extra = hasOnlyKeys(props, ["label", "value", "unit", "tone"]);
      if (extra) return extra;
      const lbl = validateLabel(props.label, "Metric.label");
      if (lbl) return lbl;
      if (!(isFiniteNumber(props.value) || (typeof props.value === "string" && scalarLength(props.value) <= IUI_LIMITS.maxLabelScalars))) {
        return "Metric.value must be finite number or short string";
      }
      return validateUnit(props.unit) ?? validateTone(props.tone);
    }
    case "Button": {
      const extra = hasOnlyKeys(props, ["label", "variant", "disabled"]);
      if (extra) return extra;
      const lbl = validateLabel(props.label, "Button.label");
      if (lbl) return lbl;
      if (props.variant !== undefined && props.variant !== "primary" && props.variant !== "quiet") {
        return "Button.variant must be primary or quiet";
      }
      return validateDisabled(props.disabled);
    }
    case "Slider": {
      const extra = hasOnlyKeys(props, ["label", "min", "max", "step", "value", "unit", "disabled"]);
      if (extra) return extra;
      const lbl = validateLabel(props.label, "Slider.label");
      if (lbl) return lbl;
      if (!isFiniteNumber(props.min) || !isFiniteNumber(props.max) || !isFiniteNumber(props.step) || !isFiniteNumber(props.value)) {
        return "Slider min/max/step/value must be finite numbers";
      }
      return isAlignedStep(props.min, props.max, props.step, props.value) ?? validateUnit(props.unit) ?? validateDisabled(props.disabled);
    }
    case "Switch": {
      const extra = hasOnlyKeys(props, ["label", "checked", "disabled"]);
      if (extra) return extra;
      const lbl = validateLabel(props.label, "Switch.label");
      if (lbl) return lbl;
      if (typeof props.checked !== "boolean") return "Switch.checked must be boolean";
      return validateDisabled(props.disabled);
    }
    case "Segments": {
      const extra = hasOnlyKeys(props, ["label", "options", "value", "disabled"]);
      if (extra) return extra;
      const lbl = validateLabel(props.label, "Segments.label");
      if (lbl) return lbl;
      if (!Array.isArray(props.options) || props.options.length < 2 || props.options.length > 4) {
        return "Segments.options must have 2..=4 items";
      }
      const values = new Set<string>();
      for (const opt of props.options) {
        if (!isPlainRecord(opt)) return "Segments option must be object";
        const oExtra = hasOnlyKeys(opt, ["value", "label"]);
        if (oExtra) return oExtra;
        if (typeof opt.value !== "string" || !KEY_RE.test(opt.value)) {
          return "Segments option.value must match key pattern";
        }
        if (values.has(opt.value)) return `duplicate segment value "${opt.value}"`;
        values.add(opt.value);
        const oLbl = validateLabel(opt.label, "Segments.option.label");
        if (oLbl) return oLbl;
      }
      if (typeof props.value !== "string" || !values.has(props.value)) {
        return "Segments.value must match one of options";
      }
      return validateDisabled(props.disabled);
    }
    case "List": {
      const extra = hasOnlyKeys(props, ["label"]);
      if (extra) return extra;
      return props.label === undefined ? null : validateLabel(props.label, "List.label");
    }
    case "Progress": {
      const extra = hasOnlyKeys(props, ["label", "value"]);
      if (extra) return extra;
      const lbl = validateLabel(props.label, "Progress.label");
      if (lbl) return lbl;
      if (!isFiniteNumber(props.value) || props.value < 0 || props.value > 100) {
        return "Progress.value must be in 0..=100";
      }
      return null;
    }
    case "Bars": {
      const extra = hasOnlyKeys(props, ["label", "values", "labels"]);
      if (extra) return extra;
      const lbl = validateLabel(props.label, "Bars.label");
      if (lbl) return lbl;
      if (!Array.isArray(props.values) || props.values.length < 1 || props.values.length > 16) {
        return "Bars.values must have 1..=16 items";
      }
      if (!Array.isArray(props.labels) || props.labels.length !== props.values.length) {
        return "Bars.labels must match Bars.values length";
      }
      for (const v of props.values) {
        if (!isFiniteNumber(v) || v < 0) return "Bars.values items must be non-negative finite numbers";
      }
      for (const l of props.labels) {
        const lErr = validateLabel(l, "Bars.labels[]");
        if (lErr) return lErr;
      }
      return null;
    }
  }
}

interface TreeStats {
  nodes: number;
  interactive: number;
  primaryButtons: number;
  inputKeys: Set<string>;
}

function validateEvents(events: unknown, type: Primitive): string | null {
  if (!isPlainRecord(events)) return "events must be object";
  const allowed: Record<Primitive, readonly EventName[]> = {
    Panel: [],
    Column: [],
    Row: [],
    Card: [],
    Text: [],
    Metric: [],
    List: [],
    Progress: [],
    Bars: [],
    Button: ["press"],
    Slider: ["change", "end"],
    Switch: ["change"],
    Segments: ["change"],
  };
  const extra = hasOnlyKeys(events, allowed[type]);
  if (extra) return extra;
  for (const k of Object.keys(events)) {
    if (!isNonEmptyString(events[k], 128)) return `events.${k} must be non-empty string`;
  }
  return null;
}

function validateNode(
  node: unknown,
  depth: number,
  inCard: boolean,
  inList: boolean,
  stats: TreeStats,
): string | null {
  if (depth > IUI_LIMITS.maxTreeDepth) return `tree depth exceeds ${IUI_LIMITS.maxTreeDepth}`;
  stats.nodes += 1;
  if (stats.nodes > IUI_LIMITS.maxTreeNodes) return `tree nodes exceed ${IUI_LIMITS.maxTreeNodes}`;
  if (!isPlainRecord(node)) return "node must be object";
  const extra = hasOnlyKeys(node, ["id", "type", "key", "props", "events", "children"]);
  if (extra) return extra;
  if (!isNonEmptyString(node.id, 64)) return "node.id must be non-empty string";
  if (typeof node.type !== "string" || !PRIMITIVE_SET.has(node.type)) {
    return `unknown primitive "${String(node.type)}"`;
  }
  const type = node.type as Primitive;
  if (typeof node.key !== "string" || !KEY_RE.test(node.key)) {
    return `invalid key "${String(node.key)}"`;
  }
  if (depth === 1 && type !== "Panel") return "root node must be Panel";
  if (depth > 1 && type === "Panel") return "Panel can only be root";
  if (type === "Card" && inCard) return "Card cannot be nested inside Card";
  if (type === "List" && inList) return "List cannot be nested inside List";

  const propsErr = validatePropsForType(type, node.props);
  if (propsErr) return propsErr;
  const evErr = validateEvents(node.events, type);
  if (evErr) return evErr;

  if (type === "Button" || type === "Slider" || type === "Switch" || type === "Segments") {
    stats.interactive += 1;
    if (stats.interactive > IUI_LIMITS.maxInteractiveNodes) {
      return `interactive nodes exceed ${IUI_LIMITS.maxInteractiveNodes}`;
    }
    if (type !== "Button") {
      if (stats.inputKeys.has(node.key)) return `duplicate input key "${node.key}"`;
      stats.inputKeys.add(node.key);
    } else if ((node.props as ButtonProps).variant === "primary") {
      stats.primaryButtons += 1;
      if (stats.primaryButtons > 1) return "at most one primary Button allowed";
    }
  }

  if (!Array.isArray(node.children)) return "children must be array";
  const count = node.children.length;
  if (type === "Panel" && (count < 1 || count > 8)) return "Panel must have 1..=8 children";
  if (type === "Column" && count > 8) return "Column must have <=8 children";
  if (type === "Row" && count > 2) return "Row must have <=2 children";
  if (type === "Card" && count > 6) return "Card must have <=6 children";
  if (type === "List" && count > 16) return "List must have <=16 children";
  if (
    (type === "Text" ||
      type === "Metric" ||
      type === "Button" ||
      type === "Slider" ||
      type === "Switch" ||
      type === "Segments" ||
      type === "Progress" ||
      type === "Bars") &&
    count > 0
  ) {
    return `${type} cannot have children`;
  }

  const siblingKeys = new Set<string>();
  for (const child of node.children) {
    if (isPlainRecord(child) && typeof child.key === "string") {
      if (siblingKeys.has(child.key)) return `duplicate sibling key "${child.key}"`;
      siblingKeys.add(child.key);
    }
    const err = validateNode(child, depth + 1, inCard || type === "Card", inList || type === "List", stats);
    if (err) return err;
  }
  return null;
}

export function validateUiNodeTree(root: unknown): ValidationResult<UiNode> {
  const stats: TreeStats = {
    nodes: 0,
    interactive: 0,
    primaryButtons: 0,
    inputKeys: new Set<string>(),
  };
  const err = validateNode(root, 1, false, false, stats);
  if (err) return fail("protocol.tree", "E_INVALID_TREE", err);
  return { ok: true, value: root as UiNode };
}

export function validateFrame(value: unknown): ValidationResult<Frame> {
  if (!isPlainRecord(value)) return fail("protocol.frame", "E_INVALID_TYPE", "frame must be object");
  if (value.v !== PROTOCOL_VERSION) return fail("protocol.frame", "E_VERSION", "expected v=1");
  if (!isNonEmptyString(value.sid, 128)) return fail("protocol.frame", "E_INVALID_FIELD", "sid required");
  if (!isNonEmptyString(value.epoch, 64)) return fail("protocol.frame", "E_INVALID_FIELD", "epoch required");
  if (!isSafeNonNegativeInt(value.rev) || value.rev < 1) return fail("protocol.frame", "E_INVALID_FIELD", "rev must be >= 1");
  if (!isSafeNonNegativeInt(value.baseRev)) return fail("protocol.frame", "E_INVALID_FIELD", "baseRev must be >= 0");
  if (!isSafeNonNegativeInt(value.throughEvent)) return fail("protocol.frame", "E_INVALID_FIELD", "throughEvent must be >= 0");
  if (value.attempt !== 0 && value.attempt !== 1) return fail("protocol.frame", "E_INVALID_FIELD", "attempt must be 0 or 1");
  if (typeof value.final !== "boolean") return fail("protocol.frame", "E_INVALID_FIELD", "final must be boolean");

  if (value.kind === "tree") {
    const extra = hasOnlyKeys(value, ["v", "sid", "epoch", "rev", "baseRev", "throughEvent", "attempt", "final", "kind", "root"]);
    if (extra) return fail("protocol.frame", "E_UNKNOWN_FIELD", extra);
    const treeRes = validateUiNodeTree(value.root);
    if (!treeRes.ok) return treeRes;
    return { ok: true, value: value as unknown as Frame };
  }
  if (value.kind === "patch") {
    const extra = hasOnlyKeys(value, ["v", "sid", "epoch", "rev", "baseRev", "throughEvent", "attempt", "final", "kind", "ops"]);
    if (extra) return fail("protocol.frame", "E_UNKNOWN_FIELD", extra);
    if (!Array.isArray(value.ops) || value.ops.length > IUI_LIMITS.maxTreeNodes) {
      return fail("protocol.frame", "E_LIMIT_EXCEEDED", "ops must be bounded array");
    }
    for (const op of value.ops) {
      if (!isPlainRecord(op)) return fail("protocol.frame", "E_INVALID_FIELD", "op must be object");
      if (op.op === "props") {
        const oExtra = hasOnlyKeys(op, ["op", "id", "props", "events"]);
        if (oExtra) return fail("protocol.frame", "E_UNKNOWN_FIELD", oExtra);
        if (!isNonEmptyString(op.id, 64)) return fail("protocol.frame", "E_INVALID_FIELD", "op.id required");
        if (!isPlainRecord(op.props) || !isPlainRecord(op.events)) {
          return fail("protocol.frame", "E_INVALID_FIELD", "op.props/events must be objects");
        }
        for (const k of Object.keys(op.props)) {
          if (FORBIDDEN_KEYS.has(k)) return fail("protocol.frame", "E_PROTO_POLLUTION", `forbidden key "${k}"`);
        }
        for (const k of Object.keys(op.events)) {
          if (!EVENT_NAME_SET.has(k) || !isNonEmptyString(op.events[k], 128)) {
            return fail("protocol.frame", "E_INVALID_FIELD", `invalid op.events.${k}`);
          }
        }
      } else if (op.op === "children") {
        const oExtra = hasOnlyKeys(op, ["op", "id", "children"]);
        if (oExtra) return fail("protocol.frame", "E_UNKNOWN_FIELD", oExtra);
        if (!isNonEmptyString(op.id, 64)) return fail("protocol.frame", "E_INVALID_FIELD", "op.id required");
        if (!Array.isArray(op.children) || op.children.length > IUI_LIMITS.maxMapItems) {
          return fail("protocol.frame", "E_LIMIT_EXCEEDED", "op.children must be bounded array");
        }
        const stats: TreeStats = { nodes: 0, interactive: 0, primaryButtons: 0, inputKeys: new Set() };
        const siblingKeys = new Set<string>();
        for (const child of op.children) {
          if (isPlainRecord(child) && typeof child.key === "string") {
            if (siblingKeys.has(child.key)) return fail("protocol.frame", "E_DUPLICATE_KEY", `duplicate sibling key "${child.key}"`);
            siblingKeys.add(child.key);
          }
          const err = validateNode(child, 2, false, false, stats);
          if (err) return fail("protocol.frame", "E_INVALID_TREE", err);
        }
      } else {
        return fail("protocol.frame", "E_UNKNOWN_KIND", `unknown op "${String(op.op)}"`);
      }
    }
    return { ok: true, value: value as unknown as Frame };
  }
  return fail("protocol.frame", "E_UNKNOWN_KIND", `unknown frame kind "${String(value.kind)}"`);
}

export function validateAction(value: unknown): ValidationResult<Action> {
  if (!isPlainRecord(value)) return fail("protocol.action", "E_INVALID_TYPE", "action must be object");
  switch (value.kind) {
    case "submit": {
      const extra = hasOnlyKeys(value, ["kind", "values"]);
      if (extra) return fail("protocol.action", "E_UNKNOWN_FIELD", extra);
      if (!isPlainRecord(value.values)) return fail("protocol.action", "E_INVALID_FIELD", "submit.values must be object");
      const keys = Object.keys(value.values);
      if (keys.length > IUI_LIMITS.maxInteractiveNodes) {
        return fail("protocol.action", "E_LIMIT_EXCEEDED", "submit.values exceeds limit");
      }
      for (const k of keys) {
        if (FORBIDDEN_KEYS.has(k)) return fail("protocol.action", "E_PROTO_POLLUTION", `forbidden key "${k}"`);
        if (!KEY_RE.test(k)) return fail("protocol.action", "E_INVALID_FIELD", `invalid submit key "${k}"`);
        if (!isScalar(value.values[k])) return fail("protocol.action", "E_INVALID_FIELD", `invalid submit value for "${k}"`);
      }
      return { ok: true, value: value as unknown as Action };
    }
    case "invokeTool": {
      const extra = hasOnlyKeys(value, ["kind", "name", "requestId", "args"]);
      if (extra) return fail("protocol.action", "E_UNKNOWN_FIELD", extra);
      if (value.name !== "facts.summary") return fail("protocol.action", "E_FORBIDDEN_TOOL", "only facts.summary allowed");
      if (!isNonEmptyString(value.requestId, 128)) return fail("protocol.action", "E_INVALID_FIELD", "requestId required");
      if (!isPlainRecord(value.args) || Object.keys(value.args).length > 0) {
        return fail("protocol.action", "E_INVALID_FIELD", "facts.summary args must be empty object");
      }
      return { ok: true, value: value as unknown as Action };
    }
    case "close": {
      const extra = hasOnlyKeys(value, ["kind"]);
      if (extra) return fail("protocol.action", "E_UNKNOWN_FIELD", extra);
      return { ok: true, value: value as unknown as Action };
    }
    default:
      return fail("protocol.action", "E_UNKNOWN_KIND", `unknown action kind "${String(value.kind)}"`);
  }
}
