import { createHash } from "node:crypto";
import { compile, obj, str, union, type Schema } from "@earendil-works/pi-schema";
import type { HomeEntityDefinition, HomeStateSnapshot, JsonObject } from "@super-looi/contracts";
import type { HomeRuntime } from "../../home.js";
import {
  homeDeviceCommand,
  homeOperation,
  homeOperationProperties,
  listHomeParameters,
} from "../../tools/home-tools.js";

export type VoiceHome = Pick<HomeRuntime, "list" | "control" | "controlByName">;

interface HomeReference {
  entity_id: string;
  connectionId: string;
}

type HomeListEntity = HomeEntityDefinition & {
  simulation: boolean;
  snapshot?: HomeStateSnapshot | null;
  read_error?: JsonObject;
};
type HomeChoice = { ref: string; name: string; room?: string; simulation: boolean };

/** The conversation owns this table, even across realtime tool or socket rebuilds. */
export class VoiceHomeReferences {
  private readonly refs = new Map<string, HomeReference>();
  private readonly byEntity = new Map<string, string>();
  private recentChoices: readonly HomeChoice[] = [];

  present(connectionId: string | null, devices: readonly HomeListEntity[]) {
    const results = connectionId ? devices.map(({ entity_id, device_id: _deviceId, snapshot, ...device }) => {
      const { entity_id: _snapshotId, ...state } = snapshot ?? {};
      return {
        ...device,
        ref: this.add(connectionId, entity_id),
        ...(snapshot !== undefined ? { snapshot: snapshot && state } : {}),
      };
    }) : [];
    this.recentChoices = results.map(({ ref, friendly_name, room, simulation }) => ({ ref, name: friendly_name, room, simulation }));
    return results;
  }

  lastPresented(): readonly HomeChoice[] {
    return this.recentChoices;
  }

  private add(connectionId: string, entity_id: string): string {
    const key = JSON.stringify([connectionId, entity_id]);
    const existing = this.byEntity.get(key);
    if (existing) return existing;
    const ref = `d${this.refs.size + 1}`;
    this.byEntity.set(key, ref);
    this.refs.set(ref, { entity_id, connectionId });
    return ref;
  }

  resolve(ref: string): HomeReference {
    const target = this.refs.get(ref);
    if (target) return target;
    throw Object.assign(new Error(`当前语音对话中没有设备引用 ${ref}`), {
      code: "home_reference_unknown",
      stage: "home.target_resolution",
    });
  }
}

const controlVoiceHomeParameters = obj({
  target: union([
    // Realtime's strict JSON Schema normalizes optional fields only outside an anyOf.
    obj({ name: str({ minLength: 1 }) }),
    obj({ name: str({ minLength: 1 }), room: str({ minLength: 1 }) }),
    obj({ ref: str({ minLength: 1 }) }),
  ]),
  ...homeOperationProperties,
});

const listArgs = compile(listHomeParameters);
const controlArgs = compile(controlVoiceHomeParameters);

function voiceParameters(schema: Schema) {
  return {
    type: "object" as const,
    properties: schema.properties as Record<string, Schema>,
    required: (schema.required as string[] | undefined) ?? [],
    additionalProperties: false as const,
  };
}

function invalidArguments(errors: unknown) {
  return Object.assign(new Error(JSON.stringify(errors)), {
    code: "INVALID_ARGUMENT",
  });
}

const NULLISH_PLACEHOLDER_RE = /^(?:none|null|undefined)$/i;

function isNullishPlaceholder(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" || NULLISH_PLACEHOLDER_RE.test(trimmed);
  }
  return false;
}

function normalizeOptionalInteger(value: unknown): unknown {
  if (isNullishPlaceholder(value)) return undefined;
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    return Number.parseInt(value.trim(), 10);
  }
  return value;
}

function normalizeOptionalString(value: unknown): unknown {
  if (isNullishPlaceholder(value)) return undefined;
  return typeof value === "string" ? value.trim() : value;
}

/**
 * Strips placeholder strings like "None" / "null" / "" that realtime models
 * occasionally emit for omitted optional fields, while keeping genuinely invalid
 * non-empty values intact so schema validation still rejects them transparently.
 */
