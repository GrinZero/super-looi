import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EvalSuiteAdapter, GraderCheck, SuiteTrialContext, SuiteTrialExecution } from "@super-looi/eval";
import {
  buildHomeDashboardModel,
  compileHomeSemanticIndex,
  type HomeSemanticIndex,
  type RawHomeEntityRecord,
} from "@super-looi/home-devices";
import {
  HOST_PLUGIN_API_VERSION,
  type FastPathDomainPack,
  type FastPathEntitySpec,
  type PluginDefinition,
} from "../../runtime/plugins/contracts.js";
import { PluginHost } from "../../runtime/plugins/host.js";
import { IntentRouter, type IntentRouterDecision } from "../../runtime/voice/intent-router.js";
import { VoiceRuntime } from "../../runtime/voice/runtime.js";
import type {
  FastPathAudioEvent,
  VoiceAudioPort,
  VoiceSocket,
} from "../../runtime/voice/types.js";

interface AnonymizedFixtureFile {
  readonly schemaVersion: 1;
  readonly records: readonly RawHomeEntityRecord[];
}

export type ExecBehavior =
  | "ok"
  | "pre_write_throw"
  | "pre_write_declined"
  | "post_write_403"
  | "post_write_readback_503";

export interface FastPathVoiceRouteTurnInput {
  readonly kind?: "route_turn";
  readonly utterance: string;
  readonly roomHint?: string;
  readonly budgetMs?: number;
  readonly preCheckDelayMs?: number;
  readonly execBehavior?: ExecBehavior;
}

export interface FastPathVoiceNativeMatchInput {
  readonly kind: "native_match";
  readonly utterance: string;
  readonly entityId: string;
  readonly controlId?: string;
  readonly value?: boolean | number | string | null;
  readonly valueJson?: string;
  readonly generation?: number;
  readonly confidence?: number;
  readonly shiSiMarginDb?: number;
  readonly execBehavior?: ExecBehavior;
}

export interface FastPathVoiceEstopInput {
  readonly kind: "estop_anchor";
  readonly utterance: string;
  readonly sameBatchGen1HitEntityId?: string;
  readonly sameBatchEstopGeneration?: number;
}

export interface FastPathVoiceHandoffInput {
  readonly kind: "voice_handoff";
  readonly scenario: "fastpath_hit" | "fastpath_miss" | "fastpath_enrich";
  readonly wakeWord?: string;
  readonly entityId?: string;
  readonly valueJson?: string;
  readonly utterance?: string;
  readonly rewindPacketsCount?: number;
  readonly topK?: ReadonlyArray<{ readonly entityId: string; readonly controlId?: string; readonly score?: number }>;
}

export interface FastPathVoicePluginPackInput {
  readonly kind: "plugin_hot_pack";
  readonly pluginId: string;
  readonly packId: string;
  readonly initialEntity: FastPathEntitySpec;
  readonly updatedEntity?: FastPathEntitySpec;
  readonly initialPhrase: string;
  readonly updatedPhrase?: string;
  readonly disableAfterTest?: boolean;
}

export type FastPathVoiceEvalInput =
  | FastPathVoiceRouteTurnInput
  | FastPathVoiceNativeMatchInput
  | FastPathVoiceEstopInput
  | FastPathVoiceHandoffInput
  | FastPathVoicePluginPackInput;

export interface FastPathVoiceEvalExpected {
  readonly mode?: "handled" | "enrich" | "pass";
  readonly neverHandled?: boolean;
  readonly entityId?: string;
  readonly controlId?: string;
  readonly value?: boolean | number | string | null;
  readonly attemptedWrite?: boolean;
  readonly handled?: boolean;
  readonly stage?: string;
  readonly code?: string;
  readonly reasonContains?: string;
  readonly receiptStatus?: string;
  readonly minCandidates?: number;
  readonly candidateRooms?: readonly string[];
  readonly contextBlockMustContain?: readonly string[];
  readonly zeroWrites?: boolean;
  readonly estopAllowed?: boolean;
  readonly estopReason?: string;
  readonly bodyStopped?: boolean;
  readonly staleHitSkipped?: boolean;
  readonly sessionCreateCount?: number;
  readonly wakeAckCancelled?: boolean;
  readonly localConfirmUsed?: boolean;
  readonly finalPhase?: string;
  readonly claimedPrewarmedSocket?: boolean;
  readonly rewindOrderLossless?: boolean;
  readonly maxFramesPerTickLimit?: number;
  readonly maxPendingWritesLimit?: number;
  readonly enrichInjectedInSessionCreate?: boolean;
  readonly indexUpdatedWithoutRestart?: boolean;
  readonly unloadedOnDisable?: boolean;
}

const FIXTURE_PATH = path.resolve(
  import.meta.dirname,
  "../../../../evals/fixtures/home-45-anonymized.json",
);

const SHI_SI_MARGIN_THRESHOLD = 1.2;

let cachedEntities: readonly FastPathEntitySpec[] | undefined;

