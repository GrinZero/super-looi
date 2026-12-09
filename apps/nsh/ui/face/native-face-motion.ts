import {
  Animated,
  cleanup,
  createAnimatedValue,
  Easing,
  signal,
  type Accessor,
  type AnimatedNode,
  type AnimatedValue,
  type CanvasNumber,
} from "nsh";
import type { FaceExpression } from "../face-recipes";
import { clamp } from "./palette";

export interface FaceTransitionScene {
  readonly from: FaceExpression;
  readonly to: FaceExpression;
  readonly transitioning: boolean;
  readonly ambientActive: boolean;
}

export interface NativeFaceChannels {
  readonly exprU: AnimatedValue;
  readonly gazeX: AnimatedValue;
  readonly gazeY: AnimatedValue;
  readonly blink: AnimatedValue;
  readonly ambientFast: AnimatedValue;
  readonly ambientSlow: AnimatedValue;
}

export interface NativeFaceMotionController {
  readonly scene: Accessor<FaceTransitionScene>;
  readonly channels: NativeFaceChannels;
  sync(input: {
    active: boolean;
    expression: FaceExpression;
    gazeX: number;
    gazeY: number;
    blinkProgress: number;
  }): void;
  dispose(): void;
}

const EXPR_TRANSITION_MS = 240;
const GAZE_TRANSITION_MS = 140;
const BLINK_STEP_MS = 36;
const AMBIENT_FAST_CYCLE_MS = 1800;
const AMBIENT_SLOW_CYCLE_MS = 3600;

/**
 * Four-channel native UI-thread motion controller for `RobotFace`:
 * - `exprU`: expression morph progress (0 -> 1), never interrupted by gaze or blink
 * - `gazeX` / `gazeY`: smooth orthogonal gaze glide (never triggers Canvas re-record)
 * - `blink`: crisp orthogonal blink channel (never triggers Canvas re-record)
 * - `ambientFast` / `ambientSlow`: native infinite loops active only for animated expressions
 */
