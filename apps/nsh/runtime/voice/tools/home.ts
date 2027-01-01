import { createHash } from "node:crypto";
import {
  bool,
  compile,
  int,
  num,
  obj,
  oneOf,
  opt,
  str,
  union,
  type Schema,
} from "@earendil-works/pi-schema";
import type { HomeEntityDefinition, HomeStateSnapshot, JsonObject } from "@super-looi/contracts";
import type {
  HomeApplianceControlSummary,
  HomeApplianceSummary,
  HomeRuntime,
} from "../../home.js";
import {
  coercePrimitiveValue,
  coerceVoiceBoolean,
  evaluateLegacyControlRisk,
  filterAppliancesForCompositeQuery,
  homeDeviceCommand,
  homeOperation,
  listHomeParameters,
  pickPrimaryApplianceControl,
} from "../../tools/home-tools.js";

export type VoiceHome = Pick<HomeRuntime, "list" | "control" | "controlByName"> &
  Partial<
    Pick<
      HomeRuntime,
      "listAppliances" | "controlPrimitive" | "controlRoomBatch" | "getSemanticIndex"
    >
  >;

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
    const results = connectionId
      ? devices.map(({ entity_id, device_id: _deviceId, snapshot, ...device }) => {
          const { entity_id: _snapshotId, ...state } = snapshot ?? {};
          return {
            ...device,
            ref: this.remember(connectionId, entity_id),
            ...(snapshot !== undefined ? { snapshot: snapshot && state } : {}),
          };
        })
      : [];
    this.recentChoices = results.map(({ ref, friendly_name, room, simulation }) => ({
      ref,
      name: friendly_name,
      room,
      simulation,
    }));
    return results;
  }

  presentAppliances(
    connectionId: string | null,
    appliances: readonly HomeApplianceSummary[],
  ) {
    if (!connectionId) {
      this.recentChoices = [];
      return [];
    }
    const results = appliances.map((app) => {
      const primary = pickPrimaryApplianceControl(app.controls);
      const primaryEntityId = primary?.entityId ?? app.applianceId;
      const ref = this.remember(connectionId, primaryEntityId);
      const simulation = app.source === "simulation";
      const snapshotState =
        primary?.kind === "toggle" && typeof primary.value === "boolean"
          ? primary.value
            ? "on"
            : "off"
          : app.online
            ? "available"
            : "unavailable";
      return {
        ref,
        applianceId: app.applianceId,
        name: app.name,
        friendly_name: app.name,
        room: app.room,
        ...(app.inferredRoom ? { inferredRoom: app.inferredRoom } : {}),
        roomAliases: app.roomAliases,
        domain: primary?.domain ?? app.semanticCategory,
        semanticCategory: app.semanticCategory,
        source: app.source,
        simulation,
        online: app.online,
        riskTier: app.riskTier,
        snapshot: { state: snapshotState },
        controls: app.controls.map(({ entityId: _entityId, ...ctrl }) => ctrl),
      };
    });
    this.recentChoices = results.map(({ ref, name, room, simulation }) => ({
      ref,
      name,
      room,
      simulation,
    }));
    return results;
  }

  lastPresented(): readonly HomeChoice[] {
    return this.recentChoices;
  }

  remember(connectionId: string, entity_id: string): string {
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
  target: opt(
    union([
      // Realtime's strict JSON Schema normalizes optional fields only outside an anyOf.
      obj({ name: str({ minLength: 1 }) }),
      obj({ name: str({ minLength: 1 }), room: str({ minLength: 1 }) }),
      obj({ ref: str({ minLength: 1 }) }),
      obj({ applianceId: str({ minLength: 1 }) }),
      obj({ room: str({ minLength: 1 }) }),
    ]),
  ),
  entity_id: opt(str({ minLength: 1 })),
  connectionId: opt(str({ minLength: 1 })),
  service: opt({ ...oneOf(["turn_on", "turn_off"]), type: "string" }),
  brightness: opt(int({ minimum: 1, maximum: 255 })),
  color_temp_kelvin: opt(int()),
  controlId: opt(str({ minLength: 1 })),
  value: opt(union([bool(), num(), str()])),
  confirm_high_risk: opt(bool()),
  room: opt(str({ minLength: 1 })),
  category: opt({ ...oneOf(["light", "switch", "all"]), type: "string" }),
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
    stage: "tool.control_home_device",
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

function normalizeOptionalBoolean(value: unknown): unknown {
  if (isNullishPlaceholder(value)) return undefined;
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "true") return true;
    if (lower === "false") return false;
  }
  return value;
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
    for (const key of ["name", "room", "ref", "applianceId"] as const) {
      if (key in target) {
        const value = normalizeOptionalString(target[key]);
        if (value === undefined) delete target[key];
        else target[key] = value;
      }
    }
    if (
      Object.keys(target).length === 0 &&
      (normalized.room !== undefined || normalized.entity_id !== undefined)
    ) {
      delete normalized.target;
    } else {
      normalized.target = target;
    }
  } else if ("target" in normalized && isNullishPlaceholder(normalized.target)) {
    delete normalized.target;
  }
  for (const key of ["entity_id", "connectionId", "service", "controlId", "room", "category"] as const) {
    if (key in normalized) {
      const value = normalizeOptionalString(normalized[key]);
      if (value === undefined) delete normalized[key];
      else normalized[key] = value;
    }
  }
  for (const key of ["brightness", "color_temp_kelvin"] as const) {
    if (key in normalized) {
      const value = normalizeOptionalInteger(normalized[key]);
      if (value === undefined) delete normalized[key];
      else normalized[key] = value;
    }
  }
  if ("confirm_high_risk" in normalized) {
    const value = normalizeOptionalBoolean(normalized.confirm_high_risk);
    if (value === undefined) delete normalized.confirm_high_risk;
    else normalized.confirm_high_risk = value;
  }
  if ("value" in normalized && isNullishPlaceholder(normalized.value)) {
    delete normalized.value;
  }
  return normalized;
}

