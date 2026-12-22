import { signal, type Accessor } from "nsh";
import { IntelligentUiHost } from "super-looi/native";
import { t } from "../../../i18n";
import {
  PROTOCOL_VERSION,
  isRepairableFailure,
  parseStrictJson,
  type Action,
  type AllowedTool,
  type ButtonProps,
  type EventName,
  type Frame,
  type HostResponse,
  type IuiAvailableEvent,
  type IuiAvailablePhase,
  type IuiOriginKind,
  type OpenReply,
  type Primitive,
  type ScalarValue,
  type SegmentsProps,
  type SliderProps,
  type Step,
  type StepBody,
  type SwitchProps,
  type UiFailure,
  type UiNode,
} from "../../../runtime/intelligent-ui/protocol";
import {
  createTreeProjection,
  makeNativeRenderFailure,
  type ProjectionStateSnapshot,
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
  onRevoked?(listener: (payloadJson: string) => void): () => void;
  dispose?(): void;
}

export interface IntelligentUiPorts {
  read?: (req: {
    sid: string;
    attempt: 0 | 1;
    offset: number;
    uiSessionId?: string;
    surfaceId?: string;
    presentationSeq?: number;
  }) => Promise<{ offset: number; next: number; chunk: string; eof: boolean }>;
  report?: (evt: {
    sid: string;
    attempt: 0 | 1;
    kind: "attached" | "visible" | "ready" | "error" | "activity";
    rev: number;
    error?: UiFailure;
    uiSessionId?: string;
    surfaceId?: string;
    presentationSeq?: number;
  }) => Promise<void> | void;
  action?: (req: {
    sid: string;
    actionId: string;
    rev: number;
    action: Action;
    uiSessionId?: string;
    surfaceId?: string;
    presentationSeq?: number;
    attempt?: 0 | 1;
    originKind?: IuiOriginKind;
    taskId?: string;
    userAction?: unknown;
  }) => Promise<{ status: "accepted" | "completed"; result?: unknown; error?: UiFailure }>;
  cancel?: (req: {
    sid: string;
    reason: string;
    uiSessionId?: string;
    surfaceId?: string;
    presentationSeq?: number;
    attempt?: 0 | 1;
  }) => Promise<void> | void;
  onReadError?: (req: {
    sid: string;
    uiSessionId?: string;
    surfaceId?: string;
    presentationSeq?: number;
    error: UiFailure;
  }) => void;
}