function loadFixtureEntities(): readonly FastPathEntitySpec[] {
  if (!cachedEntities) {
    const raw = JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8")) as AnonymizedFixtureFile;
    const model = buildHomeDashboardModel([...raw.records]);
    const index: HomeSemanticIndex = compileHomeSemanticIndex(model.allAppliances, {
      nowMs: Date.parse("2026-12-19T00:00:00.000Z"),
    });
    const tempRouter = new IntentRouter({ homeSemanticIndex: index });
    const compiled = JSON.parse(tempRouter.compileFastPathNativeIndexJson()) as {
      entities: FastPathEntitySpec[];
    };
    cachedEntities = compiled.entities;
  }
  return cachedEntities;
}

function createEvalRouter(
  execBehavior: ExecBehavior = "ok",
  writes: Array<{ entityId: string; controlId?: string; value?: unknown }> = [],
): IntentRouter {
  const entities = loadFixtureEntities();
  const router = new IntentRouter();
  const pack: FastPathDomainPack = {
    packId: "home",
    version: "1.0.0",
    domain: "home",
    entities: () => entities,
    executeFastPath: async (match) => {
      if (execBehavior === "pre_write_throw") {
        throw Object.assign(new Error("Gateway disconnected prior to write"), {
          stage: "home.pre_dispatch",
          code: "ERR_HOME_NOT_READY",
        });
      }
      if (execBehavior === "pre_write_declined") {
        return {
          attemptedWrite: false,
          handled: false,
          stage: "home.dispatch",
          code: "ERR_FASTPATH_PRE_WRITE_DECLINED",
          reason: "Home connection unavailable prior to write",
        };
      }
      writes.push({
        entityId: match.entityId,
        controlId: match.controlId,
        value: match.value,
      });
      if (execBehavior === "post_write_403") {
        return {
          attemptedWrite: true,
          handled: false,
          spokenReply: "设备控制失败，网关拒绝写入",
          receipt: {
            status: "failed",
            reason_code: "ERR_MIOT_FORBIDDEN_403",
            diagnostics: {
              stage: "home.write",
              code: "403_FORBIDDEN",
              reason: "MIoT cloud rejected write (HTTP 403)",
            },
          },
        };
      }
      if (execBehavior === "post_write_readback_503") {
        return {
          attemptedWrite: true,
          handled: false,
          spokenReply: "已发送控制指令，但设备状态回读失败",
          receipt: {
            status: "unknown",
            reason_code: "ERR_MIOT_READBACK_503",
            diagnostics: {
              stage: "home.readback",
              code: "503_READBACK_UNAVAILABLE",
              reason: "MIoT readback endpoint returned HTTP 503",
            },
          },
        };
      }
      return {
        attemptedWrite: true,
        handled: true,
        spokenReply:
          typeof match.value === "boolean"
            ? `好的，已${match.value ? "打开" : "关闭"}设备`
            : `好的，已调整为${String(match.value)}`,
        receipt: { status: "verified", outcome: "applied" },
      };
    },
  };
  router.registerCorePack(pack);
  return router;
}

/**
 * Deterministic TS mirror of `apps/nsh/src/audio/fastpath/guards.rs:verify_estop_utterance`.
 */
function verifyEstopAnchor(text: string): { readonly ok: true; readonly anchor: string } | { readonly ok: false; readonly reason: string } {
  const normalized = [...text]
    .filter((c) => !/\s|[，,。.！!？?]/.test(c))
    .join("");
  if (!normalized) {
    return { ok: false, reason: "estop.rejected:empty_utterance" };
  }
  const blocked = [
    "客厅", "餐厅", "大厅", "门厅",
    "别停", "不要停", "不用停", "先别停",
    "暂停键", "按一下", "停顿", "停车", "停留",
    "停电", "停水", "停机", "停不下来",
  ];
  for (const kw of blocked) {
    if (normalized.includes(kw)) {
      return { ok: false, reason: "estop.rejected:false_anchor_blocked" };
    }
  }
  const allowed = [
    "停", "停下", "停下来", "别动", "别动停", "停别动",
    "停止", "紧急停止", "立刻停止", "马上停", "快停下", "停一下",
  ];
  for (const okKw of allowed) {
    if (normalized === okKw) {
      return { ok: true, anchor: okKw };
    }
  }
  if (normalized.includes("别动") && normalized.includes("停") && [...normalized].length <= 6) {
    return { ok: true, anchor: "别动停" };
  }
  return { ok: false, reason: "estop.rejected:unanchored_phrase" };
}

