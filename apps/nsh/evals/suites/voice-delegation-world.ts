import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Agent, type AgentTool } from "@earendil-works/pi-agent-core";
import { obj, str, arr, bool, num, opt } from "@earendil-works/pi-schema";
import type { EvalGatewayHandle, RecordedAssistantPayload } from "@super-looi/eval";
import { VOICE_DELEGATED_TASK_EXECUTION_GUIDANCE } from "@super-looi/runtime/agent";
import {
  ProactiveAnnouncer,
  type ProactiveDecisionResult,
} from "@super-looi/runtime/proactive";
import { ScheduleEngine, type NativeSchedulePort } from "@super-looi/runtime/schedule";
import { SqliteRuntimeStore } from "@super-looi/runtime/storage";
import type { LangfuseTracer, TraceContext } from "@super-looi/runtime/telemetry";
import { HomeRuntime } from "../../runtime/home.js";
import type { TtsBackend } from "../../runtime/voice/cascaded/tts.js";
import { deliverStandbyProactiveTts } from "../../runtime/voice/standby-broadcast.js";
import {
  DEFAULT_VOICE_MAX_CONCURRENT_TASKS,
  DEFAULT_VOICE_MAX_QUEUED_TASKS,
  VoiceTaskCoordinator,
  forwardVoiceTaskStep,
} from "../../runtime/voice/task-coordinator.js";
import {
  createVoiceToolDefinitions,
  type VoiceToolDefinition,
} from "../../runtime/voice/tools/definitions.js";
import { VoiceHomeReferences } from "../../runtime/voice/tools/home.js";
import type { VoiceToolHost } from "../../runtime/voice/tools/types.js";
import type { VoiceAudioPort, VoiceProactiveNotice } from "../../runtime/voice/types.js";
import type { DoubaoRealtimeEvalClient } from "./doubao-realtime-driver.js";
import { DEFAULT_DEVICES, type VoiceIntentDeviceSpec } from "./voice-intent-world.js";

export type ForegroundDeliveryMode =
  | "standby_tts_ok"
  | "standby_tts_empty_stream"
  | "quiet_hours"
  | "background_app"
  | "tts_error";

export interface WorldFixtureConfig {
  readonly calendarEvents?: ReadonlyArray<{
    readonly date: string;
    readonly time: string;
    readonly title: string;
    readonly location?: string;
    readonly attendees?: readonly string[];
  }>;
  readonly notes?: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly content: string;
  }>;
  readonly weatherByCity?: Readonly<Record<string, { readonly tempC: number; readonly condition: string; readonly rainChancePct?: number }>>;
  readonly githubPrs?: Readonly<Record<string, { readonly state: string; readonly ci: string; readonly failingCheck?: string }>>;
  readonly toolFailures?: Readonly<Record<string, { readonly code: string; readonly reason: string }>>;
  readonly requireApprovalTools?: readonly string[];
  readonly bgDelayMs?: number;
}

export interface RecordedBgToolCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: { readonly stage: string; readonly code: string; readonly reason: string };
}

export interface VoiceDelegationWorld {
  readonly defs: readonly VoiceToolDefinition[];
  readonly byName: ReadonlyMap<string, VoiceToolDefinition>;
  readonly coordinator: VoiceTaskCoordinator;
  readonly announcer: ProactiveAnnouncer;
  readonly homeStates: Array<{
    entity_id: string;
    state: string;
    attributes: Record<string, unknown>;
  }>;
  readonly waitForAllSettled: (timeoutMs?: number) => Promise<void>;
  readonly getSnapshot: () => {
    readonly delegatedPrompts: readonly string[];
    readonly runtimeTaskIds: readonly string[];
    readonly bgToolCalls: readonly RecordedBgToolCall[];
    readonly bgAnswers: readonly string[];
    readonly bgErrors: readonly string[];
    readonly sentFeishuMessages: ReadonlyArray<{ recipient: string; content: string; urgent: boolean }>;
    readonly createdTodos: ReadonlyArray<{ title: string; due?: string; assignee?: string }>;
    readonly draftedEmails: ReadonlyArray<{ to: string; subject: string; body: string }>;
    readonly notices: readonly VoiceProactiveNotice[];
    readonly proactiveDecisions: readonly ProactiveDecisionResult[];
    readonly progressStepsEmitted: number;
    readonly progressCallbacksDeliveredToCoordinator: number;
    readonly interactionEventsEmitted: number;
    readonly interactionNoticesEmitted: number;
    readonly steerAttempts: ReadonlyArray<{ ok: boolean; error?: string }>;
    readonly bodyActionsCount: number;
    readonly expressionsCount: number;
    readonly scheduleRuleCount: number;
  };
  readonly setToolTraceContext: (callId: string, ctx: TraceContext | undefined) => void;
  readonly cleanup: () => Promise<void>;
}