export function createNativeFaceMotion(initial: {
  expression: FaceExpression;
  gazeX: number;
  gazeY: number;
  blinkProgress: number;
  hasAmbient: (expression: FaceExpression) => boolean;
}): NativeFaceMotionController {
  const exprU = createAnimatedValue(1);
  const gazeX = createAnimatedValue(clamp(initial.gazeX, -1, 1));
  const gazeY = createAnimatedValue(clamp(initial.gazeY, -1, 1));
  const blink = createAnimatedValue(clamp(initial.blinkProgress, 0, 1));
  const ambientFast = createAnimatedValue(0);
  const ambientSlow = createAnimatedValue(0);

  const scene = signal<FaceTransitionScene>({
    from: initial.expression,
    to: initial.expression,
    transitioning: false,
    ambientActive: false,
  });

  let currentFrom = initial.expression;
  let currentTo = initial.expression;
  let exprInFlight = false;
  let exprStartMs = 0;
  let exprGeneration = 0;

  let targetGazeX = clamp(initial.gazeX, -1, 1);
  let targetGazeY = clamp(initial.gazeY, -1, 1);
  let targetBlink = clamp(initial.blinkProgress, 0, 1);

  let ambientLoopRunning = false;
  let ambientGeneration = 0;
  let disposed = false;

  const stopAmbientLoops = () => {
    if (!ambientLoopRunning) return;
    ambientLoopRunning = false;
    ambientGeneration += 1;
    ambientFast.set(0);
    ambientSlow.set(0);
  };

  const ensureAmbientLoops = (shouldRun: boolean) => {
    if (!shouldRun) {
      stopAmbientLoops();
      return;
    }
    if (ambientLoopRunning || disposed) return;
    ambientLoopRunning = true;
    const gen = ++ambientGeneration;
    ambientFast.set(0);
    ambientSlow.set(0);
    void ambientFast
      .keyframes(
        [
          { offset: 0, value: 0, easing: "linear" },
          { offset: 1, value: 1, easing: "linear" },
        ],
        {
          duration: AMBIENT_FAST_CYCLE_MS,
          iterations: "infinite",
          easing: "linear",
        },
      )
      .catch(() => {
        if (ambientGeneration === gen) ambientLoopRunning = false;
      });
    void ambientSlow
      .keyframes(
        [
          { offset: 0, value: 0, easing: "linear" },
          { offset: 1, value: 1, easing: "linear" },
        ],
        {
          duration: AMBIENT_SLOW_CYCLE_MS,
          iterations: "infinite",
          easing: "linear",
        },
      )
      .catch(() => {
        if (ambientGeneration === gen) ambientLoopRunning = false;
      });
  };

  const sync: NativeFaceMotionController["sync"] = (input) => {
    if (disposed) return;
    const nextGazeX = clamp(input.gazeX, -1, 1);
    const nextGazeY = clamp(input.gazeY, -1, 1);
    const nextBlink = clamp(input.blinkProgress, 0, 1);

    if (!input.active) {
      exprGeneration += 1;
      exprInFlight = false;
      currentFrom = input.expression;
      currentTo = input.expression;
      targetGazeX = nextGazeX;
      targetGazeY = nextGazeY;
      targetBlink = nextBlink;
      exprU.set(1);
      gazeX.set(nextGazeX);
      gazeY.set(nextGazeY);
      blink.set(nextBlink);
      stopAmbientLoops();
      const prev = scene();
      if (
        prev.from !== input.expression ||
        prev.to !== input.expression ||
        prev.transitioning ||
        prev.ambientActive
      ) {
        scene.set({
          from: input.expression,
          to: input.expression,
          transitioning: false,
          ambientActive: false,
        });
      }
      return;
    }

    // Channel 1: Expression transition (completely independent of gaze & blink)
    if (input.expression !== currentTo) {
      const now = Date.now();
      const elapsedRatio = exprInFlight
        ? clamp((now - exprStartMs) / EXPR_TRANSITION_MS, 0, 1)
        : 1;
      const easedProgress = 1 - Math.pow(1 - elapsedRatio, 3);
      const startFrom =
        exprInFlight && easedProgress < 0.45 ? currentFrom : currentTo;
      const gen = ++exprGeneration;
      currentTo = input.expression;

      // Fast A -> B -> A reversal when still near A: settle cleanly without a no-op A -> A transition
      if (startFrom === input.expression) {
        currentFrom = input.expression;
        exprInFlight = false;
        const keepAmbient = initial.hasAmbient(currentTo);
        ensureAmbientLoops(keepAmbient);
        exprU.set(1);
        scene.set({
          from: currentTo,
          to: currentTo,
          transitioning: false,
          ambientActive: keepAmbient,
        });
      } else {
        currentFrom = startFrom;
        exprInFlight = true;
        exprStartMs = now;
        const transitionNeedsAmbient =
          initial.hasAmbient(startFrom) || initial.hasAmbient(input.expression);

        ensureAmbientLoops(transitionNeedsAmbient);
        exprU.set(0);
        scene.set({
          from: startFrom,
          to: input.expression,
          transitioning: true,
          ambientActive: transitionNeedsAmbient,
        });

        const settle = (resetToOne: boolean) => {
          if (disposed || exprGeneration !== gen) return;
          exprInFlight = false;
          currentFrom = currentTo;
          if (resetToOne) exprU.set(1);
          const keepAmbient = initial.hasAmbient(currentTo);
          ensureAmbientLoops(keepAmbient);
          scene.set({
            from: currentTo,
            to: currentTo,
            transitioning: false,
            ambientActive: keepAmbient,
          });
        };

        void exprU
          .timing(1, {
            duration: EXPR_TRANSITION_MS,
            easing: Easing.out(Easing.cubic),
          })
          .then((res) => settle(!res.finished))
          .catch(() => settle(true));
      }
    } else {
      // Expression unchanged: update ambient loop state if needed without touching exprU
      const needsAmbient = exprInFlight
        ? initial.hasAmbient(currentFrom) || initial.hasAmbient(currentTo)
        : initial.hasAmbient(currentTo);
      ensureAmbientLoops(needsAmbient);
      const prev = scene();
      if (prev.ambientActive !== needsAmbient) {
        scene.set({
          from: prev.from,
          to: prev.to,
          transitioning: prev.transitioning,
          ambientActive: needsAmbient,
        });
      }
    }

    // Channel 2: Orthogonal gaze glide (zero Canvas re-records)
    if (Math.abs(nextGazeX - targetGazeX) >= 0.002) {
      targetGazeX = nextGazeX;
      void gazeX.timing(nextGazeX, {
        duration: GAZE_TRANSITION_MS,
        easing: Easing.out(Easing.cubic),
      });
    }
    if (Math.abs(nextGazeY - targetGazeY) >= 0.002) {
      targetGazeY = nextGazeY;
      void gazeY.timing(nextGazeY, {
        duration: GAZE_TRANSITION_MS,
        easing: Easing.out(Easing.cubic),
      });
    }

    // Channel 3: Orthogonal blink (zero Canvas re-records)
    if (Math.abs(nextBlink - targetBlink) >= 0.002) {
      targetBlink = nextBlink;
      void blink.timing(nextBlink, {
        duration: BLINK_STEP_MS,
        easing: Easing.inOut(Easing.quad),
      });
    }
  };

  const dispose = () => {
    disposed = true;
    exprGeneration += 1;
    stopAmbientLoops();
    void exprU.stop();
    void gazeX.stop();
    void gazeY.stop();
    void blink.stop();
  };

  cleanup(dispose);

  return {
    scene,
    channels: {
      exprU,
      gazeX,
      gazeY,
      blink,
      ambientFast,
      ambientSlow,
    },
    sync,
    dispose,
  };
}

