import type { CanvasRenderingContext2D } from "nsh";
import type { EyeSpec, MouthSpec } from "../../ui/face-recipes";
import { clamp, lerp, type TintPalette, type TokenResolver } from "../../ui/face/palette";
import { easeOutBack } from "./shapes";
import { drawBrow, drawEye, drawMouth } from "./static-features";

export function drawTransitionEye(
  cx: CanvasRenderingContext2D,
  index: number,
  fromSpec: EyeSpec,
  toSpec: EyeSpec,
  baseX: number,
  baseY: number,
  blendedScale: number,
  fromBlink: number,
  toBlink: number,
  blendedBlink: number,
  fromAmbient: number,
  toAmbient: number,
  blendedAmbient: number,
  u: number,
  fromCoral: boolean,
  toCoral: boolean,
  blendedCoral: boolean,
  fromPalette: TintPalette,
  toPalette: TintPalette,
  blendedPalette: TintPalette,
  timeSec: number,
): void {
  const fromShape = fromSpec.shape ?? "orb";
  const toShape = toSpec.shape ?? "orb";

  if (u >= 0.999) {
    drawEye(cx, index, toSpec, baseX, baseY, toBlink, toAmbient, toCoral, toPalette, 1, 1, timeSec);
    return;
  }
  if (u <= 0.001) {
    drawEye(cx, index, fromSpec, baseX, baseY, fromBlink, fromAmbient, fromCoral, fromPalette, 1, 1, timeSec);
    return;
  }

  if (fromShape === toShape) {
    // Interpolate continuous eye parameters (eyelid & brow) without blinking
    let eyelid: EyeSpec["eyelid"];
    if (fromSpec.eyelid || toSpec.eyelid) {
      const top = lerp(fromSpec.eyelid?.top ?? 0, toSpec.eyelid?.top ?? 0, u);
      const bottom = lerp(fromSpec.eyelid?.bottom ?? 0, toSpec.eyelid?.bottom ?? 0, u);
      const fromAngle = fromSpec.eyelid
        ? (fromSpec.eyelid.angleDeg ?? 0)
        : (toSpec.eyelid?.angleDeg ?? 0);
      const toAngle = toSpec.eyelid
        ? (toSpec.eyelid.angleDeg ?? 0)
        : (fromSpec.eyelid?.angleDeg ?? 0);
      if (top > 0.003 || bottom > 0.003) {
        eyelid = { top, bottom, angleDeg: lerp(fromAngle, toAngle, u) };
      }
    }

    const interpSpec: EyeSpec = {
      shape: toShape,
      scale: blendedScale,
      opacity: lerp(fromSpec.opacity ?? 1, toSpec.opacity ?? 1, u),
      eyelid,
      underArc: Boolean(fromSpec.underArc || toSpec.underArc),
      rippleRings: Math.max(fromSpec.rippleRings ?? 0, toSpec.rippleRings ?? 0),
    };
    const underArcFade = lerp(fromSpec.underArc ? 1 : 0, toSpec.underArc ? 1 : 0, u);
    const rippleFade = lerp(
      (fromSpec.rippleRings ?? 0) > 0 ? 1 : 0,
      (toSpec.rippleRings ?? 0) > 0 ? 1 : 0,
      u,
    );

    drawEye(
      cx,
      index,
      interpSpec,
      baseX,
      baseY,
      blendedBlink,
      blendedAmbient,
      blendedCoral,
      blendedPalette,
      underArcFade,
      rippleFade,
      timeSec,
    );

    // Smoothly interpolate or fade eyebrows independently
    drawTransitionBrow(
      cx,
      fromSpec.brow,
      toSpec.brow,
      baseX,
      baseY,
      blendedScale,
      blendedAmbient * lerp(fromSpec.opacity ?? 1, toSpec.opacity ?? 1, u),
      u,
      blendedPalette,
    );
    return;
  }

  // Discrete shape change (e.g. orb <-> crescent_up / heart / star4 / line):
  // Zero-ghosting micro-blink squash out -> crisp spring pop in at the continuously gliding center
  if (u < 0.45) {
    const outT = clamp(u / 0.44, 0, 1);
    const squashY = Math.max(0.06, 1 - outT * 0.94);
    const outAlpha = fromAmbient * (1 - outT);
    if (outAlpha > 0.005) {
      cx.save();
      cx.translate(baseX, baseY);
      cx.scale(1, squashY);
      cx.translate(-baseX, -baseY);
      drawEye(cx, index, { ...fromSpec, scale: blendedScale }, baseX, baseY, fromBlink, outAlpha, fromCoral, fromPalette, 1, 1, timeSec);
      cx.restore();
    }
  }
  if (u > 0.4) {
    const inT = clamp((u - 0.4) / 0.6, 0, 1);
    const popY = Math.max(0.06, easeOutBack(inT, 0.08, 1));
    const inAlpha = toAmbient * clamp(inT * 2.2, 0, 1);
    if (inAlpha > 0.005) {
      cx.save();
      cx.translate(baseX, baseY);
      cx.scale(1, popY);
      cx.translate(-baseX, -baseY);
      drawEye(cx, index, { ...toSpec, scale: blendedScale }, baseX, baseY, toBlink, inAlpha, toCoral, toPalette, 1, 1, timeSec);
      cx.restore();
    }
  }
}