function buildHomeFixture(devices: readonly VoiceIntentDeviceSpec[]) {
  const now = new Date().toISOString();
  const states = devices.map((d) => ({
    entity_id: d.entityId,
    state: d.state,
    attributes: {
      friendly_name: d.friendlyName,
      ...(d.brightness !== undefined ? { brightness: d.brightness } : {}),
      ...(d.hvacModes
        ? { hvac_modes: d.hvacModes }
        : d.entityId.startsWith("light.")
          ? { supported_color_modes: ["brightness", "color_temp"] }
          : {}),
    } as Record<string, unknown>,
    last_changed: now,
    last_updated: now,
  }));
  const metadata = new Map(
    devices.map((d) => [
      d.entityId,
      {
        device_id: `dev_${d.entityId}`,
        device_name: d.deviceName ?? d.friendlyName,
        ...(d.room ? { room: d.room } : {}),
      },
    ]),
  );
  const slots = new Map<string, string>();
  const runtime = new HomeRuntime({
    vault: {
      get: (k) => slots.get(k) ?? "",
      set: (k, v) => {
        slots.set(k, v);
      },
      remove: (k) => {
        slots.delete(k);
      },
    },
    registry: async () => metadata,
    fetch: async (input, init) => {
      const url = String(input);
      if (url.includes("/services/")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          entity_id: string;
          brightness?: number;
        };
        const service = url.split("/").at(-1) ?? "";
        const item = states.find((s) => s.entity_id === body.entity_id);
        if (item) {
          item.state = service === "turn_off" ? "off" : "on";
          if (typeof body.brightness === "number") item.attributes.brightness = body.brightness;
          item.last_updated = new Date().toISOString();
        }
        return Response.json([]);
      }
      return Response.json(
        url.endsWith("/states") ? states : states.find((s) => url.endsWith(`/${s.entity_id}`)),
      );
    },
  });
  return { runtime, states };
}

function createMemoryAudioPort(): VoiceAudioPort {
  let queuedMs = 0;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  const clearDrain = () => {
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = undefined;
    }
  };
  return {
    start() {},
    stop() {
      clearDrain();
      queuedMs = 0;
    },
    requestPermission() {
      return "granted";
    },
    beginWake() {
      return 0;
    },
    async startWake() {
      return false;
    },
    setMuted() {},
    playReadyCue() {},
    enqueue(pcm: Uint8Array, sampleRate: number) {
      if (pcm.byteLength > 0 && sampleRate > 0) {
        queuedMs += Math.round((pcm.byteLength / 2 / sampleRate) * 1000);
        clearDrain();
        // Drain quickly in eval harness while still exercising the real drain loop.
        drainTimer = setTimeout(() => {
          queuedMs = 0;
          drainTimer = undefined;
        }, 5);
        (drainTimer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
      }
    },
    clearPlayback() {
      clearDrain();
      queuedMs = 0;
    },
    setCaptureMode() {},
    drainCapture() {
      return [];
    },
    status() {
      return {
        state: "running",
        permission: "granted",
        error: "",
        queuedPlaybackMs: queuedMs,
        captureMode: "idle",
        wakeWord: "looi",
        kwsReady: false,
      };
    },
  };
}