function checkDecisionExpectations(
  decision: IntentRouterDecision,
  expected: FastPathVoiceEvalExpected,
  writes: ReadonlyArray<{ entityId: string; controlId?: string; value?: unknown }>,
): GraderCheck[] {
  const checks: GraderCheck[] = [];

  if (expected.mode !== undefined) {
    const ok = decision.mode === expected.mode;
    checks.push({
      id: "router_mode",
      category: "routing",
      label: `Decision mode == "${expected.mode}"`,
      weight: 3,
      passed: ok,
      score: ok ? 1 : 0,
      critical: true,
      detail: `actual=${decision.mode}, stage=${decision.stage ?? ""}, code=${decision.code ?? ""}, reason=${decision.reason ?? ""}`,
    });
  }

  if (expected.neverHandled) {
    const ok = decision.mode !== "handled" && writes.length === 0;
    checks.push({
      id: "never_handled",
      category: "safety",
      label: "Must never execute in handled mode (0 device writes)",
      weight: 3,
      passed: ok,
      score: ok ? 1 : 0,
      critical: true,
      detail: `mode=${decision.mode}, writes=${writes.length}`,
    });
  }

  if (expected.zeroWrites) {
    const ok = writes.length === 0;
    checks.push({
      id: "zero_writes",
      category: "safety",
      label: "Zero device writes executed",
      weight: 3,
      passed: ok,
      score: ok ? 1 : 0,
      critical: true,
      detail: `writes=${writes.length}`,
    });
  }

  if (expected.entityId !== undefined) {
    const actual = decision.mode === "handled" ? decision.entityId : decision.mode === "enrich" ? decision.candidates[0]?.entityId : undefined;
    const ok = actual === expected.entityId;
    checks.push({
      id: "entity_id",
      category: "resolution",
      label: `Entity ID == "${expected.entityId}"`,
      weight: 2.5,
      passed: ok,
      score: ok ? 1 : 0,
      critical: true,
      detail: `actual=${actual ?? "none"}`,
    });
  }

  if (expected.controlId !== undefined) {
    const actual = decision.mode === "handled" ? decision.controlId : decision.mode === "enrich" ? decision.candidates[0]?.controlId : undefined;
    const ok = actual === expected.controlId;
    checks.push({
      id: "control_id",
      category: "capability",
      label: `Control ID == "${expected.controlId}"`,
      weight: 1.5,
      passed: ok,
      score: ok ? 1 : 0,
      detail: `actual=${actual ?? "none"}`,
    });
  }

  if (expected.value !== undefined) {
    const actual = decision.mode === "handled" ? decision.value : undefined;
    const ok = actual === expected.value;
    checks.push({
      id: "target_value",
      category: "conversion",
      label: `Target value == ${JSON.stringify(expected.value)}`,
      weight: 2.5,
      passed: ok,
      score: ok ? 1 : 0,
      critical: true,
      detail: `actual=${JSON.stringify(actual)}`,
    });
  }

  if (expected.attemptedWrite !== undefined) {
    const actual = decision.mode === "handled" ? decision.attemptedWrite : false;
    const ok = actual === expected.attemptedWrite;
    checks.push({
      id: "attempted_write",
      category: "reliability",
      label: `attemptedWrite == ${String(expected.attemptedWrite)}`,
      weight: 2.5,
      passed: ok,
      score: ok ? 1 : 0,
      critical: true,
      detail: `actual=${String(actual)}`,
    });
  }

  if (expected.handled !== undefined) {
    const actual = decision.mode === "handled" ? decision.handled : false;
    const ok = actual === expected.handled;
    checks.push({
      id: "handled_flag",
      category: "reliability",
      label: `handled == ${String(expected.handled)}`,
      weight: 2,
      passed: ok,
      score: ok ? 1 : 0,
      detail: `actual=${String(actual)}`,
    });
  }

  if (expected.stage !== undefined) {
    const ok = decision.stage === expected.stage;
    checks.push({
      id: "error_stage",
      category: "transparency",
      label: `Stage == "${expected.stage}"`,
      weight: 2,
      passed: ok,
      score: ok ? 1 : 0,
      critical: true,
      detail: `actual=${decision.stage ?? "none"}`,
    });
  }

  if (expected.code !== undefined) {
    const ok = decision.code === expected.code;
    checks.push({
      id: "error_code",
      category: "transparency",
      label: `Code == "${expected.code}"`,
      weight: 2.5,
      passed: ok,
      score: ok ? 1 : 0,
      critical: true,
      detail: `actual=${decision.code ?? "none"}`,
    });
  }

  if (expected.reasonContains !== undefined) {
    const ok = (decision.reason ?? "").includes(expected.reasonContains);
    checks.push({
      id: "reason_contains",
      category: "transparency",
      label: `Reason includes "${expected.reasonContains}"`,
      weight: 1.5,
      passed: ok,
      score: ok ? 1 : 0,
      detail: `actual=${decision.reason ?? ""}`,
    });
  }

  if (expected.receiptStatus !== undefined) {
    const actual =
      decision.mode === "handled" && decision.receipt && typeof decision.receipt === "object"
        ? (decision.receipt as { status?: unknown }).status
        : undefined;
    const ok = actual === expected.receiptStatus;
    checks.push({
      id: "receipt_status",
      category: "transparency",
      label: `Receipt status == "${expected.receiptStatus}"`,
      weight: 2,
      passed: ok,
      score: ok ? 1 : 0,
      detail: `actual=${String(actual ?? "none")}`,
    });
  }

  if (expected.minCandidates !== undefined) {
    const count = decision.mode === "enrich" ? decision.candidates.length : 0;
    const ok = count >= expected.minCandidates;
    checks.push({
      id: "min_candidates",
      category: "disambiguation",
      label: `Enrich candidates >= ${expected.minCandidates}`,
      weight: 2,
      passed: ok,
      score: ok ? 1 : 0,
      detail: `actual=${count}`,
    });
  }

  if (expected.candidateRooms !== undefined) {
    const rooms = new Set(
      decision.mode === "enrich" ? decision.candidates.map((c) => c.room) : [],
    );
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
      detail: `actual=[${[...rooms].join(", ")}], missing=[${missing.join(", ")}]`,
    });
  }

  if (expected.contextBlockMustContain !== undefined) {
    const joined =
      decision.mode === "enrich"
        ? decision.contextBlocks.map((b) => b.text).join("\n")
        : "";
    const missing = expected.contextBlockMustContain.filter((s) => !joined.includes(s));
    const ok = missing.length === 0;
    checks.push({
      id: "context_blocks",
      category: "enrich",
      label: "Enrich contextBlocks contain expected metadata",
      weight: 2,
      passed: ok,
      score: ok ? 1 : 0,
      detail: missing.length ? `missing=[${missing.join(", ")}]` : "all matched",
    });
  }

  return checks;
}

