import type { CanvasRenderingContext2D } from "nsh";
import type { EyeSpec, MouthSpec } from "../../ui/face-recipes";
import { clamp, type TintPalette, type TokenResolver } from "../../ui/face/palette";
import {
  drawOutlineHeart,
  drawSoftEyeBloom,
  drawSpiralEye,
  fillCircle,
  fillDiamond,
  fillFourPointStar,
  fillHeart,
} from "./shapes";

export function drawEye(
  cx: CanvasRenderingContext2D,
  index: number,
  spec: EyeSpec,
  baseX: number,
  baseY: number,
  blink: number,
  ambientOpacity: number,
  isCoralTint: boolean,
  palette: TintPalette,
  underArcFade = 1,
  rippleFade = 1,
  timeSec = 0,
): void {
  const shape = spec.shape ?? "orb";
  const baseScale = spec.scale ?? 1;
  const eyeBaseOpacity = ambientOpacity * (spec.opacity ?? 1);
  const closedByBlink = shape === "orb" && blink >= 0.98;

  if (shape === "line" || closedByBlink) {
    const lineHalfWidth = 78 * baseScale;
    cx.save();
    cx.strokeStyle = palette.stroke;
    cx.globalAlpha =
      shape === "line"
        ? ambientOpacity * (spec.opacity ?? 0.4)
        : eyeBaseOpacity * 0.45;
    cx.lineWidth = 4;
    cx.lineCap = "round";
    cx.beginPath();
    cx.moveTo(baseX - lineHalfWidth, baseY);
    cx.lineTo(baseX + lineHalfWidth, baseY);
    cx.stroke();
    cx.restore();
    if (spec.brow !== undefined) {
      drawBrow(cx, spec.brow, baseX, baseY, baseScale, eyeBaseOpacity, palette);
    }
    return;
  }

  const blinkSquashY = shape === "orb" ? Math.max(0.025, 1 - blink * 0.975) : 1;
  const blinkOpacity =
    eyeBaseOpacity * (shape === "orb" ? 1 - blink * 0.55 : 1);
  const ratio = baseScale;
  const radius = 92 * ratio;

  cx.save();
  cx.globalAlpha = blinkOpacity;

  if (shape === "orb") {
    cx.save();
    if (blinkSquashY < 0.999) {
      cx.translate(baseX, baseY);
      cx.scale(1, blinkSquashY);
      cx.translate(-baseX, -baseY);
    }

    // Clip eyelid BEFORE drawing halo/ripples/orb so half-closed eyes do not leak a dome halo above the lid.
    cx.save();
    if (spec.eyelid) {
      const topCut = clamp(spec.eyelid.top ?? 0, 0, 0.85);
      const bottomCut = clamp(spec.eyelid.bottom ?? 0, 0, 0.85);
      const angleRad = ((spec.eyelid.angleDeg ?? 0) * Math.PI) / 180;
      const clipTop =
        topCut > 0 ? -radius + topCut * 2 * radius : -radius * 1.68;
      const clipBottom =
        bottomCut > 0 ? radius - bottomCut * 2 * radius : radius * 1.68;
      const clipHeight = Math.max(4, clipBottom - clipTop);
      cx.translate(baseX, baseY);
      if (angleRad !== 0) cx.rotate(angleRad);
      cx.beginPath();
      cx.rect(-radius * 1.68, clipTop, radius * 3.36, clipHeight);
      cx.clip();
      cx.translate(-baseX, -baseY);
    }

    // 4a. Eye perimeter soft halo bloom
    const halo = cx.createRadialGradient(
      baseX,
      baseY,
      radius * 0.85,
      baseX,
      baseY,
      radius * 1.62,
    );
    halo.addColorStop(0, palette.haloCore);
    halo.addColorStop(0.42, palette.haloMid);
    halo.addColorStop(0.76, palette.haloLow);
    halo.addColorStop(1, palette.haloZero);
    cx.fillStyle = halo;
    fillCircle(cx, baseX, baseY, radius * 1.62);

    // Optional magnetic dock concentric ripple rings (#61 dock_snap)
    if (spec.rippleRings && spec.rippleRings > 0 && rippleFade > 0.005) {
      const ringCount = spec.rippleRings;
      for (let ring = 0; ring < ringCount; ring++) {
        const phase = ((timeSec * 0.52) + (ring + 0.32) / ringCount) % 1;
        const env = Math.sin(phase * Math.PI);
        cx.save();
        cx.strokeStyle = palette.stroke;
        cx.lineWidth = 2.4;
        cx.globalAlpha = blinkOpacity * rippleFade * env * 0.42;
        cx.beginPath();
        cx.arc(baseX, baseY, radius * (1.05 + phase * 0.38), 0, Math.PI * 2);
        cx.stroke();
        cx.restore();
      }
    }

    // 4b. Solid flat/soft-focus OLED emissive round eye
    const orb = cx.createRadialGradient(baseX, baseY, 0, baseX, baseY, radius);
    if (isCoralTint) {
      orb.addColorStop(0, palette.core);
      orb.addColorStop(0.78, palette.mid);
      orb.addColorStop(1, palette.edge);
    } else {
      orb.addColorStop(0, palette.core);
      orb.addColorStop(0.84, palette.mid);
      orb.addColorStop(1, palette.edge);
    }
    cx.fillStyle = orb;
    fillCircle(cx, baseX, baseY, radius);
    cx.restore();

    // Optional warm touched shimmer curves beneath orb (#21 touched_warm)
    if (spec.underArc && underArcFade > 0.005) {
      cx.save();
      cx.strokeStyle = palette.core;
      cx.lineCap = "round";
      cx.lineWidth = 3.5 * ratio;
      cx.globalAlpha = blinkOpacity * underArcFade * 0.65;
      cx.beginPath();
      cx.arc(baseX, baseY + 14 * ratio, radius + 6 * ratio, Math.PI * 0.24, Math.PI * 0.76);
      cx.stroke();
      cx.globalAlpha = blinkOpacity * underArcFade * 0.34;
      cx.beginPath();
      cx.arc(baseX, baseY + 22 * ratio, radius + 10 * ratio, Math.PI * 0.28, Math.PI * 0.72);
      cx.stroke();
      cx.restore();
    }
    cx.restore();
  } else {
    // Soft ambient bloom behind non-orb symbolic/arc eyes
    drawSoftEyeBloom(cx, baseX, baseY, radius * 1.28, palette);

    if (shape === "crescent_up") {
      cx.strokeStyle = palette.core;
      cx.lineWidth = 14 * ratio;
      cx.lineCap = "round";
      cx.beginPath();
      cx.arc(baseX, baseY + 24 * ratio, 62 * ratio, Math.PI * 1.14, Math.PI * 1.86);
      cx.stroke();
    } else if (shape === "crescent_down") {
      cx.strokeStyle = palette.core;
      cx.lineWidth = 11 * ratio;
      cx.lineCap = "round";
      cx.beginPath();
      cx.arc(baseX, baseY - 24 * ratio, 60 * ratio, Math.PI * 0.16, Math.PI * 0.84);
      cx.stroke();
    } else if (shape === "chevron") {
      const dir = index === 0 ? 1 : -1;
      cx.strokeStyle = palette.core;
      cx.lineWidth = 13 * ratio;
      cx.lineCap = "round";
      cx.lineJoin = "round";
      cx.beginPath();
      cx.moveTo(baseX - dir * 48 * ratio, baseY - 34 * ratio);
      cx.lineTo(baseX + dir * 38 * ratio, baseY);
      cx.lineTo(baseX - dir * 48 * ratio, baseY + 34 * ratio);
      cx.stroke();
    } else if (shape === "heart") {
      const p = (timeSec * 1.05) % 1;
      const lub = Math.sin(clamp(p / 0.22, 0, 1) * Math.PI);
      const dub = Math.sin(clamp((p - 0.24) / 0.22, 0, 1) * Math.PI);
      const pulseScale = 1 + 0.075 * lub * lub + 0.048 * dub * dub;
      fillHeart(cx, baseX, baseY, radius * 0.94 * pulseScale, palette);
    } else if (shape === "star4") {
      const twinkle = 1 + (index === 0 ? 1 : -1) * 0.075 * Math.sin(timeSec * 3.8);
      fillFourPointStar(cx, baseX, baseY, radius * 0.96 * twinkle, palette.core);
    } else if (shape === "spiral") {
      drawSpiralEye(
        cx,
        baseX,
        baseY,
        radius * 0.9,
        index === 1,
        palette.core,
        8.5 * ratio,
        timeSec * 4.2,
      );
    }
  }

  // 4c. Conditional outer eyebrow
  if (spec.brow !== undefined) {
    drawBrow(cx, spec.brow, baseX, baseY, ratio, eyeBaseOpacity, palette);
  }

  cx.restore();
}

