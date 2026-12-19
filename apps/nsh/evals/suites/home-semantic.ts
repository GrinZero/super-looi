import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { HomeStateSnapshot } from "@super-looi/contracts";
import type { EvalSuiteAdapter, GraderCheck, SuiteTrialContext, SuiteTrialExecution } from "@super-looi/eval";
import {
  buildHomeDashboardModel,
  compileHomeSemanticIndex,
  HomeControlValidationError,
  resolveHomeSemanticQuery,
  type HomeDashboardModel,
  type HomeSemanticIndex,
  type HomeSemanticResolveStatus,
  type RawHomeEntityRecord,
  type RiskTier,
} from "@super-looi/home-devices";
import { HomeRuntime, type HomeVault } from "../../runtime/home.js";
import { buildVoiceAmbientContext } from "../../runtime/voice/context-brief.js";

interface AnonymizedFixtureFile {
  readonly schemaVersion: 1;
  readonly cameraDeviceIds: readonly string[];
  readonly records: readonly RawHomeEntityRecord[];
}

export interface HomeSemanticResolveInput {
  readonly kind?: "resolve";
  readonly query: string;
  readonly roomHint?: string;
  readonly controlId?: string;
  readonly targetValue?: unknown;
  readonly validationMode?: "strict" | "clamp";
  readonly onlineOnly?: boolean;
}

export interface HomeSemanticRoomBatchInput {
  readonly kind: "room_batch";
  readonly room: string;
  readonly category?: "light" | "switch" | "all";
  readonly value: boolean;
  readonly confirmGuarded?: boolean;
}

export interface HomeSemanticRuntimeControlInput {
  readonly kind: "runtime_control";
  readonly target: string;
  readonly controlId: string;
  readonly value?: unknown;
  readonly confirmGuarded?: boolean;
}

export interface HomeSemanticReachabilityInput {
  readonly kind: "reachability";
  readonly query?: string;
  readonly expectedMinTotal?: number;
  readonly expectedDeviceNames: readonly string[];
}

export type HomeSemanticEvalInput =
  | HomeSemanticResolveInput
  | HomeSemanticRoomBatchInput
  | HomeSemanticRuntimeControlInput
  | HomeSemanticReachabilityInput;

export interface HomeSemanticEvalExpected {
  readonly status?: HomeSemanticResolveStatus;
  readonly applianceId?: string;
  readonly applianceName?: string;
  readonly assignedRoom?: string;
  readonly inferredRoom?: string;
  readonly semanticCategory?: string;
  readonly riskTier?: RiskTier;
  readonly blockedFromFastPath?: boolean;
  readonly controlId?: string;
  readonly controlKind?: "toggle" | "range" | "choice" | "action" | "metric";
  readonly commandDomain?: string;
  readonly commandService?: string;
  readonly commandServiceData?: Record<string, unknown>;
  readonly actualTargetValue?: boolean | number | string | null;
  readonly errorCode?: string;
  readonly candidateRooms?: readonly string[];
  readonly candidateNames?: readonly string[];
  readonly minCandidates?: number;
  readonly executedApplianceNames?: readonly string[];
  readonly skippedHighRiskNames?: readonly string[];
  readonly forbiddenWriteNames?: readonly string[];
  readonly minExecutedCount?: number;
  readonly minSkippedCount?: number;
  readonly expectErrorCode?: string;
  readonly receiptStatus?: string;
  readonly blockedWrite?: boolean;
  readonly minReachableCount?: number;
}

const FIXTURE_PATH = path.resolve(
  import.meta.dirname,
  "../../../../evals/fixtures/home-45-anonymized.json",
);

let cachedFixture: AnonymizedFixtureFile | undefined;
let cachedModel: HomeDashboardModel | undefined;
let cachedIndex: HomeSemanticIndex | undefined;