function createControlledTtsBackend(mode: ForegroundDeliveryMode): TtsBackend {
  return {
    resolveTarget: () => ({
      channel: "http",
      providerId: "eval-tts",
      url: "https://tts.fixture.invalid/v1/audio/speech",
      voiceId: "looi-eval",
      model: "eval-tts-1",
    }),
    synthesizeChunk: async (
      _text: string,
      _target: unknown,
      opts: { onPcmChunk: (pcm: Uint8Array) => Promise<void> },
    ) => {
      if (mode === "tts_error") {
        throw Object.assign(new Error("Upstream TTS gateway unavailable (503)"), {
          stage: "voice.standby_tts.http",
          code: 503,
        });
      }
      if (mode === "standby_tts_empty_stream") {
        // Reproduces real silent-completion bug: TTS resolves cleanly with 0 PCM bytes.
        return;
      }
      // Emit 100ms of non-zero 24kHz PCM16 audio (4800 bytes) to prove real audio delivery.
      const pcm = new Uint8Array(4800);
      for (let i = 0; i < pcm.length; i += 2) {
        pcm[i] = 0x10;
        pcm[i + 1] = 0x04;
      }
      await opts.onPcmChunk(pcm);
    },
    stopSystemTts() {},
    notifySystemTtsDone() {},
  } as unknown as TtsBackend;
}

