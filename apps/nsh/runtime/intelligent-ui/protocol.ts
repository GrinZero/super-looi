/**
 * Pure protocol types and runtime validators for Super-LOOI Intelligent UI v1.
 * Shared contract with Rust `apps/nsh/src/intelligent_ui/protocol.rs`.
 * No `nsh` or Node runtime imports allowed.
 */

export const PROTOCOL_VERSION = 1 as const;
export const MAX_SAFE_INT = Number.MAX_SAFE_INTEGER;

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
  "QrCode",
] as const;
export type Primitive = (typeof PRIMITIVES)[number];

export type Tone = "normal" | "muted" | "accent";
export type Gap = 4 | 8 | 12;
export type ButtonVariant = "primary" | "quiet";
export type ButtonActionKind = "submit" | "close" | "invokeTool";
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
  maxUrlScalars: 2048,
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
  actionKind?: ButtonActionKind;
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
export interface QrCodeProps {
  url: string;
  label?: string;
  description?: string;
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
  | BarsProps
  | QrCodeProps;

interface UiNodeBase<T extends Primitive, P extends DataProps, E extends Partial<Record<EventName, string>>> {
  id: string;
  type: T;
  key: string;
  props: P;
  events: E;
  children: UiNode[];
}

export type UiNode =
  | UiNodeBase<"Panel", PanelProps, Record<string, never>>
  | UiNodeBase<"Column", StackProps, Record<string, never>>
  | UiNodeBase<"Row", StackProps, Record<string, never>>
  | UiNodeBase<"Card", CardProps, Record<string, never>>
  | UiNodeBase<"Text", TextProps, Record<string, never>>
  | UiNodeBase<"Metric", MetricProps, Record<string, never>>
  | UiNodeBase<"Button", ButtonProps, { press: string }>
  | UiNodeBase<"Slider", SliderProps, { change: string; end: string }>
  | UiNodeBase<"Switch", SwitchProps, { change: string }>
  | UiNodeBase<"Segments", SegmentsProps, { change: string }>
  | UiNodeBase<"List", ListProps, Record<string, never>>
  | UiNodeBase<"Progress", ProgressProps, Record<string, never>>
  | UiNodeBase<"Bars", BarsProps, Record<string, never>>
  | UiNodeBase<"QrCode", QrCodeProps, Record<string, never>>;

export type Op =
  | { op: "props"; id: string; props: DataProps; events: Partial<Record<EventName, string>> }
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
const CONTAINER_SET = new Set<string>(["Panel", "Column", "Row", "Card", "List"]);
const INPUT_SET = new Set<string>(["Slider", "Switch", "Segments"]);
const TOOL_SET = new Set<string>(ALLOWED_TOOLS);
const TONE_SET = new Set<string>(["normal", "muted", "accent"]);
const ACTION_KIND_SET = new Set<string>(["submit", "close", "invokeTool"]);
const EVENT_NAME_SET = new Set<string>(["change", "end", "press"]);
const KEY_RE = /^[A-Za-z0-9_-]{1,32}$/;

function isForbiddenKey(key: string): boolean {
  return (
    FORBIDDEN_KEYS.has(key) ||
    key.startsWith("__iui_") ||
    key.startsWith("__looi_") ||
    key.startsWith("__nsh_")
  );
}

function isValidKey(key: string): boolean {
  return KEY_RE.test(key) && !isForbiddenKey(key);
}

function fail(stage: string, code: string, reason: string): { ok: false; error: UiFailure } {
  return { ok: false, error: { stage, code, reason } };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): string | null {
  const allow = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (isForbiddenKey(key)) return `forbidden key "${key}"`;
    if (!allow.has(key)) return `unknown field "${key}"`;
    if (obj[key] === null) return `field "${key}" must not be null`;
  }
  return null;
}

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= s.length) return true;
      const next = s.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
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
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function isSafeNonNegativeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && Number.isSafeInteger(v) && v >= 0 && v <= MAX_SAFE_INT;
}

function isSafeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && Number.isSafeInteger(v);
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

const MAX_U32 = 0xffff_ffff;

function keyErrorCode(msg: string): string {
  if (msg.startsWith("forbidden key ")) return "E_PROTO_POLLUTION";
  if (msg.includes("must not be null")) return "E_INVALID_FIELD";
  return "E_UNKNOWN_FIELD";
}

function isIuiWhitespace(cp: number): boolean {
  return (
    cp === 0x0009 ||
    cp === 0x000a ||
    cp === 0x000b ||
    cp === 0x000c ||
    cp === 0x000d ||
    cp === 0x0020 ||
    cp === 0x0085 ||
    cp === 0x00a0 ||
    cp === 0x1680 ||
    (cp >= 0x2000 && cp <= 0x200a) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    cp === 0x202f ||
    cp === 0x205f ||
    cp === 0x3000 ||
    cp === 0xfeff
  );
}

function isBlankStr(s: string): boolean {
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp === undefined || !isIuiWhitespace(cp)) return false;
  }
  return true;
}

function isNonEmptyString(v: unknown, maxBytes = 256): v is string {
  return (
    typeof v === "string" &&
    v.length > 0 &&
    !isBlankStr(v) &&
    !hasLoneSurrogate(v) &&
    utf8ByteLength(v) <= maxBytes
  );
}

function isBoundedString(v: unknown, maxScalars: number): v is string {
  return typeof v === "string" && !hasLoneSurrogate(v) && scalarLength(v) <= maxScalars;
}