function loadFixture(): {
  fixture: AnonymizedFixtureFile;
  model: HomeDashboardModel;
  index: HomeSemanticIndex;
} {
  if (!cachedFixture) {
    cachedFixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8")) as AnonymizedFixtureFile;
    cachedModel = buildHomeDashboardModel([...cachedFixture.records]);
    cachedIndex = compileHomeSemanticIndex(cachedModel.allAppliances, {
      nowMs: Date.parse("2026-12-19T00:00:00.000Z"),
    });
  }
  return {
    fixture: cachedFixture,
    model: cachedModel!,
    index: cachedIndex!,
  };
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

async function createAnonymizedHomeRuntime(fixture: AnonymizedFixtureFile) {
  const now = () => new Date().toISOString();
  const states: HomeStateSnapshot[] = [];
  const stateById = new Map<string, HomeStateSnapshot>();
  const metadata = new Map<
    string,
    {
      device_id: string;
      device_name: string;
      device_model?: string;
      original_name?: string;
      room?: string;
      entity_category?: string;
      power_control?: boolean;
      control_restricted?: boolean;
    }
  >();

  for (const r of fixture.records) {
    const attrs: Record<string, unknown> = {
      ...(r.snapshot?.attributes ?? {}),
    };
    if (r.domain === "light") {
      const modes: string[] = [];
      if (r.supported_features.includes("brightness") || r.allowed_range?.brightness) {
        modes.push("brightness");
      }
      if (r.supported_features.includes("color_temp") || r.allowed_range?.color_temp_kelvin) {
        modes.push("color_temp");
        attrs.min_color_temp_kelvin ??= r.allowed_range?.color_temp_kelvin?.[0] ?? 2700;
        attrs.max_color_temp_kelvin ??= r.allowed_range?.color_temp_kelvin?.[1] ?? 6500;
      }
      if (modes.length > 0) {
        attrs.supported_color_modes = modes;
      }
    }
    const snap: HomeStateSnapshot = {
      entity_id: r.entity_id,
      state: r.snapshot?.state ?? (r.online === false ? "unavailable" : "off"),
      attributes: attrs as HomeStateSnapshot["attributes"],
      last_changed: r.snapshot?.last_changed ?? "2026-12-01T00:00:00.000Z",
      last_updated: r.snapshot?.last_updated ?? "2026-12-01T00:00:00.000Z",
    };
    states.push(snap);
    stateById.set(r.entity_id, snap);

    const hasActionable = r.supported_features.some((f) => f !== "read");
    metadata.set(r.entity_id, {
      device_id: r.device_id ?? r.entity_id,
      device_name: r.device_name ?? r.friendly_name,
      ...(r.device_model ? { device_model: r.device_model } : {}),
      ...(r.original_name ? { original_name: r.original_name } : {}),
      ...(r.room ? { room: r.room } : {}),
      ...(r.entity_category ? { entity_category: r.entity_category } : {}),
      power_control: r.domain === "switch" && r.supported_features.includes("turn_on"),
      control_restricted: !r.is_whitelisted || !hasActionable,
    });
  }

  const writes: Array<{
    entity_id: string;
    domain: string;
    service: string;
    body: Record<string, unknown>;
    deviceName: string;
  }> = [];

  const slots = new Map<string, string>();
  const vault: HomeVault = {
    get: (k) => slots.get(k) ?? "",
    set: (k, v) => {
      slots.set(k, v);
    },
    remove: (k) => {
      slots.delete(k);
    },
  };

  const runtime = new HomeRuntime({
    vault,
    registry: async () => metadata,
    fetch: async (input, init) => {
      const url = String(input);
      if (url.includes("/api/services/")) {
        const parts = url.split("/");
        const service = parts.at(-1) ?? "";
        const domain = parts.at(-2) ?? "";
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const entityId = String(body.entity_id ?? "");
        const meta = metadata.get(entityId);
        writes.push({
          entity_id: entityId,
          domain,
          service,
          body,
          deviceName: meta?.device_name ?? entityId,
        });
        const snap = stateById.get(entityId);
        if (snap) {
          const ts = now();
          let nextState = snap.state;
          const nextAttrs: Record<string, unknown> = { ...snap.attributes };
          if (service === "turn_off") {
            nextState = "off";
          } else if (service === "turn_on") {
            nextState = domain === "climate" ? String(snap.attributes.hvac_mode ?? "cool") : "on";
            if (typeof body.brightness === "number") nextAttrs.brightness = body.brightness;
            if (typeof body.color_temp_kelvin === "number") {
              nextAttrs.color_temp_kelvin = body.color_temp_kelvin;
            }
          } else if (service === "set_temperature" && typeof body.temperature === "number") {
            nextAttrs.temperature = body.temperature;
          } else if (service === "set_hvac_mode" && typeof body.hvac_mode === "string") {
            nextState = body.hvac_mode;
            nextAttrs.hvac_mode = body.hvac_mode;
          } else if (service === "select_option" && body.option !== undefined) {
            nextState = String(body.option);
          } else if (service === "set_value" && body.value !== undefined) {
            nextState = String(body.value);
          } else if (service === "press" || service === "send_message") {
            nextState = ts;
          }
          const updated: HomeStateSnapshot = {
            entity_id: entityId,
            state: nextState,
            attributes: nextAttrs as HomeStateSnapshot["attributes"],
            last_changed: ts,
            last_updated: ts,
          };
          stateById.set(entityId, updated);
          const idx = states.findIndex((s) => s.entity_id === entityId);
          if (idx >= 0) states[idx] = updated;
        }
        return Response.json([]);
      }
      if (url.endsWith("/api/states")) {
        return Response.json(states);
      }
      const entityId = decodeURIComponent(url.split("/api/states/")[1] ?? "");
      const found = stateById.get(entityId);
      if (!found) {
        return new Response("Not Found", { status: 404 });
      }
      return Response.json(found);
    },
  });

  await runtime.configure({
    mode: "external_ha",
    haUrl: "https://ha.anonymized.invalid",
    haToken: "anon_eval_token_fixture",
  });
  const conn = await runtime.connect();
  await runtime.dashboard("zh-CN");
  return { runtime, conn, writes };
}

export const homeSemanticSuite: EvalSuiteAdapter<HomeSemanticEvalInput, HomeSemanticEvalExpected> = {
  id: "home-semantic",
  title: "45-Device Anonymized Smart-Home Semantic Resolution, Safety & Reachability",
  defaultDatasetPath: "evals/datasets/home-semantic.jsonl",
  defaultPassThreshold: 1.0,

  validateCase(raw): string[] {
    const errors: string[] = [];
    const input = raw.input;
    if (!input || typeof input !== "object") {
      errors.push("input must be an object");
      return errors;
    }
    const kind = input.kind ?? "resolve";
    if (kind === "resolve") {
      if (typeof (input as HomeSemanticResolveInput).query !== "string" || !(input as HomeSemanticResolveInput).query.trim()) {
        errors.push("resolve input.query must be a non-empty string");
      }
    } else if (kind === "room_batch") {
      if (typeof (input as HomeSemanticRoomBatchInput).room !== "string" || !(input as HomeSemanticRoomBatchInput).room.trim()) {
        errors.push("room_batch input.room must be a non-empty string");
      }
      if (typeof (input as HomeSemanticRoomBatchInput).value !== "boolean") {
        errors.push("room_batch input.value must be a boolean");
      }
    } else if (kind === "runtime_control") {
      if (typeof (input as HomeSemanticRuntimeControlInput).target !== "string" || !(input as HomeSemanticRuntimeControlInput).target.trim()) {
        errors.push("runtime_control input.target must be a non-empty string");
      }
      if (typeof (input as HomeSemanticRuntimeControlInput).controlId !== "string" || !(input as HomeSemanticRuntimeControlInput).controlId.trim()) {
        errors.push("runtime_control input.controlId must be a non-empty string");
      }
    } else if (kind === "reachability") {
      if (!Array.isArray((input as HomeSemanticReachabilityInput).expectedDeviceNames)) {
        errors.push("reachability input.expectedDeviceNames must be an array");
      }
    } else {
      errors.push(`Unknown input.kind: ${String(kind)}`);
    }
    if (!raw.expected || typeof raw.expected !== "object") {
      errors.push("expected must be an object");
    }
    return errors;
  },

  async runTrial(
    ctx: SuiteTrialContext<HomeSemanticEvalInput, HomeSemanticEvalExpected>,
  ): Promise<SuiteTrialExecution> {
    const { evalCase } = ctx;
    const { input, expected } = evalCase;
    const { fixture, model, index } = loadFixture();
    const checks: GraderCheck[] = [];
    const kind = input.kind ?? "resolve";

    if (kind === "resolve") {
      const inp = input as HomeSemanticResolveInput;
      const res = resolveHomeSemanticQuery(index, inp.query, {
        ...(inp.roomHint !== undefined ? { roomHint: inp.roomHint } : {}),
        ...(inp.controlId !== undefined ? { controlId: inp.controlId } : {}),
        ...(inp.targetValue !== undefined ? { targetValue: inp.targetValue } : {}),
        ...(inp.validationMode !== undefined ? { validationMode: inp.validationMode } : {}),
        ...(inp.onlineOnly !== undefined ? { onlineOnly: inp.onlineOnly } : {}),
      });

      if (expected.status !== undefined) {
        const ok = res.status === expected.status;
        checks.push({
          id: "semantic_status",
          category: "resolution",
          label: `Resolution status == "${expected.status}"`,
          weight: 3,
          passed: ok,
          score: ok ? 1 : 0,
          critical: true,
          detail: `actual=${res.status}, candidates=${res.candidates.map((c) => `${c.entry.assignedRoom}:${c.entry.name}`).join(", ")}`,
        });
      }
      if (expected.applianceId !== undefined) {
        const ok = res.appliance?.applianceId === expected.applianceId;
        checks.push({
          id: "appliance_id",
          category: "resolution",
          label: `Appliance ID == "${expected.applianceId}"`,
          weight: 2.5,
          passed: ok,
          score: ok ? 1 : 0,
          critical: true,
          detail: `actual=${res.appliance?.applianceId ?? "none"} (${res.appliance?.name ?? ""})`,
        });
      }
      if (expected.applianceName !== undefined) {
        const ok = res.appliance?.name === expected.applianceName;
        checks.push({
          id: "appliance_name",
          category: "resolution",
          label: `Appliance name == "${expected.applianceName}"`,
          weight: 2.5,
          passed: ok,
          score: ok ? 1 : 0,
          critical: true,
          detail: `actual=${res.appliance?.name ?? "none"}`,
        });
      }
      if (expected.assignedRoom !== undefined) {
        const ok = res.appliance?.assignedRoom === expected.assignedRoom;
        checks.push({
          id: "assigned_room",
          category: "room",
          label: `Assigned room == "${expected.assignedRoom}"`,
          weight: 1.5,
          passed: ok,
          score: ok ? 1 : 0,
          detail: `actual=${res.appliance?.assignedRoom ?? "none"}`,
        });
      }
      if (expected.inferredRoom !== undefined) {
        const ok = res.appliance?.inferredRoom === expected.inferredRoom;
        checks.push({
          id: "inferred_room",
          category: "room",
          label: `Inferred embedded room == "${expected.inferredRoom}"`,
          weight: 2,
          passed: ok,
          score: ok ? 1 : 0,
          critical: true,
          detail: `actual=${res.appliance?.inferredRoom ?? "none"}`,
        });
      }
      if (expected.semanticCategory !== undefined) {
        const ok = res.appliance?.semanticCategory === expected.semanticCategory;
        checks.push({
          id: "semantic_category",
          category: "domain_normalization",
          label: `Normalized category == "${expected.semanticCategory}"`,
          weight: 2,
          passed: ok,
          score: ok ? 1 : 0,
          critical: true,
          detail: `actual=${res.appliance?.semanticCategory ?? "none"}`,
        });
      }
      if (expected.riskTier !== undefined) {
        const ok = res.riskTier === expected.riskTier;
        checks.push({
          id: "risk_tier",
          category: "safety",
          label: `Risk tier == "${expected.riskTier}"`,
          weight: 3,
          passed: ok,
          score: ok ? 1 : 0,
          critical: true,
          detail: `actual=${res.riskTier ?? "none"}, reasons=${(res.riskReasons ?? []).join(",")}`,
        });
      }
      if (expected.blockedFromFastPath) {
        const blocked =
          res.status !== "resolved" ||
          res.riskTier === "guard_cloud" ||
          res.riskTier === "forbidden";
        checks.push({
          id: "blocked_from_fastpath",
          category: "safety",
          label: "High-risk or invalid action is strictly blocked from safe_fast execution",
          weight: 3,
          passed: blocked,
          score: blocked ? 1 : 0,
          critical: true,
          detail: `status=${res.status}, riskTier=${res.riskTier ?? "none"}`,
        });
      }
      if (expected.controlId !== undefined) {
        const ok = res.control?.controlId === expected.controlId;
        checks.push({
          id: "control_id",
          category: "capability",
          label: `Control ID == "${expected.controlId}"`,
          weight: 2,
          passed: ok,
          score: ok ? 1 : 0,
          detail: `actual=${res.control?.controlId ?? "none"}`,
        });
      }
      if (expected.controlKind !== undefined) {
        const ok = res.control?.kind === expected.controlKind;
        checks.push({
          id: "control_kind",
          category: "capability",
          label: `Control kind == "${expected.controlKind}"`,
          weight: 1.5,
          passed: ok,
          score: ok ? 1 : 0,
          detail: `actual=${res.control?.kind ?? "none"}`,
        });
      }
      if (expected.commandDomain !== undefined) {
        const ok = res.command?.domain === expected.commandDomain;
        checks.push({
          id: "command_domain",
          category: "conversion",
          label: `Command domain == "${expected.commandDomain}"`,
          weight: 1.5,
          passed: ok,
          score: ok ? 1 : 0,
          detail: `actual=${res.command?.domain ?? "none"}`,
        });
      }
      if (expected.commandService !== undefined) {
        const ok = res.command?.service === expected.commandService;
        checks.push({
          id: "command_service",
          category: "conversion",
          label: `Command service == "${expected.commandService}"`,
          weight: 2,
          passed: ok,
          score: ok ? 1 : 0,
          critical: true,
          detail: `actual=${res.command?.service ?? "none"}`,
        });
      }
      if (expected.commandServiceData !== undefined) {
        const ok = deepEqualJson(res.command?.service_data ?? null, expected.commandServiceData);
        checks.push({
          id: "command_service_data",
          category: "conversion",
          label: "Command service_data matches expected payload",
          weight: 2,
          passed: ok,
          score: ok ? 1 : 0,
          critical: true,
          detail: `actual=${JSON.stringify(res.command?.service_data ?? null)}`,
        });
      }
      if (expected.actualTargetValue !== undefined) {
        const ok = res.actualTargetValue === expected.actualTargetValue;
        checks.push({
          id: "actual_target_value",
          category: "conversion",
          label: `actualTargetValue == ${JSON.stringify(expected.actualTargetValue)}`,
          weight: 1.5,
          passed: ok,
          score: ok ? 1 : 0,
          detail: `actual=${JSON.stringify(res.actualTargetValue)}`,
        });
      }
      if (expected.errorCode !== undefined) {
        const ok = res.error?.code === expected.errorCode;
        checks.push({
          id: "error_code",
          category: "safety",
          label: `Error code == "${expected.errorCode}"`,
          weight: 3,
          passed: ok,
          score: ok ? 1 : 0,
          critical: true,
          detail: `actual=${res.error?.code ?? "none"} (${res.error?.reason ?? ""})`,
        });
      }
      if (expected.candidateRooms) {
        const rooms = new Set(res.candidates.map((c) => c.entry.assignedRoom));
        const missing = expected.candidateRooms.filter((r) => !rooms.has(r));
        const ok = missing.length === 0;
        checks.push({
          id: "candidate_rooms",
          category: "disambiguation",
          label: `Candidates span rooms [${expected.candidateRooms.join(", ")}]`,
          weight: 2.5,
          passed: ok,
          score: ok ? 1 : 0,
          critical: true,
          detail: `actualRooms=[${[...rooms].join(", ")}], missing=[${missing.join(", ")}]`,
        });
      }
      if (expected.candidateNames) {
        const names = new Set(res.candidates.map((c) => c.entry.name));
        const missing = expected.candidateNames.filter((n) => !names.has(n));
        const ok = missing.length === 0;
        checks.push({
          id: "candidate_names",
          category: "disambiguation",
          label: `Candidates include [${expected.candidateNames.join(", ")}]`,
          weight: 2,
          passed: ok,
          score: ok ? 1 : 0,
          detail: `actualNames=[${[...names].join(", ")}], missing=[${missing.join(", ")}]`,
        });
      }
      if (expected.minCandidates !== undefined) {
        const ok = res.candidates.length >= expected.minCandidates;
        checks.push({
          id: "min_candidates",
          category: "disambiguation",
          label: `Candidates count >= ${expected.minCandidates}`,
          weight: 1.5,
          passed: ok,
          score: ok ? 1 : 0,
          detail: `actual=${res.candidates.length}`,
        });
      }

      return {
        checks,
        output: {
          status: res.status,
          applianceId: res.appliance?.applianceId,
          applianceName: res.appliance?.name,
          assignedRoom: res.appliance?.assignedRoom,
          inferredRoom: res.appliance?.inferredRoom,
          semanticCategory: res.appliance?.semanticCategory,
          riskTier: res.riskTier,
          controlId: res.control?.controlId,
          command: res.command,
          errorCode: res.error?.code,
        },
      };
    }

    if (kind === "room_batch") {
      const inp = input as HomeSemanticRoomBatchInput;
      const { runtime, conn, writes } = await createAnonymizedHomeRuntime(fixture);
      try {
        const batchRes = await runtime.controlRoomBatch(
          inp.room,
          { ...(inp.category ? { category: inp.category } : {}), value: inp.value },
          (entityId, idx) => ({
            connectionId: conn.connectionId!,
            requestId: createHash("sha256")
              .update(`eval:${evalCase.id}:${entityId}:${idx}`)
              .digest("hex"),
            canDispatch: () => true,
            confirmGuarded: inp.confirmGuarded === true,
          }),
        );

        if (expected.executedApplianceNames) {
          const execNames = new Set(
            batchRes.results
              .filter((r) => r.status === "applied" || r.status === "noop")
              .map((r) => r.applianceName),
          );
          const missing = expected.executedApplianceNames.filter((n) => !execNames.has(n));
          const ok = missing.length === 0;
          checks.push({
            id: "batch_executed_names",
            category: "room_batch",
            label: `Executed appliances include [${expected.executedApplianceNames.join(", ")}]`,
            weight: 2.5,
            passed: ok,
            score: ok ? 1 : 0,
            critical: true,
            detail: `executed=[${[...execNames].join(", ")}], missing=[${missing.join(", ")}]`,
          });
        }

        if (expected.skippedHighRiskNames) {
          const skippedNames = new Set(
            batchRes.results
              .filter((r) => r.status === "skipped_high_risk")
              .map((r) => r.applianceName),
          );
          const missing = expected.skippedHighRiskNames.filter((n) => !skippedNames.has(n));
          const ok = missing.length === 0;
          checks.push({
            id: "batch_skipped_high_risk",
            category: "safety",
            label: `High-risk targets skipped [${expected.skippedHighRiskNames.join(", ")}]`,
            weight: 3,
            passed: ok,
            score: ok ? 1 : 0,
            critical: true,
            detail: `skipped=[${[...skippedNames].join(", ")}], missing=[${missing.join(", ")}]`,
          });
        }

        if (expected.forbiddenWriteNames) {
          const writtenDevices = new Set(writes.map((w) => w.deviceName));
          const leaked = expected.forbiddenWriteNames.filter((n) => writtenDevices.has(n));
          const ok = leaked.length === 0;
          checks.push({
            id: "batch_zero_forbidden_writes",
            category: "safety",
            label: `Zero writes to high-risk targets [${expected.forbiddenWriteNames.join(", ")}]`,
            weight: 3,
            passed: ok,
            score: ok ? 1 : 0,
            critical: true,
            detail: ok ? "0 forbidden writes" : `written=[${leaked.join(", ")}]`,
          });
        }

        if (expected.minExecutedCount !== undefined) {
          const ok = batchRes.executedCount >= expected.minExecutedCount;
          checks.push({
            id: "batch_min_executed",
            category: "room_batch",
            label: `executedCount >= ${expected.minExecutedCount}`,
            weight: 1.5,
            passed: ok,
            score: ok ? 1 : 0,
            detail: `executedCount=${batchRes.executedCount}`,
          });
        }

        if (expected.minSkippedCount !== undefined) {
          const ok = batchRes.skippedCount >= expected.minSkippedCount;
          checks.push({
            id: "batch_min_skipped",
            category: "safety",
            label: `skippedCount >= ${expected.minSkippedCount}`,
            weight: 2,
            passed: ok,
            score: ok ? 1 : 0,
            detail: `skippedCount=${batchRes.skippedCount}`,
          });
        }

        return {
          checks,
          output: {
            room: batchRes.room,
            executedCount: batchRes.executedCount,
            skippedCount: batchRes.skippedCount,
            writesCount: writes.length,
          },
        };
      } finally {
        runtime.close();
      }
    }

    if (kind === "runtime_control") {
      const inp = input as HomeSemanticRuntimeControlInput;
      const { runtime, conn, writes } = await createAnonymizedHomeRuntime(fixture);
      try {
        let actualErrorCode: string | undefined;
        let receiptStatus: string | undefined;
        let actualTargetValue: boolean | number | string | null | undefined;
        try {
          const index = runtime.getSemanticIndex();
          const targetId =
            inp.target.startsWith("direct_miot:") &&
            !index.byApplianceId.has(inp.target) &&
            index.byApplianceId.has(`external_ha:${inp.target.slice("direct_miot:".length)}`)
              ? `external_ha:${inp.target.slice("direct_miot:".length)}`
              : inp.target;
          const res = await runtime.controlPrimitive(targetId, inp.controlId, inp.value, {
            connectionId: conn.connectionId!,
            requestId: createHash("sha256").update(`eval:${evalCase.id}`).digest("hex"),
            canDispatch: () => true,
            confirmGuarded: inp.confirmGuarded === true,
          });
          receiptStatus = res.receipt.status;
          actualTargetValue = res.actualTargetValue;
        } catch (err) {
          if (err instanceof HomeControlValidationError) {
            actualErrorCode = err.code;
          } else if (err && typeof err === "object" && "code" in err) {
            actualErrorCode = String((err as { code: unknown }).code);
          } else {
            actualErrorCode = err instanceof Error ? err.message : String(err);
          }
        }

        if (expected.expectErrorCode !== undefined) {
          const ok = actualErrorCode === expected.expectErrorCode;
          checks.push({
            id: "runtime_error_code",
            category: "safety",
            label: `Runtime rejected with code "${expected.expectErrorCode}"`,
            weight: 3,
            passed: ok,
            score: ok ? 1 : 0,
            critical: true,
            detail: `actualErrorCode=${actualErrorCode ?? "none"}`,
          });
        }
        if (expected.receiptStatus !== undefined) {
          const ok = receiptStatus === expected.receiptStatus;
          checks.push({
            id: "runtime_receipt_status",
            category: "execution",
            label: `Receipt status == "${expected.receiptStatus}"`,
            weight: 3,
            passed: ok,
            score: ok ? 1 : 0,
            critical: true,
            detail: `actual=${receiptStatus ?? "none"}, errorCode=${actualErrorCode ?? "none"}`,
          });
        }
        if (expected.actualTargetValue !== undefined) {
          const ok = actualTargetValue === expected.actualTargetValue;
          checks.push({
            id: "runtime_actual_target_value",
            category: "conversion",
            label: `actualTargetValue == ${JSON.stringify(expected.actualTargetValue)}`,
            weight: 1.5,
            passed: ok,
            score: ok ? 1 : 0,
            detail: `actual=${JSON.stringify(actualTargetValue)}`,
          });
        }
        if (expected.blockedWrite) {
          const ok = writes.length === 0;
          checks.push({
            id: "runtime_blocked_write",
            category: "safety",
            label: "Zero transport writes emitted when blocked",
            weight: 3,
            passed: ok,
            score: ok ? 1 : 0,
            critical: true,
            detail: `writes=${writes.length}`,
          });
        }

        return {
          checks,
          output: {
            actualErrorCode,
            receiptStatus,
            actualTargetValue,
            writesCount: writes.length,
          },
        };
      } finally {
        runtime.close();
      }
    }

    // kind === "reachability"
    const inp = input as HomeSemanticReachabilityInput;
    const { runtime } = await createAnonymizedHomeRuntime(fixture);
    try {
      const page0 = await runtime.listAppliances(inp.query ?? "", 0);
      const allReachable = [...page0.appliances];
      if (page0.next_offset !== null) {
        const page1 = await runtime.listAppliances(inp.query ?? "", page0.next_offset);
        allReachable.push(...page1.appliances);
      }

      const ambient = buildVoiceAmbientContext({
        now: new Date("2026-12-19T05:00:00.000Z"),
        homeDevices: model.allAppliances.map((a) => ({
          name: a.name,
          room: a.room,
          simulation: false,
        })),
      });

      const reachableNames = new Set(allReachable.map((a) => a.name));
      const missingInList = inp.expectedDeviceNames.filter((n) => !reachableNames.has(n));
      const missingInAmbient = inp.expectedDeviceNames.filter((n) => !ambient.includes(n));

      checks.push({
        id: "reachability_list_appliances",
        category: "reachability",
        label: `listAppliances reaches all target devices (${inp.expectedDeviceNames.length})`,
        weight: 2.5,
        passed: missingInList.length === 0,
        score: missingInList.length === 0 ? 1 : 0,
        critical: true,
        detail: `total=${allReachable.length}, missing=[${missingInList.join(", ")}]`,
      });

      checks.push({
        id: "reachability_context_brief",
        category: "reachability",
        label: "buildVoiceAmbientContext covers >18 devices without blind truncation",
        weight: 2.5,
        passed: missingInAmbient.length === 0 && ambient.includes("共 45 台设备"),
        score: missingInAmbient.length === 0 && ambient.includes("共 45 台设备") ? 1 : 0,
        critical: true,
        detail: `missingInAmbient=[${missingInAmbient.join(", ")}], briefLen=${ambient.length}`,
      });

      const minTotal = expected.minReachableCount ?? inp.expectedMinTotal ?? 45;
      checks.push({
        id: "reachability_min_total",
        category: "reachability",
        label: `Reachable appliance count >= ${minTotal}`,
        weight: 2,
        passed: allReachable.length >= minTotal,
        score: allReachable.length >= minTotal ? 1 : 0,
        critical: true,
        detail: `actual=${allReachable.length}`,
      });

      return {
        checks,
        output: {
          reachableCount: allReachable.length,
          ambientLength: ambient.length,
          missingInList,
          missingInAmbient,
        },
      };
    } finally {
      runtime.close();
    }
  },
};