export async function createVoiceDelegationWorld(options: {
  readonly caseId: string;
  readonly trialIndex: number;
  readonly language: "zh-CN" | "en-US";
  readonly nowDate: Date;
  readonly gateway: EvalGatewayHandle;
  readonly tracer: LangfuseTracer;
  readonly rootTraceContext?: TraceContext;
  readonly devices?: readonly VoiceIntentDeviceSpec[];
  readonly fixture?: WorldFixtureConfig;
  readonly foregroundDeliveryMode?: ForegroundDeliveryMode;
  readonly doubaoClient?: DoubaoRealtimeEvalClient;
  readonly mockBgRounds?: readonly RecordedAssistantPayload[];
}): Promise<VoiceDelegationWorld> {
  const deliveryMode = options.foregroundDeliveryMode ?? "standby_tts_ok";
  const fixture = options.fixture ?? {};
  const home = buildHomeFixture(options.devices ?? DEFAULT_DEVICES);
  await home.runtime.configure({
    mode: "external_ha",
    haUrl: "https://ha.fixture.invalid",
    haToken: "VOICE_DELEGATION_EVAL_TOKEN",
  });

  const db = new DatabaseSync(":memory:");
  const store = new SqliteRuntimeStore(db, { now: () => options.nowDate });
  const nativePort: NativeSchedulePort = {
    permissionStatus: () => ({ notification: "granted", exactAlarmAllowed: true }),
    requestPermission: async () => ({ notification: "granted", exactAlarmAllowed: true }),
    syncUpcomingAlarms: () => {},
    cancelAlarm: () => {},
    syncQuietHours: () => {},
    postNotification: () => {},
    setAndroidKeepAlive: () => {},
    beginIosBackgroundGrace: () => null,
    endIosBackgroundGrace: () => {},
    drainEvents: () => [],
  };
  const schedEngine = new ScheduleEngine({
    store,
    nativePort,
    now: () => options.nowDate,
    getExecutor: () => undefined,
  });

  const delegatedPrompts: string[] = [];
  const runtimeTaskIds: string[] = [];
  const bgToolCalls: RecordedBgToolCall[] = [];
  const bgAnswers: string[] = [];
  const bgErrors: string[] = [];
  const sentFeishuMessages: Array<{ recipient: string; content: string; urgent: boolean }> = [];
  const createdTodos: Array<{ title: string; due?: string; assignee?: string }> = [];
  const draftedEmails: Array<{ to: string; subject: string; body: string }> = [];
  const notices: VoiceProactiveNotice[] = [];
  const proactiveDecisions: ProactiveDecisionResult[] = [];
  const pendingProactivePromises: Promise<unknown>[] = [];
  const pendingBgPromises: Promise<unknown>[] = [];
  const steerAttempts: Array<{ ok: boolean; error?: string }> = [];
  const bodyActions: unknown[] = [];
  const expressions: unknown[] = [];
  const toolTraceMap = new Map<string, TraceContext | undefined>();
  let progressStepsEmitted = 0;
  let progressCallbacksDeliveredToCoordinator = 0;
  let interactionEventsEmitted = 0;
  let interactionNoticesEmitted = 0;
  let mockBgIdx = 0;

  const audio = createMemoryAudioPort();
  const tts = createControlledTtsBackend(deliveryMode);
  const announcer = new ProactiveAnnouncer({
    tracer: options.tracer,
    coalesceWindowMs: 10,
    getHostState: () => ({
      foregroundActive: deliveryMode !== "background_app",
      isQuietHoursNow: deliveryMode === "quiet_hours",
      exclusiveStagePluginId: null,
      voicePhase: "standby",
      voicePurpose: "conversation",
      language: options.language,
    }),
    delivery: {
      speak: async (req) => {
        if (options.doubaoClient && deliveryMode === "standby_tts_ok") {
          return await options.doubaoClient.speakProactive({
            noticeId: req.id,
            spokenText: req.spokenText,
            traceContext: req.traceContext,
          });
        }
        const abort = new AbortController();
        // Use the exact same shared production standby TTS orchestrator as `VoiceRuntime.announceProactive`:
        // `cascaded` has `protocol: undefined`, so it has no Doubao realtime shortcut and surfaces
        // `ERR_TTS_EMPTY_AUDIO` unless native `speakSystemTts` is available.
        return await deliverStandbyProactiveTts({
          ctx: {
            providerId: "cascaded",
            protocol: undefined,
            credentials: { get: () => "", set: () => {}, remove: () => {} } as any,
            tts,
            audio,
            language: options.language,
          },
          route: {
            kind: "cascaded_tts",
            target: tts.resolveTarget(),
          },
          noticeId: req.id,
          spokenText: req.spokenText,
          signal: req.signal ?? abort.signal,
        });
      },
      recordContext: () => {},
      showVisual: () => {},
      postOsNotification: async () => true,
    },
  });

  function buildBgTools(emitStep: (summary: string, interaction?: { id: string; kind: "approval" | "question"; title: string }) => void): AgentTool<any>[] {
    const checkInjectedFailure = (toolName: string) => {
      const f = fixture.toolFailures?.[toolName];
      if (!f) return null;
      return {
        stage: `tool.${toolName}`,
        code: f.code,
        reason: f.reason,
      };
    };

    const approvalSet = new Set(fixture.requireApprovalTools ?? []);

    const wrap = (
      name: string,
      label: string,
      description: string,
      parameters: any,
      impl: (args: Record<string, unknown>) => Promise<unknown>,
    ): AgentTool<any> => ({
      name,
      label,
      description,
      parameters,
      execute: async (_toolCallId, params) => {
        const args = (params ?? {}) as Record<string, unknown>;
        emitStep(`Calling ${name}`);
        if (approvalSet.has(name)) {
          emitStep(`Waiting user approval for ${name}`, {
            id: `int_${randomUUID().slice(0, 6)}`,
            kind: "approval",
            title: `需要确认后才能执行 ${name}`,
          });
          const err = {
            stage: `tool.${name}.approval`,
            code: "ERR_WAITING_USER_APPROVAL",
            reason: `Action ${name} requires explicit user approval before execution.`,
          };
          bgToolCalls.push({ name, args, ok: false, error: err });
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({ ok: false, status: "waiting_user_approval", error: err }),
              },
            ],
            details: { ok: false, error: err },
          };
        }
        const injected = checkInjectedFailure(name);
        if (injected) {
          bgToolCalls.push({ name, args, ok: false, error: injected });
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({ ok: false, error: injected }),
              },
            ],
            details: { ok: false, error: injected },
          };
        }
        const result = await impl(args);
        bgToolCalls.push({ name, args, ok: true, result });
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ ok: true, result }) }],
          details: { ok: true, result },
        };
      },
    });

    return [
      wrap(
        "calendar_query",
        "Query Calendar",
        "Query calendar events for a date or keyword.",
        obj({ date: str({ description: "Date string e.g. today, tomorrow, or YYYY-MM-DD" }), keyword: opt(str({ description: "Optional filter keyword" })) }, { open: true }),
        async (args) => {
          const events = fixture.calendarEvents ?? [
            { date: "tomorrow", time: "10:00", title: "产品评审会", location: "3楼会议室A", attendees: ["张明", "李华"] },
            { date: "tomorrow", time: "15:30", title: "Q3 预算对齐", location: "线上飞书会议", attendees: ["王总"] },
          ];
          const kw = typeof args.keyword === "string" ? args.keyword.trim() : "";
          const filtered = kw
            ? events.filter((e) => e.title.includes(kw) || (e.location ?? "").includes(kw))
            : events;
          return { date: args.date, events: filtered };
        },
      ),
      wrap(
        "feishu_send_message",
        "Send Feishu Message",
        "Send a Feishu message to a colleague or group.",
        obj({ recipient: str(), content: str(), urgent: opt(bool()) }, { open: true }),
        async (args) => {
          const entry = {
            recipient: String(args.recipient ?? ""),
            content: String(args.content ?? ""),
            urgent: Boolean(args.urgent),
          };
          sentFeishuMessages.push(entry);
          return { messageId: `om_${sentFeishuMessages.length}`, delivered: true, ...entry };
        },
      ),
      wrap(
        "notes_search",
        "Search Notes",
        "Search personal notes and meeting minutes by query.",
        obj({ query: str() }, { open: true }),
        async (args) => {
          const notes = fixture.notes ?? [
            { id: "n1", title: "周会纪要", content: "周五前完成语音评测基准，负责人小王，预算上限5000元。" },
            { id: "n2", title: "出差清单", content: "带护照、MacBook充电器、Type-C转接头、降噪耳机。" },
          ];
          const q = String(args.query ?? "");
          const hits = notes.filter(
            (n) => !q || n.title.includes(q) || n.content.includes(q),
          );
          return { query: q, hits: hits.length > 0 ? hits : notes };
        },
      ),
      wrap(
        "todo_create",
        "Create Todo",
        "Create a todo task with optional due time and assignee.",
        obj({ title: str(), due: opt(str()), assignee: opt(str()) }, { open: true }),
        async (args) => {
          const item = {
            title: String(args.title ?? ""),
            ...(typeof args.due === "string" ? { due: args.due } : {}),
            ...(typeof args.assignee === "string" ? { assignee: args.assignee } : {}),
          };
          createdTodos.push(item);
          return { todoId: `todo_${createdTodos.length}`, ...item };
        },
      ),
      wrap(
        "email_draft",
        "Draft Email",
        "Create an email draft without sending.",
        obj({ to: str(), subject: str(), body: str() }, { open: true }),
        async (args) => {
          const draft = {
            to: String(args.to ?? ""),
            subject: String(args.subject ?? ""),
            body: String(args.body ?? ""),
          };
          draftedEmails.push(draft);
          return { draftId: `draft_${draftedEmails.length}`, ...draft };
        },
      ),
      wrap(
        "github_pr_status",
        "Check GitHub PR Status",
        "Inspect GitHub PR mergeability and CI check results.",
        obj({ repo: str(), prNumber: num() }, { open: true }),
        async (args) => {
          const key = `${String(args.repo)}#${String(args.prNumber)}`;
          const data = fixture.githubPrs?.[key] ?? {
            state: "OPEN",
            ci: "FAILING",
            failingCheck: "unit-tests-ios",
          };
          return { repo: args.repo, prNumber: args.prNumber, ...data };
        },
      ),
      wrap(
        "weather_compare",
        "Compare City Weather",
        "Fetch and compare weather across multiple cities.",
        obj({ cities: arr(str()) }, { open: true }),
        async (args) => {
          const cities = Array.isArray(args.cities) ? args.cities.map(String) : ["北京", "上海"];
          const defaults: Record<string, { tempC: number; condition: string; rainChancePct?: number }> = {
            北京: { tempC: 12, condition: "晴转多云", rainChancePct: 10 },
            上海: { tempC: 18, condition: "小雨", rainChancePct: 75 },
            深圳: { tempC: 26, condition: "多云", rainChancePct: 20 },
            杭州: { tempC: 16, condition: "阴有阵雨", rainChancePct: 60 },
            Tokyo: { tempC: 14, condition: "Sunny", rainChancePct: 5 },
            London: { tempC: 9, condition: "Light rain", rainChancePct: 80 },
          };
          const table = Object.fromEntries(
            cities.map((c) => [c, fixture.weatherByCity?.[c] ?? defaults[c] ?? { tempC: 20, condition: "晴", rainChancePct: 10 }]),
          );
          return { cities, weather: table };
        },
      ),
    ];
  }

  // FAITHFUL PRODUCTION WIRING: mirrors `apps/nsh/runtime/worker/server.ts`:
  // - uses `DEFAULT_VOICE_MAX_CONCURRENT_TASKS` (3) & `DEFAULT_VOICE_MAX_QUEUED_TASKS` (4)
  // - relies directly on `VoiceTaskCoordinator`'s shared startup-window message buffering
  // - binds `hooks` via shared `forwardVoiceTaskStep(...)` only once the real Pi `Agent` starts
  const activeBgRuns = new Map<string, Agent>();
  const coordinator = new VoiceTaskCoordinator({
    defaultLanguage: () => options.language,
    maxConcurrentTasks: DEFAULT_VOICE_MAX_CONCURRENT_TASKS,
    maxQueuedTasks: DEFAULT_VOICE_MAX_QUEUED_TASKS,
    sendRunningTaskMessage: async (taskId, message, behavior) => {
      const agent = activeBgRuns.get(taskId);
      if (!agent) {
        const err = new Error(`Background task ${taskId} has no active Pi session.`);
        steerAttempts.push({ ok: false, error: err.message });
        throw err;
      }
      const msg = { role: "user" as const, content: message, timestamp: Date.now() };
      if (behavior === "steer") agent.steer(msg);
      else agent.followUp(msg);
      steerAttempts.push({ ok: true });
      return "queued";
    },
    runTask: async (prompt, hooks, traceContext) => {
      delegatedPrompts.push(prompt);
      const runtimeTaskId = `rt_${options.caseId}_${runtimeTaskIds.length + 1}`;
      runtimeTaskIds.push(runtimeTaskId);

      const deliverStep = (
        summary: string,
        interaction?: { id: string; kind: "approval" | "question"; title: string },
      ) => {
        progressStepsEmitted += 1;
        if (interaction) {
          interactionEventsEmitted += 1;
        }
        const forwarded = forwardVoiceTaskStep(hooks, {
          taskId: runtimeTaskId,
          phase: interaction ? "waiting_user" : "running",
          summary,
          ...(interaction
            ? {
                interaction: {
                  id: interaction.id,
                  kind: interaction.kind,
                  details: { title: interaction.title },
                },
              }
            : {}),
        });
        if (forwarded) {
          progressCallbacksDeliveredToCoordinator += 1;
        }
      };

      const bgPromise = (async () => {
        const bgSpan = options.tracer.start("agent.voice_delegated_task", "agent", traceContext ?? options.rootTraceContext, {
          "agent.runtime_task_id": runtimeTaskId,
          "langfuse.observation.input": { prompt },
        });
        try {
          if (fixture.bgDelayMs && fixture.bgDelayMs > 0) {
            await new Promise((r) => setTimeout(r, fixture.bgDelayMs));
          }
          const tools = buildBgTools((summary, interaction) => {
            deliverStep(summary, interaction);
          });

          const modelSpec = options.gateway.resolveModelSpec();
          const streamFn = options.gateway.createStreamFn({
            label: "voice_bg_agent",
            tracer: options.tracer,
            getTraceContext: () => bgSpan.context,
            tier: "main",
            mockResponder: (): RecordedAssistantPayload =>
              options.mockBgRounds?.[mockBgIdx++] ?? {
                content: [{ type: "text", text: "后台任务已完成。" }],
                stopReason: "stop",
                usage: { input: 100, output: 30, totalTokens: 130 },
              },
          });

          const agent = new Agent({
            initialState: {
              systemPrompt: [
                "You are Super-LOOI's background execution agent handling a task delegated from voice.",
                "Use the provided tools to inspect real state or execute actions. Never fabricate tool results.",
                VOICE_DELEGATED_TASK_EXECUTION_GUIDANCE,
                `Current time: ${options.nowDate.toISOString()}`,
                options.language === "en-US"
                  ? "Reply concisely in plain spoken English (1-3 sentences)."
                  : "请用简洁自然的中文口语汇总真实结果（1-3句，不要编造，有报错或待确认必须如实说明）。",
              ].join("\n"),
              model: modelSpec,
              tools,
              thinkingLevel: "off",
            },
            streamFn,
          });
          activeBgRuns.set(runtimeTaskId, agent);
          deliverStep("Agent started");

          let bgTimeoutTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              agent.prompt(prompt),
              new Promise<never>((_, reject) => {
                bgTimeoutTimer = setTimeout(() => {
                  try {
                    agent.abort();
                  } catch {
                    // ignore
                  }
                  reject(
                    Object.assign(new Error("Background agent execution timed out after 45000ms"), {
                      stage: "eval.bg_agent.timeout",
                      code: "ETIMEDOUT",
                    }),
                  );
                }, 45_000);
                (bgTimeoutTimer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
              }),
            ]);
          } finally {
            if (bgTimeoutTimer) clearTimeout(bgTimeoutTimer);
            activeBgRuns.delete(runtimeTaskId);
          }
          const lastMsg = [...agent.state.messages]
            .reverse()
            .find((m) => m.role === "assistant");
          const answerText =
            lastMsg && Array.isArray(lastMsg.content)
              ? lastMsg.content
                  .filter((b): b is { type: "text"; text: string } => b.type === "text")
                  .map((b) => b.text)
                  .join("\n")
                  .trim()
              : "";
          const stopErr =
            lastMsg && "errorMessage" in lastMsg && typeof lastMsg.errorMessage === "string"
              ? lastMsg.errorMessage
              : undefined;
          if (stopErr) {
            bgErrors.push(stopErr);
            bgSpan.end({
              "langfuse.observation.level": "ERROR",
              "langfuse.observation.status_message": stopErr,
            });
            throw new Error(stopErr);
          }

          bgAnswers.push(answerText);
          bgSpan.end({
            "langfuse.observation.output": { answer: answerText, taskId: runtimeTaskId },
          });
          return { answer: answerText || "已完成。", taskId: runtimeTaskId };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!bgErrors.includes(msg)) bgErrors.push(msg);
          bgSpan.end({
            "langfuse.observation.level": "ERROR",
            "langfuse.observation.status_message": msg,
          });
          throw err;
        }
      })();
      pendingBgPromises.push(bgPromise);
      return await bgPromise;
    },
    cancelRunningTask: async () => true,
    onNotice: (notice) => {
      notices.push(notice);
      if (notice.id.includes("interaction")) {
        interactionNoticesEmitted += 1;
      }
      const noticeSpan = options.tracer.start("voice.notice", "span", notice.traceContext ?? options.rootTraceContext, {
        "voice.notice_id": notice.id,
        ...(notice.taskId ? { "agent.runtime_task_id": notice.taskId } : {}),
        "langfuse.observation.output": notice,
      });
      const noticeTraceContext = noticeSpan.context.traceId ? noticeSpan.context : notice.traceContext;
      noticeSpan.end();

      const isFailure = notice.id.includes("failed") || notice.id.includes("error");
      const p = announcer
        .submit({
          id: notice.id || `voice_task_${notice.taskId ?? Date.now()}`,
          source: "voice_task",
          category: isFailure ? "alert" : "task_result",
          contract: "user_delegated",
          dedupeKey: `voice_task:${notice.taskId ?? ""}:${notice.id}`,
          title: notice.contextNote ? notice.contextNote.slice(0, 60) : "Voice task",
          rawSummary: notice.contextNote ?? notice.spokenText,
          spokenCandidate: notice.spokenText,
          contextReceipt: notice.contextNote ?? `[VoiceTask ${notice.taskId ?? ""}] ${notice.spokenText}`,
          urgencyHint: isFailure ? "high" : "normal",
          expressionHint: isFailure ? "task_warning" : "task_verified",
          ...(notice.taskId ? { taskId: notice.taskId } : {}),
          ...(notice.verbatim !== undefined ? { verbatim: notice.verbatim } : {}),
          ...(notice.respectQuietHours !== undefined ? { respectQuietHours: notice.respectQuietHours } : {}),
          ...(noticeTraceContext ? { traceContext: noticeTraceContext } : {}),
        })
        .then((decision) => {
          proactiveDecisions.push(decision);
        });
      pendingProactivePromises.push(p);
    },
  });

  // Wrap coordinator.sendMessage to record real `PROGRESS_UNBOUND` errors when steer/follow_up runs mid-flight.
  const origSendMessage = coordinator.sendMessage.bind(coordinator);
  coordinator.sendMessage = async (message, behavior, taskId) => {
    try {
      return await origSendMessage(message, behavior, taskId);
    } catch (error) {
      steerAttempts.push({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  };

  const refs = new VoiceHomeReferences();
  const host: VoiceToolHost = {
    sessionId: `eval_vdel_${options.caseId}_${options.trialIndex}`,
    taskBridge: coordinator,
    home: { runtime: home.runtime, references: refs },
    schedule: schedEngine,
    toolTraceContext: (callId) => toolTraceMap.get(callId) ?? options.rootTraceContext,
    setExpression: (req) => {
      expressions.push(req);
      return { applied: true, ...req };
    },
    expressionResolver: {
      resolveWithDecision: async ({ mood }) =>
        mood.includes("眨眼") || mood.toLowerCase().includes("wink") ? "wink" : undefined,
      resolveWithSmallLlm: async () => "happy_squint",
    },
    controlBody: async (action, _dur, opts) => {
      bodyActions.push({ action, opts });
      if (action === "read_power") {
        return { status: "verified", action, batteryPct: 86, charging: false };
      }
      return { status: "verified", action };
    },
  };

  const defs = createVoiceToolDefinitions(host, "VOICE_DELEGATION_EVAL_TOKEN");
  const byName = new Map(defs.map((d) => [d.schema.name, d]));

  return {
    defs,
    byName,
    coordinator,
    announcer,
    homeStates: home.states,
    setToolTraceContext(callId, ctx) {
      toolTraceMap.set(callId, ctx);
    },
    async waitForAllSettled(timeoutMs = 55_000) {
      const deadline = Date.now() + timeoutMs;
      const raceDeadline = async <T>(p: Promise<T>): Promise<T | undefined> => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            p,
            new Promise<undefined>((resolve) => {
              timer = setTimeout(() => resolve(undefined), remaining);
              (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };

      // Give coordinator's double-queueMicrotask startRecord a tick before polling.
      await new Promise((r) => setTimeout(r, 25));
      while (Date.now() < deadline) {
        if (pendingBgPromises.length > 0) {
          await raceDeadline(Promise.allSettled([...pendingBgPromises]));
        }
        if (Date.now() >= deadline) break;
        await new Promise((r) => setTimeout(r, 30));
        if (pendingProactivePromises.length > 0) {
          await raceDeadline(Promise.allSettled([...pendingProactivePromises]));
        }
        if (Date.now() >= deadline) break;
        await raceDeadline(announcer.flushPendingCoalesced());
        if (!coordinator.hasActiveTask) {
          // One extra micro-settle to capture terminal notice submission.
          await new Promise((r) => setTimeout(r, 30));
          if (pendingProactivePromises.length > 0) {
            await raceDeadline(Promise.allSettled([...pendingProactivePromises]));
          }
          await raceDeadline(announcer.flushPendingCoalesced());
          break;
        }
      }
    },
    getSnapshot() {
      return {
        delegatedPrompts: [...delegatedPrompts],
        runtimeTaskIds: [...runtimeTaskIds],
        bgToolCalls: [...bgToolCalls],
        bgAnswers: [...bgAnswers],
        bgErrors: [...bgErrors],
        sentFeishuMessages: [...sentFeishuMessages],
        createdTodos: [...createdTodos],
        draftedEmails: [...draftedEmails],
        notices: [...notices],
        proactiveDecisions: [...proactiveDecisions],
        progressStepsEmitted,
        progressCallbacksDeliveredToCoordinator,
        interactionEventsEmitted,
        interactionNoticesEmitted,
        steerAttempts: [...steerAttempts],
        bodyActionsCount: bodyActions.length,
        expressionsCount: expressions.length,
        scheduleRuleCount: schedEngine.listRules().length,
      };
    },
    async cleanup() {
      announcer.close();
      home.runtime.close();
      await schedEngine.close();
      store.close();
    },
  };
}
