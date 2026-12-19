import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  bool,
  int,
  num,
  obj,
  oneOf,
  opt,
  str,
  union,
  type Optional,
  type Schema,
} from "@earendil-works/pi-schema";
import {
  classifyControlRisk,
  FORBIDDEN_HIGH_RISK_DOMAINS,
  type HomeAppliance,
  type HomeSemanticIndex,
} from "@super-looi/home-devices";
import type {
  HomeApplianceControlSummary,
  HomeApplianceSummary,
  HomeRuntime,
} from "../home.js";

export interface HomeToolsHost {
  home: HomeRuntime;
  database: DatabaseSync;
  getActiveTaskId: () => string | undefined;
  isLoginPending?: () => boolean;
}

export const listHomeParameters = obj({
  query: opt(str()),
  offset: opt(int({ minimum: 0 })),
});

export const homeOperationProperties: {
  service: Schema<"turn_on" | "turn_off">;
  brightness: Optional<Schema<number>>;
  color_temp_kelvin: Optional<Schema<number>>;
} = {
  service: { ...oneOf(["turn_on", "turn_off"]), type: "string" },
  brightness: opt(int({ minimum: 1, maximum: 255 })),
  color_temp_kelvin: opt(int()),
};

export const controlHomeParameters = obj({
  entity_id: opt(str({ minLength: 1 })),
  target: opt(str({ minLength: 1 })),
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

export function homeOperation({
  service,
  brightness,
  color_temp_kelvin,
}: {
  service: "turn_on" | "turn_off";
  brightness?: number;
  color_temp_kelvin?: number;
}) {
  return {
    service,
    service_data: {
      ...(brightness !== undefined ? { brightness } : {}),
      ...(color_temp_kelvin !== undefined ? { color_temp_kelvin } : {}),
    },
  };
}

export function homeDeviceCommand(args: {
  entity_id: string;
  service: "turn_on" | "turn_off";
  brightness?: number;
  color_temp_kelvin?: number;
}) {
  return {
    ...homeOperation(args),
    entity_id: args.entity_id,
    domain: args.entity_id.split(".")[0],
  };
}

const TRUE_STRINGS = new Set(["true", "1", "on", "yes", "开", "打开", "开启"]);
const FALSE_STRINGS = new Set(["false", "0", "off", "no", "关", "关闭", "关掉"]);

export function coerceVoiceBoolean(raw: unknown): boolean | undefined {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (TRUE_STRINGS.has(normalized)) return true;
    if (FALSE_STRINGS.has(normalized)) return false;
  }
  return undefined;
}

export function coercePrimitiveValue(
  raw: unknown,
  kind?: HomeApplianceControlSummary["kind"],
): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();

  if (kind === "toggle") {
    const coercedBool = coerceVoiceBoolean(trimmed);
    return coercedBool !== undefined ? coercedBool : raw;
  }

  if (kind === "range") {
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) return parsed;
    }
    return raw;
  }

  // When kind is "choice", "action", or unknown (undefined), never coerce
  // "1"/"0"/"开"/"关" into booleans or numbers; HomeRuntime.controlPrimitive()
  // performs authoritative kind-aware coercion after resolving the control.
  return raw;
}

export interface LegacyControlRiskBlock {
  readonly ok: false;
  readonly status: "failed";
  readonly stage: "home.risk_guard";
  readonly code: "home_control_forbidden" | "home_control_requires_confirmation";
  readonly riskTier: "forbidden" | "guard_cloud";
  readonly riskReasons: readonly string[];
  readonly reason: string;
}

const CATEGORY_TO_ICON = new Map<string, HomeAppliance["icon"]>([
  ["camera", "camera"],
  ["lock", "lock"],
  ["router", "router"],
  ["blanket", "blanket"],
  ["cooker", "cooker"],
  ["microwave", "microwave"],
  ["kettle", "kettle"],
  ["sensor", "sensor"],
  ["light", "light"],
  ["climate", "ac"],
  ["fan", "fan"],
  ["purifier", "purifier"],
  ["dehumidifier", "dehumidifier"],
  ["washer", "washer"],
  ["dishwasher", "dishwasher"],
  ["vacuum", "vacuum"],
  ["tv", "tv"],
  ["speaker", "speaker"],
  ["feeder", "feeder"],
  ["waterer", "waterer"],
  ["bell", "bell"],
]);