function isScalar(v: unknown): v is ScalarValue {
  if (typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (typeof v === "string") return isBoundedString(v, IUI_LIMITS.maxTextScalars);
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

function scaleExactInt(n: number, scale: number): bigint | string {
  const scaled = n * scale;
  if (!Number.isFinite(scaled) || Math.abs(scaled) > MAX_SAFE_INT) {
    return "slider numeric precision exceeds safe integer range";
  }
  const rounded = Math.round(scaled);
  if (Math.abs(scaled - rounded) > 1e-9) {
    return "slider value loses precision at step scale";
  }
  return BigInt(rounded);
}

function isAlignedStep(min: number, max: number, step: number, value: number): string | null {
  if (min >= max) return "slider min must be less than max";
  if (step <= 0) return "slider step must be greater than 0";
  const decimals = Math.max(
    decimalPlaces(min),
    decimalPlaces(max),
    decimalPlaces(step),
    decimalPlaces(value),
  );
  if (decimals > 6) return "slider precision exceeds 6 decimal places";
  const scale = 10 ** decimals;
  const sMin = scaleExactInt(min, scale);
  if (typeof sMin === "string") return sMin;
  const sMax = scaleExactInt(max, scale);
  if (typeof sMax === "string") return sMax;
  const sStep = scaleExactInt(step, scale);
  if (typeof sStep === "string") return sStep;
  const sVal = scaleExactInt(value, scale);
  if (typeof sVal === "string") return sVal;
  if (sStep <= 0n) return "slider step must be strictly positive";
  const span = sMax - sMin;
  if (span <= 0n) return "slider max must be strictly greater than min";
  if (span % sStep !== 0n) return "slider span (max - min) must be an exact multiple of step";
  if (span / sStep > BigInt(IUI_LIMITS.maxSliderSteps)) {
    return `slider exceeds max ${IUI_LIMITS.maxSliderSteps} steps`;
  }
  if (sVal < sMin || sVal > sMax) return "slider value out of range";
  if ((sVal - sMin) % sStep !== 0n) return "slider value is not aligned to step";
  return null;
}

interface JsonScanError {
  code: "E_INVALID_JSON" | "E_LIMIT_EXCEEDED" | "E_DUPLICATE_KEY" | "E_PROTO_POLLUTION";
  reason: string;
}

/**
 * Scan raw JSON text for duplicate object keys, forbidden prototype keys,
 * excessive nesting depth, and malformed JSON before calling `JSON.parse`.
 */
export function scanJsonDuplicateKeys(raw: string): string | null {
  const err = scanJsonStrict(raw);
  return err ? err.reason : null;
}

function scanJsonStrict(raw: string): JsonScanError | null {
  const len = raw.length;
  let pos = 0;

  const skipWs = (): void => {
    while (pos < len) {
      const ch = raw.charCodeAt(pos);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13) pos += 1;
      else break;
    }
  };

  const readString = (): { ok: true; value: string } | { ok: false; err: JsonScanError } => {
    if (raw.charCodeAt(pos) !== 34) {
      return { ok: false, err: { code: "E_INVALID_JSON", reason: "expected JSON string" } };
    }
    const start = pos;
    pos += 1;
    while (pos < len) {
      const ch = raw.charCodeAt(pos);
      if (ch === 92) {
        if (pos + 1 >= len) {
          return { ok: false, err: { code: "E_INVALID_JSON", reason: "unterminated JSON escape" } };
        }
        pos += 2;
        continue;
      }
      if (ch === 34) {
        pos += 1;
        try {
          return { ok: true, value: JSON.parse(raw.slice(start, pos)) as string };
        } catch {
          return { ok: false, err: { code: "E_INVALID_JSON", reason: "invalid JSON string" } };
        }
      }
      pos += 1;
    }
    return { ok: false, err: { code: "E_INVALID_JSON", reason: "unterminated JSON string" } };
  };

  const parseValue = (depth: number): JsonScanError | null => {
    if (depth > IUI_LIMITS.maxAstDepth) {
      return { code: "E_LIMIT_EXCEEDED", reason: "JSON nesting depth exceeded" };
    }
    skipWs();
    if (pos >= len) {
      return { code: "E_INVALID_JSON", reason: "unexpected end of JSON" };
    }
    const ch = raw.charCodeAt(pos);
    if (ch === 123) {
      pos += 1;
      const seen = new Set<string>();
      skipWs();
      if (pos < len && raw.charCodeAt(pos) === 125) {
        pos += 1;
        return null;
      }
      while (pos < len) {
        skipWs();
        const keyRes = readString();
        if (!keyRes.ok) return keyRes.err;
        const key = keyRes.value;
        if (isForbiddenKey(key)) {
          return { code: "E_PROTO_POLLUTION", reason: `forbidden key "${key}"` };
        }
        if (seen.has(key)) {
          return { code: "E_DUPLICATE_KEY", reason: `duplicate key "${key}"` };
        }
        seen.add(key);
        skipWs();
        if (raw.charCodeAt(pos) !== 58) {
          return { code: "E_INVALID_JSON", reason: "expected ':' after JSON object key" };
        }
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
        return { code: "E_INVALID_JSON", reason: "expected ',' or '}' in JSON object" };
      }
      return { code: "E_INVALID_JSON", reason: "unterminated JSON object" };
    }
    if (ch === 91) {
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
        return { code: "E_INVALID_JSON", reason: "expected ',' or ']' in JSON array" };
      }
      return { code: "E_INVALID_JSON", reason: "unterminated JSON array" };
    }
    if (ch === 34) {
      const sRes = readString();
      return sRes.ok ? null : sRes.err;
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
  if (pos !== len) {
    return { code: "E_INVALID_JSON", reason: "trailing data after JSON value" };
  }
  return null;
}

function containsLoneSurrogateDeep(value: unknown, depth = 0): boolean {
  if (depth > IUI_LIMITS.maxAstDepth) return true;
  if (typeof value === "string") return hasLoneSurrogate(value);
  if (Array.isArray(value)) {
    return value.some((item) => containsLoneSurrogateDeep(item, depth + 1));
  }
  if (isPlainRecord(value)) {
    for (const k of Object.keys(value)) {
      if (hasLoneSurrogate(k) || containsLoneSurrogateDeep(value[k], depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

export function parseStrictJson(raw: string): ValidationResult<unknown> {
  if (typeof raw !== "string") {
    return fail("protocol.json", "E_INVALID_TYPE", "expected JSON string");
  }
  if (hasLoneSurrogate(raw)) {
    return fail("protocol.json", "E_INVALID_UNICODE", "lone UTF-16 surrogate in JSON");
  }
  const scanErr = scanJsonStrict(raw);
  if (scanErr) {
    return fail("protocol.json", scanErr.code, scanErr.reason);
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (containsLoneSurrogateDeep(parsed)) {
      return fail("protocol.json", "E_INVALID_UNICODE", "lone UTF-16 surrogate in decoded JSON string");
    }
    return { ok: true, value: parsed };
  } catch (err) {
    return fail("protocol.json", "E_INVALID_JSON", err instanceof Error ? err.message : String(err));
  }
}

export function validateUiFailure(value: unknown, depth = 0): ValidationResult<UiFailure> {
  if (depth > 8) return fail("protocol.failure", "E_LIMIT_EXCEEDED", "failure cause depth exceeded");
  if (!isPlainRecord(value)) return fail("protocol.failure", "E_INVALID_TYPE", "failure must be an object");
  const extra = hasOnlyKeys(value, ["stage", "code", "reason", "line", "column", "siteId", "cause"]);
  if (extra) return fail("protocol.failure", keyErrorCode(extra), extra);
  if (!isNonEmptyString(value.stage, 128)) {
    return fail("protocol.failure", "E_INVALID_FIELD", "failure.stage must be non-empty string");
  }
  if (!(isNonEmptyString(value.code, 64) || isSafeInt(value.code))) {
    return fail("protocol.failure", "E_INVALID_FIELD", "failure.code must be non-empty string or safe integer");
  }
  if (typeof value.reason !== "string" || hasLoneSurrogate(value.reason) || utf8ByteLength(value.reason) > 1024) {
    return fail("protocol.failure", "E_INVALID_FIELD", "failure.reason must be bounded valid string");
  }
  for (const field of ["line", "column", "siteId"] as const) {
    const v = value[field];
    if (v !== undefined && (!isSafeNonNegativeInt(v) || v > MAX_U32)) {
      return fail("protocol.failure", "E_INVALID_FIELD", `failure.${field} must be u32 safe non-negative integer`);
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
  if (extra) return fail("protocol.open", keyErrorCode(extra), extra);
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
      if (extra) return fail("protocol.step", keyErrorCode(extra), extra);
      if (value.attempt !== 0 && value.attempt !== 1) return fail("protocol.step", "E_INVALID_FIELD", "attempt must be 0 or 1");
      if (!isSafeNonNegativeInt(value.offset) || value.offset > IUI_LIMITS.maxSourceBytes) {
        return fail("protocol.step", "E_LIMIT_EXCEEDED", "offset out of range");
      }
      if (typeof value.chunk !== "string" || hasLoneSurrogate(value.chunk) || utf8ByteLength(value.chunk) > IUI_LIMITS.maxSourceBytes) {
        return fail("protocol.step", "E_LIMIT_EXCEEDED", "chunk invalid or out of range");
      }
      if (typeof value.eof !== "boolean") return fail("protocol.step", "E_INVALID_FIELD", "eof must be boolean");
      return { ok: true, value: value as unknown as Step };
    }
    case "event": {
      const extra = hasOnlyKeys(value, ["v", "sid", "epoch", "kind", "rev", "eventSeq", "id", "binding", "name", "value"]);
      if (extra) return fail("protocol.step", keyErrorCode(extra), extra);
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
      if (extra) return fail("protocol.step", keyErrorCode(extra), extra);
      if (!isNonEmptyString(value.requestId, 128)) return fail("protocol.step", "E_INVALID_FIELD", "requestId must be non-empty string");
      const hasValue = value.value !== undefined;
      const hasError = value.error !== undefined;
      if (hasValue === hasError) return fail("protocol.step", "E_INVALID_FIELD", "result requires exactly one of value or error");
      if (hasValue) {
        if (!isPlainRecord(value.value)) return fail("protocol.step", "E_INVALID_FIELD", "result.value must be object");
        const vExtra = hasOnlyKeys(value.value, ["count"]);
        if (vExtra) return fail("protocol.step", keyErrorCode(vExtra), vExtra);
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
      if (extra) return fail("protocol.step", keyErrorCode(extra), extra);
      if (!isSafeNonNegativeInt(value.rev) || value.rev < 1) return fail("protocol.step", "E_INVALID_FIELD", "rev must be >= 1");
      return { ok: true, value: value as unknown as Step };
    }
    case "snapshot": {
      const extra = hasOnlyKeys(value, ["v", "sid", "epoch", "kind"]);
      if (extra) return fail("protocol.step", keyErrorCode(extra), extra);
      return { ok: true, value: value as unknown as Step };
    }
    default:
      return fail("protocol.step", "E_UNKNOWN_KIND", `unknown step kind "${value.kind}"`);
  }
}

function validateLabel(v: unknown, field: string): string | null {
  if (typeof v !== "string" || hasLoneSurrogate(v)) return `${field} must be valid string`;
  const len = scalarLength(v);
  if (len === 0 || len > IUI_LIMITS.maxLabelScalars || isBlankStr(v)) {
    return `${field} must be non-blank 1..=${IUI_LIMITS.maxLabelScalars} unicode scalars`;
  }
  return null;
}

function validateUnit(v: unknown): string | null {
  if (v === undefined) return null;
  if (!isBoundedString(v, IUI_LIMITS.maxUnitScalars)) {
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

function isValidUrlAuthority(authority: string): boolean {
  if (!authority || authority.includes("@")) return false;
  let host = authority;
  let portStr: string | undefined;
  if (authority.startsWith("[")) {
    const closeBracket = authority.indexOf("]");
    if (closeBracket <= 1) return false;
    host = authority.slice(1, closeBracket);
    if (!/^[0-9A-Fa-f:]+$/.test(host) || !host.includes(":")) return false;
    const rest = authority.slice(closeBracket + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(":")) return false;
      portStr = rest.slice(1);
    }
  } else {
    const colon = authority.indexOf(":");
    if (colon >= 0) {
      if (authority.indexOf(":", colon + 1) >= 0) return false;
      host = authority.slice(0, colon);
      portStr = authority.slice(colon + 1);
    }
    if (
      !host ||
      host.startsWith(".") ||
      host.endsWith(".") ||
      host.includes("..") ||
      !/^[A-Za-z0-9.-]+$/.test(host)
    ) {
      return false;
    }
    for (const label of host.split(".")) {
      if (!label || label.startsWith("-") || label.endsWith("-")) return false;
    }
  }
  if (portStr !== undefined) {
    if (!/^\d{1,5}$/.test(portStr)) return false;
    const port = Number.parseInt(portStr, 10);
    if (port < 1 || port > 65535) return false;
  }
  return true;
}

export function validateQrCodeUrl(v: unknown, field = "QrCode.url"): string | null {
  if (typeof v !== "string" || hasLoneSurrogate(v)) return `${field} must be valid string`;
  const len = scalarLength(v);
  if (len === 0 || len > IUI_LIMITS.maxUrlScalars) {
    return `${field} must be 1..=${IUI_LIMITS.maxUrlScalars} unicode scalars`;
  }
  for (const ch of v) {
    const cp = ch.codePointAt(0);
    if (cp === undefined || cp <= 0x1f || cp === 0x7f || isIuiWhitespace(cp)) {
      return `${field} must not contain whitespace or control characters`;
    }
  }
  if (!v.startsWith("https://")) {
    return `${field} must use https:// scheme`;
  }
  const rest = v.slice("https://".length);
  const slashIdx = rest.search(/[/?#]/);
  const authority = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
  if (!isValidUrlAuthority(authority)) {
    return `${field} must have a valid host without credentials`;
  }
  try {
    const parsed = new URL(v);
    if (parsed.protocol !== "https:" || !parsed.hostname || parsed.username || parsed.password) {
      return `${field} must be a valid https:// URL`;
    }
  } catch {
    return `${field} must be a valid https:// URL`;
  }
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
      if (!isBoundedString(props.text, IUI_LIMITS.maxTextScalars)) {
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
      if (!(isFiniteNumber(props.value) || isBoundedString(props.value, IUI_LIMITS.maxLabelScalars))) {
        return "Metric.value must be finite number or short string";
      }
      return validateUnit(props.unit) ?? validateTone(props.tone);
    }
    case "Button": {
      const extra = hasOnlyKeys(props, ["label", "variant", "disabled", "actionKind"]);
      if (extra) return extra;
      const lbl = validateLabel(props.label, "Button.label");
      if (lbl) return lbl;
      if (props.variant !== undefined && props.variant !== "primary" && props.variant !== "quiet") {
        return "Button.variant must be primary or quiet";
      }
      if (props.actionKind !== undefined && (typeof props.actionKind !== "string" || !ACTION_KIND_SET.has(props.actionKind))) {
        return "Button.actionKind must be submit, close, or invokeTool";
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
      // §3.2 does not expose `disabled` on Segments.
      const extra = hasOnlyKeys(props, ["label", "options", "value"]);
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
        if (typeof opt.value !== "string" || !isValidKey(opt.value)) {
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
      return null;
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
    case "QrCode": {
      const extra = hasOnlyKeys(props, ["url", "label", "description"]);
      if (extra) return extra;
      const urlErr = validateQrCodeUrl(props.url, "QrCode.url");
      if (urlErr) return urlErr;
      if (props.label !== undefined) {
        const lblErr = validateLabel(props.label, "QrCode.label");
        if (lblErr) return lblErr;
      }
      if (props.description !== undefined) {
        if (
          typeof props.description !== "string" ||
          hasLoneSurrogate(props.description) ||
          isBlankStr(props.description) ||
          scalarLength(props.description) > IUI_LIMITS.maxTextScalars
        ) {
          return `QrCode.description must be non-blank 1..=${IUI_LIMITS.maxTextScalars} unicode scalars`;
        }
      }
      return null;
    }
  }
}

interface TreeStats {
  nodes: number;
  interactive: number;
  primaryButtons: number;
  submitButtons: number;
  inputKeys: Set<string>;
  ids: Set<string>;
}

function validateEvents(events: unknown, type: Primitive): string | null {
  if (!isPlainRecord(events)) return "events must be object";
  const spec: Record<Primitive, { allowed: readonly EventName[]; required: readonly EventName[] }> = {
    Panel: { allowed: [], required: [] },
    Column: { allowed: [], required: [] },
    Row: { allowed: [], required: [] },
    Card: { allowed: [], required: [] },
    Text: { allowed: [], required: [] },
    Metric: { allowed: [], required: [] },
    List: { allowed: [], required: [] },
    Progress: { allowed: [], required: [] },
    Bars: { allowed: [], required: [] },
    QrCode: { allowed: [], required: [] },
    Button: { allowed: ["press"], required: ["press"] },
    Slider: { allowed: ["change", "end"], required: ["change", "end"] },
    Switch: { allowed: ["change"], required: ["change"] },
    Segments: { allowed: ["change"], required: ["change"] },
  };
  const extra = hasOnlyKeys(events, spec[type].allowed);
  if (extra) return extra;
  for (const k of Object.keys(events)) {
    if (!isNonEmptyString(events[k], 128)) return `events.${k} must be non-empty string`;
  }
  for (const req of spec[type].required) {
    if (!(req in events)) return `${type} requires event "${req}"`;
  }
  return null;
}

function validateNode(
  node: unknown,
  depth: number,
  inCard: boolean,
  inList: boolean,
  isPanelDirect: boolean,
  isPanelLastDirect: boolean,
  stats: TreeStats,
): string | null {
  if (depth > IUI_LIMITS.maxTreeDepth) return `tree depth exceeds ${IUI_LIMITS.maxTreeDepth}`;
  stats.nodes += 1;
  if (stats.nodes > IUI_LIMITS.maxTreeNodes) return `tree nodes exceed ${IUI_LIMITS.maxTreeNodes}`;
  if (!isPlainRecord(node)) return "node must be object";
  const extra = hasOnlyKeys(node, ["id", "type", "key", "props", "events", "children"]);
  if (extra) return extra;
  if (!isNonEmptyString(node.id, 64)) return "node.id must be non-empty string";
  if (stats.ids.has(node.id)) return `duplicate node id "${node.id}"`;
  stats.ids.add(node.id);
  if (typeof node.type !== "string" || !PRIMITIVE_SET.has(node.type)) {
    return `unknown primitive "${String(node.type)}"`;
  }
  const type = node.type as Primitive;
  if (typeof node.key !== "string" || !isValidKey(node.key)) {
    return `invalid key "${String(node.key)}"`;
  }
  if (depth === 1) {
    if (type !== "Panel") return "root node must be Panel";
    if (node.key !== "root") return 'Panel root key must be "root"';
  } else if (type === "Panel") {
    return "Panel can only be root";
  }
  if (type === "Card" && inCard) return "Card cannot be nested inside Card";
  if (type === "List" && inList) return "List cannot be nested inside List";

  const propsErr = validatePropsForType(type, node.props);
  if (propsErr) return propsErr;
  const evErr = validateEvents(node.events, type);
  if (evErr) return evErr;

  if (type === "Button" || INPUT_SET.has(type)) {
    stats.interactive += 1;
    if (stats.interactive > IUI_LIMITS.maxInteractiveNodes) {
      return `interactive nodes exceed ${IUI_LIMITS.maxInteractiveNodes}`;
    }
    if (INPUT_SET.has(type)) {
      if (stats.inputKeys.has(node.key)) return `duplicate input key "${node.key}"`;
      stats.inputKeys.add(node.key);
    } else {
      const bProps = node.props as ButtonProps;
      if (bProps.variant === "primary") {
        stats.primaryButtons += 1;
        if (stats.primaryButtons > 1) return "at most one primary Button allowed";
      }
      if (bProps.actionKind === "submit") {
        stats.submitButtons += 1;
        if (stats.submitButtons > 1) return "at most one submit Button allowed";
        if (!isPanelDirect || !isPanelLastDirect) {
          return "submit Button must be the last direct child of Panel";
        }
      }
    }
  }

  if (!Array.isArray(node.children)) return "children must be array";
  const count = node.children.length;
  if (type === "Panel" && (count < 1 || count > 8)) return "Panel must have 1..=8 children";
  if (type === "Column" && count > 8) return "Column must have <=8 children";
  if (type === "Row" && count > 2) return "Row must have <=2 children";
  if (type === "Card" && count > 6) return "Card must have <=6 children";
  if (type === "List" && count > 16) return "List must have <=16 children";
  if (!CONTAINER_SET.has(type) && count > 0) {
    return `${type} cannot have children`;
  }

  const siblingKeys = new Set<string>();
  for (let i = 0; i < count; i += 1) {
    const child = node.children[i];
    if (isPlainRecord(child) && typeof child.key === "string") {
      if (siblingKeys.has(child.key)) return `duplicate sibling key "${child.key}"`;
      siblingKeys.add(child.key);
    }
    const childDirect = type === "Panel";
    const childLast = childDirect && i + 1 === count;
    const err = validateNode(
      child,
      depth + 1,
      inCard || type === "Card",
      inList || type === "List",
      childDirect,
      childLast,
      stats,
    );
    if (err) return err;
  }
  return null;
}

export function validateUiNodeTree(root: unknown): ValidationResult<UiNode> {
  const stats: TreeStats = {
    nodes: 0,
    interactive: 0,
    primaryButtons: 0,
    submitButtons: 0,
    inputKeys: new Set<string>(),
    ids: new Set<string>(),
  };
  const err = validateNode(root, 1, false, false, false, false, stats);
  if (err) return fail("protocol.tree", "E_INVALID_TREE", err);
  if (!hasVisibleContent(root as UiNode)) {
    return fail("protocol.tree", "E_EMPTY_PANEL", "Panel must contain at least one visible element");
  }
  const serialized = JSON.stringify(root);
  if (utf8ByteLength(serialized) > IUI_LIMITS.maxSerializedTreeBytes) {
    return fail(
      "protocol.tree",
      "E_LIMIT_EXCEEDED",
      `serialized tree exceeds ${IUI_LIMITS.maxSerializedTreeBytes} bytes`,
    );
  }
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
    if (value.baseRev >= value.rev) {
      return fail("protocol.frame", "E_INVALID_FIELD", "patch baseRev must be < rev");
    }
    const extra = hasOnlyKeys(value, ["v", "sid", "epoch", "rev", "baseRev", "throughEvent", "attempt", "final", "kind", "ops"]);
    if (extra) return fail("protocol.frame", "E_UNKNOWN_FIELD", extra);
    if (!Array.isArray(value.ops) || value.ops.length > IUI_LIMITS.maxTreeNodes) {
      return fail("protocol.frame", "E_LIMIT_EXCEEDED", "ops must be bounded array");
    }
    const seenProps = new Set<string>();
    const seenChildren = new Set<string>();
    for (const op of value.ops) {
      if (!isPlainRecord(op)) return fail("protocol.frame", "E_INVALID_FIELD", "op must be object");
      if (op.op === "props") {
        const oExtra = hasOnlyKeys(op, ["op", "id", "props", "events"]);
        if (oExtra) return fail("protocol.frame", "E_UNKNOWN_FIELD", oExtra);
        if (!isNonEmptyString(op.id, 64)) return fail("protocol.frame", "E_INVALID_FIELD", "op.id required");
        if (seenProps.has(op.id)) return fail("protocol.frame", "E_DUPLICATE_OP", `duplicate props op for "${op.id}"`);
        seenProps.add(op.id);
        if (!isPlainRecord(op.props) || !isPlainRecord(op.events)) {
          return fail("protocol.frame", "E_INVALID_FIELD", "op.props/events must be objects");
        }
        for (const k of Object.keys(op.props)) {
          if (isForbiddenKey(k)) return fail("protocol.frame", "E_PROTO_POLLUTION", `forbidden key "${k}"`);
          if (op.props[k] === null) return fail("protocol.frame", "E_INVALID_FIELD", `op.props.${k} must not be null`);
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
        if (seenChildren.has(op.id)) return fail("protocol.frame", "E_DUPLICATE_OP", `duplicate children op for "${op.id}"`);
        seenChildren.add(op.id);
        if (!Array.isArray(op.children) || op.children.length > IUI_LIMITS.maxMapItems) {
          return fail("protocol.frame", "E_LIMIT_EXCEEDED", "op.children must be bounded array");
        }
        const stats: TreeStats = {
          nodes: 0,
          interactive: 0,
          primaryButtons: 0,
          submitButtons: 0,
          inputKeys: new Set(),
          ids: new Set(),
        };
        const siblingKeys = new Set<string>();
        for (const child of op.children) {
          if (isPlainRecord(child) && typeof child.key === "string") {
            if (siblingKeys.has(child.key)) return fail("protocol.frame", "E_DUPLICATE_KEY", `duplicate sibling key "${child.key}"`);
            siblingKeys.add(child.key);
          }
          const err = validateNode(child, 2, false, false, true, true, stats);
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

interface BaseNodeMeta {
  type: Primitive;
  key: string;
  path: string;
}

function hasVisibleContent(node: UiNode): boolean {
  if (!CONTAINER_SET.has(node.type)) return true;
  return node.children.some(hasVisibleContent);
}

function collectMeta(
  node: UiNode,
  path: string,
  ancestors: string[],
  metaMap: Map<string, BaseNodeMeta>,
  ancMap: Map<string, Set<string>>,
): void {
  metaMap.set(node.id, { type: node.type, key: node.key, path });
  ancMap.set(node.id, new Set(ancestors));
  ancestors.push(node.id);
  for (const ch of node.children) {
    collectMeta(ch, `${path}/${ch.type}:${ch.key}`, ancestors, metaMap, ancMap);
  }
  ancestors.pop();
}

function checkReusedIds(
  node: UiNode,
  path: string,
  baseMeta: Map<string, BaseNodeMeta>,
): ValidationResult<true> | null {
  const prev = baseMeta.get(node.id);
  if (prev && (prev.type !== node.type || prev.key !== node.key || prev.path !== path)) {
    return fail(
      "protocol.frame",
      "E_INVALID_TREE",
      `reused node id "${node.id}" changed identity (expected ${prev.type}:${prev.key}, got ${node.type}:${node.key})`,
    );
  }
  for (const ch of node.children) {
    const err = checkReusedIds(ch, `${path}/${ch.type}:${ch.key}`, baseMeta);
    if (err) return err;
  }
  return null;
}

function cloneNode(node: UiNode): UiNode {
  return {
    id: node.id,
    type: node.type,
    key: node.key,
    props: JSON.parse(JSON.stringify(node.props)),
    events: { ...node.events },
    children: node.children.map(cloneNode),
  } as UiNode;
}

function applyPropsMut(node: UiNode, id: string, props: DataProps, events: Partial<Record<EventName, string>>): boolean {
  if (node.id === id) {
    (node as { props: DataProps; events: Partial<Record<EventName, string>> }).props = JSON.parse(JSON.stringify(props));
    (node as { props: DataProps; events: Partial<Record<EventName, string>> }).events = { ...events };
    return true;
  }
  return node.children.some((ch) => applyPropsMut(ch, id, props, events));
}

function applyChildrenMut(node: UiNode, id: string, children: UiNode[]): boolean {
  if (node.id === id) {
    node.children = children.map(cloneNode);
    return true;
  }
  return node.children.some((ch) => applyChildrenMut(ch, id, children));
}

export function applyAndValidateFrame(
  baseTree: UiNode | null,
  baseRev: number,
  frame: Frame,
): ValidationResult<UiNode> {
  const fRes = validateFrame(frame);
  if (!fRes.ok) return fRes;
  if (frame.kind === "tree") {
    return { ok: true, value: cloneNode(frame.root) };
  }
  if (frame.baseRev !== baseRev) {
    return fail("protocol.frame", "E_STALE_REV", `patch baseRev ${frame.baseRev} != current rev ${baseRev}`);
  }
  if (frame.rev !== baseRev + 1) {
    return fail("protocol.frame", "E_STALE_REV", `patch rev ${frame.rev} must equal baseRev + 1 (${baseRev + 1})`);
  }
  if (!baseTree) {
    return fail("protocol.frame", "E_INVALID_FRAME", "patch without base tree");
  }
  const next = cloneNode(baseTree);
  const metaMap = new Map<string, BaseNodeMeta>();
  const ancMap = new Map<string, Set<string>>();
  const rootPath = `${next.type}:${next.key}`;
  collectMeta(next, rootPath, [], metaMap, ancMap);

  const childrenTargets = new Set<string>();
  for (const op of frame.ops) {
    if (op.op === "children") childrenTargets.add(op.id);
  }

  for (const op of frame.ops) {
    const meta = metaMap.get(op.id);
    if (!meta) return fail("protocol.frame", "E_UNKNOWN_NODE", `patch target "${op.id}" not found`);
    const nodeType = meta.type;
    const ancs = ancMap.get(op.id);
    if (ancs) {
      for (const a of ancs) {
        if (childrenTargets.has(a)) {
          return fail("protocol.frame", "E_PATCH_CONFLICT", `patch target "${op.id}" conflicts with replaced ancestor "${a}"`);
        }
      }
    }
    if (op.op === "props") {
      const pErr = validatePropsForType(nodeType, op.props);
      if (pErr) return fail("protocol.frame", "E_INVALID_PROP", pErr);
      const eErr = validateEvents(op.events, nodeType);
      if (eErr) return fail("protocol.frame", "E_INVALID_FIELD", eErr);
    } else if (!CONTAINER_SET.has(nodeType)) {
      return fail("protocol.frame", "E_INVALID_TREE", `cannot replace children on leaf <${nodeType}>`);
    }
  }

  for (const op of frame.ops) {
    if (op.op === "props") applyPropsMut(next, op.id, op.props, op.events);
    else applyChildrenMut(next, op.id, op.children);
  }

  const treeRes = validateUiNodeTree(next);
  if (!treeRes.ok) return treeRes;
  const reusedErr = checkReusedIds(next, rootPath, metaMap);
  if (reusedErr && !reusedErr.ok) return reusedErr;
  if (!hasVisibleContent(next)) {
    return fail("protocol.frame", "E_EMPTY_PANEL", "patched tree must contain at least one visible element");
  }
  return treeRes;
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
        if (isForbiddenKey(k)) return fail("protocol.action", "E_PROTO_POLLUTION", `forbidden key "${k}"`);
        if (!isValidKey(k)) return fail("protocol.action", "E_INVALID_FIELD", `invalid submit key "${k}"`);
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

// ── M3 VM2 ↔ VM1 Watermark & RPC Envelopes ─────────────────────────────────

export const IUI_SOURCE_MAX_BYTES = 24 * 1024;
export const IUI_READ_CHUNK_MAX_BYTES = 4096;
export const IUI_GOAL_MAX_CHARS = 240;
export const IUI_FACTS_MAX_CHARS = 2048;
export const IUI_FACTS_MAX_LINES = 16;
export const IUI_REPAIR_FULL_SOURCE_MAX_BYTES = 8 * 1024;

export type IuiAvailablePhase = "begin" | "stream" | "eof" | "repair" | "failed" | "closed";
export type IuiReportKind = "attached" | "visible" | "ready" | "error" | "activity";
export type IuiOriginKind = "text" | "voice";

export type IuiOrigin =
  | {
      readonly kind: "text";
      readonly taskId: string;
      readonly sessionId: string;
      readonly turnId: string;
      readonly conversationId?: string;
    }
  | {
      readonly kind: "voice";
      readonly conversationId: string;
      readonly connectionId: string;
      readonly turnId: string;
      readonly providerId: string;
      readonly ingressSeq?: number;
    };

export interface IuiPresentInput {
  readonly goal: string;
  readonly facts: string;
}

export type IuiPresentReceipt =
  | { readonly status: "preparing"; readonly sid: string; readonly presentationSeq: number }
  | { readonly status: "failed"; readonly error: UiFailure };

export interface IuiAvailableEvent {
  readonly type: "iui.available";
  readonly uiSessionId: string;
  readonly surfaceId: string;
  readonly presentationSeq: number;
  readonly sid: string;
  readonly attempt: 0 | 1;
  readonly bytes: number;
  readonly phase: IuiAvailablePhase;
  readonly allow: AllowedTool[];
  readonly originKind: IuiOriginKind;
  readonly taskId?: string;
  readonly summaryText?: string;
  readonly error?: UiFailure;
}

export interface IuiCommonHeader {
  readonly uiSessionId: string;
  readonly surfaceId: string;
  readonly presentationSeq: number;
  readonly sid: string;
  readonly attempt: 0 | 1;
}

export interface IuiAttachParams {
  readonly uiSessionId: string;
  readonly surfaceId: string;
}

export interface IuiReadParams extends IuiCommonHeader {
  readonly offset: number;
}

export interface IuiReadReply {
  readonly offset: number;
  readonly next: number;
  readonly chunk: string;
  readonly eof: boolean;
}

export interface IuiReportParams extends IuiCommonHeader {
  readonly kind: IuiReportKind;
  readonly rev: number;
  readonly error?: UiFailure;
}

export interface IuiActionParams extends IuiCommonHeader {
  readonly actionId: string;
  readonly rev: number;
  readonly action: Action;
  readonly userAction: Record<string, unknown>;
  readonly runId?: string;
}

export interface IuiActionReply {
  readonly status: "accepted" | "completed";
  readonly result?: Record<string, unknown>;
  readonly error?: UiFailure;
}

export interface IuiCancelParams extends IuiCommonHeader {
  readonly reason: string;
}

export interface IuiCurrentParams {
  readonly uiSessionId: string;
  readonly surfaceId: string;
}

const IUI_AVAILABLE_PHASE_SET = new Set<string>(["begin", "stream", "eof", "repair", "failed", "closed"]);
const IUI_REPORT_KIND_SET = new Set<string>(["attached", "visible", "ready", "error", "activity"]);

const NON_REPAIRABLE_CODES = new Set<string>([
  "E_FORBIDDEN_TOOL",
  "E_FORBIDDEN_CAPABILITY",
  "E_UNAUTHORIZED",
  "E_PROTO_POLLUTION",
  "E_ACTION_DENIED",
  "E_FACTS_DENIED",
  "E_LOCKDOWN_ASSERT",
  "E_RENDER_SIDE_EFFECT",
  "E_BUDGET_EXCEEDED",
  "E_TIMEOUT",
  "ETIMEDOUT",
  "E_INTERRUPTED",
  "E_CANCELLED",
  "E_REPLACED",
  "E_OOM",
  "E_OUT_OF_MEMORY",
  "E_STACK_OVERFLOW",
  "E_POLL_LIMIT",
  "E_SYSTEM_PRESSURE",
  "E_WORKER_CLOSED",
  "E_SANDBOX_TERMINATED",
  "E_NO_VM",
  "E_NO_SESSION",
  "E_STALE_SESSION",
  "E_BACKGROUND_JOIN",
  "E_RUNTIME_INIT",
  "E_CONTEXT_INIT",
  "E_INTERNAL",
  "E_SERIALIZE",
  "E_AUTH",
  "E_NETWORK",
  "E_HOST_STEP",
  "E_NATIVE_RENDER",
  "E_STREAM_DIVERGED",
  "E_INCOMPLETE_STREAM",
  "E_ATTACH_DEADLINE",
  "E_UI_MODEL_UNAVAILABLE",
  "E_BUSY",
  "E_OFFSET_MISMATCH",
  "E_INVALID_ATTEMPT",
  "E_INVALID_JSON",
  "E_INVALID_TOKEN",
]);

const NON_REPAIRABLE_STAGE_PREFIXES = [
  "ui.native.",
  "ui.auth",
  "ui.model.",
  "ui.stream",
  "ui.attach",
  "ui.transport",
  "ui.network",
  "ui.permission",
  "ui.security",
  "ui.sandbox.init",
  "ui.sandbox.bootstrap",
  "ui.sandbox.assert",
  "ui.sandbox.publish",
  "ui.tx",
  "ui.rpc",
  "ui.admit",
  "ui.lifecycle",
  "ui.tool",
];

const REPAIRABLE_STAGE_PREFIXES = [
  "ui.lexer",
  "ui.parser",
  "ui.compiler",
  "ui.semantic",
  "ui.runtime",
  "ui.reconciler",
  "ui.sandbox.eval",
  "protocol.tree",
];

const STRUCTURAL_LIMIT_STAGE_PREFIXES = [
  "ui.parser",
  "ui.semantic",
];

const BUDGET_OR_QUOTA_LIMIT_REASON_RE =
  /\b(?:budget|quota|bytes|memory|checkpoint|serialized|payload|clone|tokens?)\b/i;

const REPAIRABLE_CODES = new Set<string>([
  "E_SYNTAX",
  "E_COMPILE",
  "E_FORBIDDEN_SYNTAX",
  "E_UNEXPECTED_CHAR",
  "E_UNEXPECTED_EOF",
  "E_INCOMPLETE",
  "E_INVALID_STRING",
  "E_INVALID_NUMBER",
  "E_INVALID_ESCAPE",
  "E_INVALID_UNICODE",
  "E_EXPECTED_EXPR",
  "E_EXPECTED_IDENT",
  "E_EXPECTED_JSX",
  "E_EXPECTED_TOKEN",
  "E_TAG_MISMATCH",
  "E_UNCLOSED_TAG",
  "E_INCOMPLETE_ATTR",
  "E_INCOMPLETE_EXPR",
  "E_SYNTH_CLOSE_APP",
  "E_UNKNOWN_COMPONENT",
  "E_UNKNOWN_IDENT",
  "E_INVALID_COMPONENT",
  "E_DUPLICATE_COMPONENT",
  "E_INVALID_TAG",
  "E_FORBIDDEN_TAG",
  "E_ROOT_NOT_PANEL",
  "E_INVALID_PANEL",
  "E_EMPTY_PANEL",
  "E_NO_FINAL_FRAME",
  "E_MISSING_KEY",
  "E_INVALID_KEY",
  "E_DUPLICATE_KEY",
  "E_DUPLICATE_ID",
  "E_INVALID_PROP",
  "E_MISSING_PROP",
  "E_FORBIDDEN_PROP",
  "E_INVALID_PROPS",
  "E_INVALID_ATTR",
  "E_DUPLICATE_ATTR",
  "E_INVALID_FIELD",
  "E_UNKNOWN_FIELD",
  "E_INVALID_PARAMS",
  "E_INVALID_ARITY",
  "E_INVALID_DATA",
  "E_INVALID_OBJECT_KEY",
  "E_INVALID_MAP",
  "E_INVALID_HANDLER",
  "E_INVALID_SETTER",
  "E_INVALID_REF",
  "E_INVALID_ACTION",
  "E_SUBMIT_INVALID",
  "E_MIXED_ACTION",
  "E_MULTIPLE_ACTIONS",
  "E_TEXT_NOT_ALLOWED",
  "E_SHADOWING",
  "E_SHADOW_PRIMITIVE",
  "E_HOOK_SHAPE",
  "E_HOOK_ORDER",
  "E_CYCLE",
  "E_INVALID_TREE",
  "E_INVALID_CHILD",
  "E_TYPE_MISMATCH",
  "E_INVALID_VALUE",
  "E_OUT_OF_RANGE",
  "E_DIV_ZERO",
  "E_BAD_EVENT",
  "E_UNKNOWN_EVENT",
  "E_EFFECT_LOOP",
  "E_RUNTIME",
  "E_JS_ERROR",
]);

const SECURITY_ESCAPE_SYNTAX_RE =
  /\b(?:__proto__|prototype|constructor|eval|Function|globalThis|window|document|fetch|XMLHttpRequest|WebSocket|require|process)\b/;

/**
 * Pure repairability classifier per Blueprint §5.2:
 * Only deterministic syntax/lexer/parser/semantic/tree/prop/hook/pure-runtime/effect-loop failures
 * qualify for the single repair attempt; security, permission, resource, transport, and host failures do not.
 */
export function isRepairableFailure(failure: UiFailure | undefined): boolean {
  if (!failure) return false;
  const code = String(failure.code ?? "");
  const stage = String(failure.stage ?? "");
  const reason = String(failure.reason ?? "");
  if (NON_REPAIRABLE_CODES.has(code)) return false;
  for (const prefix of NON_REPAIRABLE_STAGE_PREFIXES) {
    if (stage.startsWith(prefix)) return false;
  }
  if (code === "E_NEED_MORE" || code === "E_PROVISIONAL") return false;
  if (code === "E_FORBIDDEN_SYNTAX" && SECURITY_ESCAPE_SYNTAX_RE.test(reason)) {
    return false;
  }
  if (code === "E_LIMIT_EXCEEDED") {
    return (
      STRUCTURAL_LIMIT_STAGE_PREFIXES.some((prefix) => stage.startsWith(prefix)) &&
      !BUDGET_OR_QUOTA_LIMIT_REASON_RE.test(reason)
    );
  }
  const isKnownRepairableStage = REPAIRABLE_STAGE_PREFIXES.some((prefix) => stage.startsWith(prefix));
  if (
    !isKnownRepairableStage &&
    /timeout|oom|memory|auth|401|403|quota|429|network|socket|abort|cancel|replace|interrupt/i.test(`${code} ${reason}`)
  ) {
    return false;
  }
  return REPAIRABLE_CODES.has(code) || isKnownRepairableStage;
}

export function normalizeFactsLines(
  facts: string,
  redact?: (text: string) => string,
): string[] {
  const safe = (s: string) => (redact ? redact(s) : s);
  const raw = safe(facts).slice(0, IUI_FACTS_MAX_CHARS);
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, IUI_FACTS_MAX_LINES);
}

export function validatePresentInput(value: unknown): ValidationResult<IuiPresentInput> {
  if (!isPlainRecord(value)) return fail("ui.tool", "E_INVALID_TYPE", "present_intelligent_ui input must be object");
  const extra = hasOnlyKeys(value, ["goal", "facts"]);
  if (extra) return fail("ui.tool", "E_UNKNOWN_FIELD", extra);
  if (typeof value.goal !== "string" || hasLoneSurrogate(value.goal)) {
    return fail("ui.tool", "E_INVALID_FIELD", "goal must be a valid string");
  }
  const goal = value.goal.trim();
  const goalLen = scalarLength(goal);
  if (goalLen < 1 || goalLen > IUI_GOAL_MAX_CHARS) {
    return fail("ui.tool", "E_INVALID_FIELD", `goal length must be 1..${IUI_GOAL_MAX_CHARS}`);
  }
  if (typeof value.facts !== "string" || hasLoneSurrogate(value.facts)) {
    return fail("ui.tool", "E_INVALID_FIELD", "facts must be a valid string");
  }
  if (scalarLength(value.facts) > IUI_FACTS_MAX_CHARS) {
    return fail("ui.tool", "E_LIMIT_EXCEEDED", `facts length exceeds ${IUI_FACTS_MAX_CHARS}`);
  }
  return { ok: true, value: { goal, facts: value.facts } };
}

function validateCommonHeader(value: Record<string, unknown>, allowedExtra: string[]): ValidationResult<IuiCommonHeader> {
  const extra = hasOnlyKeys(value, ["uiSessionId", "surfaceId", "presentationSeq", "sid", "attempt", ...allowedExtra]);
  if (extra) return fail("ui.rpc", "E_UNKNOWN_FIELD", extra);
  if (!isNonEmptyString(value.uiSessionId, 128)) return fail("ui.rpc", "E_INVALID_FIELD", "uiSessionId required");
  if (!isNonEmptyString(value.surfaceId, 128)) return fail("ui.rpc", "E_INVALID_FIELD", "surfaceId required");
  if (!isSafeNonNegativeInt(value.presentationSeq) || value.presentationSeq < 1) {
    return fail("ui.rpc", "E_INVALID_FIELD", "presentationSeq must be >= 1");
  }
  if (!isNonEmptyString(value.sid, 128)) return fail("ui.rpc", "E_INVALID_FIELD", "sid required");
  if (value.attempt !== 0 && value.attempt !== 1) return fail("ui.rpc", "E_INVALID_FIELD", "attempt must be 0 or 1");
  return {
    ok: true,
    value: {
      uiSessionId: value.uiSessionId,
      surfaceId: value.surfaceId,
      presentationSeq: value.presentationSeq,
      sid: value.sid,
      attempt: value.attempt,
    },
  };
}

export function validateIuiAttachParams(value: unknown): ValidationResult<IuiAttachParams> {
  if (!isPlainRecord(value)) return fail("ui.rpc", "E_INVALID_TYPE", "attach params must be object");
  const extra = hasOnlyKeys(value, ["uiSessionId", "surfaceId"]);
  if (extra) return fail("ui.rpc", "E_UNKNOWN_FIELD", extra);
  if (!isNonEmptyString(value.uiSessionId, 128)) return fail("ui.rpc", "E_INVALID_FIELD", "uiSessionId required");
  if (!isNonEmptyString(value.surfaceId, 128)) return fail("ui.rpc", "E_INVALID_FIELD", "surfaceId required");
  return { ok: true, value: { uiSessionId: value.uiSessionId, surfaceId: value.surfaceId } };
}

export function validateIuiCurrentParams(value: unknown): ValidationResult<IuiCurrentParams> {
  return validateIuiAttachParams(value);
}

export function validateIuiReadParams(value: unknown): ValidationResult<IuiReadParams> {
  if (!isPlainRecord(value)) return fail("ui.rpc", "E_INVALID_TYPE", "read params must be object");
  const head = validateCommonHeader(value, ["offset"]);
  if (!head.ok) return head;
  if (!isSafeNonNegativeInt(value.offset)) return fail("ui.rpc", "E_INVALID_FIELD", "offset must be non-negative int");
  return { ok: true, value: { ...head.value, offset: value.offset } };
}

export function validateIuiReportParams(value: unknown): ValidationResult<IuiReportParams> {
  if (!isPlainRecord(value)) return fail("ui.rpc", "E_INVALID_TYPE", "report params must be object");
  const head = validateCommonHeader(value, ["kind", "rev", "error"]);
  if (!head.ok) return head;
  if (typeof value.kind !== "string" || !IUI_REPORT_KIND_SET.has(value.kind)) {
    return fail("ui.rpc", "E_INVALID_FIELD", "invalid report kind");
  }
  if (!isSafeNonNegativeInt(value.rev)) return fail("ui.rpc", "E_INVALID_FIELD", "rev must be non-negative int");
  let error: UiFailure | undefined;
  if (value.error !== undefined) {
    const errRes = validateUiFailure(value.error);
    if (!errRes.ok) return errRes;
    error = errRes.value;
  }
  return {
    ok: true,
    value: {
      ...head.value,
      kind: value.kind as IuiReportKind,
      rev: value.rev,
      ...(error ? { error } : {}),
    },
  };
}

export function validateIuiActionParams(value: unknown): ValidationResult<IuiActionParams> {
  if (!isPlainRecord(value)) return fail("ui.rpc", "E_INVALID_TYPE", "action params must be object");
  const head = validateCommonHeader(value, ["actionId", "rev", "action", "userAction", "runId"]);
  if (!head.ok) return head;
  if (!isNonEmptyString(value.actionId, 128)) return fail("ui.rpc", "E_INVALID_FIELD", "actionId required");
  if (!isSafeNonNegativeInt(value.rev)) return fail("ui.rpc", "E_INVALID_FIELD", "rev must be non-negative int");
  const actRes = validateAction(value.action);
  if (!actRes.ok) return actRes;
  if (!isPlainRecord(value.userAction)) return fail("ui.rpc", "E_INVALID_FIELD", "userAction required");
  if (value.runId !== undefined && !isNonEmptyString(value.runId, 128)) {
    return fail("ui.rpc", "E_INVALID_FIELD", "invalid runId");
  }
  return {
    ok: true,
    value: {
      ...head.value,
      actionId: value.actionId,
      rev: value.rev,
      action: actRes.value,
      userAction: value.userAction,
      ...(typeof value.runId === "string" ? { runId: value.runId } : {}),
    },
  };
}

export function validateIuiCancelParams(value: unknown): ValidationResult<IuiCancelParams> {
  if (!isPlainRecord(value)) return fail("ui.rpc", "E_INVALID_TYPE", "cancel params must be object");
  const head = validateCommonHeader(value, ["reason"]);
  if (!head.ok) return head;
  if (typeof value.reason !== "string" || hasLoneSurrogate(value.reason) || utf8ByteLength(value.reason) > 256) {
    return fail("ui.rpc", "E_INVALID_FIELD", "invalid cancel reason");
  }
  return { ok: true, value: { ...head.value, reason: value.reason } };
}

export function isValidIuiAvailablePhase(phase: unknown): phase is IuiAvailablePhase {
  return typeof phase === "string" && IUI_AVAILABLE_PHASE_SET.has(phase);
}
