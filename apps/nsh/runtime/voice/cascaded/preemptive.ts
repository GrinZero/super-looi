import type { CascadedLlmTurnResult } from "./llm-turn.js";

const HYPOTHESIS_STRIP_RE = /[\s\p{P}~～]+/gu;

/** Normalizes ASR text by lowercasing and stripping whitespace plus Chinese/ASCII punctuation. */
export function normalizeHypothesisText(text: string): string {
  return text.toLowerCase().replace(HYPOTHESIS_STRIP_RE, "");
}

export interface PreemptiveLaunchContext {
  readonly signal: AbortSignal;
  readonly deferToolCallsUntil: Promise<"proceed" | "abort">;
  readonly onTextDelta: (delta: string) => void;
}

export type PreemptiveResolveResult =
  | {
      readonly matched: true;
      readonly bufferedDeltas: readonly string[];
      readonly resultPromise: Promise<CascadedLlmTurnResult>;
      readonly controller: AbortController;
      /**
       * Attaches a listener for live deltas emitted *after* `resolve()` returned (replaying any gap
       * deltas buffered between `resolve()` and `attachDeltaListener()`). Callers must consume
       * `bufferedDeltas` first; `attachDeltaListener()` never re-emits `bufferedDeltas`.
       */
      readonly attachDeltaListener: (cb: (delta: string) => void) => void;
    }
  | { readonly matched: false };

interface ActiveSpeculativeRun {
  readonly hypothesis: string;
  readonly normalizedHypothesis: string;
  readonly snapshot?: readonly unknown[];
  readonly controller: AbortController;
  readonly buffered: string[];
  resultPromise: Promise<CascadedLlmTurnResult>;
  readonly settleGate: (decision: "proceed" | "abort") => void;
  readonly setListener: (cb: (delta: string) => void) => void;
  closed: boolean;
}

function snapshotsMatch(a: readonly unknown[] | undefined, b: readonly unknown[] | undefined): boolean {
  if (a === undefined && b === undefined) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Manages a single speculative LLM turn launched from a streaming Zipformer endpoint hypothesis,
 * gating any tool side effects behind `deferToolCallsUntil` until final ASR confirms equality.
 */
export class PreemptiveTurnManager {
  private active?: ActiveSpeculativeRun;

  get activeHypothesis(): string | undefined {
    return this.active?.hypothesis;
  }

  /** Cancels any active speculative run and starts a new one buffering deltas until attached. */
  start(
    hypothesis: string,
    launch: (ctx: PreemptiveLaunchContext) => Promise<CascadedLlmTurnResult>,
    snapshot?: readonly unknown[],
  ): void {
    this.cancel();
    const normalizedHypothesis = normalizeHypothesisText(hypothesis);
    if (!normalizedHypothesis) return;

    const controller = new AbortController();
    let resolveGate!: (decision: "proceed" | "abort") => void;
    let gateSettled = false;
    const deferToolCallsUntil = new Promise<"proceed" | "abort">((resolve) => {
      resolveGate = resolve;
    });
    const settleGate = (decision: "proceed" | "abort") => {
      if (gateSettled) return;
      gateSettled = true;
      resolveGate(decision);
    };

    const buffered: string[] = [];
    let listener: ((delta: string) => void) | undefined;
    const run: ActiveSpeculativeRun = {
      hypothesis,
      normalizedHypothesis,
      snapshot,
      controller,
      buffered,
      resultPromise: undefined as unknown as Promise<CascadedLlmTurnResult>,
      settleGate,
      setListener: (cb) => {
        listener = cb;
        for (const gapDelta of buffered.splice(0)) {
          cb(gapDelta);
        }
      },
      closed: false,
    };

    const onTextDelta = (delta: string): void => {
      if (run.closed || controller.signal.aborted) return;
      if (listener) listener(delta);
      else buffered.push(delta);
    };

    let resultPromise: Promise<CascadedLlmTurnResult>;
    try {
      resultPromise = launch({
        signal: controller.signal,
        deferToolCallsUntil,
        onTextDelta,
      });
    } catch (error) {
      resultPromise = Promise.reject(error);
    }
    // Avoid unhandled rejection if a speculative run aborts on cancel or hypothesis mismatch.
    void resultPromise.catch(() => {});

    run.resultPromise = resultPromise;
    this.active = run;
  }

  /**
   * Resolves the active speculative run against `finalText`.
   * On normalized non-empty match: opens the tool gate (`"proceed"`), returns `bufferedDeltas`
   * captured up to this call, and exposes `attachDeltaListener(cb)` for gap + live future deltas
   * (without re-emitting `bufferedDeltas`).
   * On mismatch: settles the gate with `"abort"`, aborts the controller, and returns `{ matched: false }`.
   */
  resolve(finalText: string, expectedSnapshot?: readonly unknown[]): PreemptiveResolveResult {
    const run = this.active;
    if (!run) return { matched: false };
    this.active = undefined;

    const normalizedFinal = normalizeHypothesisText(finalText);
    if (!normalizedFinal || normalizedFinal !== run.normalizedHypothesis || !snapshotsMatch(run.snapshot, expectedSnapshot)) {
      run.closed = true;
      run.settleGate("abort");
      run.controller.abort();
      return { matched: false };
    }

    const bufferedDeltas = run.buffered.splice(0);
    run.settleGate("proceed");
    return {
      matched: true,
      bufferedDeltas,
      resultPromise: run.resultPromise,
      controller: run.controller,
      attachDeltaListener: (cb) => {
        run.setListener(cb);
      },
    };
  }

  /** Aborts any active speculative run and resolves its deferred tool gate with `"abort"`. */
  cancel(): void {
    const run = this.active;
    if (!run) return;
    this.active = undefined;
    run.closed = true;
    run.settleGate("abort");
    run.controller.abort();
  }
}