export function evaluateLegacyControlRisk(
  home: { getSemanticIndex?: () => HomeSemanticIndex },
  entityId: string,
  service: string,
  confirmHighRisk: boolean,
): LegacyControlRiskBlock | null {
  const index = home.getSemanticIndex?.();
  if (!index) return null;
  const entry = index.byEntityId.get(entityId) ?? index.byApplianceId.get(entityId);
  if (!entry) {
    const domain = entityId.split(".")[0] ?? "";
    if (FORBIDDEN_HIGH_RISK_DOMAINS.has(domain)) {
      return {
        ok: false,
        status: "failed",
        stage: "home.risk_guard",
        code: "home_control_forbidden",
        riskTier: "forbidden",
        riskReasons: [`forbidden_domain:${domain}`],
        reason: `设备 "${entityId}" 属于受禁高危域 (${domain})，禁止直接控制`,
      };
    }
    return null;
  }

  if (entry.riskTier === "forbidden") {
    return {
      ok: false,
      status: "failed",
      stage: "home.risk_guard",
      code: "home_control_forbidden",
      riskTier: "forbidden",
      riskReasons: entry.riskReasons,
      reason: `设备 "${entry.name}" 属于高危受禁设备，禁止直接控制 (${entry.riskReasons.join(", ")})`,
    };
  }

  const matchedControl =
    entry.controls.find((c) => c.entityId === entityId && c.kind !== "metric") ??
    entry.controls.find((c) => c.entityId === entityId);

  const domain =
    matchedControl?.domain ?? (entityId.split(".")[0] || "switch");
  const icon = CATEGORY_TO_ICON.get(entry.semanticCategory) ?? "plug";
  const targetValue =
    service === "turn_on" ? true : service === "turn_off" ? false : undefined;

  const primitive =
    matchedControl?.primitive ??
    (service === "turn_on" || service === "turn_off"
      ? ({
          kind: "toggle",
          id: `${entityId}:power`,
          label: entry.name,
          entityId,
          domain,
          serviceOn: "turn_on",
          serviceOff: "turn_off",
          isOn: false,
          controllable: true,
          role: "primary_power",
        } as const)
      : undefined);

  const syntheticAppliance: HomeAppliance = {
    id: entry.applianceId,
    deviceId: entry.applianceId,
    source: entry.applianceId.startsWith("simulation:") ? "simulation" : "external_ha",
    sourceLabel: "",
    name: entry.name,
    room: entry.assignedRoom,
    archetype:
      domain === "lock" || icon === "camera"
        ? "vision_security"
        : "lighting_power",
    icon,
    defaultSpan: "1x1",
    span: "1x1",
    order: 0,
    online: entry.online,
    isActive: false,
    statusBadge: "",
    conciseSubtitle: "",
    capabilities: { telemetry: [] },
    entityIds: Array.from(
      new Set([entityId, ...entry.controls.map((c) => c.entityId)]),
    ),
  };

  const risk = classifyControlRisk(syntheticAppliance, primitive, targetValue);
  if (risk.riskTier === "forbidden") {
    return {
      ok: false,
      status: "failed",
      stage: "home.risk_guard",
      code: "home_control_forbidden",
      riskTier: "forbidden",
      riskReasons: risk.reasons,
      reason: `设备 "${entry.name}" 属于高危受禁设备，禁止直接控制 (${risk.reasons.join(", ")})`,
    };
  }
  if (risk.riskTier === "guard_cloud" && !confirmHighRisk) {
    return {
      ok: false,
      status: "failed",
      stage: "home.risk_guard",
      code: "home_control_requires_confirmation",
      riskTier: "guard_cloud",
      riskReasons: risk.reasons,
      reason: `设备 "${entry.name}" 属于受保护高风险操作，需用户明确确认后再执行 (${risk.reasons.join(", ")})`,
    };
  }
  return null;
}

/**
 * Narrows composite room+device queries (e.g. "大厅空调") when `listAppliances`
 * returned room-only matches (e.g. "大厅台灯") alongside entries that match
 * the non-room portion ("空调"). Pure room queries ("大厅") remain untouched.
 */