/** Constant-folded linear interpolation on a native `AnimatedNode` in `[0, 1]`. */
export function nativeLerp(
  u: AnimatedNode,
  from: number,
  to: number,
  transitioning: boolean,
): CanvasNumber {
  if (!transitioning || Math.abs(from - to) < 1e-4) return to;
  return u.interpolate({
    inputRange: [0, 1],
    outputRange: [from, to],
  });
}

/** Constant-folded color interpolation on a native `AnimatedNode` in `[0, 1]`. */
export function nativeColorLerp(
  u: AnimatedNode,
  from: string,
  to: string,
  transitioning: boolean,
): string | AnimatedNode {
  if (!transitioning || from === to) return to;
  return u.interpolate({
    inputRange: [0, 1],
    outputRange: [from, to],
  });
}

/** Constant-folded addition of `CanvasNumber` terms into a single native node or number. */
export function addCanvasNumbers(
  a: CanvasNumber,
  b: CanvasNumber,
): CanvasNumber {
  if (typeof a === "number" && typeof b === "number") return a + b;
  if (typeof a === "number") return a === 0 ? b : Animated.add(b as AnimatedNode, a);
  if (typeof b === "number") return b === 0 ? a : Animated.add(a, b);
  return Animated.add(a, b);
}

/** Constant-folded multiplication of `CanvasNumber` terms into a single native node or number. */
export function mulCanvasNumbers(
  a: CanvasNumber,
  b: CanvasNumber,
): CanvasNumber {
  if (typeof a === "number" && typeof b === "number") return a * b;
  if (typeof a === "number") {
    if (a === 0) return 0;
    if (a === 1) return b;
    return Animated.multiply(b as AnimatedNode, a);
  }
  if (typeof b === "number") {
    if (b === 0) return 0;
    if (b === 1) return a;
    return Animated.multiply(a, b);
  }
  return Animated.multiply(a, b);
}

/**
 * Shifts a normalized `[0, 1]` native loop cycle by `shift` using native `mod(1)`
 * so sawtooth wraps happen instantaneously on the UI thread with zero backwards interpolation.
 */
export function shiftNativeCycle(
  cycle: AnimatedNode,
  shift: number,
): AnimatedNode {
  const norm = ((shift % 1) + 1) % 1;
  return norm < 1e-4 ? cycle : cycle.add(norm).mod(1);
}

/**
 * Evaluates a smooth periodic wave `fn(phase)` across a normalized `[0, 1]` native
 * loop cycle using piecewise linear interpolation evaluated entirely on the UI thread.
 */
export function sampleNativeWave(
  cycle: AnimatedNode,
  samples: number,
  fn: (phase: number) => number,
): AnimatedNode {
  const count = Math.max(4, samples);
  const inputRange: number[] = [];
  const outputRange: number[] = [];
  for (let i = 0; i <= count; i++) {
    const p = i / count;
    inputRange.push(p);
    outputRange.push(fn(p));
  }
  return cycle.interpolate({ inputRange, outputRange });
}