function normalizeListHomeArgs(args: Record<string, unknown>): Record<string, unknown> {
  const normalized: Record<string, unknown> = { ...args };
  if ("query" in normalized) {
    const query = normalizeOptionalString(normalized.query);
    if (query === undefined) delete normalized.query;
    else normalized.query = query;
  }
  if ("offset" in normalized) {
    const offset = normalizeOptionalInteger(normalized.offset);
    if (offset === undefined) delete normalized.offset;
    else normalized.offset = offset;
  }
  return normalized;
}

function normalizeControlHomeArgs(args: Record<string, unknown>): Record<string, unknown> {
  const normalized: Record<string, unknown> = { ...args };
  if (normalized.target && typeof normalized.target === "object" && !Array.isArray(normalized.target)) {
    const target = { ...(normalized.target as Record<string, unknown>) };
    for (const key of ["name", "room", "ref"] as const) {
      if (key in target) {
        const value = normalizeOptionalString(target[key]);
        if (value === undefined) delete target[key];
        else target[key] = value;
      }
    }
    normalized.target = target;
  }
  for (const key of ["brightness", "color_temp_kelvin"] as const) {
    if (key in normalized) {
      const value = normalizeOptionalInteger(normalized[key]);
      if (value === undefined) delete normalized[key];
      else normalized[key] = value;
    }
  }
  return normalized;
}

const LIST_HOME_TOOL_SCHEMA = {
  type: "function" as const,
  name: "list_home_devices",
  description:
    "查询智能家居设备（灯、空调、插座、窗帘等）与实时状态。query 传设备名/房间/类型（查全部时省略 query），offset 翻页。返回 ref（如 d1）供用户多选确认后传入 control_home_device；按 simulation 区分真实与离线演示。",
  parameters: voiceParameters(listHomeParameters),
};

const CONTROL_HOME_TOOL_SCHEMA = {
  type: "function" as const,
  name: "control_home_device",
  description:
    "控制单个智能家居设备（不用于 LOOI 机器人底座补光灯）。已知设备传 target={name, room?}；仅在收到 needs_selection 或 list_home_devices 返回候选后按用户选择传 target={ref}（切勿编造 ref）。未调亮度（1..255）或色温（Kelvin，如 2700..6500）时省略对应字段，勿传 None 或空串。仅 verified 表示已回读确认。",
  parameters: voiceParameters(controlVoiceHomeParameters),
};

export function createVoiceHomeTools(home: VoiceHome, sessionId: string, references: VoiceHomeReferences) {
  return [
    {
      schema: LIST_HOME_TOOL_SCHEMA,
      async execute(args: Record<string, unknown>) {
        const cleaned = normalizeListHomeArgs(args);
        if (!listArgs.check(cleaned)) throw invalidArguments(listArgs.errors(cleaned));
        const { connectionId, devices, ...result } = await home.list(cleaned.query, cleaned.offset);
        return {
          ...result,
          devices: references.present(connectionId, devices),
        };
      },
    },
    {
      schema: CONTROL_HOME_TOOL_SCHEMA,
      async execute(args: Record<string, unknown>, callId: string) {
        const cleaned = normalizeControlHomeArgs(args);
        if (!controlArgs.check(cleaned)) throw invalidArguments(controlArgs.errors(cleaned));
        const requestId = createHash("sha256")
          .update(JSON.stringify(["voice", sessionId, callId]))
          .digest("hex");
        if ("ref" in cleaned.target) {
          const target = references.resolve(cleaned.target.ref);
          const { connectionId, ...result } = await home.control(
            homeDeviceCommand({ ...cleaned, ...target }),
            { connectionId: target.connectionId, requestId },
          );
          return result;
        }
        const { connectionId, ...result } = await home.controlByName(cleaned.target, homeOperation(cleaned), requestId);
        if ("candidates" in result) {
          const { candidates, ...selection } = result;
          return {
            ...selection,
            candidates: references.present(connectionId, candidates),
          };
        }
        return result;
      },
    },
  ] as const;
}
