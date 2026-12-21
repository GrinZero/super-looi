import { signal, type Accessor } from "nsh";
import { IntelligentUiHost } from "super-looi/native";
import { t } from "../../../i18n";
import {
  PROTOCOL_VERSION,
  parseStrictJson,
  type Action,
  type AllowedTool,
  type EventName,
  type Frame,
  type HostResponse,
  type OpenReply,
  type ScalarValue,
  type SegmentsProps,
  type SliderProps,
  type Step,
  type StepBody,
  type SwitchProps,
  type UiFailure,
} from "../../../runtime/intelligent-ui/protocol";
import {
  createTreeProjection,
  makeNativeRenderFailure,
  type SubmitButtonInfo,
  type TreeProjection,
} from "./projection";

export type IntelligentUiPhase =
  | "idle"
  | "preparing"
  | "streaming"
  | "repairing"
  | "ready"
  | "submitting"
  | "failed"
  | "closed";

export interface IntelligentUiHostLike {
  open(requestJson: string): string;
  step(requestJson: string): Promise<string>;
  close(sid: string, epoch: string, reason: string): void;
  dispose?(): void;
}

export interface IntelligentUiPorts {
  read?: (req: {
    sid: string;
    attempt: 0 | 1;
    offset: number;
  }) => Promise<{ offset: number; next: number; chunk: string; eof: boolean }>;
  report?: (evt: {
    sid: string;
    attempt: 0 | 1;
    kind: "attached" | "visible" | "ready" | "error" | "activity";
    rev: number;
    error?: UiFailure;
  }) => Promise<void> | void;
  action?: (req: {
    sid: string;
    actionId: string;
    rev: number;
    action: Action;
  }) => Promise<{ status: "accepted" | "completed"; result?: unknown; error?: UiFailure }>;
  cancel?: (req: { sid: string; reason: string }) => Promise<void> | void;
}

export interface IntelligentUiStagePort {
  readonly visible: Accessor<boolean>;
  readonly phase: Accessor<IntelligentUiPhase>;
  readonly title: Accessor<string>;
  readonly isFinal: Accessor<boolean>;
  readonly submitting: Accessor<boolean>;
  readonly error: Accessor<UiFailure | null>;
  readonly summaryText: Accessor<string>;
  readonly selectionSummary: Accessor<string>;
  readonly submitButton: Accessor<SubmitButtonInfo | null>;
  readonly lastAction: Accessor<Action | null>;
  readonly projection: TreeProjection;
  getSliderValue(id: string, committedValue: number): number;
  getSwitchChecked(id: string, committedValue: boolean): boolean;
  getSegmentValue(id: string, committedValue: string): string;
  isDragging(id: string): boolean;
  onSliderChange(id: string, value: number): void;
  onSliderEnd(id: string, value: number): void;
  onSwitchChange(id: string, checked: boolean): void;
  onSegmentChange(id: string, value: string): void;
  onButtonPress(id: string): void;
  noteActivity(): void;
  close(reason?: string): void;
  reportRenderError(error: unknown): void;
}

export interface IntelligentUiController extends IntelligentUiStagePort {
  openSession(opts?: {
    sid?: string;
    allow?: AllowedTool[];
    summaryText?: string;
  }): { sid: string; epoch: string };
  pushSource(attempt: 0 | 1, offset: number, chunk: string, eof: boolean): Promise<void>;
  notifyWaterline(attempt: 0 | 1, bytes: number, eof: boolean): void;
  setSummaryText(text: string): void;
  setPorts(ports: IntelligentUiPorts): void;
  dispose(): void;
}

interface DraftState {
  readonly id: string;
  value: ScalarValue;
  eventSeq: number | null;
  dragging: boolean;
}

interface QueuedEvent {
  readonly kind: EventName;
  readonly id: string;
  readonly value?: ScalarValue;
}