export function drawTransitionBrow(
  cx: CanvasRenderingContext2D,
  fromBrow: EyeSpec["brow"],
  toBrow: EyeSpec["brow"],
  baseX: number,
  baseY: number,
  ratio: number,
  eyeAlpha: number,
  u: number,
  palette: TintPalette,
): void {
  if (!fromBrow && !toBrow) return;
  if (fromBrow && toBrow && Boolean(fromBrow.flat) === Boolean(toBrow.flat)) {
    drawBrow(
      cx,
      {
        angleDeg: lerp(fromBrow.angleDeg, toBrow.angleDeg, u),
        lift: lerp(fromBrow.lift ?? 0, toBrow.lift ?? 0, u),
        span: lerp(fromBrow.span ?? 1, toBrow.span ?? 1, u),
        flat: toBrow.flat,
      },
      baseX,
      baseY,
      ratio,
      eyeAlpha,
      palette,
    );
    return;
  }
  if (fromBrow) {
    const outAlpha = eyeAlpha * (1 - u);
    if (outAlpha > 0.005) {
      drawBrow(
        cx,
        { ...fromBrow, lift: (fromBrow.lift ?? 0) - 8 * u },
        baseX,
        baseY,
        ratio,
        outAlpha,
        palette,
      );
    }
  }
  if (toBrow) {
    const inAlpha = eyeAlpha * u;
    if (inAlpha > 0.005) {
      drawBrow(
        cx,
        { ...toBrow, lift: (toBrow.lift ?? 0) - 8 * (1 - u) },
        baseX,
        baseY,
        ratio,
        inAlpha,
        palette,
      );
    }
  }
}

export function drawTransitionMouth(
  cx: CanvasRenderingContext2D,
  fromMouth: MouthSpec,
  toMouth: MouthSpec,
  mouthX: number,
  mouthY: number,
  fromAmbient: number,
  toAmbient: number,
  blendedAmbient: number,
  u: number,
  fromPalette: TintPalette,
  toPalette: TintPalette,
  blendedPalette: TintPalette,
  timeSec: number,
): void {
  if (u >= 0.999) {
    drawMouth(cx, toMouth, mouthX, mouthY, toAmbient, toPalette, timeSec);
    return;
  }
  if (u <= 0.001) {
    drawMouth(cx, fromMouth, mouthX, mouthY, fromAmbient, fromPalette, timeSec);
    return;
  }

  if (fromMouth.kind === toMouth.kind) {
    drawMouth(
      cx,
      {
        kind: toMouth.kind,
        scale: lerp(fromMouth.scale ?? 1, toMouth.scale ?? 1, u),
        tiltDeg: lerp(fromMouth.tiltDeg ?? 0, toMouth.tiltDeg ?? 0, u),
        opacity: lerp(fromMouth.opacity ?? 1, toMouth.opacity ?? 1, u),
      },
      mouthX,
      mouthY,
      blendedAmbient,
      blendedPalette,
      timeSec,
    );
    return;
  }

  if (fromMouth.kind !== "none" && u < 0.44) {
    const outT = clamp(u / 0.42, 0, 1);
    const sy = Math.max(0.14, 1 - outT * 0.86);
    const sx = 1 - outT * 0.16;
    const outAlpha = fromAmbient * (1 - outT);
    if (outAlpha > 0.005) {
      cx.save();
      cx.translate(mouthX, mouthY);
      cx.scale(sx, sy);
      cx.translate(-mouthX, -mouthY);
      drawMouth(cx, fromMouth, mouthX, mouthY, outAlpha, fromPalette, timeSec);
      cx.restore();
    }
  }
  if (toMouth.kind !== "none" && u > 0.4) {
    const inT = clamp((u - 0.4) / 0.6, 0, 1);
    const sy = Math.max(0.14, easeOutBack(inT, 0.16, 1));
    const sx = lerp(0.84, 1, inT);
    const inAlpha = toAmbient * clamp(inT * 2.2, 0, 1);
    if (inAlpha > 0.005) {
      cx.save();
      cx.translate(mouthX, mouthY);
      cx.scale(sx, sy);
      cx.translate(-mouthX, -mouthY);
      drawMouth(cx, toMouth, mouthX, mouthY, inAlpha, toPalette, timeSec);
      cx.restore();
    }
  }
}