function enrichErrorDiagnostics(error: unknown): unknown {
  if (!error || typeof error !== "object") return error;
  const record = error as Record<string, unknown>;
  if (
    record.diagnostics === undefined &&
    (record.reason !== undefined ||
      record.riskTier !== undefined ||
      record.riskReasons !== undefined)
  ) {
    record.diagnostics = {
      ...(record.reason !== undefined ? { reason: record.reason } : {}),
      ...(record.riskTier !== undefined ? { riskTier: record.riskTier } : {}),
      ...(record.riskReasons !== undefined ? { riskReasons: record.riskReasons } : {}),
    };
  }
  return error;
}

async function resolveActiveConnectionId(home: VoiceHome): Promise<string> {
  if (home.listAppliances) {
    const page = await home.listAppliances("", 0);
    return page.connectionId ?? "";
  }
  const page = await home.list("", 0);
  return page.connectionId ?? "";
}

function resolveControlKind(
  home: VoiceHome,
  target: string,
  controlId: string,
): HomeApplianceControlSummary["kind"] | undefined {
  const index = home.getSemanticIndex?.();
  if (!index) return undefined;
  const trimmed = target.trim();
  const entry = index.byApplianceId.get(trimmed) ?? index.byEntityId.get(trimmed);
  const ctrl = entry?.controls.find(
    (c) =>
      c.controlId === controlId ||
      c.entityId === controlId ||
      c.label === controlId ||
      c.controlId.endsWith(`:${controlId}`),
  );
  return ctrl?.kind;
}

const LIST_HOME_TOOL_SCHEMA = {
  type: "function" as const,
  name: "list_home_devices",
  description:
    "查询智能家居设备与全部能力（开关、亮度/色温、空调模式/温度、风速、扫地机动作、传感器指标、风险等级及当前状态）。query 传设备名/房间/类型（查全部时省略 query），offset 按每页 30 条翻页。返回 ref（如 d1）与 controls 供 control_home_device 使用。注意：若用户要求开关/控制明确名称的设备，可直接调 control_home_device(target={name}, service=...)，如先调本工具查设备，拿到 ref 后必须立即继续调用 control_home_device 执行控制，不可只查不控。",
  parameters: voiceParameters(listHomeParameters),
};