export interface IntelligentUiStagePort {
  readonly hasActiveSession: Accessor<boolean>;
  readonly visible: Accessor<boolean>;
  readonly phase: Accessor<IntelligentUiPhase>;
  readonly title: Accessor<string>;
  readonly isFinal: Accessor<boolean>;
  readonly canSubmit: Accessor<boolean>;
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

export interface IuiSnapshotToken {
  readonly gen: number;
  readonly highestSeq: number;
  readonly uiSessionId: string | null;
  readonly surfaceId: string | null;
}

export interface IntelligentUiController extends IntelligentUiStagePort {
  openSession(opts?: {
    sid?: string;
    allow?: AllowedTool[];
    summaryText?: string;
    uiSessionId?: string;
    surfaceId?: string;
    presentationSeq?: number;
    originKind?: IuiOriginKind;
    taskId?: string;
  }): { sid: string; epoch: string };
  handleAvailable(event: IuiAvailableEvent): void;
  getSnapshotToken(): IuiSnapshotToken;
  reconcileCurrent(
    uiSessionId: string,
    surfaceId: string,
    event: IuiAvailableEvent | null,
    requestedToken?: IuiSnapshotToken,
  ): void;
  markOriginTaskDone(taskId: string | undefined, succeeded?: boolean): void;
  resetSurface(reason?: string): void;
  pushSource(attempt: 0 | 1, offset: number, chunk: string, eof: boolean): Promise<void>;
  notifyWaterline(attempt: 0 | 1, bytes: number, eof: boolean): void;
  setSummaryText(text: string): void;
  setPorts(ports: IntelligentUiPorts): void;
  dispose(): void;
}

interface DraftState {
  readonly id: string;
  readonly nodeType: "Slider" | "Switch" | "Segments";
  readonly draftGen: number;
  value: ScalarValue;
  eventSeq: number | null;
  eventDraftGen: number | null;
  eventKind: EventName | null;
  dragging: boolean;
  endFailed: boolean;
}

type InputDomain =
  | {
      readonly kind: "slider";
      readonly min: number;
      readonly max: number;
      readonly step: number;
      readonly unit: string;
    }
  | { readonly kind: "switch" }
  | {
      readonly kind: "segments";
      readonly options: readonly { readonly value: string; readonly label: string }[];
    };

interface ButtonSemantics {
  readonly actionKind: "plain" | "submit" | "close" | "invokeTool";
  readonly label: string;
}

interface VisibleInputSnapshotItem {
  readonly id: string;
  readonly key: string;
  readonly type: "Slider" | "Switch" | "Segments";
  readonly label: string;
  readonly inputDomain: InputDomain;
  readonly value: ScalarValue;
}

interface QueuedEvent {
  readonly kind: EventName;
  readonly id: string;
  readonly value?: ScalarValue;
  readonly draftGen?: number;
  readonly dragGen?: number;
  readonly sourceRev: number;
  readonly nodeType: Primitive;
  readonly buttonSemantics?: ButtonSemantics;
  readonly inputDomain?: InputDomain;
  readonly submitSnapshot?: readonly VisibleInputSnapshotItem[];
  readonly userAction?: unknown;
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

function readButtonSemanticsFromProps(props: unknown): ButtonSemantics {
  const p = (props ?? {}) as ButtonProps;
  const actionKind =
    p.actionKind === "submit" || p.actionKind === "close" || p.actionKind === "invokeTool"
      ? p.actionKind
      : "plain";
  return { actionKind, label: String(p.label ?? "") };
}

function normalizeSliderUnit(unit: unknown): string {
  return typeof unit === "string" ? unit.trim() : "";
}

function readInputDomainFromTypeProps(type: Primitive, props: unknown): InputDomain | undefined {
  if (type === "Slider") {
    const p = (props ?? {}) as SliderProps;
    return {
      kind: "slider",
      min: p.min,
      max: p.max,
      step: p.step,
      unit: normalizeSliderUnit(p.unit),
    };
  }
  if (type === "Switch") {
    return { kind: "switch" };
  }
  if (type === "Segments") {
    const p = (props ?? {}) as SegmentsProps;
    return {
      kind: "segments",
      options: Array.isArray(p.options)
        ? p.options.map((o) => ({ value: o.value, label: o.label }))
        : [],
    };
  }
  return undefined;
}

function domainsMatch(expected: InputDomain | undefined, current: UiNode): boolean {
  if (!expected) return false;
  if (expected.kind === "slider") {
    if (current.type !== "Slider") return false;
    const p = current.props as SliderProps;
    return (
      Object.is(expected.min, p.min) &&
      Object.is(expected.max, p.max) &&
      Object.is(expected.step, p.step) &&
      Object.is(expected.unit, normalizeSliderUnit(p.unit))
    );
  }
  if (expected.kind === "switch") {
    return current.type === "Switch";
  }
  if (current.type !== "Segments") return false;
  const p = current.props as SegmentsProps;
  if (expected.options.length !== p.options.length) return false;
  for (let i = 0; i < expected.options.length; i++) {
    if (
      expected.options[i]!.value !== p.options[i]!.value ||
      expected.options[i]!.label !== p.options[i]!.label
    ) {
      return false;
    }
  }
  return true;
}

/**
 * VM1 Stage Controller for Intelligent UI.
 * Owns the single native `IntelligentUiHost` handle, serializes every transaction
 * (`step -> validate -> project -> accept/reject`), keeps protocol tree & rev strictly
 * synchronized even while deferring visual structural swaps for an actively dragged
 * node, snapshots event semantics/domains at enqueue time, locks `submit` on first
 * press, settles tool errors cleanly, and enforces 90s idle / 5min hard timeouts.
 */
export function createIntelligentUiController(options?: {
  host?: IntelligentUiHostLike;
  ports?: IntelligentUiPorts;
  onNotice?: (text: string) => void;
  captureUserAction?: () => unknown;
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
  const activeSessionSig = signal(false);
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
  const originReadySig = signal(true);

  let sid: string | null = null;
  let epoch: string | null = null;
  let activeUiSessionId: string | null = null;
  let activeSurfaceId: string | null = null;
  let activePresentationSeq: number | null = null;
  let activeOriginKind: IuiOriginKind | null = null;
  let activeOriginTaskId: string | null = null;
  let currentAttempt: 0 | 1 = 0;
  let lastWaterlineBytes = 0;
  let lastWaterlinePhase: IuiAvailablePhase | null = null;
  let waterlineEofSent = false;
  let awaitingRepairFinal = false;
  let sourceEofAttempt: 0 | 1 | null = null;
  let highestSeenSeq = 0;
  let sessionGen = 0;
  let nextEventSeq = 1;
  let nextDraftGen = 1;
  let nextDragGen = 1;
  let lastAcceptedRev = 0;
  let lastThroughEvent = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  let failureCloseTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const MAX_TOMBSTONES = 64;
  const closedSeqs = new Set<number>();
  const finishedTaskIds = new Set<string>();
  const drafts = new Map<string, DraftState>();
  const activeDragGens = new Map<string, number>();
  const sliderTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingSliderEvents = new Map<string, QueuedEvent>();
  const eventQueue: QueuedEvent[] = [];
  let pumpChain: Promise<void> = Promise.resolve();
  let pendingWaterline: { attempt: 0 | 1; bytes: number; eof: boolean } | null = null;
  let readOffset = 0;
  let readActiveGen: number | null = null;

  const recordClosedSeq = (seq: number | null) => {
    if (seq === null || !Number.isFinite(seq)) return;
    closedSeqs.add(seq);
    while (closedSeqs.size > MAX_TOMBSTONES) {
      const oldest = closedSeqs.values().next().value;
      if (oldest !== undefined) closedSeqs.delete(oldest);
    }
  };

  const recordFinishedTask = (taskId: string) => {
    finishedTaskIds.add(taskId);
    while (finishedTaskIds.size > MAX_TOMBSTONES) {
      const oldest = finishedTaskIds.values().next().value;
      if (oldest !== undefined) finishedTaskIds.delete(oldest);
    }
  };

  const headerMeta = () => ({
    ...(activeUiSessionId ? { uiSessionId: activeUiSessionId } : {}),
    ...(activeSurfaceId ? { surfaceId: activeSurfaceId } : {}),
    ...(activePresentationSeq !== null ? { presentationSeq: activePresentationSeq } : {}),
  });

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
    pendingSliderEvents.clear();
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

  const close = (reason = "user_close", suppressRemoteCancel = false) => {
    const prevSid = sid;
    const prevEpoch = epoch;
    const prevMeta = headerMeta();
    const prevAttempt = currentAttempt;
    recordClosedSeq(activePresentationSeq);
    sessionGen += 1;
    sid = null;
    epoch = null;
    activeUiSessionId = null;
    activeSurfaceId = null;
    activePresentationSeq = null;
    activeOriginKind = null;
    activeOriginTaskId = null;
    originReadySig.set(true);
    activeSessionSig.set(false);
    currentAttempt = 0;
    lastWaterlineBytes = 0;
    lastWaterlinePhase = null;
    waterlineEofSent = false;
    awaitingRepairFinal = false;
    sourceEofAttempt = null;
    nextEventSeq = 1;
    nextDraftGen = 1;
    nextDragGen = 1;
    lastAcceptedRev = 0;
    lastThroughEvent = 0;
    pendingWaterline = null;
    readOffset = 0;
    readActiveGen = null;
    eventQueue.length = 0;
    drafts.clear();
    activeDragGens.clear();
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
      if (!suppressRemoteCancel) {
        try {
          void ports.cancel?.({
            sid: prevSid,
            reason,
            attempt: prevAttempt,
            ...prevMeta,
          });
        } catch {}
      }
    }
  };

  const sendStep = async (
    body: StepBody,
    gen: number,
  ): Promise<HostResponse<Record<string, unknown>> | null> => {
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
      if (d.dragging || d.endFailed) continue;
      if (d.eventSeq === null || d.eventSeq > throughEvent) continue;
      // Only clear when the confirmed receipt belongs to this exact draft generation,
      // and for Slider drafts only when confirmed by the corresponding `end` event.
      if (d.eventDraftGen !== d.draftGen) continue;
      if (d.nodeType === "Slider" && d.eventKind !== "end") continue;
      drafts.delete(id);
      changed = true;
    }
    if (changed) bumpDrafts();
  };

  const findBlockingSliderDraft = (): { id: string; reason: string; code: string } | null => {
    for (const [id, timer] of sliderTimers.entries()) {
      void timer;
      return { id, code: "E_UNCONFIRMED_DRAFT", reason: `pending slider change for ${id}` };
    }
    for (const d of drafts.values()) {
      if (d.nodeType !== "Slider") continue;
      if (d.endFailed) {
        return { id: d.id, code: "E_SLIDER_END_FAILED", reason: `slider end failed for ${d.id}` };
      }
      if (d.dragging) {
        return { id: d.id, code: "E_UNCONFIRMED_DRAFT", reason: `slider still dragging for ${d.id}` };
      }
      if (d.eventSeq === null || d.eventSeq > lastThroughEvent) {
        return { id: d.id, code: "E_UNCONFIRMED_DRAFT", reason: `slider value not yet confirmed for ${d.id}` };
      }
    }
    return null;
  };