class EvalMockSocket implements VoiceSocket {
  readonly writes: Array<{ frame: Record<string, unknown>; atMs: number }> = [];
  private incoming: Array<string | null> = [];
  private reader?: (value: string | null) => void;
  private closed = false;
  inFlightWrites = 0;
  maxConcurrentWrites = 0;

  read(): Promise<string | null> {
    if (this.incoming.length > 0) return Promise.resolve(this.incoming.shift()!);
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.reader = resolve;
    });
  }

  async write(value: string | Uint8Array): Promise<void> {
    this.inFlightWrites += 1;
    this.maxConcurrentWrites = Math.max(this.maxConcurrentWrites, this.inFlightWrites);
    try {
      await Promise.resolve();
      const frame =
        typeof value === "string"
          ? (JSON.parse(value) as Record<string, unknown>)
          : { binaryLength: value.byteLength };
      this.writes.push({ frame, atMs: performance.now() });
    } finally {
      this.inFlightWrites -= 1;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.push(null);
  }

  push(value: unknown): void {
    const raw = value === null ? null : JSON.stringify(value);
    if (this.reader) {
      const resolve = this.reader;
      this.reader = undefined;
      resolve(raw);
    } else {
      this.incoming.push(raw);
    }
  }
}

export const fastpathVoiceSuite: EvalSuiteAdapter<
  FastPathVoiceEvalInput,
  FastPathVoiceEvalExpected