export function drawBrow(
  cx: CanvasRenderingContext2D,
  brow: NonNullable<EyeSpec["brow"]>,
  baseX: number,
  baseY: number,
  ratio: number,
  blinkOpacity: number,
  palette: TintPalette,
): void {
  const radius = 92 * ratio;
  const span = clamp(brow.span ?? 1, 0.5, 1.5);
  cx.save();
  cx.translate(baseX, baseY + (brow.lift ?? 0) * ratio);
  cx.rotate((brow.angleDeg * Math.PI) / 180);
  cx.strokeStyle = palette.stroke;
  cx.lineWidth = 4 * ratio;
  cx.lineCap = "round";
  cx.globalAlpha = blinkOpacity * 0.68;
  cx.beginPath();
  if (brow.flat) {
    cx.moveTo(-36 * ratio * span, -radius - 14 * ratio);
    cx.lineTo(36 * ratio * span, -radius - 14 * ratio);
  } else {
    cx.arc(
      0,
      -radius + 26 * ratio,
      48 * ratio,
      Math.PI * (1.5 - 0.3 * span),
      Math.PI * (1.5 + 0.3 * span),
    );
  }
  cx.stroke();
  cx.restore();
}

export function drawMouth(
  cx: CanvasRenderingContext2D,
  mouth: MouthSpec,
  mouthX: number,
  mouthY: number,
  ambientOpacity: number,
  palette: TintPalette,
  timeSec = 0,
): void {
  if (mouth.kind === "none") return;

  const s = mouth.scale ?? 1;
  const alpha = ambientOpacity * (mouth.opacity ?? 1);

  cx.save();
  cx.translate(mouthX, mouthY);
  if (mouth.tiltDeg) {
    cx.rotate((mouth.tiltDeg * Math.PI) / 180);
  }
  cx.globalAlpha = alpha;
  cx.strokeStyle = palette.stroke;
  cx.fillStyle = palette.core;
  cx.lineCap = "round";
  cx.lineJoin = "round";

  switch (mouth.kind) {
    case "flat": {
      cx.lineWidth = 4;
      cx.beginPath();
      cx.moveTo(-17 * s, 0);
      cx.lineTo(17 * s, 0);
      cx.stroke();
      break;
    }
    case "dot": {
      cx.fillStyle = palette.stroke;
      fillCircle(cx, 0, 0, 4.2 * s);
      break;
    }
    case "circle_o": {
      cx.lineWidth = 4;
      cx.beginPath();
      cx.arc(0, 0, 10 * s, 0, Math.PI * 2);
      cx.stroke();
      break;
    }
    case "oval_yawn": {
      const yawn = Math.sin(timeSec * 1.8);
      const rx = Math.max(4, 16 * s * (1 - 0.05 * yawn));
      const ry = Math.max(6, 26 * s * (1 + 0.14 * yawn));
      cx.fillStyle = palette.core;
      cx.beginPath();
      cx.ellipse(0, 2, rx, ry, 0, 0, Math.PI * 2);
      cx.fill();
      break;
    }
    case "wide_smile": {
      cx.lineWidth = 6;
      cx.beginPath();
      cx.arc(0, -34 * s, 48 * s, Math.PI * 0.22, Math.PI * 0.78);
      cx.stroke();
      break;
    }
    case "open_d": {
      cx.lineWidth = 5.5;
      cx.beginPath();
      cx.arc(0, -6 * s, 28 * s, 0, Math.PI);
      cx.closePath();
      cx.stroke();
      break;
    }
    case "smirk": {
      cx.lineWidth = 5;
      cx.beginPath();
      cx.moveTo(-18 * s, 2 * s);
      cx.quadraticCurveTo(8 * s, 6 * s, 28 * s, -10 * s);
      cx.stroke();
      break;
    }
    case "pout": {
      cx.lineWidth = 5;
      cx.beginPath();
      cx.arc(0, 28 * s, 30 * s, Math.PI * 1.24, Math.PI * 1.76);
      cx.stroke();
      break;
    }
    case "pout_puff": {
      cx.lineWidth = 4.6;
      cx.beginPath();
      cx.arc(-4 * s, 20 * s, 20 * s, Math.PI * 1.22, Math.PI * 1.78);
      cx.stroke();
      cx.beginPath();
      cx.arc(23 * s, 4 * s, 12 * s, Math.PI * 0.72, Math.PI * 1.28);
      cx.stroke();
      break;
    }
    case "wavy": {
      const w = 26 * s;
      cx.lineWidth = 4.6;
      cx.beginPath();
      cx.moveTo(-w, 2);
      cx.quadraticCurveTo(-w * 0.5, -7 * s, 0, 2);
      cx.quadraticCurveTo(w * 0.5, 11 * s, w, 2);
      cx.stroke();
      break;
    }
    case "cat_w": {
      const r = 14 * s;
      cx.lineWidth = 5;
      cx.beginPath();
      cx.arc(-r, -4 * s, r, Math.PI * 0.92, Math.PI * 0.04, true);
      cx.arc(r, -4 * s, r, Math.PI * 0.96, Math.PI * 0.08, true);
      cx.stroke();
      break;
    }
    case "caret": {
      cx.lineWidth = 5;
      cx.beginPath();
      cx.moveTo(-14 * s, 6 * s);
      cx.lineTo(0, -8 * s);
      cx.lineTo(14 * s, 6 * s);
      cx.stroke();
      break;
    }
    case "kiss_3": {
      const r = 9 * s;
      cx.lineWidth = 4.8;
      cx.beginPath();
      cx.arc(-2, -r * 0.85, r, -Math.PI * 0.45, Math.PI * 0.55);
      cx.arc(-2, r * 0.85, r, -Math.PI * 0.55, Math.PI * 0.45);
      cx.stroke();
      break;
    }
    case "mute_x": {
      const d = 11 * s;
      cx.lineWidth = 4.5;
      cx.beginPath();
      cx.moveTo(-d, -d);
      cx.lineTo(d, d);
      cx.moveTo(d, -d);
      cx.lineTo(-d, d);
      cx.stroke();
      break;
    }
    case "dots_3": {
      for (let i = 0; i < 3; i++) {
        const phase = timeSec * 4.6 - i * 1.05 + 2.1;
        const wave = 0.5 + 0.5 * Math.cos(phase);
        const dotAlpha = alpha * (0.35 + 0.65 * wave);
        const hopY = -3.2 * s * Math.max(0, Math.sin(phase));
        cx.save();
        cx.globalAlpha = dotAlpha;
        cx.fillStyle = palette.core;
        fillCircle(cx, (i - 1) * 18 * s, hopY, 4.6 * s);
        cx.restore();
      }
      break;
    }
    case "smile":
    default: {
      cx.lineWidth = 5;
      cx.beginPath();
      cx.arc(0, -46 * s, 53.5 * s, Math.PI * 0.31, Math.PI * 0.69);
      cx.stroke();
      break;
    }
  }

  cx.restore();
}
