import { token, type CanvasRenderingContext2D } from "nsh";
import { resolveFaceExpressionRecipe, type FaceGlyphKind, type MouthSpec } from "../../ui/face-recipes";
import {
  clamp,
  lerp,
  mixTintPalette,
  resolveTintPalette,
  type TintPalette,
  type TokenResolver,
} from "../../ui/face/palette";
import {
  drawStageAmbientBackdrop,
  normalizeBlinkProgress,
  type FaceInsets,
  type FaceVisualState,
} from "../../ui/RobotFace";
import { drawExtraGlyph } from "./glyphs-extra";
import { drawPrimaryGlyph } from "./glyphs-primary";
import { computeAmbientKinematics } from "./shapes";
import {
  drawTransitionBrow,
  drawTransitionEye,
  drawTransitionMouth,
} from "./transition-features";

const ZERO_INSETS: FaceInsets = { top: 0, right: 0, bottom: 0, left: 0 };

function drawGlyph(
  cx: CanvasRenderingContext2D,
  glyph: FaceGlyphKind,
  eyeCenters: ReadonlyArray<{ x: number; y: number; scale: number }>,
  ambientOpacity: number,
  palette: TintPalette,
  resolveToken: TokenResolver,
  timeSec = 0,
): void {
  cx.save();
  cx.globalAlpha = ambientOpacity;
  cx.lineCap = "round";
  cx.lineJoin = "round";
  if (!drawPrimaryGlyph(cx, glyph, eyeCenters, ambientOpacity, palette, resolveToken, timeSec)) {
    drawExtraGlyph(cx, glyph, eyeCenters, ambientOpacity, palette, resolveToken, timeSec);
  }
  cx.restore();
}

/**
 * Pure deterministic renderer for the 620 x 340 OLED face coordinate space.
 * Zero pupils, zero specular white highlights, and zero raw hex literals.
 */
export function drawRobotFace(
  cx: CanvasRenderingContext2D,
  size: { width: number; height: number },
  state: FaceVisualState,
  shift: { dx: number; dy: number },
  resolveToken: TokenResolver = token,
  insets: FaceInsets = ZERO_INSETS,
  timeSec = 0,
): void {
  drawRobotFaceTransition(
    cx,
    size,
    state,
    state,
    1,
    shift,
    resolveToken,
    insets,
    timeSec,
  );
}

/**
 * Pure transition renderer interpolating continuously between `fromState` and `toState`
 * across `progress` in [0, 1] (kinematic eye/brow/eyelid/mouth glide + micro-blink shape morph),
 * plus optional `timeSec` for continuous ambient micro-animations.
 */
