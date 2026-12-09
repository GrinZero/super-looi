export interface TimeoutError extends Error {
  stage: string;
  code: string;
}

export function createTimeoutError(
  stage: string,
  message: string,
  code = "ETIMEDOUT",
): TimeoutError {
  return Object.assign(new Error(message), { stage, code });
}

/**
 * Races `promise` against a hard timeout without altering non-timeout errors.
 * Underlying rejections propagate untouched; only timer expiry rejects with `onTimeout()`.
 */
export async function raceWithTimeout<T>(
  promise: Promise<T> | T,
  timeoutMs: number,
  onTimeout: () => Error,
): Promise<T> {
  const wrapped = Promise.resolve(promise);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return wrapped;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  wrapped.catch(() => {});
  try {
    return await Promise.race([
      wrapped,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(onTimeout());
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface ComposedTimeoutSignal {
  readonly signal: AbortSignal;
  readonly timedOut: () => boolean;
  readonly resetTimer: (nextTimeoutMs?: number) => void;
  readonly clearTimer: () => void;
  readonly cleanup: () => void;
}

/**
 * Composes an optional caller `AbortSignal` with a wall-clock timeout so fetch/stream
 * callers can distinguish genuine timeouts from caller-initiated aborts.
 */
export function composeTimeoutSignal(
  timeoutMs: number,
  parentSignal?: AbortSignal,
): ComposedTimeoutSignal {
  const controller = new AbortController();
  let didTimeout = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const armTimer = (ms: number) => {
    clearTimer();
    if (!controller.signal.aborted && Number.isFinite(ms) && ms > 0) {
      timer = setTimeout(() => {
        timer = undefined;
        if (controller.signal.aborted) return;
        didTimeout = true;
        controller.abort(createTimeoutError("timeout", `Operation timed out after ${ms}ms`));
      }, ms);
    }
  };

  const onParentAbort = () => {
    clearTimer();
    if (!controller.signal.aborted) {
      controller.abort(parentSignal?.reason);
    }
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  armTimer(timeoutMs);

  return {
    signal: controller.signal,
    timedOut: () => didTimeout,
    resetTimer: (nextTimeoutMs = timeoutMs) => armTimer(nextTimeoutMs),
    clearTimer,
    cleanup: () => {
      clearTimer();
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
}