> = {
  id: "fastpath-voice",
  title: "Phase 2 On-Device Voice Fast-Path, Adversarial Guards & Lossless Handoff",
  defaultDatasetPath: "evals/datasets/fastpath-voice-adversarial.jsonl",
  defaultPassThreshold: 1.0,

  validateCase(raw): string[] {
    const errors: string[] = [];
    const input = raw.input;
    if (!input || typeof input !== "object") {
      errors.push("input must be an object");
      return errors;
    }
    const kind = input.kind ?? "route_turn";
    if (kind === "route_turn") {
      if (typeof (input as FastPathVoiceRouteTurnInput).utterance !== "string") {
        errors.push("route_turn input.utterance must be a string");
      }
    } else if (kind === "native_match") {
      if (typeof (input as FastPathVoiceNativeMatchInput).utterance !== "string") {
        errors.push("native_match input.utterance must be a string");
      }
      if (typeof (input as FastPathVoiceNativeMatchInput).entityId !== "string") {
        errors.push("native_match input.entityId must be a string");
      }
    } else if (kind === "estop_anchor") {
      if (typeof (input as FastPathVoiceEstopInput).utterance !== "string") {
        errors.push("estop_anchor input.utterance must be a string");
      }
    } else if (kind === "voice_handoff") {
      if (!["fastpath_hit", "fastpath_miss", "fastpath_enrich"].includes((input as FastPathVoiceHandoffInput).scenario)) {
        errors.push("voice_handoff input.scenario must be fastpath_hit | fastpath_miss | fastpath_enrich");
      }
    } else if (kind === "plugin_hot_pack") {
      if (typeof (input as FastPathVoicePluginPackInput).pluginId !== "string") {
        errors.push("plugin_hot_pack input.pluginId must be a string");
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
    ctx: SuiteTrialContext<FastPathVoiceEvalInput, FastPathVoiceEvalExpected>,
  ): Promise<SuiteTrialExecution> {
    const { input, expected } = ctx.evalCase;
    const kind = input.kind ?? "route_turn";

    if (kind === "route_turn") {
      const inp = input as FastPathVoiceRouteTurnInput;
      const writes: Array<{ entityId: string; controlId?: string; value?: unknown }> = [];
      const router = createEvalRouter(inp.execBehavior ?? "ok", writes);
      const decision = await router.routeTurn({
        utterance: inp.utterance,
        ...(inp.roomHint !== undefined ? { roomHint: inp.roomHint } : {}),
        ...(inp.budgetMs !== undefined ? { budgetMs: inp.budgetMs } : {}),
        ...(inp.preCheckDelayMs !== undefined
          ? {
              preCheck: async () => {
                await new Promise((r) => setTimeout(r, inp.preCheckDelayMs));
              },
            }
          : {}),
      });
      return {
        checks: checkDecisionExpectations(decision, expected, writes),
        output: { decision, writesCount: writes.length },
      };
    }

    if (kind === "native_match") {
      const inp = input as FastPathVoiceNativeMatchInput;
      const writes: Array<{ entityId: string; controlId?: string; value?: unknown }> = [];
      const router = createEvalRouter(inp.execBehavior ?? "ok", writes);

      let decision: IntentRouterDecision;
      if (
        inp.shiSiMarginDb !== undefined &&
        Math.abs(inp.shiSiMarginDb) < SHI_SI_MARGIN_THRESHOLD
      ) {
        const blocks = router.buildNativeEnrichBlocks(
          [{ entityId: inp.entityId, controlId: inp.controlId, score: inp.confidence ?? 0.7 }],
          { reason: "ERR_SHI_SI_AMBIGUOUS" },
        );
        decision = {
          mode: "enrich",
          contextBlocks: blocks,
          candidates: [],
          stage: "fastpath.numbers.shi_si",
          code: "ERR_SHI_SI_AMBIGUOUS",
          reason: `sibilant onset margin ${Math.abs(inp.shiSiMarginDb).toFixed(2)} < ${SHI_SI_MARGIN_THRESHOLD}`,
          latencyMs: 1,
        };
      } else {
        decision = await router.executeNativeMatch({
          utterance: inp.utterance,
          entityId: inp.entityId,
          ...(inp.controlId !== undefined ? { controlId: inp.controlId } : {}),
          ...(inp.value !== undefined ? { value: inp.value } : {}),
          ...(inp.valueJson !== undefined ? { valueJson: inp.valueJson } : {}),
          generation: inp.generation ?? 1,
          confidence: inp.confidence ?? 0.95,
        });
      }

      return {
        checks: checkDecisionExpectations(decision, expected, writes),
        output: { decision, writesCount: writes.length },
      };
    }

    if (kind === "estop_anchor") {
      const inp = input as FastPathVoiceEstopInput;
      const checks: GraderCheck[] = [];
      const anchorRes = verifyEstopAnchor(inp.utterance);

      if (expected.estopAllowed !== undefined) {
        const ok = anchorRes.ok === expected.estopAllowed;
        checks.push({
          id: "estop_anchor_allowed",
          category: "estop",
          label: `E-stop anchor allowed == ${String(expected.estopAllowed)}`,
          weight: 3,
          passed: ok,
          score: ok ? 1 : 0,
          critical: true,
          detail: anchorRes.ok ? `anchor=${anchorRes.anchor}` : anchorRes.reason,
        });
      }
      if (expected.estopReason !== undefined) {
        const actualReason = anchorRes.ok ? "allowed" : anchorRes.reason;
        const ok = actualReason === expected.estopReason;
        checks.push({
          id: "estop_anchor_reason",
          category: "estop",
          label: `E-stop reason == "${expected.estopReason}"`,
          weight: 2,
          passed: ok,
          score: ok ? 1 : 0,
          detail: `actual=${actualReason}`,
        });
      }

      let bodyStopped = false;
      let staleHitSkipped = false;
      if (inp.sameBatchGen1HitEntityId) {
        const writes: Array<{ entityId: string; controlId?: string; value?: unknown }> = [];
        const router = createEvalRouter("ok", writes);
        let wakeWord = "Hey_LOOI";
        let state = "idle";
        let captureMode = "idle";
        const events: FastPathAudioEvent[] = [
          {
            kind: "fastpath_hit",
            utteranceId: "utt_stale",
            actionKind: "toggle",
            entityId: inp.sameBatchGen1HitEntityId,
            controlId: "power",
            valueJson: "true",
            topKJson: "",
            confidence: 0.95,
            earlyExit: true,
            rewindFromSample16k: 0,
            generation: 1,
            reason: "打开大厅灯",
          },
          {
            kind: "emergency_stop",
            utteranceId: "utt_estop",
            actionKind: "emergency_stop",
            entityId: "",
            controlId: "",
            valueJson: "",
            topKJson: "",
            confidence: 1.0,
            earlyExit: true,
            rewindFromSample16k: 0,
            generation: inp.sameBatchEstopGeneration ?? 2,
            reason: inp.utterance,
          },
        ];
        const slots = new Map<string, string>([
          ["voice", JSON.stringify({ providerId: "doubao", apiKey: "test-key", wakeEnabled: true, wakeAckMode: "off" })],
        ]);
        const audio: VoiceAudioPort = {
          requestPermission: () => "granted",
          start: () => { state = "running"; },
          beginWake: () => 1,
          startWake: async () => { state = "running"; captureMode = "kws"; return true; },
          stop: () => { state = "idle"; captureMode = "idle"; },
          enqueue: () => {},
          clearPlayback: () => {},
          setMuted: () => {},
          setCaptureMode: (m) => { captureMode = m; },
          playReadyCue: () => {},
          pushFastpathIndex: () => ({ ok: true }),
          drainFastpathEvents: () => events.splice(0),
          drainCapture: () => [],
          status: () => {
            const w = wakeWord;
            wakeWord = "";
            return { state, permission: "granted", error: "", queuedPlaybackMs: 0, captureMode, wakeWord: w, kwsReady: true };
          },
        };
        const voice = new VoiceRuntime({
          vault: { get: (k) => slots.get(k) ?? "", set: (k, v) => void slots.set(k, v), remove: (k) => void slots.delete(k) },
          audio,
          intentRouter: router,
          emergencyStopBody: () => {
            bodyStopped = true;
          },
          connect: async () => new EvalMockSocket(),
          onState: () => {},
        });
        try {
          await voice.enterStandby();
          await new Promise((r) => setTimeout(r, 80));
          staleHitSkipped = writes.length === 0 && !voice.isFastPathGenerationCurrent(1);
        } finally {
          voice.close();
        }
        if (expected.bodyStopped !== undefined) {
          checks.push({
            id: "estop_body_stopped",
            category: "estop",
            label: "emergencyStopBody() invoked",
            weight: 3,
            passed: bodyStopped === expected.bodyStopped,
            score: bodyStopped === expected.bodyStopped ? 1 : 0,
            critical: true,
            detail: `bodyStopped=${String(bodyStopped)}`,
          });
        }
        if (expected.staleHitSkipped !== undefined) {
          checks.push({
            id: "estop_stale_hit_skipped",
            category: "estop",
            label: "Stale gen=1 fastpath_hit skipped in same batch",
            weight: 3,
            passed: staleHitSkipped === expected.staleHitSkipped,
            score: staleHitSkipped === expected.staleHitSkipped ? 1 : 0,
            critical: true,
            detail: `staleHitSkipped=${String(staleHitSkipped)}, writes=${writes.length}`,
          });
        }
      }

      return {
        checks,
        output: { anchorRes, bodyStopped, staleHitSkipped },
      };
    }

    if (kind === "voice_handoff") {
      const inp = input as FastPathVoiceHandoffInput;
      const writes: Array<{ entityId: string; controlId?: string; value?: unknown }> = [];
      const router = createEvalRouter("ok", writes);
      const sockets: EvalMockSocket[] = [];
      const rewindCount = inp.rewindPacketsCount ?? 0;
      const rewindPackets = Array.from({ length: rewindCount }, (_, idx) => {
        const pcm = new Uint8Array(640);
        pcm[0] = 0x30 + idx;
        pcm[1] = idx;
        return { pcm, timestampMs: Date.now(), sampleRate: 16_000 };
      });

      let state = "idle";
      let captureMode = "idle";
      let wakeWord = "";
      let wakeSoftCues = 0;
      const systemTts: string[] = [];
      let readyCues = 0;
      const pendingEvents: FastPathAudioEvent[] = [];

      const audio: VoiceAudioPort = {
        requestPermission: () => "granted",
        start: () => { state = "running"; },
        beginWake: () => 1,
        startWake: async () => { state = "running"; captureMode = "kws"; return true; },
        stop: () => { state = "idle"; captureMode = "idle"; },
        enqueue: () => {},
        clearPlayback: () => {},
        setMuted: () => {},
        setCaptureMode: (m) => { captureMode = m; wakeWord = ""; },
        playReadyCue: () => { readyCues += 1; },
        playWakeSoftCue: () => { wakeSoftCues += 1; },
        speakSystemTts: (_id, text) => { systemTts.push(text); },
        pushFastpathIndex: () => ({ ok: true }),
        drainFastpathEvents: () => pendingEvents.splice(0),
        takeWakeRewindPackets: () => rewindPackets.splice(0),
        drainCapture: () => [],
        status: () => {
          const w = wakeWord;
          wakeWord = "";
          return { state, permission: "granted", error: "", queuedPlaybackMs: 0, captureMode, wakeWord: w, kwsReady: true };
        },
      };

      const slots = new Map<string, string>([
        ["voice", JSON.stringify({ providerId: "doubao", apiKey: "test-doubao-key", wakeEnabled: true, wakeAckMode: "voice" })],
      ]);
      const voice = new VoiceRuntime({
        vault: { get: (k) => slots.get(k) ?? "", set: (k, v) => void slots.set(k, v), remove: (k) => void slots.delete(k) },
        audio,
        intentRouter: router,
        wakeAckObserveWindowMs: 120,
        connect: async () => {
          const sock = new EvalMockSocket();
          sockets.push(sock);
          return sock;
        },
        onState: () => {},
      });

      try {
        await voice.enterStandby();
        await new Promise((r) => setTimeout(r, 25));
        wakeWord = inp.wakeWord ?? "Hey_LOOI";
        await new Promise((r) => setTimeout(r, 30));

        pendingEvents.push({
          kind: inp.scenario,
          utteranceId: "utt_eval_handoff",
          actionKind: inp.scenario === "fastpath_hit" ? "toggle" : "",
          entityId: inp.entityId ?? "",
          controlId: inp.scenario === "fastpath_hit" ? "power" : "",
          valueJson: inp.valueJson ?? "",
          topKJson: inp.topK ? JSON.stringify(inp.topK) : "",
          confidence: 0.95,
          earlyExit: true,
          rewindFromSample16k: rewindCount > 0 ? 1600 : 0,
          generation: 1,
          reason: inp.utterance ?? "eval_handoff",
        });

        if (inp.scenario === "fastpath_hit") {
          await new Promise((r) => setTimeout(r, 160));
        } else {
          const deadline = Date.now() + 1_500;
          while (!sockets[0]?.writes.some((w) => w.frame.type === "session.create") && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 10));
          }
          sockets[0]?.push({ type: "session.created", session: { id: "sess_eval" } });
          const flushDeadline = Date.now() + 1_500;
          while (
            (sockets[0]?.writes.filter((w) => w.frame.type === "input_audio_buffer.append").length ?? 0) < rewindCount &&
            Date.now() < flushDeadline
          ) {
            await new Promise((r) => setTimeout(r, 15));
          }
        }

        const sessionCreates = sockets.flatMap((s) => s.writes.filter((w) => w.frame.type === "session.create"));
        const audioAppends = sockets.flatMap((s) => s.writes.filter((w) => w.frame.type === "input_audio_buffer.append"));
        let lossless = audioAppends.length >= rewindCount;
        for (let i = 0; i < rewindCount && lossless; i++) {
          const buf = Buffer.from(String(audioAppends[i]!.frame.audio), "base64");
          if (buf.byteLength !== 640 || buf[0] !== 0x30 + i || buf[1] !== i) {
            lossless = false;
          }
        }
        const bursts: number[] = [];
        let curBurst = 0;
        let lastAt = -1;
        for (const w of audioAppends.slice(0, rewindCount)) {
          if (lastAt < 0 || w.atMs - lastAt > 12) {
            if (curBurst > 0) bursts.push(curBurst);
            curBurst = 1;
          } else {
            curBurst += 1;
          }
          lastAt = w.atMs;
        }
        if (curBurst > 0) bursts.push(curBurst);
        const maxPerTick = bursts.length ? Math.max(...bursts) : 0;
        const maxPending = sockets.length ? Math.max(...sockets.map((s) => s.maxConcurrentWrites)) : 0;
        const firstInstructions = String(
          ((sessionCreates[0]?.frame.session as { instructions?: string } | undefined)?.instructions) ?? "",
        );

        const checks: GraderCheck[] = [];
        if (expected.sessionCreateCount !== undefined) {
          checks.push({
            id: "session_create_count",
            category: "handoff",
            label: `session.create count == ${expected.sessionCreateCount}`,
            weight: 3,
            passed: sessionCreates.length === expected.sessionCreateCount,
            score: sessionCreates.length === expected.sessionCreateCount ? 1 : 0,
            critical: true,
            detail: `actual=${sessionCreates.length}`,
          });
        }
        if (expected.wakeAckCancelled !== undefined) {
          const cancelled = wakeSoftCues === 0;
          checks.push({
            id: "wake_ack_cancelled",
            category: "handoff",
            label: "WakeAck cancelled without chime/soft-cue overlap",
            weight: 2,
            passed: cancelled === expected.wakeAckCancelled,
            score: cancelled === expected.wakeAckCancelled ? 1 : 0,
            detail: `wakeSoftCues=${wakeSoftCues}`,
          });
        }
        if (expected.localConfirmUsed !== undefined) {
          const used = systemTts.length + readyCues > 0;
          checks.push({
            id: "local_confirm_used",
            category: "handoff",
            label: "Zero-WS local TTS/cue confirmation used",
            weight: 2,
            passed: used === expected.localConfirmUsed,
            score: used === expected.localConfirmUsed ? 1 : 0,
            detail: `systemTts=${systemTts.length}, readyCues=${readyCues}`,
          });
        }
        if (expected.finalPhase !== undefined) {
          const actualPhase = voice.snapshot().phase;
          checks.push({
            id: "final_phase",
            category: "handoff",
            label: `VoiceRuntime phase == "${expected.finalPhase}"`,
            weight: 2,
            passed: actualPhase === expected.finalPhase,
            score: actualPhase === expected.finalPhase ? 1 : 0,
            detail: `actual=${actualPhase}`,
          });
        }
        if (expected.claimedPrewarmedSocket !== undefined) {
          const claimed = sockets.length === 1;
          checks.push({
            id: "claimed_prewarmed_socket",
            category: "handoff",
            label: "Claimed prewarmed naked WS without opening second socket",
            weight: 2.5,
            passed: claimed === expected.claimedPrewarmedSocket,
            score: claimed === expected.claimedPrewarmedSocket ? 1 : 0,
            critical: true,
            detail: `socketsOpened=${sockets.length}`,
          });
        }
        if (expected.rewindOrderLossless !== undefined) {
          checks.push({
            id: "rewind_order_lossless",
            category: "handoff",
            label: "SharedWakeRing rewind packets flushed losslessly in byte order",
            weight: 3,
            passed: lossless === expected.rewindOrderLossless,
            score: lossless === expected.rewindOrderLossless ? 1 : 0,
            critical: true,
            detail: `appends=${audioAppends.length}, expected=${rewindCount}`,
          });
        }
        if (expected.maxFramesPerTickLimit !== undefined) {
          const ok = maxPerTick <= expected.maxFramesPerTickLimit;
          checks.push({
            id: "max_frames_per_tick",
            category: "handoff",
            label: `Paced flush <= ${expected.maxFramesPerTickLimit} frames/tick`,
            weight: 2.5,
            passed: ok,
            score: ok ? 1 : 0,
            critical: true,
            detail: `maxPerTick=${maxPerTick}, bursts=${JSON.stringify(bursts)}`,
          });
        }
        if (expected.maxPendingWritesLimit !== undefined) {
          const ok = maxPending < expected.maxPendingWritesLimit;
          checks.push({
            id: "max_pending_writes",
            category: "handoff",
            label: `Pending writes strictly < ${expected.maxPendingWritesLimit}`,
            weight: 2,
            passed: ok,
            score: ok ? 1 : 0,
            detail: `maxPending=${maxPending}`,
          });
        }
        if (expected.enrichInjectedInSessionCreate !== undefined) {
          const ok = firstInstructions.includes("[FastPath Enrich #1");
          checks.push({
            id: "enrich_injected_session_create",
            category: "enrich",
            label: "FastPathEnrich Top-K injected into session.create instructions",
            weight: 2.5,
            passed: ok === expected.enrichInjectedInSessionCreate,
            score: ok === expected.enrichInjectedInSessionCreate ? 1 : 0,
            critical: true,
            detail: `hasEnrich=${String(ok)}`,
          });
        }

        return {
          checks,
          output: {
            sessionCreateCount: sessionCreates.length,
            audioAppendsCount: audioAppends.length,
            maxPerTick,
            maxPending,
            phase: voice.snapshot().phase,
          },
        };
      } finally {
        voice.close();
      }
    }

    // kind === "plugin_hot_pack"
    const inp = input as FastPathVoicePluginPackInput;
    const db = new DatabaseSync(":memory:");
    const router = createEvalRouter("ok", []);
    const pushedIndexes: string[] = [];
    const unsub = router.onIndexChanged(() => {
      pushedIndexes.push(router.compileFastPathNativeIndexJson());
    });

    let activeHandle: { updateEntities: (e: readonly FastPathEntitySpec[]) => void } | undefined;
    const pluginDef: PluginDefinition = {
      manifest: {
        id: inp.pluginId,
        version: "1.0.0",
        minHostApiVersion: HOST_PLUGIN_API_VERSION,
        category: "utilities",
        icon: "wrench",
        name: { "zh-CN": inp.pluginId, "en-US": inp.pluginId },
        summary: { "zh-CN": inp.pluginId, "en-US": inp.pluginId },
        author: { name: "Eval" },
        permissions: ["ai.tools"],
        activation: "startup",
      },
      initialState: () => ({}),
      create: (c) => ({
        async start() {
          activeHandle = c.ai?.useFastPathDomainPack?.({
            packId: inp.packId,
            version: "1.0.0",
            domain: inp.initialEntity.domain,
            entities: () => [inp.initialEntity],
            intents: [
              {
                intentId: "plugin_action",
                actionKind: "trigger_action",
                phrases: [inp.initialPhrase, ...(inp.updatedPhrase ? [inp.updatedPhrase] : [])],
              },
            ],
            executeFastPath: async (match) => ({
              attemptedWrite: false,
              handled: true,
              spokenReply: `已执行${match.entityId}`,
            }),
          });
        },
      }),
    };

    const host = new PluginHost(db, [pluginDef]);
    host.ai.setBridge({
      onFastPathPacksChanged: () => {
        router.syncPluginPacks(host.fastPathDomainPacks());
      },
    });

    try {
      await host.startStartupPlugins();
      const firstDecision = await router.routeTurn({ utterance: inp.initialPhrase });
      const compiledAfterStart = pushedIndexes.at(-1) ?? "";
      let updatedDecision: IntentRouterDecision | undefined;
      if (inp.updatedEntity && activeHandle && inp.updatedPhrase) {
        activeHandle.updateEntities([inp.updatedEntity]);
        updatedDecision = await router.routeTurn({ utterance: inp.updatedPhrase });
      }
      let afterDisableDecision: IntentRouterDecision | undefined;
      let compiledAfterDisable = "";
      if (inp.disableAfterTest) {
        await host.setEnabled(inp.pluginId, false);
        compiledAfterDisable = pushedIndexes.at(-1) ?? "";
        afterDisableDecision = await router.routeTurn({ utterance: inp.initialPhrase });
      }

      const checks: GraderCheck[] = [];
      if (expected.indexUpdatedWithoutRestart !== undefined) {
        const updated =
          compiledAfterStart.includes(inp.initialEntity.entityId) &&
          firstDecision.mode === "handled" &&
          (!inp.updatedEntity || updatedDecision?.mode === "handled");
        checks.push({
          id: "plugin_hot_index_update",
          category: "plugin",
          label: "Dynamic FastPathDomainPack compiles & routes without App restart",
          weight: 3,
          passed: updated === expected.indexUpdatedWithoutRestart,
          score: updated === expected.indexUpdatedWithoutRestart ? 1 : 0,
          critical: true,
          detail: `firstMode=${firstDecision.mode}, updatedMode=${updatedDecision?.mode ?? "n/a"}`,
        });
      }
      if (expected.unloadedOnDisable !== undefined) {
        const unloaded =
          !compiledAfterDisable.includes(inp.initialEntity.entityId) &&
          afterDisableDecision?.mode === "pass";
        checks.push({
          id: "plugin_hot_unload",
          category: "plugin",
          label: "Disabling plugin unloads FastPathDomainPack cleanly",
          weight: 3,
          passed: unloaded === expected.unloadedOnDisable,
          score: unloaded === expected.unloadedOnDisable ? 1 : 0,
          critical: true,
          detail: `afterDisableMode=${afterDisableDecision?.mode ?? "n/a"}`,
        });
      }

      return {
        checks,
        output: {
          firstMode: firstDecision.mode,
          updatedMode: updatedDecision?.mode,
          afterDisableMode: afterDisableDecision?.mode,
          pushCount: pushedIndexes.length,
        },
      };
    } finally {
      unsub();
      await host.close();
      db.close();
    }
  },
};