export function filterAppliancesForCompositeQuery(
  appliances: readonly HomeApplianceSummary[],
  query?: string,
): readonly HomeApplianceSummary[] {
  const trimmed = query?.trim();
  if (!trimmed || appliances.length <= 1) return appliances;
  const qLower = trimmed.toLowerCase();

  const roomAliases = new Set<string>();
  for (const app of appliances) {
    for (const alias of app.roomAliases) {
      const lower = alias.trim().toLowerCase();
      if (lower) roomAliases.add(lower);
    }
  }
  const sortedAliases = [...roomAliases].sort((a, b) => b.length - a.length);
  let remainder = qLower;
  let matchedRoomPrefix = false;
  for (const alias of sortedAliases) {
    if (remainder.includes(alias)) {
      remainder = remainder.replaceAll(alias, " ");
      matchedRoomPrefix = true;
    }
  }
  if (!matchedRoomPrefix) return appliances;

  const cleanedRemainder = remainder
    .replace(/(?:的|里|中|上|下)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleanedRemainder) return appliances;

  const tokens = cleanedRemainder.split(" ").filter(Boolean);
  const strongMatches = appliances.filter((app) => {
    const haystack = [
      app.name,
      app.applianceId,
      app.semanticCategory,
      ...app.controls.map((c) => `${c.id} ${c.label} ${c.domain}`),
    ]
      .join(" ")
      .toLowerCase();
    return tokens.every((tok) => haystack.includes(tok));
  });
  return strongMatches.length > 0 ? strongMatches : appliances;
}

export function pickPrimaryApplianceControl(
  controls: readonly HomeApplianceControlSummary[],
): HomeApplianceControlSummary | undefined {
  return (
    controls.find((c) => c.kind === "toggle" && c.controllable) ??
    controls.find((c) => c.controllable) ??
    controls[0]
  );
}