  const applyTitleFromRoot = () => {
    const rootId = projection.rootId();
    if (!rootId) return;
    const rootProps = projection.getNodeProps(rootId) as { title?: string } | null;
    if (rootProps && typeof rootProps.title === "string") {
      titleSig.set(rootProps.title);
    }
  };

  const reportError = (err: UiFailure) => {
    const activeSid = sid;
    if (!activeSid) return;
    try {
      void ports.report?.({
        sid: activeSid,
        attempt: currentAttempt,
        kind: "error",
        rev: lastAcceptedRev,
        error: err,
        ...headerMeta(),
      });
    } catch {}
  };

  const clearFailureCloseTimer = () => {
    if (failureCloseTimer) {
      clearTimeout(failureCloseTimer);
      failureCloseTimer = undefined;
    }
  };

  const handleFailure = (err: UiFailure, gen: number) => {
    if (gen !== sessionGen) return;
    errorSig.set(err);
    reportError(err);
    const waitForVm2Repair =
      Boolean(ports.report) &&
      activePresentationSeq !== null &&
      currentAttempt === 0 &&
      isRepairableFailure(err);
    if (waitForVm2Repair) {
      // Do NOT preemptively close/tombstone before VM2 decides whether to trigger attempt 1 repair or terminal failed.
      clearFailureCloseTimer();
      if (!submittingSig()) phaseSig.set("repairing");
      return;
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
    // Wait for explicit terminal `failed` from VM2 when attached to a live remote presentation.
    if (ports.report && activePresentationSeq !== null) {
      return;
    }
    clearFailureCloseTimer();
    failureCloseTimer = setTimeout(() => {
      if (gen === sessionGen) {
        close("failed_timeout");
      }
    }, 2000);
  };

  const restorePhaseAfterUnlock = () => {
    if (phaseSig() === "submitting") {
      phaseSig.set(isFinalSig() ? "ready" : currentAttempt === 1 ? "repairing" : "streaming");
    }
  };

  const recoverAfterReject = async (
    frameRev: number,
    failure: UiFailure,
    gen: number,
    prevState: ProjectionStateSnapshot,
  ): Promise<void> => {
    if (gen !== sessionGen || !sid || !epoch) return;
    errorSig.set(failure);
    reportError(failure);

    // Undo any partial local mutation before negotiating reject + snapshot with host.
    try {
      projection.restoreState(prevState);
    } catch (restoreErr) {
      reportError(makeNativeRenderFailure(restoreErr));
      close("recovery_unmountable");
      return;
    }

    const rejRes = await sendStep({ kind: "reject", rev: frameRev }, gen);
    if (gen !== sessionGen) return;
    if (!rejRes || !rejRes.ok) {
      if (rejRes && !rejRes.ok) reportError(rejRes.error);
      close("recovery_failed");
      return;
    }

    const rejFrame = rejRes.result.frame as Frame | undefined;
    const snapRes = rejFrame ? rejRes : await sendStep({ kind: "snapshot" }, gen);
    if (gen !== sessionGen) return;
    if (!snapRes || !snapRes.ok) {
      if (snapRes && !snapRes.ok) reportError(snapRes.error);
      close("recovery_failed");
      return;
    }

    const snapFrame = snapRes.result.frame as Frame | undefined;
    if (snapFrame) {
      if (snapFrame.sid !== sid || snapFrame.epoch !== epoch) {
        close("recovery_failed");
        return;
      }
      let replaced: ReturnType<TreeProjection["replaceFromSnapshot"]>;
      try {
        replaced = projection.replaceFromSnapshot(snapFrame);
      } catch (snapErr) {
        reportError(makeNativeRenderFailure(snapErr));
        close("recovery_unmountable");
        return;
      }
      if (!replaced.ok) {
        reportError(replaced.error);
        close("recovery_unmountable");
        return;
      }
      lastAcceptedRev = snapFrame.rev;
      lastThroughEvent = Math.max(lastThroughEvent, snapFrame.throughEvent);
      isFinalSig.set(Boolean(snapFrame.final));
      applyTitleFromRoot();
      errorSig.set(failure);
      return;
    }

    const snapRev = typeof snapRes.result.rev === "number" ? snapRes.result.rev : undefined;
    if (prevState.tree && (snapRev === undefined || snapRev === prevState.rev)) {
      try {
        projection.restoreState(prevState);
        lastAcceptedRev = prevState.rev;
        applyTitleFromRoot();
        errorSig.set(failure);
        return;
      } catch (restoreErr) {
        reportError(makeNativeRenderFailure(restoreErr));
        close("recovery_unmountable");
        return;
      }
    }

    close("recovery_no_lkg");
  };

  const handleFrame = async (
    frame: Frame,
    gen: number,
  ): Promise<{ ok: boolean; actions: Action[] }> => {
    if (gen !== sessionGen || !sid || !epoch) return { ok: false, actions: [] };
    if (frame.sid !== sid || frame.epoch !== epoch) return { ok: false, actions: [] };
    if (frame.attempt < currentAttempt) return { ok: false, actions: [] };

    const prevState = projection.captureState();
    let applied: ReturnType<TreeProjection["applyFrame"]>;
    try {
      applied = projection.applyFrame(frame, draggingIdSig());
    } catch (err) {
      await recoverAfterReject(frame.rev, makeNativeRenderFailure(err), gen, prevState);
      return { ok: false, actions: [] };
    }

    if (!applied.ok) {
      await recoverAfterReject(frame.rev, applied.error, gen, prevState);
      return { ok: false, actions: [] };
    }

    const acceptRes = await sendStep({ kind: "accept", rev: frame.rev }, gen);
    if (!acceptRes || !acceptRes.ok) {
      const fail = acceptRes && !acceptRes.ok
        ? acceptRes.error
        : { stage: "ui.bridge", code: "E_ACCEPT_FAILED", reason: "missing accept response" };
      await recoverAfterReject(frame.rev, fail, gen, prevState);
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
          ...headerMeta(),
        });
      } catch {}
    }