const CONTROL_HOME_TOOL_SCHEMA = {
  type: "function" as const,
  name: "control_home_device",
  description:
    "实际执行智能家居设备控制或按房间批量控制（不用于 LOOI 机器人底座补光灯）。用户明确要求开/关/调设备时必须实际调用本工具，严禁口头答应却不调用或只查不控。(1) 开关/调亮度色温：直接传 target={name, room?} 或 target={ref} 与 service='turn_on'|'turn_off'；(2) 全能力控制：传 target 与 controlId、value（遇 guard_cloud 高风险需用户确认后再传 confirm_high_risk=true）；(3) 房间批量控制：传 room（或 target={room}）与可选 category（light/switch/all）、value（true/false）。未使用的可选字段请省略，勿传 None 或空串。仅 verified/applied/noop 表示已确认，失败时保留真实 stage/code/reason。",
  parameters: voiceParameters(controlVoiceHomeParameters),
};

export function createVoiceHomeTools(
  home: VoiceHome,
  sessionId: string,
  references: VoiceHomeReferences,
) {
  return [
    {
      schema: LIST_HOME_TOOL_SCHEMA,
      async execute(args: Record<string, unknown>) {
        const cleaned = normalizeListHomeArgs(args);
        if (!listArgs.check(cleaned)) throw invalidArguments(listArgs.errors(cleaned));
        const query = cleaned.query as string | undefined;
        const offset = cleaned.offset as number | undefined;
        if (home.listAppliances) {
          const page = await home.listAppliances(query, offset);
          const { connectionId, appliances, ...rest } = page;
          const filtered = filterAppliancesForCompositeQuery(appliances, query);
          const adjustedTotal =
            filtered.length < appliances.length &&
            rest.next_offset === null &&
            rest.offset === 0
              ? filtered.length
              : rest.total;
          return {
            ...rest,
            total: adjustedTotal,
            devices: references.presentAppliances(connectionId, filtered),
          };
        }
        const { connectionId, devices, ...result } = await home.list(query, offset);
        return {
          ...result,
          devices: references.present(connectionId, devices),
        };
      },
    },
    {
      schema: CONTROL_HOME_TOOL_SCHEMA,
      async execute(args: Record<string, unknown>, callId = "", signal?: AbortSignal) {
        const cleaned = normalizeControlHomeArgs(args);
        if (!controlArgs.check(cleaned)) throw invalidArguments(controlArgs.errors(cleaned));

        const requestId = createHash("sha256")
          .update(JSON.stringify(["voice", sessionId, callId]))
          .digest("hex");

        const targetObj =
          cleaned.target && typeof cleaned.target === "object"
            ? (cleaned.target as Record<string, unknown>)
            : undefined;
        const service = cleaned.service as "turn_on" | "turn_off" | undefined;
        const controlId = cleaned.controlId as string | undefined;
        const confirmHighRisk = cleaned.confirm_high_risk === true;

        // 1. Room batch mode
        const batchRoom =
          (cleaned.room as string | undefined) ??
          (targetObj &&
          typeof targetObj.room === "string" &&
          !("name" in targetObj) &&
          !("ref" in targetObj) &&
          !("applianceId" in targetObj)
            ? targetObj.room
            : undefined);

        if (batchRoom) {
          if (!home.controlRoomBatch) {
            throw Object.assign(new Error("当前家居运行时不支持房间批量控制"), {
              code: "home_room_batch_unsupported",
              stage: "home.command_conversion",
            });
          }
          const batchValue =
            cleaned.value !== undefined
              ? coerceVoiceBoolean(cleaned.value)
              : service === "turn_on"
                ? true
                : service === "turn_off"
                  ? false
                  : false;
          if (batchValue === undefined) {
            throw invalidArguments([
              { path: "/value", message: "room batch control requires boolean value" },
            ]);
          }
          const connectionId =
            (cleaned.connectionId as string | undefined) ||
            (await resolveActiveConnectionId(home));
          try {
            return await home.controlRoomBatch(
              batchRoom,
              {
                ...(cleaned.category
                  ? { category: cleaned.category as "light" | "switch" | "all" }
                  : {}),
                value: batchValue,
              },
              (entityId, idx) => ({
                requestId: createHash("sha256")
                  .update(JSON.stringify(["voice", sessionId, callId, entityId, idx]))
                  .digest("hex"),
                connectionId,
                canDispatch: () => !signal?.aborted,
                confirmGuarded: confirmHighRisk,
              }),
            );
          } catch (error) {
            throw enrichErrorDiagnostics(error);
          }
        }

        // 2. Full-capability primitive mode
        if (controlId !== undefined) {
          if (!home.controlPrimitive) {
            throw Object.assign(new Error("当前家居运行时不支持全能力控制"), {
              code: "home_primitive_control_unsupported",
              stage: "home.command_conversion",
            });
          }
          let targetString: string;
          let connectionId: string;
          if (targetObj && typeof targetObj.ref === "string") {
            const refTarget = references.resolve(targetObj.ref);
            targetString = refTarget.entity_id;
            connectionId = refTarget.connectionId;
          } else if (targetObj && typeof targetObj.applianceId === "string") {
            targetString = targetObj.applianceId;
            connectionId =
              (cleaned.connectionId as string | undefined) ||
              (await resolveActiveConnectionId(home));
          } else if (targetObj && typeof targetObj.name === "string") {
            targetString =
              typeof targetObj.room === "string"
                ? `${targetObj.room} ${targetObj.name}`
                : targetObj.name;
            connectionId =
              (cleaned.connectionId as string | undefined) ||
              (await resolveActiveConnectionId(home));
          } else if (typeof cleaned.entity_id === "string") {
            targetString = cleaned.entity_id;
            connectionId =
              (cleaned.connectionId as string | undefined) ||
              (await resolveActiveConnectionId(home));
          } else {
            throw invalidArguments([{ path: "/target", message: "target or entity_id is required" }]);
          }

          const rawValue =
            cleaned.value !== undefined
              ? cleaned.value
              : service === "turn_on"
                ? true
                : service === "turn_off"
                  ? false
                  : undefined;
          const controlKind = resolveControlKind(home, targetString, controlId);
          const coercedValue = coercePrimitiveValue(rawValue, controlKind);

          try {
            const { connectionId: _connId, ...result } = await home.controlPrimitive(
              targetString,
              controlId,
              coercedValue,
              {
                requestId,
                connectionId,
                canDispatch: () => !signal?.aborted,
                confirmGuarded: confirmHighRisk,
              },
            );
            return result;
          } catch (error) {
            if (
              error &&
              typeof error === "object" &&
              (error as { code?: unknown }).code === "home_target_ambiguous"
            ) {
              const diag = (error as {
                diagnostics?: {
                  candidates?: Array<{
                    applianceId: string;
                    name: string;
                    room: string;
                    source?: string;
                  }>;
                };
              }).diagnostics;
              if (diag?.candidates?.length && connectionId) {
                const index = home.getSemanticIndex?.();
                const candidates = diag.candidates.map((cand) => {
                  const entry = index?.byApplianceId.get(cand.applianceId);
                  const primary = entry
                    ? (entry.controls.find((c) => c.kind === "toggle") ?? entry.controls[0])
                    : undefined;
                  const entityId = primary?.entityId ?? cand.applianceId;
                  return {
                    ref: references.remember(connectionId, entityId),
                    applianceId: cand.applianceId,
                    name: cand.name,
                    friendly_name: cand.name,
                    room: cand.room,
                    simulation:
                      cand.source !== undefined
                        ? cand.source === "simulation"
                        : cand.applianceId.startsWith("simulation:"),
                  };
                });
                return {
                  status: "needs_selection",
                  message: (error as Error).message,
                  candidates,
                };
              }
            }
            throw enrichErrorDiagnostics(error);
          }
        }

        // 3. Legacy single-device mode
        if (!service) {
          throw invalidArguments([
            { path: "/service", message: "service, controlId, or room is required" },
          ]);
        }
        const brightness = cleaned.brightness as number | undefined;
        const color_temp_kelvin = cleaned.color_temp_kelvin as number | undefined;

        if (targetObj && typeof targetObj.ref === "string") {
          const target = references.resolve(targetObj.ref);
          const riskBlocked = evaluateLegacyControlRisk(
            home,
            target.entity_id,
            service,
            confirmHighRisk,
          );
          if (riskBlocked) {
            return {
              ...riskBlocked,
              error: {
                stage: riskBlocked.stage,
                code: riskBlocked.code,
                reason: riskBlocked.reason,
                riskTier: riskBlocked.riskTier,
                riskReasons: riskBlocked.riskReasons,
              },
            };
          }
          const { connectionId: _connId, ...result } = await home.control(
            homeDeviceCommand({
              entity_id: target.entity_id,
              service,
              brightness,
              color_temp_kelvin,
            }),
            {
              connectionId: target.connectionId,
              requestId,
              canDispatch: () => !signal?.aborted,
              confirmGuarded: confirmHighRisk,
            },
          );
          return result;
        }

        if (typeof cleaned.entity_id === "string") {
          const riskBlocked = evaluateLegacyControlRisk(
            home,
            cleaned.entity_id,
            service,
            confirmHighRisk,
          );
          if (riskBlocked) {
            return {
              ...riskBlocked,
              error: {
                stage: riskBlocked.stage,
                code: riskBlocked.code,
                reason: riskBlocked.reason,
                riskTier: riskBlocked.riskTier,
                riskReasons: riskBlocked.riskReasons,
              },
            };
          }
          const connectionId =
            (cleaned.connectionId as string | undefined) ||
            (await resolveActiveConnectionId(home));
          const { connectionId: _connId, ...result } = await home.control(
            homeDeviceCommand({
              entity_id: cleaned.entity_id,
              service,
              brightness,
              color_temp_kelvin,
            }),
            {
              connectionId,
              requestId,
              canDispatch: () => !signal?.aborted,
              confirmGuarded: confirmHighRisk,
            },
          );
          return result;
        }

        if (targetObj && typeof targetObj.applianceId === "string") {
          if (home.controlPrimitive) {
            const connectionId =
              (cleaned.connectionId as string | undefined) ||
              (await resolveActiveConnectionId(home));
            try {
              const { connectionId: _connId, ...result } = await home.controlPrimitive(
                targetObj.applianceId,
                "power",
                service === "turn_on",
                {
                  requestId,
                  connectionId,
                  canDispatch: () => !signal?.aborted,
                  confirmGuarded: confirmHighRisk,
                },
              );
              return result;
            } catch (error) {
              throw enrichErrorDiagnostics(error);
            }
          }
          throw invalidArguments([
            { path: "/controlId", message: "applianceId requires controlPrimitive support" },
          ]);
        }

        if (targetObj && typeof targetObj.name === "string") {
          const targetName = {
            name: targetObj.name,
            ...(typeof targetObj.room === "string" ? { room: targetObj.room } : {}),
          };
          try {
            const { connectionId, ...result } = await home.controlByName(
              targetName,
              homeOperation({ service, brightness, color_temp_kelvin }),
              requestId,
              {
                canDispatch: () => !signal?.aborted,
                confirmGuarded: confirmHighRisk,
              },
            );
            if ("candidates" in result) {
              const { candidates, ...selection } = result;
              return {
                ...selection,
                candidates: references.present(connectionId, candidates),
              };
            }
            return result;
          } catch (error) {
            throw enrichErrorDiagnostics(error);
          }
        }

        throw invalidArguments([{ path: "/target", message: "target or entity_id is required" }]);
      },
    },
  ] as const;
}