const IDLE_TIMEOUT_MS = 90_000;
const HARD_TIMEOUT_MS = 5 * 60_000;
const SLIDER_COALESCE_MS = 16;

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function asFailure(stage: string, code: string | number, err: unknown): UiFailure {
  if (
    err &&
    typeof err === "object" &&
    "stage" in err &&
    "code" in err &&
    "reason" in err
  ) {
    return err as UiFailure;
  }
  return {
    stage,
    code,
    reason: err instanceof Error ? err.message : String(err),
  };
}

/**
 * VM1 Stage Controller for Intelligent UI.
 * Owns the single native `IntelligentUiHost` handle, serializes every transaction
 * (`step -> validate -> project -> accept/reject`), batches slider drags at 16ms,
 * freezes structural swaps for the actively dragged node, flushes pending `end`
 * events before submit, and enforces 90s idle / 5min hard timeouts.
 */
export function createIntelligentUiController(options?: {
  host?: IntelligentUiHostLike;
  ports?: IntelligentUiPorts;
  onNotice?: (text: string) => void;
  idleTimeoutMs?: number;
  hardTimeoutMs?: number;
  sliderCoalesceMs?: number;
}): IntelligentUiController {
  const host: IntelligentUiHostLike = options?.host ?? new IntelligentUiHost();
  let ports: IntelligentUiPorts = options?.ports ?? {};
  const idleTimeoutMs = options?.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
  const hardTimeoutMs = options?.hardTimeoutMs ?? HARD_TIMEOUT_MS;
  const sliderCoalesceMs = options?.sliderCoalesceMs ?? SLIDER_COALESCE_MS;

  const projection = createTreeProjection();
  const visibleSig = signal(false);
  const phaseSig = signal<IntelligentUiPhase>("idle");
  const titleSig = signal("");
  const isFinalSig = signal(false);
  const submittingSig = signal(false);
  const errorSig = signal<UiFailure | null>(null);
  const summaryTextSig = signal("");
  const lastActionSig = signal<Action | null>(null);
  const draftVersionSig = signal(0);
  const draggingIdSig = signal<string | null>(null);

  let sid: string | null = null;
  let epoch: string | null = null;
  let currentAttempt: 0 | 1 = 0;
  let sessionGen = 0;
  let nextEventSeq = 1;
  let lastAcceptedRev = 0;
  let lastThroughEvent = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  let failureCloseTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const drafts = new Map<string, DraftState>();
  const sliderTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingSliderValues = new Map<string, number>();
  const eventQueue: QueuedEvent[] = [];
  let pumpChain: Promise<void> = Promise.resolve();
  let pendingWaterline: { attempt: 0 | 1; bytes: number; eof: boolean } | null = null;
  let readOffset = 0;
  let readActive = false;

  const clearTimers = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    if (hardTimer) {
      clearTimeout(hardTimer);
      hardTimer = undefined;
    }
    if (failureCloseTimer) {
      clearTimeout(failureCloseTimer);
      failureCloseTimer = undefined;
    }
    for (const timer of sliderTimers.values()) {
      clearTimeout(timer);
    }
    sliderTimers.clear();
    pendingSliderValues.clear();
  };

  const bumpDrafts = () => draftVersionSig.set(draftVersionSig() + 1);

  const scheduleIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    if (!sid || !visibleSig() || draggingIdSig() !== null) return;
    const gen = sessionGen;
    idleTimer = setTimeout(() => {
      if (gen !== sessionGen || !sid) return;
      if (draggingIdSig() !== null) {
        scheduleIdleTimer();
        return;
      }
      options?.onNotice?.(t("iuiIdleTimeout"));
      close("idle_timeout");
    }, idleTimeoutMs);
  };

  const scheduleHardTimer = () => {
    if (hardTimer) {
      clearTimeout(hardTimer);
      hardTimer = undefined;
    }
    if (!sid) return;
    const gen = sessionGen;
    hardTimer = setTimeout(() => {
      if (gen !== sessionGen || !sid) return;
      options?.onNotice?.(t("iuiHardTimeout"));
      close("hard_timeout");
    }, hardTimeoutMs);
  };

  const close = (reason = "user_close") => {
    const prevSid = sid;
    const prevEpoch = epoch;
    sessionGen += 1;
    sid = null;
    epoch = null;
    currentAttempt = 0;
    nextEventSeq = 1;
    lastAcceptedRev = 0;
    lastThroughEvent = 0;
    pendingWaterline = null;
    readOffset = 0;
    readActive = false;
    eventQueue.length = 0;
    drafts.clear();
    draggingIdSig.set(null);
    clearTimers();
    projection.reset();
    visibleSig.set(false);
    isFinalSig.set(false);
    submittingSig.set(false);
    errorSig.set(null);
    titleSig.set("");
    summaryTextSig.set("");
    phaseSig.set("closed");
    bumpDrafts();

    if (prevSid && prevEpoch) {
      try {
        host.close(prevSid, prevEpoch, reason);
      } catch {}
      try {
        void ports.cancel?.({ sid: prevSid, reason });
      } catch {}
    }
  };

  const sendStep = async (body: StepBody, gen: number): Promise<HostResponse<Record<string, unknown>> | null> => {
    if (gen !== sessionGen || !sid || !epoch) return null;
    const envelope: Step = { v: PROTOCOL_VERSION, sid, epoch, ...body };
    let raw: string;
    try {
      raw = await host.step(JSON.stringify(envelope));
    } catch (err) {
      return { ok: false, error: asFailure("ui.bridge", "E_HOST_STEP", err) };
    }
    if (gen !== sessionGen) return null;
    const parsed = parseStrictJson(raw);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    const val = parsed.value;
    if (!val || typeof val !== "object" || typeof (val as { ok?: unknown }).ok !== "boolean") {
      return {
        ok: false,
        error: { stage: "ui.bridge", code: "E_INVALID_REPLY", reason: "malformed host reply" },
      };
    }
    return val as HostResponse<Record<string, unknown>>;
  };

  const clearConfirmedDrafts = (throughEvent: number) => {
    let changed = false;
    for (const [id, d] of drafts.entries()) {
      if (!d.dragging && d.eventSeq !== null && d.eventSeq <= throughEvent) {
        drafts.delete(id);
        changed = true;
      }
    }
    if (changed) bumpDrafts();
  };

  const applyTitleFromRoot = () => {
    const rootId = projection.rootId();
    if (!rootId) return;
    const rootProps = projection.getNodeProps(rootId) as { title?: string } | null;
    if (rootProps && typeof rootProps.title === "string") {
      titleSig.set(rootProps.title);
    }
  };

  const handleFailure = (err: UiFailure, gen: number) => {
    if (gen !== sessionGen) return;
    errorSig.set(err);
    const activeSid = sid;
    if (activeSid) {
      try {
        void ports.report?.({
          sid: activeSid,
          attempt: currentAttempt,
          kind: "error",
          rev: lastAcceptedRev,
          error: err,
        });
      } catch {}
    }
    if (!visibleSig()) {
      phaseSig.set("failed");
      close("failed_no_lkg");
      return;
    }
    phaseSig.set("failed");
    if (err.stage === "ui.native.render") {
      close("native_render_error");
      return;
    }
    if (failureCloseTimer) clearTimeout(failureCloseTimer);
    failureCloseTimer = setTimeout(() => {
      if (gen === sessionGen) {
        close("failed_timeout");
      }
    }, 2000);
  };

  const handleFrame = async (
    frame: Frame,
    gen: number,
  ): Promise<{ ok: boolean; actions: Action[] }> => {
    if (gen !== sessionGen || !sid || !epoch) return { ok: false, actions: [] };
    if (frame.sid !== sid || frame.epoch !== epoch) return { ok: false, actions: [] };

    let applied: ReturnType<TreeProjection["applyFrame"]>;
    try {
      applied = projection.applyFrame(frame, draggingIdSig());
    } catch (err) {
      errorSig.set(makeNativeRenderFailure(err));
      await sendStep({ kind: "reject", rev: frame.rev }, gen);
      return { ok: false, actions: [] };
    }

    if (!applied.ok) {
      await sendStep({ kind: "reject", rev: frame.rev }, gen);
      errorSig.set(applied.error);
      // Resync snapshot from host LKG.
      const snapRes = await sendStep({ kind: "snapshot" }, gen);
      if (snapRes && snapRes.ok && snapRes.result.frame) {
        const snapFrame = snapRes.result.frame as Frame;
        const retry = projection.applyFrame(snapFrame, null);
        if (!retry.ok) {
          handleFailure(retry.error, gen);
        }
      }
      return { ok: false, actions: [] };
    }

    const acceptRes = await sendStep({ kind: "accept", rev: frame.rev }, gen);
    if (!acceptRes || !acceptRes.ok) {
      if (acceptRes && !acceptRes.ok) handleFailure(acceptRes.error, gen);
      return { ok: false, actions: [] };
    }

    lastAcceptedRev = frame.rev;
    lastThroughEvent = Math.max(lastThroughEvent, frame.throughEvent);
    clearConfirmedDrafts(lastThroughEvent);

    const wasVisible = visibleSig();
    if (!wasVisible && projection.rootId()) {
      visibleSig.set(true);
      scheduleIdleTimer();
      try {
        void ports.report?.({
          sid,
          attempt: currentAttempt,
          kind: "visible",
          rev: lastAcceptedRev,
        });
      } catch {}
    }

    applyTitleFromRoot();
    isFinalSig.set(Boolean(frame.final));
    if (frame.final) {
      phaseSig.set("ready");
      try {
        void ports.report?.({
          sid,
          attempt: currentAttempt,
          kind: "ready",
          rev: lastAcceptedRev,
        });
      } catch {}
    } else if (currentAttempt === 1) {
      phaseSig.set("repairing");
    } else {
      phaseSig.set("streaming");
    }

    const actions = Array.isArray(acceptRes.result.actions)
      ? (acceptRes.result.actions as Action[])
      : [];
    return { ok: true, actions };
  };

  const dispatchAction = async (act: Action, gen: number) => {
    if (gen !== sessionGen || !sid) return;
    lastActionSig.set(act);
    if (act.kind === "close") {
      close("action_close");
      return;
    }
    if (act.kind === "submit") {
      submittingSig.set(true);
      phaseSig.set("submitting");
      const actionId = makeId("act");
      if (!ports.action) {
        submittingSig.set(false);
        phaseSig.set("ready");
        options?.onNotice?.(t("iuiActionSubmitted"));
        return;
      }
      try {
        const res = await ports.action({
          sid,
          actionId,
          rev: lastAcceptedRev,
          action: act,
        });
        if (gen !== sessionGen) return;
        if (res.error) {
          submittingSig.set(false);
          phaseSig.set("ready");
          errorSig.set(res.error);
          return;
        }
        options?.onNotice?.(t("iuiActionSubmitted"));
        close("submitted");
      } catch (err) {
        if (gen !== sessionGen) return;
        submittingSig.set(false);
        phaseSig.set("ready");
        errorSig.set(asFailure("ui.action", "E_ACTION_FAILED", err));
      }
      return;
    }
    if (act.kind === "invokeTool") {
      const actionId = makeId("tool");
      if (!ports.action) {
        await sendStep(
          {
            kind: "result",
            requestId: act.requestId,
            error: {
              stage: "ui.tool",
              code: "E_TOOL_UNAVAILABLE",
              reason: "no action port bound",
            },
          },
          gen,
        );
        return;
      }
      try {
        const res = await ports.action({
          sid,
          actionId,
          rev: lastAcceptedRev,
          action: act,
        });
        if (gen !== sessionGen) return;
        const body: StepBody = res.error
          ? { kind: "result", requestId: act.requestId, error: res.error }
          : {
              kind: "result",
              requestId: act.requestId,
              value: (res.result as { count: number }) ?? { count: 0 },
            };
        const stepRes = await sendStep(body, gen);
        if (stepRes && stepRes.ok && stepRes.result.frame) {
          await handleFrame(stepRes.result.frame as Frame, gen);
        } else if (stepRes && !stepRes.ok) {
          handleFailure(stepRes.error, gen);
        }
      } catch (err) {
        if (gen !== sessionGen) return;
        await sendStep(
          {
            kind: "result",
            requestId: act.requestId,
            error: asFailure("ui.tool", "E_TOOL_FAILED", err),
          },
          gen,
        );
      }
    }
  };

  const enqueueTask = (fn: (gen: number) => Promise<void>): Promise<void> => {
    const gen = sessionGen;
    pumpChain = pumpChain
      .then(async () => {
        if (gen !== sessionGen || disposed) return;
        await fn(gen);
      })
      .catch((err) => {
        if (gen === sessionGen && !disposed) {
          handleFailure(asFailure("ui.controller", "E_INTERNAL", err), gen);
        }
      });
    return pumpChain;
  };

  const drainEventQueue = async (gen: number): Promise<void> => {
    while (eventQueue.length > 0 && gen === sessionGen && sid && epoch) {
      const ev = eventQueue.shift()!;
      const binding = projection.getNodeEventBinding(ev.id, ev.kind);
      if (!binding) {
        continue;
      }
      const eventSeq = nextEventSeq++;
      const draft = drafts.get(ev.id);
      if (draft) {
        draft.eventSeq = eventSeq;
        if (ev.kind === "end") {
          draft.dragging = false;
        }
      }
      const stepRes = await sendStep(
        {
          kind: "event",
          rev: lastAcceptedRev,
          eventSeq,
          id: ev.id,
          binding,
          name: ev.kind,
          ...(ev.value !== undefined ? { value: ev.value } : {}),
        },
        gen,
      );
      if (!stepRes) return;
      if (!stepRes.ok) {
        // Stale or rejected event: preserve real failure details without crashing view.
        if (stepRes.error.code === "E_EDIT_CONFLICT") {
          handleFailure(stepRes.error, gen);
        } else {
          errorSig.set(stepRes.error);
        }
        continue;
      }
      const frame = stepRes.result.frame as Frame | undefined;
      if (frame) {
        const applied = await handleFrame(frame, gen);
        for (const act of applied.actions) {
          await dispatchAction(act, gen);
        }
      }
      if (ev.kind === "end" && draggingIdSig() === ev.id) {
        draggingIdSig.set(null);
        scheduleIdleTimer();
      }
    }
  };

  const flushPendingSliderValues = () => {
    for (const [id, timer] of sliderTimers.entries()) {
      clearTimeout(timer);
      sliderTimers.delete(id);
      const val = pendingSliderValues.get(id);
      pendingSliderValues.delete(id);
      if (val !== undefined) {
        eventQueue.push({ kind: "change", id, value: val });
      }
    }
  };

  const openSession = (opts?: {
    sid?: string;
    allow?: AllowedTool[];
    summaryText?: string;
  }): { sid: string; epoch: string } => {
    if (sid && epoch) {
      close("replaced");
    }
    const nextSid = opts?.sid ?? makeId("iui");
    const allow = opts?.allow ?? [];
    const replyRaw = host.open(
      JSON.stringify({ v: PROTOCOL_VERSION, sid: nextSid, attempt: 0, allow }),
    );
    const parsed = parseStrictJson(replyRaw);
    if (!parsed.ok) {
      throw new Error(`${parsed.error.stage} ${parsed.error.code}: ${parsed.error.reason}`);
    }
    const reply = parsed.value as OpenReply;
    sessionGen += 1;
    sid = reply.sid;
    epoch = reply.epoch;
    currentAttempt = 0;
    nextEventSeq = 1;
    lastAcceptedRev = 0;
    lastThroughEvent = 0;
    readOffset = 0;
    readActive = false;
    pendingWaterline = null;
    eventQueue.length = 0;
    drafts.clear();
    draggingIdSig.set(null);
    projection.reset();
    visibleSig.set(false);
    isFinalSig.set(false);
    submittingSig.set(false);
    errorSig.set(null);
    lastActionSig.set(null);
    titleSig.set("");
    summaryTextSig.set(opts?.summaryText ?? "");
    phaseSig.set("preparing");
    bumpDrafts();
    scheduleHardTimer();
    scheduleIdleTimer();

    try {
      void ports.report?.({
        sid: reply.sid,
        attempt: 0,
        kind: "attached",
        rev: 0,
      });
    } catch {}
    return { sid: reply.sid, epoch: reply.epoch };
  };

  const pushSource = (
    attempt: 0 | 1,
    offset: number,
    chunk: string,
    eof: boolean,
  ): Promise<void> =>
    enqueueTask(async (gen) => {
      if (!sid || !epoch) return;
      if (attempt !== currentAttempt) {
        currentAttempt = attempt;
        phaseSig.set(attempt === 1 ? "repairing" : "streaming");
        errorSig.set(null);
      } else if (phaseSig() === "preparing") {
        phaseSig.set("streaming");
      }
      const res = await sendStep({ kind: "source", attempt, offset, chunk, eof }, gen);
      if (!res) return;
      if (!res.ok) {
        handleFailure(res.error, gen);
        return;
      }
      const consumedTo = res.result.consumedTo;
      if (typeof consumedTo === "number" && Number.isFinite(consumedTo)) {
        readOffset = Math.max(readOffset, consumedTo);
      }
      const frame = res.result.frame as Frame | undefined;
      if (frame) {
        await handleFrame(frame, gen);
      }
      // Flush any interaction events queued while source frame was executing.
      if (eventQueue.length > 0) {
        await drainEventQueue(gen);
      }
    });

  const driveWaterline = async () => {
    if (readActive || !ports.read || !sid) return;
    readActive = true;
    const gen = sessionGen;
    try {
      while (pendingWaterline && gen === sessionGen && sid && ports.read) {
        const target = pendingWaterline;
        if (target.attempt !== currentAttempt) {
          currentAttempt = target.attempt;
          readOffset = 0;
        }
        if (readOffset >= target.bytes && !target.eof) break;
        const slice = await ports.read({
          sid,
          attempt: target.attempt,
          offset: readOffset,
        });
        if (gen !== sessionGen) break;
        const isDone = slice.eof || (target.eof && slice.next >= target.bytes);
        await pushSource(target.attempt, slice.offset, slice.chunk, isDone);
        readOffset = Math.max(readOffset, slice.next);
        if (isDone) {
          pendingWaterline = null;
          break;
        }
        if (slice.next <= slice.offset) break;
      }
    } finally {
      readActive = false;
    }
  };

  const notifyWaterline = (attempt: 0 | 1, bytes: number, eof: boolean) => {
    if (!sid) return;
    if (
      pendingWaterline &&
      pendingWaterline.attempt === attempt &&
      pendingWaterline.bytes > bytes &&
      !eof
    ) {
      return;
    }
    pendingWaterline = { attempt, bytes, eof };
    void driveWaterline();
  };

  const noteActivity = () => {
    if (!sid) return;
    scheduleIdleTimer();
    try {
      void ports.report?.({
        sid,
        attempt: currentAttempt,
        kind: "activity",
        rev: lastAcceptedRev,
      });
    } catch {}
  };

  const selectionSummary = (): string => {
    void draftVersionSig();
    const inputs = projection.getVisibleInputs();
    if (inputs.length === 0) return t("iuiNoSelections");
    const parts: string[] = [];
    for (const inp of inputs) {
      const d = drafts.get(inp.id);
      if (inp.type === "Slider") {
        const p = inp.props as SliderProps;
        const v = d && typeof d.value === "number" ? d.value : p.value;
        parts.push(`${inp.label} ${v}${p.unit ?? ""}`);
      } else if (inp.type === "Switch") {
        const p = inp.props as SwitchProps;
        const v = d && typeof d.value === "boolean" ? d.value : p.checked;
        parts.push(`${inp.label}: ${v ? t("powerOn") : t("powerOff")}`);
      } else {
        const p = inp.props as SegmentsProps;
        const v = d && typeof d.value === "string" ? d.value : p.value;
        const label = p.options.find((o) => o.value === v)?.label ?? v;
        parts.push(`${inp.label} ${label}`);
      }
    }
    return parts.join(" · ");
  };

  return {
    visible: () => visibleSig(),
    phase: () => phaseSig(),
    title: () => titleSig(),
    isFinal: () => isFinalSig(),
    submitting: () => submittingSig(),
    error: () => errorSig(),
    summaryText: () => {
      const explicit = summaryTextSig();
      if (explicit) return explicit;
      const title = titleSig() || t("iuiDefaultTitle");
      return t("iuiCompanionSummary", { title });
    },
    selectionSummary,
    submitButton: () => {
      void projection.rev();
      return projection.findSubmitButton();
    },
    lastAction: () => lastActionSig(),
    projection,
    getSliderValue(id, committedValue) {
      void draftVersionSig();
      const d = drafts.get(id);
      return d && typeof d.value === "number" ? d.value : committedValue;
    },
    getSwitchChecked(id, committedValue) {
      void draftVersionSig();
      const d = drafts.get(id);
      return d && typeof d.value === "boolean" ? d.value : committedValue;
    },
    getSegmentValue(id, committedValue) {
      void draftVersionSig();
      const d = drafts.get(id);
      return d && typeof d.value === "string" ? d.value : committedValue;
    },
    isDragging: (id) => draggingIdSig() === id,
    onSliderChange(id, value) {
      if (!sid) return;
      draggingIdSig.set(id);
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      drafts.set(id, { id, value, eventSeq: null, dragging: true });
      bumpDrafts();
      pendingSliderValues.set(id, value);
      if (sliderTimers.has(id)) return;
      const gen = sessionGen;
      const timer = setTimeout(() => {
        sliderTimers.delete(id);
        const latest = pendingSliderValues.get(id);
        pendingSliderValues.delete(id);
        if (gen !== sessionGen || latest === undefined) return;
        eventQueue.push({ kind: "change", id, value: latest });
        void enqueueTask(drainEventQueue);
      }, sliderCoalesceMs);
      sliderTimers.set(id, timer);
    },
    onSliderEnd(id, value) {
      if (!sid) return;
      const pendingTimer = sliderTimers.get(id);
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        sliderTimers.delete(id);
      }
      pendingSliderValues.delete(id);
      drafts.set(id, { id, value, eventSeq: null, dragging: false });
      bumpDrafts();
      eventQueue.push({ kind: "end", id, value });
      void enqueueTask(drainEventQueue);
    },
    onSwitchChange(id, checked) {
      if (!sid) return;
      drafts.set(id, { id, value: checked, eventSeq: null, dragging: false });
      bumpDrafts();
      eventQueue.push({ kind: "change", id, value: checked });
      void enqueueTask(drainEventQueue);
    },
    onSegmentChange(id, value) {
      if (!sid) return;
      drafts.set(id, { id, value, eventSeq: null, dragging: false });
      bumpDrafts();
      eventQueue.push({ kind: "change", id, value });
      void enqueueTask(drainEventQueue);
    },
    onButtonPress(id) {
      if (!sid) return;
      const props = projection.getNodeProps(id) as { actionKind?: string; disabled?: boolean } | null;
      if (props?.disabled) return;
      if (props?.actionKind === "submit") {
        if (!isFinalSig() || submittingSig()) return;
        // Flush every pending slider change/end before reading final submit binding.
        flushPendingSliderValues();
        eventQueue.push({ kind: "press", id });
        void enqueueTask(drainEventQueue);
        return;
      }
      eventQueue.push({ kind: "press", id });
      void enqueueTask(drainEventQueue);
    },
    noteActivity,
    close,
    reportRenderError(error) {
      handleFailure(makeNativeRenderFailure(error), sessionGen);
    },
    openSession,
    pushSource,
    notifyWaterline,
    setSummaryText: (text) => summaryTextSig.set(text),
    setPorts: (next) => {
      ports = next;
    },
    dispose() {
      disposed = true;
      close("dispose");
      try {
        host.dispose?.();
      } catch {}
    },
  };
}