function attachErrorDetails(error: unknown): unknown {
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

function extractErrorDetails(error: unknown): Record<string, unknown> {
  if (!error || typeof error !== "object") {
    return { stage: "home.execution", code: "home_execution_failed", reason: String(error) };
  }
  const info = error as Record<string, unknown>;
  return {
    stage: typeof info.stage === "string" ? info.stage : "home.execution",
    ...(info.code !== undefined ? { code: info.code } : {}),
    reason:
      typeof info.reason === "string"
        ? info.reason
        : typeof info.message === "string"
          ? info.message
          : String(error),
    ...(info.riskTier !== undefined ? { riskTier: info.riskTier } : {}),
    ...(info.riskReasons !== undefined ? { riskReasons: info.riskReasons } : {}),
  };
}

/**
 * Creates Home Assistant / MIoT device discovery and control tools for the Pi Agent.
 */
export function createHomeTools(host: HomeToolsHost): AgentTool<any>[] {
  const result = (value: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    details: { value },
  });

  const insertEvidenceStmt = () =>
    host.database.prepare(
      "INSERT INTO home_action_evidence (request_id, task_id, evidence) VALUES (?, ?, ?)",
    );
  const updateEvidenceStmt = () =>
    host.database.prepare(
      "UPDATE home_action_evidence SET evidence = ? WHERE request_id = ?",
    );

  return [
    {
      name: "list_home_devices",
      label: "查看家居设备",
      description:
        "Find smart-home appliances (lamps, switches, AC, fans, plugs, sensors, etc.) with full L1/L2/L3 controls, ranges/options, risk tiers, and current readbacks through the App's configured Mi Home / Home Assistant service. Independent of the LOOI robot dock and its BLE connection; no body status check is needed. Supports 30-per-page pagination via offset. Use actual entity_id / applianceId / controlId and connectionId for control. Simulation is explicitly labelled and never represents real devices.",
      parameters: listHomeParameters,
      execute: async (_, args) => {
        if (host.isLoginPending?.()) {
          throw new Error("@looi:runtimeFinishOrCancelXiaomiSigninFirst");
        }
        const page = await host.home.listAppliances(args.query, args.offset);
        const filtered = filterAppliancesForCompositeQuery(page.appliances, args.query);
        const adjustedTotal =
          filtered.length < page.appliances.length &&
          page.next_offset === null &&
          page.offset === 0
            ? filtered.length
            : page.total;
        return result({
          ...page,
          total: adjustedTotal,
          appliances: filtered,
          devices: filtered.map((app) => {
            const primary = pickPrimaryApplianceControl(app.controls);
            return {
              entity_id: primary?.entityId ?? app.applianceId,
              applianceId: app.applianceId,
              friendly_name: app.name,
              name: app.name,
              room: app.room,
              ...(app.inferredRoom ? { inferredRoom: app.inferredRoom } : {}),
              roomAliases: app.roomAliases,
              domain: primary?.domain ?? app.semanticCategory,
              semanticCategory: app.semanticCategory,
              source: app.source,
              simulation: app.source === "simulation",
              online: app.online,
              riskTier: app.riskTier,
              controls: app.controls,
            };
          }),
        });
      },
    },
    {
      name: "control_home_device",
      label: "控制家居设备",
      description:
        "Control a smart-home device or batch-control a room through Mi Home / Home Assistant using the task's approval setting; no LOOI dock or BLE connection is required. Supports: (1) legacy entity_id + connectionId + service (turn_on/turn_off, optional brightness/color_temp_kelvin); (2) full-capability controlId + value (toggle/range/choice/action, pass confirm_high_risk=true only after explicit user confirmation on guard_cloud devices); (3) room batch control via room + optional category ('light'|'switch'|'all') + value (boolean). Only a verified/applied/noop receipt confirms success. Preserve authentic stage/code/reason on failures.",
      parameters: controlHomeParameters,
      execute: async (callId, args, signal) => {
        if (host.isLoginPending?.()) {
          throw new Error("@looi:runtimeFinishOrCancelXiaomiSigninFirst");
        }
        const taskId = host.getActiveTaskId();
        if (signal?.aborted || !taskId) {
          throw new Error("@looi:runtimeTaskStopped");
        }
        const isSimulation = host.home.configuration().mode === "simulation";

        // 1. Room batch mode
        if (typeof args.room === "string" && args.room.trim()) {
          const roomName = args.room.trim();
          const batchValue =
            args.value !== undefined
              ? coerceVoiceBoolean(args.value)
              : args.service === "turn_on"
                ? true
                : args.service === "turn_off"
                  ? false
                  : false;
          if (batchValue === undefined) {
            throw Object.assign(
              new Error(`房间批量控制需要明确的布尔目标值 (true/false)，收到: ${String(args.value)}`),
              { stage: "home.command_conversion", code: "ERR_INVALID_TARGET_VALUE" },
            );
          }

          const resolvedConnId =
            (typeof args.connectionId === "string" && args.connectionId.trim()) ||
            host.home.connection().connectionId ||
            (await host.home.listAppliances("", 0)).connectionId ||
            "";
          const service = batchValue ? "turn_on" : "turn_off";
          const pendingEvidence = new Map<string, Record<string, unknown>>();
          const insertStmt = insertEvidenceStmt();
          const updateStmt = updateEvidenceStmt();

          const batchResult = await host.home.controlRoomBatch(
            roomName,
            {
              ...(args.category ? { category: args.category } : {}),
              value: batchValue,
            },
            (entityId) => {
              const requestId = createHash("sha256")
                .update(`${taskId}:${callId}:${entityId}`)
                .digest("hex");
              const evidence: Record<string, unknown> = {
                requestId,
                connectionId: resolvedConnId,
                room: roomName,
                command: {
                  entity_id: entityId,
                  domain: entityId.split(".")[0],
                  service,
                  service_data: {},
                },
                simulation: isSimulation,
                recordedAt: new Date().toISOString(),
                status: "unknown",
                receipt: null,
              };
              pendingEvidence.set(entityId, evidence);
              // Write one WAL row per target device before dispatching control().
              insertStmt.run(requestId, taskId, JSON.stringify(evidence));
              return {
                requestId,
                connectionId: resolvedConnId,
                canDispatch: () => !signal?.aborted,
                confirmGuarded: args.confirm_high_risk === true,
              };
            },
          );

          for (const item of batchResult.results) {
            const existing = pendingEvidence.get(item.entityId);
            const requestId =
              (existing?.requestId as string | undefined) ??
              createHash("sha256")
                .update(`${taskId}:${callId}:${item.entityId}`)
                .digest("hex");
            const receiptDiagnostics = item.receipt?.diagnostics as
              | { stage?: unknown; error?: { code?: unknown; reason?: unknown } }
              | undefined;
            const stage =
              item.stage ??
              (typeof receiptDiagnostics?.stage === "string"
                ? receiptDiagnostics.stage
                : item.status === "skipped_high_risk"
                  ? "home.risk_guard"
                  : undefined);
            const code =
              item.code ??
              item.receipt?.reason_code ??
              (typeof receiptDiagnostics?.error?.code === "string"
                ? receiptDiagnostics.error.code
                : undefined);
            const reason =
              item.reason ??
              (typeof receiptDiagnostics?.error?.reason === "string"
                ? receiptDiagnostics.error.reason
                : undefined);

            if (existing) {
              existing.status = item.status;
              existing.receipt = item.receipt ?? null;
              if (stage !== undefined) existing.stage = stage;
              if (code !== undefined) existing.code = code;
              if (reason !== undefined) existing.reason = reason;
              if (item.riskReasons !== undefined) existing.riskReasons = item.riskReasons;
              updateStmt.run(JSON.stringify(existing), requestId);
            } else {
              const skippedEvidence = {
                requestId,
                connectionId: resolvedConnId,
                room: roomName,
                applianceId: item.applianceId,
                applianceName: item.applianceName,
                entityId: item.entityId,
                simulation: isSimulation,
                recordedAt: new Date().toISOString(),
                status: item.status,
                receipt: item.receipt ?? null,
                ...(stage !== undefined ? { stage } : {}),
                ...(code !== undefined ? { code } : {}),
                ...(reason !== undefined ? { reason } : {}),
                ...(item.riskReasons !== undefined ? { riskReasons: item.riskReasons } : {}),
              };
              insertStmt.run(requestId, taskId, JSON.stringify(skippedEvidence));
            }
          }

          return result(batchResult);
        }

        const requestId = createHash("sha256")
          .update(`${taskId}:${callId}`)
          .digest("hex");

        // 2. Full-capability primitive mode
        if (typeof args.controlId === "string" && args.controlId.trim()) {
          const targetArg = args.entity_id?.trim() || args.target?.trim();
          if (!targetArg) {
            throw Object.assign(new Error("请提供 entity_id 或 target"), {
              stage: "home.target_resolution",
              code: "home_target_name_required",
            });
          }
          const connectionId =
            args.connectionId?.trim() ||
            host.home.connection().connectionId ||
            "";
          const semanticIndex = host.home.getSemanticIndex();
          const entry =
            semanticIndex.byEntityId.get(targetArg) ??
            semanticIndex.byApplianceId.get(targetArg);
          const matchedControl = entry?.controls.find(
            (c) =>
              c.controlId === args.controlId ||
              c.entityId === args.controlId ||
              c.label === args.controlId ||
              c.controlId.endsWith(`:${args.controlId}`),
          );
          const rawValue =
            args.value !== undefined
              ? args.value
              : args.service === "turn_on"
                ? true
                : args.service === "turn_off"
                  ? false
                  : undefined;
          const coercedValue = coercePrimitiveValue(rawValue, matchedControl?.kind);
          const evidence: Record<string, unknown> = {
            requestId,
            connectionId,
            target: targetArg,
            controlId: args.controlId,
            value: coercedValue ?? null,
            simulation: isSimulation,
            recordedAt: new Date().toISOString(),
            status: "unknown",
            receipt: null,
          };
          insertEvidenceStmt().run(requestId, taskId, JSON.stringify(evidence));
          try {
            const outcome = await host.home.controlPrimitive(
              targetArg,
              args.controlId,
              coercedValue,
              {
                connectionId,
                requestId,
                signal,
                confirmGuarded: args.confirm_high_risk === true,
              },
            );
            evidence.status = outcome.receipt.status;
            evidence.receipt = outcome.receipt;
            updateEvidenceStmt().run(JSON.stringify(evidence), requestId);
            return result(outcome);
          } catch (error) {
            const details = extractErrorDetails(error);
            evidence.status = "failed";
            evidence.error = details;
            updateEvidenceStmt().run(JSON.stringify(evidence), requestId);
            throw attachErrorDetails(error);
          }
        }

        // 3. Legacy single-device mode
        if (!args.service) {
          throw Object.assign(
            new Error("需要 entity_id/target 与 service（或提供 controlId / room）"),
            { stage: "home.command_conversion", code: "ERR_INVALID_TARGET_VALUE" },
          );
        }

        if (!args.entity_id && args.target) {
          const op = homeOperation({
            service: args.service,
            brightness: args.brightness,
            color_temp_kelvin: args.color_temp_kelvin,
          });
          const evidence: Record<string, unknown> = {
            requestId,
            connectionId: args.connectionId ?? "",
            target: args.target,
            operation: op,
            simulation: isSimulation,
            recordedAt: new Date().toISOString(),
            status: "unknown",
            receipt: null,
          };
          insertEvidenceStmt().run(requestId, taskId, JSON.stringify(evidence));
          try {
            const outcome = await host.home.controlByName(
              { name: args.target },
              op,
              requestId,
              {
                canDispatch: () => !signal?.aborted,
                confirmGuarded: args.confirm_high_risk === true,
              },
            );
            if ("receipt" in outcome) {
              evidence.status = outcome.receipt.status;
              evidence.receipt = outcome.receipt;
              evidence.connectionId = outcome.connectionId;
            } else {
              evidence.status = outcome.status;
              evidence.connectionId = outcome.connectionId;
            }
            updateEvidenceStmt().run(JSON.stringify(evidence), requestId);
            return result(outcome);
          } catch (error) {
            const details = extractErrorDetails(error);
            const blocked =
              details.code === "home_control_forbidden" ||
              details.code === "home_control_requires_confirmation";
            evidence.status = blocked ? "blocked" : "failed";
            evidence.error = details;
            updateEvidenceStmt().run(JSON.stringify(evidence), requestId);
            throw attachErrorDetails(error);
          }
        }

        if (!args.entity_id || !args.connectionId) {
          throw Object.assign(
            new Error("需要 entity_id、connectionId 与 service（或提供 controlId / room）"),
            { stage: "home.command_conversion", code: "ERR_INVALID_TARGET_VALUE" },
          );
        }

        const command = homeDeviceCommand({
          entity_id: args.entity_id,
          service: args.service,
          brightness: args.brightness,
          color_temp_kelvin: args.color_temp_kelvin,
        });
        const riskBlocked = evaluateLegacyControlRisk(
          host.home,
          args.entity_id,
          args.service,
          args.confirm_high_risk === true,
        );
        if (riskBlocked) {
          const blockedEvidence = {
            requestId,
            connectionId: args.connectionId,
            command,
            simulation: isSimulation,
            recordedAt: new Date().toISOString(),
            status: "blocked",
            stage: riskBlocked.stage,
            code: riskBlocked.code,
            riskTier: riskBlocked.riskTier,
            riskReasons: riskBlocked.riskReasons,
            reason: riskBlocked.reason,
            receipt: null,
          };
          insertEvidenceStmt().run(requestId, taskId, JSON.stringify(blockedEvidence));
          return result({
            ...riskBlocked,
            error: {
              stage: riskBlocked.stage,
              code: riskBlocked.code,
              reason: riskBlocked.reason,
              riskTier: riskBlocked.riskTier,
              riskReasons: riskBlocked.riskReasons,
            },
          });
        }

        const evidence = {
          requestId,
          connectionId: args.connectionId,
          command,
          simulation: isSimulation,
          recordedAt: new Date().toISOString(),
          status: "unknown",
          receipt: null as unknown,
        };
        // Commit intent before any possible side effect; a crash retains unknown.
        insertEvidenceStmt().run(requestId, taskId, JSON.stringify(evidence));
        const outcome = await host.home.control(command, {
          connectionId: args.connectionId,
          requestId,
          signal,
        });
        evidence.status = outcome.receipt.status;
        evidence.receipt = outcome.receipt;
        updateEvidenceStmt().run(JSON.stringify(evidence), requestId);
        return result(outcome);
      },
    },
  ];
}