    applyTitleFromRoot();
    const isFrameFinalForCurrentAttempt = Boolean(
      frame.final &&
        frame.attempt === currentAttempt &&
        (!awaitingRepairFinal || waterlineEofSent || sourceEofAttempt === currentAttempt),
    );
    isFinalSig.set(isFrameFinalForCurrentAttempt);
    if (isFrameFinalForCurrentAttempt) {
      awaitingRepairFinal = false;
      clearFailureCloseTimer();
      if (!submittingSig()) phaseSig.set("ready");
      try {
        void ports.report?.({
          sid,
          attempt: currentAttempt,
          kind: "ready",
          rev: lastAcceptedRev,
          ...headerMeta(),
        });
      } catch {}
    } else if (!submittingSig()) {
      phaseSig.set(currentAttempt === 1 ? "repairing" : "streaming");
    }

    const actions = Array.isArray(acceptRes.result.actions)
      ? (acceptRes.result.actions as Action[])
      : [];
    return { ok: true, actions };
  };

  const dispatchAction = async (act: Action, gen: number, userAction?: unknown) => {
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
          attempt: currentAttempt,
          ...(activeOriginKind ? { originKind: activeOriginKind } : {}),
          ...(activeOriginTaskId ? { taskId: activeOriginTaskId } : {}),
          ...(userAction !== undefined ? { userAction } : {}),
          ...headerMeta(),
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
      let toolError: UiFailure | undefined;
      let body: StepBody;
      if (!ports.action) {
        toolError = {
          stage: "ui.tool",
          code: "E_TOOL_UNAVAILABLE",
          reason: "no action port bound",
        };
        body = { kind: "result", requestId: act.requestId, error: toolError };
      } else {
        try {
          const res = await ports.action({
            sid,
            actionId,
            rev: lastAcceptedRev,
            action: act,
            attempt: currentAttempt,
            ...(activeOriginKind ? { originKind: activeOriginKind } : {}),
            ...(activeOriginTaskId ? { taskId: activeOriginTaskId } : {}),
            ...(userAction !== undefined ? { userAction } : {}),
            ...headerMeta(),
          });
          if (gen !== sessionGen) return;
          if (res.error) {
            toolError = res.error;
            body = { kind: "result", requestId: act.requestId, error: res.error };
          } else {
            body = {
              kind: "result",
              requestId: act.requestId,
              value: (res.result as { count: number }) ?? { count: 0 },
            };
          }
        } catch (err) {
          if (gen !== sessionGen) return;
          toolError = asFailure("ui.tool", "E_TOOL_FAILED", err);
          body = { kind: "result", requestId: act.requestId, error: toolError };
        }
      }
      if (toolError) {
        errorSig.set(toolError);
      }
      const stepRes = await sendStep(body, gen);
      if (!stepRes) return;
      if (!stepRes.ok) {
        handleFailure(stepRes.error, gen);
        return;
      }
      const nextFrame = stepRes.result.frame as Frame | undefined;
      if (nextFrame) {
        const applied = await handleFrame(nextFrame, gen);
        if (toolError && gen === sessionGen) {
          // Keep the tool error visible in the host error banner after frame settlement.
          errorSig.set(toolError);
        }
        for (const nextAct of applied.actions) {
          await dispatchAction(nextAct, gen, userAction);
        }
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

  const cancelQueuedSubmits = () => {
    let removed = false;
    for (let i = eventQueue.length - 1; i >= 0; i -= 1) {
      const queued = eventQueue[i]!;
      if (queued.kind === "press" && queued.buttonSemantics?.actionKind === "submit") {
        eventQueue.splice(i, 1);
        removed = true;
      }
    }
    if (removed) unlockSubmitIfIdle();
  };

  const releaseDragIfActive = (id: string, expectedDragGen?: number) => {
    if (expectedDragGen !== undefined && activeDragGens.get(id) !== expectedDragGen) {
      return;
    }
    activeDragGens.delete(id);
    if (draggingIdSig() === id) {
      draggingIdSig.set(null);
      projection.flushDeferred();
      scheduleIdleTimer();
    }
  };

  const readDisplayedInputValue = (
    id: string,
    type: "Slider" | "Switch" | "Segments",
    props: unknown,
  ): ScalarValue => {
    const d = drafts.get(id);
    if (type === "Slider") {
      return d && typeof d.value === "number" ? d.value : (props as SliderProps).value;
    }
    if (type === "Switch") {
      return d && typeof d.value === "boolean" ? d.value : (props as SwitchProps).checked;
    }
    return d && typeof d.value === "string" ? d.value : (props as SegmentsProps).value;
  };

  const readCommittedInputValue = (
    type: "Slider" | "Switch" | "Segments",
    props: unknown,
  ): ScalarValue => {
    if (type === "Slider") return (props as SliderProps).value;
    if (type === "Switch") return (props as SwitchProps).checked;
    return (props as SegmentsProps).value;
  };

  const captureVisibleInputSnapshot = (): VisibleInputSnapshotItem[] => {
    const out: VisibleInputSnapshotItem[] = [];
    const walk = (id: string) => {
      const slot = projection.getSlot(id);
      if (!slot) return;
      if (slot.type === "Slider" || slot.type === "Switch" || slot.type === "Segments") {
        const p = slot.props();
        const domain = readInputDomainFromTypeProps(slot.type, p);
        if (domain) {
          out.push({
            id: slot.id,
            key: slot.key,
            type: slot.type,
            label: String((p as { label?: string }).label ?? ""),
            inputDomain: domain,
            value: readDisplayedInputValue(slot.id, slot.type, p),
          });
        }
      }
      for (const childId of slot.childIds()) {
        walk(childId);
      }
    };
    const rootId = projection.rootId();
    if (rootId) walk(rootId);
    return out;
  };

  const checkSubmitSnapshotMatchesCommitted = (
    snapshot: readonly VisibleInputSnapshotItem[],
  ): { ok: true } | { ok: false; reason: string } => {
    const committed = projection.getVisibleInputs();
    if (snapshot.length !== committed.length) {
      return {
        ok: false,
        reason: `visible inputs changed (${snapshot.length} -> ${committed.length}); please review and submit again`,
      };
    }
    const committedById = new Map(committed.map((entry) => [entry.id, entry]));
    for (const item of snapshot) {
      const cur = committedById.get(item.id);
      if (!cur) {
        return { ok: false, reason: `input "${item.key}" was replaced before submit` };
      }
      if (cur.key !== item.key || cur.type !== item.type || cur.label !== item.label) {
        return { ok: false, reason: `input "${item.key}" metadata changed before submit` };
      }
      const curNode = projection.getCommittedNode(item.id);
      if (!curNode || !domainsMatch(item.inputDomain, curNode)) {
        return {
          ok: false,
          reason: `input "${item.key}" unit, range or options changed before submit`,
        };
      }
      const curValue = readCommittedInputValue(cur.type, cur.props);
      if (!Object.is(item.value, curValue)) {
        return { ok: false, reason: `input "${item.key}" value changed (${String(item.value)} -> ${String(curValue)}) before submit` };
      }
    }
    return { ok: true };
  };

  const rollbackInputDraft = (
    id: string,
    expectedDraftGen: number | undefined,
    expectedDragGen: number | undefined,
    err?: UiFailure,
    abortSubmits = true,
  ) => {
    const existing = drafts.get(id);
    const shouldClear =
      Boolean(existing) &&
      (expectedDraftGen === undefined || existing!.draftGen === expectedDraftGen);
    if (shouldClear) {
      drafts.delete(id);
      bumpDrafts();
      const pendingTimer = sliderTimers.get(id);
      if (pendingTimer) {
        const pendingEv = pendingSliderEvents.get(id);
        if (
          !pendingEv ||
          expectedDraftGen === undefined ||
          pendingEv.draftGen === expectedDraftGen
        ) {
          clearTimeout(pendingTimer);
          sliderTimers.delete(id);
          pendingSliderEvents.delete(id);
        }
      }
      releaseDragIfActive(id, expectedDragGen);
    } else if (expectedDraftGen === undefined) {
      releaseDragIfActive(id, expectedDragGen);
    }
    if (abortSubmits) {
      cancelQueuedSubmits();
      unlockSubmitIfIdle();
    }
    if (err) {
      errorSig.set(err);
    }
  };

  const unlockSubmitIfIdle = () => {
    if (submittingSig()) {
      submittingSig.set(false);
      restorePhaseAfterUnlock();
    }
  };

  // Capture interaction semantics & input domain strictly from the VISIBLE projected slot
  // currently rendered on screen (not from a newer committed tree hidden behind a deferred swap).
  const captureQueuedEvent = (
    id: string,
    kind: EventName,
    value?: ScalarValue,
    draftGen?: number,
    dragGen?: number,
    userAction?: unknown,
  ): QueuedEvent | null => {
    const slot = projection.getSlot(id);
    if (!slot) return null;
    if (kind === "press") {
      if (slot.type !== "Button") return null;
      const buttonSemantics = readButtonSemanticsFromProps(slot.props());
      return {
        kind,
        id,
        sourceRev: lastAcceptedRev,
        nodeType: slot.type,
        buttonSemantics,
        ...(userAction !== undefined ? { userAction } : {}),
        ...(buttonSemantics.actionKind === "submit"
          ? { submitSnapshot: captureVisibleInputSnapshot() }
          : {}),
      };
    }
    const domain = readInputDomainFromTypeProps(slot.type, slot.props());
    if (!domain) return null;
    return {
      kind,
      id,
      ...(value !== undefined ? { value } : {}),
      ...(draftGen !== undefined ? { draftGen } : {}),
      ...(dragGen !== undefined ? { dragGen } : {}),
      sourceRev: lastAcceptedRev,
      nodeType: slot.type,
      inputDomain: domain,
    };
  };

  const drainEventQueue = async (gen: number): Promise<void> => {
    while (eventQueue.length > 0 && gen === sessionGen && sid && epoch) {
      const ev = eventQueue.shift()!;
      const isSubmitPress = ev.kind === "press" && ev.buttonSemantics?.actionKind === "submit";

      const currentNode = projection.getCommittedNode(ev.id);
      if (!currentNode || currentNode.type !== ev.nodeType) {
        if (ev.kind === "press") {
          if (isSubmitPress) unlockSubmitIfIdle();
        } else {
          rollbackInputDraft(
            ev.id,
            ev.draftGen,
            ev.dragGen,
            {
              stage: "ui.event",
              code: "E_NODE_CHANGED",
              reason: `control "${ev.id}" disappeared or changed type before ${ev.kind} event`,
            },
            true,
          );
        }
        continue;
      }

      if (ev.kind === "press") {
        const curSem = readButtonSemanticsFromProps(currentNode.props);
        const origSem = ev.buttonSemantics;
        if (
          !origSem ||
          curSem.actionKind !== origSem.actionKind ||
          curSem.label !== origSem.label ||
          Boolean((currentNode.props as ButtonProps).disabled)
        ) {
          // Never execute a queued click across frames after button semantics changed.
          if (isSubmitPress) unlockSubmitIfIdle();
          continue;
        }
      } else if (!domainsMatch(ev.inputDomain, currentNode)) {
        rollbackInputDraft(
          ev.id,
          ev.draftGen,
          ev.dragGen,
          {
            stage: "ui.event",
            code: "E_DOMAIN_CHANGED",
            reason: `control "${ev.id}" range or options changed before ${ev.kind} event`,
          },
          true,
        );
        continue;
      }

      if (isSubmitPress) {
        const blocker = findBlockingSliderDraft();
        if (blocker) {
          unlockSubmitIfIdle();
          errorSig.set({
            stage: "ui.submit",
            code: blocker.code,
            reason: blocker.reason,
          });
          continue;
        }
        if (ev.submitSnapshot) {
          const snapCheck = checkSubmitSnapshotMatchesCommitted(ev.submitSnapshot);
          if (!snapCheck.ok) {
            // Never submit fields, domains, or values the user had not yet seen when clicking Submit.
            unlockSubmitIfIdle();
            errorSig.set({
              stage: "ui.submit",
              code: "E_VISIBLE_INPUTS_CHANGED",
              reason: snapCheck.reason,
            });
            continue;
          }
        }
      }

      const binding = (currentNode.events as Partial<Record<EventName, string>>)[ev.kind];
      if (!binding) {
        if (ev.kind === "press") {
          if (isSubmitPress) unlockSubmitIfIdle();
        } else {
          rollbackInputDraft(
            ev.id,
            ev.draftGen,
            ev.dragGen,
            {
              stage: "ui.event",
              code: "E_BINDING_MISSING",
              reason: `event binding "${ev.kind}" missing for "${ev.id}"`,
            },
            true,
          );
        }
        continue;
      }

      const eventSeq = nextEventSeq++;
      const draft = drafts.get(ev.id);
      if (draft && draft.draftGen === ev.draftGen) {
        draft.eventSeq = eventSeq;
        draft.eventDraftGen = ev.draftGen ?? null;
        draft.eventKind = ev.kind;
        if (ev.kind === "end") {
          draft.dragging = false;
          draft.endFailed = false;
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
        if (ev.kind !== "press") {
          rollbackInputDraft(ev.id, ev.draftGen, ev.dragGen, stepRes.error, true);
        } else {
          errorSig.set(stepRes.error);
        }
        if (isSubmitPress) unlockSubmitIfIdle();
        if (stepRes.error.code === "E_EDIT_CONFLICT") {
          handleFailure(stepRes.error, gen);
        }
        continue;
      }

      const frame = stepRes.result.frame as Frame | undefined;
      let emittedSubmit = false;
      if (frame) {
        const applied = await handleFrame(frame, gen);
        if (!applied.ok) {
          if (ev.kind !== "press") {
            rollbackInputDraft(ev.id, ev.draftGen, ev.dragGen, undefined, true);
          }
          if (isSubmitPress) unlockSubmitIfIdle();
          continue;
        }
        for (const act of applied.actions) {
          if (act.kind === "submit") emittedSubmit = true;
          await dispatchAction(act, gen, ev.userAction);
        }
      }
      if (isSubmitPress && !emittedSubmit && gen === sessionGen) {
        unlockSubmitIfIdle();
      }
      if (ev.kind === "end") {
        // Verify host actually acknowledged this exact end draftGen; otherwise rollback & cancel submit.
        const stillDraft = drafts.get(ev.id);
        if (
          stillDraft &&
          stillDraft.draftGen === ev.draftGen &&
          stillDraft.eventSeq !== null &&
          stillDraft.eventSeq > lastThroughEvent
        ) {
          rollbackInputDraft(
            ev.id,
            ev.draftGen,
            ev.dragGen,
            {
              stage: "ui.event",
              code: "E_UNCONFIRMED_DRAFT",
              reason: `host did not confirm end event ${stillDraft.eventSeq} for "${ev.id}"`,
            },
            true,
          );
        } else if (ev.dragGen !== undefined) {
          releaseDragIfActive(ev.id, ev.dragGen);
        }
      }
    }
  };

  const flushPendingSliderValues = () => {
    for (const [id, timer] of sliderTimers.entries()) {
      clearTimeout(timer);
      sliderTimers.delete(id);
      const pending = pendingSliderEvents.get(id);
      pendingSliderEvents.delete(id);
      if (pending) {
        eventQueue.push(pending);
      }
    }
  };

  const openSession = (opts?: {
    sid?: string;
    allow?: AllowedTool[];
    summaryText?: string;
    uiSessionId?: string;
    surfaceId?: string;
    presentationSeq?: number;
    originKind?: IuiOriginKind;
    taskId?: string;
  }): { sid: string; epoch: string } => {
    if (sid && epoch) {
      close("replaced", opts?.presentationSeq !== undefined);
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
    activeUiSessionId = opts?.uiSessionId ?? null;
    activeSurfaceId = opts?.surfaceId ?? null;
    activePresentationSeq = opts?.presentationSeq ?? null;
    if (activePresentationSeq !== null && activePresentationSeq > highestSeenSeq) {
      highestSeenSeq = activePresentationSeq;
    }
    activeOriginKind = opts?.originKind ?? null;
    activeOriginTaskId = opts?.taskId ?? null;
    originReadySig.set(
      activeOriginKind !== "text" ||
        !activeOriginTaskId ||
        finishedTaskIds.has(activeOriginTaskId),
    );
    activeSessionSig.set(true);
    currentAttempt = 0;
    lastWaterlineBytes = 0;
    lastWaterlinePhase = "begin";
    waterlineEofSent = false;
    awaitingRepairFinal = false;
    sourceEofAttempt = null;
    nextEventSeq = 1;
    nextDraftGen = 1;
    nextDragGen = 1;
    lastAcceptedRev = 0;
    lastThroughEvent = 0;
    readOffset = 0;
    readActiveGen = null;
    pendingWaterline = null;
    clearFailureCloseTimer();
    eventQueue.length = 0;
    drafts.clear();
    activeDragGens.clear();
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
        ...headerMeta(),
      });
    } catch {}
    return { sid: reply.sid, epoch: reply.epoch };
  };

  const handleAvailable = (event: IuiAvailableEvent) => {
    if (disposed || !event || event.type !== "iui.available") return;
    const seq = event.presentationSeq;
    if (closedSeqs.has(seq)) return;
    if (activePresentationSeq !== null && seq < activePresentationSeq) return;
    if (activePresentationSeq === null && seq < highestSeenSeq) return;

    if (event.phase === "failed" || event.phase === "closed") {
      recordClosedSeq(seq);
      if (seq > highestSeenSeq) highestSeenSeq = seq;
      if (activePresentationSeq === seq) {
        if (event.phase === "failed" && event.error) {
          errorSig.set(event.error);
          if (visibleSig()) {
            phaseSig.set("failed");
            if (failureCloseTimer) clearTimeout(failureCloseTimer);
            const gen = sessionGen;
            failureCloseTimer = setTimeout(() => {
              if (gen === sessionGen && activePresentationSeq === seq) {
                close("remote_failed", true);
              }
            }, 2000);
            return;
          }
        }
        close(event.phase === "failed" ? "remote_failed" : "remote_closed", true);
      }
      return;
    }

    if (activePresentationSeq === null || seq > activePresentationSeq) {
      try {
        openSession({
          sid: event.sid,
          allow: event.allow,
          summaryText: event.summaryText,
          uiSessionId: event.uiSessionId,
          surfaceId: event.surfaceId,
          presentationSeq: seq,
          originKind: event.originKind,
          taskId: event.taskId,
        });
      } catch (err) {
        recordClosedSeq(seq);
        if (seq > highestSeenSeq) highestSeenSeq = seq;
        errorSig.set(asFailure("ui.open", "E_OPEN_FAILED", err));
        return;
      }
    }

    if (event.attempt < currentAttempt) return;

    if (event.phase === "repair") {
      if (currentAttempt === 1 && lastWaterlinePhase === "repair") return;
      clearFailureCloseTimer();
      currentAttempt = 1;
      readOffset = 0;
      lastWaterlineBytes = 0;
      waterlineEofSent = false;
      awaitingRepairFinal = true;
      sourceEofAttempt = null;
      isFinalSig.set(false);
      pendingWaterline = null;
      lastWaterlinePhase = "repair";
      errorSig.set(null);
      if (!submittingSig()) phaseSig.set("repairing");
      try {
        void ports.report?.({
          sid: event.sid,
          attempt: 1,
          kind: "attached",
          rev: lastAcceptedRev,
          ...headerMeta(),
        });
      } catch {}
      if (event.bytes > 0) {
        lastWaterlineBytes = event.bytes;
        notifyWaterline(1, event.bytes, false);
      }
      return;
    }

    if (event.phase === "begin") {
      if (event.attempt === currentAttempt && lastWaterlinePhase === "begin" && event.bytes > 0) {
        lastWaterlineBytes = Math.max(lastWaterlineBytes, event.bytes);
        notifyWaterline(event.attempt, lastWaterlineBytes, false);
      }
      return;
    }

    if (event.attempt > currentAttempt) {
      currentAttempt = event.attempt;
      readOffset = 0;
      lastWaterlineBytes = 0;
      waterlineEofSent = false;
      awaitingRepairFinal = event.attempt === 1;
      sourceEofAttempt = null;
      isFinalSig.set(false);
      pendingWaterline = null;
      if (event.attempt === 1 && !submittingSig()) phaseSig.set("repairing");
    }

    if (event.phase === "stream") {
      if (waterlineEofSent && event.attempt === currentAttempt) return;
      if (event.attempt === currentAttempt && event.bytes < lastWaterlineBytes) return;
      lastWaterlineBytes = Math.max(lastWaterlineBytes, event.bytes);
      lastWaterlinePhase = "stream";
      notifyWaterline(event.attempt, lastWaterlineBytes, false);
      return;
    }

    if (event.phase === "eof") {
      const nextBytes = Math.max(lastWaterlineBytes, event.bytes);
      lastWaterlineBytes = nextBytes;
      lastWaterlinePhase = "eof";
      notifyWaterline(event.attempt, nextBytes, true);
    }
  };

  const getSnapshotToken = (): IuiSnapshotToken => ({
    gen: sessionGen,
    highestSeq: highestSeenSeq,
    uiSessionId: activeUiSessionId,
    surfaceId: activeSurfaceId,
  });

  const reconcileCurrent = (
    uiSessionId: string,
    surfaceId: string,
    event: IuiAvailableEvent | null,
    requestedToken?: IuiSnapshotToken,
  ) => {
    if (disposed) return;
    if (requestedToken) {
      // Drop stale `iui.current` replies (including null) if a newer session or seq arrived while in flight.
      if (
        sessionGen !== requestedToken.gen ||
        highestSeenSeq > requestedToken.highestSeq
      ) {
        return;
      }
    }
    if (!event) {
      if (
        activeSessionSig() &&
        activeUiSessionId === uiSessionId &&
        activeSurfaceId === surfaceId
      ) {
        close("current_empty", true);
      }
      return;
    }
    if (event.uiSessionId !== uiSessionId || event.surfaceId !== surfaceId) return;
    handleAvailable(event);
  };

  const markOriginTaskDone = (taskId: string | undefined, succeeded = true) => {
    if (!taskId) return;
    if (!succeeded) {
      if (activeOriginKind === "text" && activeOriginTaskId === taskId) {
        originReadySig.set(false);
        close("origin_task_failed", true);
      }
      return;
    }
    recordFinishedTask(taskId);
    if (activeOriginKind === "text" && activeOriginTaskId === taskId) {
      originReadySig.set(true);
    }
  };

  const resetSurface = (reason = "surface_reset") => {
    if (sid || activeSessionSig()) {
      close(reason, true);
    }
    // Clear tombstones AFTER close() so restarting at presentationSeq=1 is never blocked by the old session.
    closedSeqs.clear();
    finishedTaskIds.clear();
    highestSeenSeq = 0;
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
      if (eof) sourceEofAttempt = attempt;
      const res = await sendStep({ kind: "source", attempt, offset, chunk, eof }, gen);
      if (!res) return;
      if (!res.ok) {
        if (eof && sourceEofAttempt === attempt) sourceEofAttempt = null;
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
    if (readActiveGen === sessionGen || !ports.read || !sid) return;
    const gen = sessionGen;
    readActiveGen = gen;
    try {
      while (pendingWaterline && gen === sessionGen && sid && ports.read) {
        const target = pendingWaterline;
        if (target.attempt < currentAttempt) {
          pendingWaterline = null;
          break;
        }
        if (target.attempt !== currentAttempt) {
          currentAttempt = target.attempt;
          readOffset = 0;
          waterlineEofSent = false;
          sourceEofAttempt = null;
        }
        if (waterlineEofSent && target.attempt === currentAttempt) {
          pendingWaterline = null;
          break;
        }
        if (readOffset >= target.bytes && !target.eof) break;
        const slice = await ports.read({
          sid,
          attempt: target.attempt,
          offset: readOffset,
          ...headerMeta(),
        });
        if (gen !== sessionGen || target.attempt !== currentAttempt) {
          continue;
        }
        const isDone = Boolean(slice.eof);
        await pushSource(target.attempt, slice.offset, slice.chunk, isDone);
        if (gen !== sessionGen || target.attempt !== currentAttempt) {
          continue;
        }
        readOffset = Math.max(readOffset, slice.next);
        if (isDone) {
          waterlineEofSent = true;
          if (
            pendingWaterline &&
            pendingWaterline.attempt === target.attempt &&
            pendingWaterline.bytes <= Math.max(target.bytes, slice.next)
          ) {
            pendingWaterline = null;
          }
          break;
        }
        if (slice.next <= slice.offset) break;
      }
    } catch (err) {
      if (gen === sessionGen && sid) {
        // Stop pump before reconciling via `iui.current` so transient read failures do not busy-loop.
        pendingWaterline = null;
        const failure = asFailure("ui.read", "E_READ_FAILED", err);
        errorSig.set(failure);
        if (ports.onReadError) {
          ports.onReadError({
            sid,
            ...headerMeta(),
            error: failure,
          });
        } else {
          handleFailure(failure, gen);
        }
      }
    } finally {
      if (readActiveGen === gen) {
        readActiveGen = null;
        if (
          pendingWaterline &&
          gen === sessionGen &&
          sid &&
          !waterlineEofSent &&
          (pendingWaterline.eof || readOffset < pendingWaterline.bytes)
        ) {
          void driveWaterline();
        }
      }
    }
  };

  const notifyWaterline = (attempt: 0 | 1, bytes: number, eof: boolean) => {
    if (!sid) return;
    if (attempt < currentAttempt) return;
    if (
      pendingWaterline &&
      pendingWaterline.attempt === attempt &&
      pendingWaterline.bytes > bytes &&
      !eof
    ) {
      return;
    }
    pendingWaterline = {
      attempt,
      bytes:
        pendingWaterline && pendingWaterline.attempt === attempt
          ? Math.max(pendingWaterline.bytes, bytes)
          : bytes,
      eof: Boolean(
        eof || (pendingWaterline && pendingWaterline.attempt === attempt && pendingWaterline.eof),
      ),
    };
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
        ...headerMeta(),
      });
    } catch {}
  };

  const selectionSummary = (): string => {
    void draftVersionSig();
    void projection.rev();
    const inputs = projection.getVisibleInputs();
    if (inputs.length === 0) return t("iuiNoSelections");
    const parts: string[] = [];
    for (const inp of inputs) {
      // Touch per-node slot props signal so button-driven state changes refresh summary immediately.
      void projection.getSlot(inp.id)?.props();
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

  const stopRevoked = host.onRevoked?.((payloadJson) => {
    if (disposed || !sid || !epoch) return;
    const parsed = parseStrictJson(payloadJson);
    if (!parsed.ok || !parsed.value || typeof parsed.value !== "object") return;
    const payload = parsed.value as { sid?: unknown; epoch?: unknown; reason?: unknown };
    if (payload.sid !== sid || payload.epoch !== epoch) return;
    const reason =
      typeof payload.reason === "string" && payload.reason.length > 0
        ? payload.reason
        : "system_pressure";
    const failure: UiFailure = { stage: "ui.pressure", code: "E_SYSTEM_PRESSURE", reason };
    errorSig.set(failure);
    reportError(failure);
    options?.onNotice?.(t("iuiSystemPressure"));
    close(`pressure_${reason}`);
  });

  return {
    hasActiveSession: () => activeSessionSig(),
    visible: () => visibleSig(),
    phase: () => phaseSig(),
    title: () => titleSig(),
    isFinal: () => isFinalSig(),
    canSubmit: () => isFinalSig() && !awaitingRepairFinal && !submittingSig() && originReadySig(),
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
      const draftGen = nextDraftGen++;
      const existingDraft = drafts.get(id);
      const isContinuation = draggingIdSig() === id && existingDraft?.dragging === true;
      const dragGen =
        isContinuation && activeDragGens.has(id) ? activeDragGens.get(id)! : nextDragGen++;
      const ev = captureQueuedEvent(id, "change", value, draftGen, dragGen);
      if (!ev) return;
      activeDragGens.set(id, dragGen);
      draggingIdSig.set(id);
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      drafts.set(id, {
        id,
        nodeType: "Slider",
        draftGen,
        value,
        eventSeq: null,
        eventDraftGen: null,
        eventKind: null,
        dragging: true,
        endFailed: false,
      });
      bumpDrafts();
      pendingSliderEvents.set(id, ev);
      if (sliderTimers.has(id)) return;
      const gen = sessionGen;
      const timer = setTimeout(() => {
        sliderTimers.delete(id);
        const latest = pendingSliderEvents.get(id);
        pendingSliderEvents.delete(id);
        if (gen !== sessionGen || !latest) return;
        eventQueue.push(latest);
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
      pendingSliderEvents.delete(id);
      const draftGen = nextDraftGen++;
      const existingDraft = drafts.get(id);
      const isContinuation = draggingIdSig() === id && existingDraft?.dragging === true;
      const dragGen =
        isContinuation && activeDragGens.has(id) ? activeDragGens.get(id)! : nextDragGen++;
      activeDragGens.set(id, dragGen);
      const ev = captureQueuedEvent(id, "end", value, draftGen, dragGen);
      if (!ev) {
        // Even if the dragged control vanished before release, only unfreeze using this dragGen.
        rollbackInputDraft(id, undefined, dragGen, undefined, true);
        releaseDragIfActive(id, dragGen);
        return;
      }
      drafts.set(id, {
        id,
        nodeType: "Slider",
        draftGen,
        value,
        eventSeq: null,
        eventDraftGen: null,
        eventKind: null,
        dragging: false,
        endFailed: false,
      });
      bumpDrafts();
      eventQueue.push(ev);
      void enqueueTask(drainEventQueue);
    },
    onSwitchChange(id, checked) {
      if (!sid) return;
      const draftGen = nextDraftGen++;
      const ev = captureQueuedEvent(id, "change", checked, draftGen);
      if (!ev) return;
      drafts.set(id, {
        id,
        nodeType: "Switch",
        draftGen,
        value: checked,
        eventSeq: null,
        eventDraftGen: null,
        eventKind: null,
        dragging: false,
        endFailed: false,
      });
      bumpDrafts();
      eventQueue.push(ev);
      void enqueueTask(drainEventQueue);
    },
    onSegmentChange(id, value) {
      if (!sid) return;
      const draftGen = nextDraftGen++;
      const ev = captureQueuedEvent(id, "change", value, draftGen);
      if (!ev) return;
      drafts.set(id, {
        id,
        nodeType: "Segments",
        draftGen,
        value,
        eventSeq: null,
        eventDraftGen: null,
        eventKind: null,
        dragging: false,
        endFailed: false,
      });
      bumpDrafts();
      eventQueue.push(ev);
      void enqueueTask(drainEventQueue);
    },
    onButtonPress(id) {
      if (!sid) return;
      const slot = projection.getSlot(id);
      if (!slot || slot.type !== "Button" || Boolean((slot.props() as ButtonProps).disabled)) {
        return;
      }
      // Capture real user gesture token synchronously at press time (never forge on async dequeue).
      const capturedUserAction = options?.captureUserAction?.();
      const ev = captureQueuedEvent(id, "press", undefined, undefined, undefined, capturedUserAction);
      if (!ev) return;
      if (ev.buttonSemantics?.actionKind === "submit") {
        if (!isFinalSig() || awaitingRepairFinal || submittingSig() || !originReadySig()) return;
        const failedDraft = [...drafts.values()].find((d) => d.nodeType === "Slider" && d.endFailed);
        if (failedDraft) {
          errorSig.set({
            stage: "ui.submit",
            code: "E_SLIDER_END_FAILED",
            reason: `slider end failed for ${failedDraft.id}`,
          });
          return;
        }
        // Lock submit synchronously on first click before flushing pending slider events.
        submittingSig.set(true);
        phaseSig.set("submitting");
        flushPendingSliderValues();
        eventQueue.push(ev);
        void enqueueTask(drainEventQueue);
        return;
      }
      eventQueue.push(ev);
      void enqueueTask(drainEventQueue);
    },
    noteActivity,
    close,
    reportRenderError(error) {
      if (
        error &&
        typeof error === "object" &&
        "stage" in error &&
        "code" in error &&
        "reason" in error
      ) {
        handleFailure(error as UiFailure, sessionGen);
        return;
      }
      handleFailure(makeNativeRenderFailure(error), sessionGen);
    },
    openSession,
    handleAvailable,
    getSnapshotToken,
    reconcileCurrent,
    markOriginTaskDone,
    resetSurface,
    pushSource,
    notifyWaterline,
    setSummaryText: (text) => summaryTextSig.set(text),
    setPorts: (next) => {
      ports = next;
    },
    dispose() {
      disposed = true;
      try {
        stopRevoked?.();
      } catch {}
      close("dispose");
      try {
        host.dispose?.();
      } catch {}
    },
  };
}
