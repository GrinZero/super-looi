import { t } from "../i18n";
import {
  Canvas,
  computed,
  createMotion,
  effect,
  lifecycle,
  reduceMotion,
  safeArea,
  token,
  type CanvasRenderingContext2D,
} from "nsh";
import {
  FACE_EXPRESSION_RECIPES,
  resolveFaceExpressionRecipe,
  type FaceExpression,
  type FaceExpressionRecipe,
  type FaceGlyphKind,
} from "./face-recipes";
import { drawNativeAnimatedFace } from "./face/native-face-draw";
import { createNativeFaceMotion } from "./face/native-face-motion";
import { clamp, type FaceTokenKey, type TokenResolver } from "./face/palette";

export { FACE_EXPRESSION_RECIPES, type FaceExpression, type FaceExpressionRecipe };
export type { FaceTokenKey, TokenResolver };

export interface FaceVisualState {
  expression: FaceExpression;
  gaze: { x: number; y: number };
  blinkProgress: number;
}

export type FaceInsets = ReturnType<typeof safeArea>;

const ZERO_INSETS: FaceInsets = { top: 0, right: 0, bottom: 0, left: 0 };

const STATIC_GLYPHS: ReadonlySet<FaceGlyphKind> = new Set<FaceGlyphKind>([
  "blush",
  "glasses",
]);

/**
 * Returns true only for expressions with continuous idle micro-animations.
 * Resting & core conversational poses (`neutral`, `sleeping`, `privacy_shield`, `night_watch`, etc.)
 * return false so the JS ticker stops completely (0% JS CPU at rest).
 */
export function hasAmbientMotion(expression: FaceExpression): boolean {
  const recipe = resolveFaceExpressionRecipe(expression);
  for (const eye of recipe.eyes) {
    const shape = eye.shape ?? "orb";
    if (shape === "spiral" || shape === "heart" || shape === "star4") {
      return true;
    }
    if ((eye.rippleRings ?? 0) > 0) {
      return true;
    }
  }
  if (recipe.mouth.kind === "dots_3" || recipe.mouth.kind === "oval_yawn") {
    return true;
  }
  if (recipe.glyphs?.some((glyph) => !STATIC_GLYPHS.has(glyph))) {
    return true;
  }
  return expression === "laughing" || expression === "excited_bounce";
}

/**
 * Normalizes `blinkProgress` against the expression's eye shapes:
 * non-orb expressions (`sleeping`, `privacy_shield`, `deep_snore`, etc.) have `allowsBlink = false`
 * and may carry `blinkProgress = 1` from `RobotFaceController`, which must not bleed as an orb squash
 * when transitions are interpolated or interrupted mid-flight.
 */
export function normalizeBlinkProgress(state: FaceVisualState): number {
  const recipe = resolveFaceExpressionRecipe(state.expression);
  const allowsBlink = recipe.eyes.every((eye) => (eye.shape ?? "orb") === "orb");
  return allowsBlink ? clamp(state.blinkProgress, 0, 1) : 0;
}

/**
 * Renders the full-screen OLED ambient backdrop (39x21 subtle dot matrix + bottom horizon glow)
 * independently so MorphableStage keeps background depth anchored when LOOI's face scales/glides.
 */
export function drawStageAmbientBackdrop(
  cx: CanvasRenderingContext2D,
  size: { width: number; height: number },
  resolveToken: TokenResolver = token,
  insets: FaceInsets = ZERO_INSETS,
): void {
  const faceWidth = Math.max(0, size.width - insets.left - insets.right);
  const faceHeight = Math.max(0, size.height - insets.top - insets.bottom);
  const faceCenterX = insets.left + faceWidth / 2;

  cx.fillStyle = resolveToken("face-texture");
  for (let row = 0; row < 21; row++) {
    for (let col = 0; col < 39; col++) {
      cx.fillRect(
        ((col + 0.5) * size.width) / 39,
        ((row + 0.5) * size.height) / 21,
        1.4,
        1.4,
      );
    }
  }

  const horizonRadiusX = Math.min(220, size.width * 0.39);
  if (horizonRadiusX > 10) {
    cx.save();
    cx.translate(faceCenterX, insets.top + faceHeight);
    cx.scale(1, 28 / horizonRadiusX);
    const horizon = cx.createRadialGradient(0, 0, 0, 0, 0, horizonRadiusX);
    horizon.addColorStop(0, resolveToken("horizon-core"));
    horizon.addColorStop(0.48, resolveToken("horizon-mid"));
    horizon.addColorStop(1, resolveToken("horizon-zero"));
    cx.fillStyle = horizon;
    fillCircle(cx, 0, 0, horizonRadiusX);
    cx.restore();
  }
}

function fillCircle(
  cx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
): void {
  cx.beginPath();
  cx.arc(x, y, r, 0, Math.PI * 2);
  cx.fill();
}

/** The 620 x 340 OLED companion face driven by declarative 72-expression recipes.
 * All expression morphs, gaze tracking, blinks, and ambient micro-motions execute
 * on the OS UI thread via NSH native `AnimatedNode`s (zero JS ticks per frame). */
export function RobotFace(props: {
  active?: boolean;
  state: FaceVisualState;
  shift: { dx: number; dy: number };
  skipBackdrop?: boolean;
  insets?: FaceInsets;
}) {
  const pageActive = computed(() => props.active !== false);
  const breath = createMotion();
  const activeBreath = computed(() => {
    const recipe = resolveFaceExpressionRecipe(props.state.expression);
    return (
      pageActive() &&
      lifecycle() === "active" &&
      !reduceMotion() &&
      recipe.allowsBreath !== false
    );
  });
  effect(() => {
    if (activeBreath())
      void breath.play({
        keyframes: { opacity: [0.97, 1] },
        duration: 3100,
        direction: "alternate",
        iterations: "infinite",
        easing: "easeInOut",
      });
    else breath.reset();
    return () => breath.stop();
  });

  const motion = createNativeFaceMotion({
    expression: props.state.expression,
    gazeX: props.state.gaze.x,
    gazeY: props.state.gaze.y,
    blinkProgress: normalizeBlinkProgress(props.state),
    hasAmbient: hasAmbientMotion,
  });

  effect(() => {
    const active = pageActive() && lifecycle() === "active" && !reduceMotion();
    const state = props.state;
    motion.sync({
      active,
      expression: state.expression,
      gazeX: state.gaze.x,
      gazeY: state.gaze.y,
      blinkProgress: normalizeBlinkProgress(state),
    });
  });

  return (
    <Canvas
      testID="looi-face"
      accessibilityLabel={t("looisRoundeyeExpression")}
      role="image"
      class="absolute inset-0"
      style={{ minHeight: 180, opacity: breath.opacity, pointerEvents: "none" }}
      draw={(cx, size) => {
        if (!pageActive()) return;
        drawNativeAnimatedFace(
          cx,
          size,
          motion.scene(),
          motion.channels,
          props.shift,
          token,
          props.insets ?? safeArea(),
          props.skipBackdrop === true,
          drawStageAmbientBackdrop,
        );
      }}
    />
  );
}