export function drawRobotFaceTransition(
  cx: CanvasRenderingContext2D,
  size: { width: number; height: number },
  fromState: FaceVisualState,
  toState: FaceVisualState,
  progress: number,
  shift: { dx: number; dy: number },
  resolveToken: TokenResolver = token,
  insets: FaceInsets = ZERO_INSETS,
  timeSec = 0,
  skipBackdrop = false,
): void {
  const u = clamp(progress, 0, 1);
  const safeTime = Number.isFinite(timeSec) && timeSec > 0 ? timeSec : 0;
  const fromRecipe = resolveFaceExpressionRecipe(fromState.expression);
  const toRecipe = resolveFaceExpressionRecipe(toState.expression);
  const fromKin = computeAmbientKinematics(fromState.expression, safeTime);
  const toKin =
    fromState.expression === toState.expression
      ? fromKin
      : computeAmbientKinematics(toState.expression, safeTime);

  const fromTint = fromRecipe.tint ?? "warm";
  const toTint = toRecipe.tint ?? "warm";
  const fromPalette = resolveTintPalette(fromTint, resolveToken);
  const toPalette =
    fromTint === toTint ? fromPalette : resolveTintPalette(toTint, resolveToken);
  const palette = fromTint === toTint ? toPalette : mixTintPalette(fromPalette, toPalette, u);

  const fromAmbient = clamp(fromRecipe.ambientOpacity ?? 1, 0.1, 1);
  const toAmbient = clamp(toRecipe.ambientOpacity ?? 1, 0.1, 1);
  const ambientOpacity = lerp(fromAmbient, toAmbient, u);

  const fromBlink = normalizeBlinkProgress(fromState);
  const toBlink = normalizeBlinkProgress(toState);
  const blink = lerp(fromBlink, toBlink, u);

  const fromGazeX = clamp(fromState.gaze.x, -1, 1);
  const toGazeX = clamp(toState.gaze.x, -1, 1);
  const gazeX = lerp(fromGazeX, toGazeX, u);

  const fromGazeY = -clamp(fromState.gaze.y, -1, 1);
  const toGazeY = -clamp(toState.gaze.y, -1, 1);
  const gazeY = lerp(fromGazeY, toGazeY, u);

  const shiftX = clamp(shift.dx, -6, 6);
  const shiftY = clamp(shift.dy, -6, 6);
  const faceWidth = Math.max(0, size.width - insets.left - insets.right);
  const faceHeight = Math.max(0, size.height - insets.top - insets.bottom);
  const faceCenterX = insets.left + faceWidth / 2;
  const faceCenterY = insets.top + faceHeight / 2;
  const scale = Math.max(
    0.01,
    Math.min(1.08, (faceWidth - 32) / 620, (faceHeight - 80) / 340),
  );

  cx.clearRect(0, 0, size.width, size.height);

  if (!skipBackdrop) {
    drawStageAmbientBackdrop(cx, size, resolveToken, insets);
  }

  // 3. 620 x 340 safe-area-centered face coordinate space
  cx.save();
  cx.translate(
    faceCenterX - 310 * scale + shiftX,
    faceCenterY - 170 * scale + shiftY,
  );
  cx.scale(scale, scale);

  const eyeCenters: Array<{ x: number; y: number; scale: number }> = [
    { x: 130, y: 158, scale: 1 },
    { x: 490, y: 158, scale: 1 },
  ];
  for (let index = 0; index < 2; index++) {
    const fSpec = fromRecipe.eyes[index];
    const tSpec = toRecipe.eyes[index];
    const anchorX = index === 0 ? 130 : 490;
    const fDx = (fSpec.dx ?? 0) + fromKin.eyeDx[index];
    const tDx = (tSpec.dx ?? 0) + toKin.eyeDx[index];
    const fDy = (fSpec.dy ?? 0) + fromKin.eyeDy[index];
    const tDy = (tSpec.dy ?? 0) + toKin.eyeDy[index];
    eyeCenters[index] = {
      x: anchorX + gazeX * 10 + lerp(fDx, tDx, u),
      y: 158 + gazeY * 9 + lerp(fDy, tDy, u),
      scale: lerp(fSpec.scale ?? 1, tSpec.scale ?? 1, u),
    };
  }

  const fromGlyphSet = new Set<FaceGlyphKind>(fromRecipe.glyphs ?? []);
  const toGlyphSet = new Set<FaceGlyphKind>(toRecipe.glyphs ?? []);
  const allGlyphs = new Set<FaceGlyphKind>([
    ...(fromRecipe.glyphs ?? []),
    ...(toRecipe.glyphs ?? []),
  ]);

  const renderGlyphLayer = (underlay: boolean) => {
    for (const glyph of allGlyphs) {
      const isUnder = glyph === "blush" || glyph === "scan_trails";
      if (isUnder !== underlay) continue;
      const inFrom = fromGlyphSet.has(glyph);
      const inTo = toGlyphSet.has(glyph);
      let gAlpha = ambientOpacity;
      let offsetY = 0;
      let glyphPalette = palette;
      if (inFrom && !inTo) {
        const outT = clamp(u / 0.5, 0, 1);
        gAlpha = fromAmbient * (1 - outT);
        offsetY = -8 * outT;
        glyphPalette = fromPalette;
      } else if (!inFrom && inTo) {
        const inT = clamp((u - 0.24) / 0.76, 0, 1);
        gAlpha = toAmbient * inT;
        offsetY = 8 * (1 - inT);
        glyphPalette = toPalette;
      }
      if (gAlpha <= 0.005) continue;
      if (offsetY !== 0) {
        cx.save();
        cx.translate(0, offsetY);
        drawGlyph(cx, glyph, eyeCenters, gAlpha, glyphPalette, resolveToken, safeTime);
        cx.restore();
      } else {
        drawGlyph(cx, glyph, eyeCenters, gAlpha, glyphPalette, resolveToken, safeTime);
      }
    }
  };

  // 3b. Underlay glyphs (soft cheek blush & scan trails behind eyes)
  renderGlyphLayer(true);

  // 4. Dual eyes across the 5 orthogonal channels (continuous glide + shape morph)
  const isCoralBlend = (u < 0.5 ? fromTint : toTint) === "coral";
  for (let index = 0; index < 2; index++) {
    drawTransitionEye(
      cx,
      index,
      fromRecipe.eyes[index],
      toRecipe.eyes[index],
      eyeCenters[index].x,
      eyeCenters[index].y,
      eyeCenters[index].scale,
      fromBlink,
      toBlink,
      blink,
      fromAmbient,
      toAmbient,
      ambientOpacity,
      u,
      fromTint === "coral",
      toTint === "coral",
      isCoralBlend,
      fromPalette,
      toPalette,
      palette,
      safeTime,
    );
  }

  // 5. Expression mouth; glides continuously and squash-morphs across mouth kinds
  const fromMouthWithKin: MouthSpec =
    fromKin.mouthScale === 1
      ? fromRecipe.mouth
      : { ...fromRecipe.mouth, scale: (fromRecipe.mouth.scale ?? 1) * fromKin.mouthScale };
  const toMouthWithKin: MouthSpec =
    toKin.mouthScale === 1
      ? toRecipe.mouth
      : { ...toRecipe.mouth, scale: (toRecipe.mouth.scale ?? 1) * toKin.mouthScale };
  const mouthX =
    310 +
    gazeX * 4 +
    lerp(
      (fromRecipe.mouth.dx ?? 0) + fromKin.mouthDx,
      (toRecipe.mouth.dx ?? 0) + toKin.mouthDx,
      u,
    );
  const mouthY =
    263 +
    gazeY * 3 +
    lerp(
      (fromRecipe.mouth.dy ?? 0) + fromKin.mouthDy,
      (toRecipe.mouth.dy ?? 0) + toKin.mouthDy,
      u,
    );
  drawTransitionMouth(
    cx,
    fromMouthWithKin,
    toMouthWithKin,
    mouthX,
    mouthY,
    fromAmbient,
    toAmbient,
    ambientOpacity,
    u,
    fromPalette,
    toPalette,
    palette,
    safeTime,
  );

  // 6. Planar companion micro-glyphs (foreground layer)
  renderGlyphLayer(false);

  cx.restore();
}
