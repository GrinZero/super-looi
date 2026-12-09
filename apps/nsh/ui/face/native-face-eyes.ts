import type { CanvasNumber, CanvasPaint, CanvasRenderingContext2D } from "nsh";
import type { EyeSpec } from "../face-recipes";
import {
  addCanvasNumbers,
  mulCanvasNumbers,
  nativeLerp,
  sampleNativeWave,
  shiftNativeCycle,
  type NativeFaceChannels,
} from "./native-face-motion";
import { clamp, type TintPalette } from "./palette";

export function fillLocalCircle(
  cx: CanvasRenderingContext2D,
  r: CanvasNumber,
): void {
  cx.beginPath();
  cx.arc(0, 0, r, 0, Math.PI * 2);
  cx.fill();
}

function drawLocalSoftBloom(
  cx: CanvasRenderingContext2D,
  outerRadius: number,
  palette: TintPalette,
): void {
  const halo = cx.createRadialGradient(0, 0, outerRadius * 0.15, 0, 0, outerRadius);
  halo.addColorStop(0, palette.haloCore);
  halo.addColorStop(0.55, palette.haloMid);
  halo.addColorStop(1, palette.haloZero);
  cx.fillStyle = halo;
  fillLocalCircle(cx, outerRadius);
}

function drawLocalHeart(
  cx: CanvasRenderingContext2D,
  size: number,
  palette: TintPalette,
): void {
  const topY = -size * 0.34;
  const bottomY = size * 0.78;
  const grad = cx.createRadialGradient(0, 0, 0, 0, 0, size);
  grad.addColorStop(0, palette.core);
  grad.addColorStop(1, palette.edge);
  cx.fillStyle = grad;
  cx.beginPath();
  cx.moveTo(0, bottomY);
  cx.bezierCurveTo(-size * 1.05, size * 0.16, -size * 0.98, -size * 0.76, 0, topY);
  cx.bezierCurveTo(size * 0.98, -size * 0.76, size * 1.05, size * 0.16, 0, bottomY);
  cx.closePath();
  cx.fill();
}

function drawLocalFourPointStar(
  cx: CanvasRenderingContext2D,
  radius: number,
  color: CanvasPaint,
): void {
  const inner = radius * 0.26;
  cx.fillStyle = color;
  cx.beginPath();
  cx.moveTo(0, -radius);
  cx.quadraticCurveTo(inner, -inner, radius, 0);
  cx.quadraticCurveTo(inner, inner, 0, radius);
  cx.quadraticCurveTo(-inner, inner, -radius, 0);
  cx.quadraticCurveTo(-inner, -inner, 0, -radius);
  cx.closePath();
  cx.fill();
}

function drawLocalSpiral(
  cx: CanvasRenderingContext2D,
  maxRadius: number,
  mirror: boolean,
  color: CanvasPaint,
  lineWidth: number,
  spinRad: CanvasNumber,
): void {
  const steps = 54;
  const maxTheta = Math.PI * 5.4;
  const dir = mirror ? -1 : 1;
  cx.save();
  if (spinRad !== 0) {
    cx.rotate(dir === -1 ? mulCanvasNumbers(spinRad, -1) : spinRad);
  }
  cx.strokeStyle = color;
  cx.lineWidth = lineWidth;
  cx.lineCap = "round";
  cx.beginPath();
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const theta = t * maxTheta;
    const r = (0.08 + 0.92 * t) * maxRadius;
    const px = dir * Math.cos(theta) * r;
    const py = Math.sin(theta) * r;
    if (i === 0) cx.moveTo(px, py);
    else cx.lineTo(px, py);
  }
  cx.stroke();
  cx.restore();
}

export function drawLocalOrbLayer(
  cx: CanvasRenderingContext2D,
  isCoralTint: boolean,
  palette: TintPalette,
  rippleRings: number,
  rippleFade: CanvasNumber,
  layerAlpha: CanvasNumber,
  channels: NativeFaceChannels,
  ambientActive: boolean,
): void {
  const radius = 92;
  const halo = cx.createRadialGradient(0, 0, radius * 0.85, 0, 0, radius * 1.62);
  halo.addColorStop(0, palette.haloCore);
  halo.addColorStop(0.42, palette.haloMid);
  halo.addColorStop(0.76, palette.haloLow);
  halo.addColorStop(1, palette.haloZero);
  cx.fillStyle = halo;
  fillLocalCircle(cx, radius * 1.62);

  if (rippleRings > 0 && rippleFade !== 0) {
    for (let ring = 0; ring < rippleRings; ring++) {
      const shift = (ring + 0.32) / rippleRings;
      const ph = ambientActive ? shiftNativeCycle(channels.ambientSlow, shift) : null;
      const ringR: CanvasNumber = ph
        ? ph.interpolate({ inputRange: [0, 1], outputRange: [radius * 1.05, radius * 1.43] })
        : radius * (1.05 + shift * 0.38);
      const ringEnv: CanvasNumber = ph
        ? sampleNativeWave(ph, 12, (p) => Math.sin(p * Math.PI) * 0.42)
        : Math.sin(shift * Math.PI) * 0.42;
      cx.save();
      cx.strokeStyle = palette.stroke;
      cx.lineWidth = 2.4;
      cx.globalAlpha = mulCanvasNumbers(mulCanvasNumbers(layerAlpha, rippleFade), ringEnv);
      cx.beginPath();
      cx.arc(0, 0, ringR, 0, Math.PI * 2);
      cx.stroke();
      cx.restore();
    }
  }

  const orb = cx.createRadialGradient(0, 0, 0, 0, 0, radius);
  orb.addColorStop(0, palette.core);
  orb.addColorStop(isCoralTint ? 0.78 : 0.84, palette.mid);
  orb.addColorStop(1, palette.edge);
  cx.fillStyle = orb;
  fillLocalCircle(cx, radius);
}

export function drawLocalSingleEye(
  cx: CanvasRenderingContext2D,
  index: number,
  spec: EyeSpec,
  baseAlpha: CanvasNumber,
  isCoralTint: boolean,
  palette: TintPalette,
  channels: NativeFaceChannels,
  ambientActive: boolean,
  applyBlink: boolean,
  includeBrow: boolean,
): void {
  const shape = spec.shape ?? "orb";
  const radius = 92;
  const eyeAlpha = mulCanvasNumbers(baseAlpha, spec.opacity ?? 1);

  if (shape === "line") {
    cx.save();
    cx.strokeStyle = palette.stroke;
    cx.globalAlpha = mulCanvasNumbers(baseAlpha, spec.opacity ?? 0.4);
    cx.lineWidth = 4;
    cx.lineCap = "round";
    cx.beginPath();
    cx.moveTo(-78, 0);
    cx.lineTo(78, 0);
    cx.stroke();
    cx.restore();
    if (includeBrow && spec.brow !== undefined) {
      drawLocalBrow(cx, spec.brow, eyeAlpha, palette.stroke);
    }
    return;
  }

  if (shape === "orb") {
    const blinkSquashY: CanvasNumber = applyBlink
      ? channels.blink.interpolate({ inputRange: [0, 0.96, 1], outputRange: [1, 0.04, 0.025] })
      : 1;
    const orbBlinkFade: CanvasNumber = applyBlink
      ? channels.blink.interpolate({ inputRange: [0, 0.92, 1], outputRange: [1, 0.45, 0] })
      : 1;
    const orbAlpha = mulCanvasNumbers(eyeAlpha, orbBlinkFade);

    cx.save();
    cx.globalAlpha = orbAlpha;
    if (applyBlink) cx.scale(1, blinkSquashY);

    cx.save();
    if (spec.eyelid) {
      const topCut = clamp(spec.eyelid.top ?? 0, 0, 0.85);
      const bottomCut = clamp(spec.eyelid.bottom ?? 0, 0, 0.85);
      const angleRad = ((spec.eyelid.angleDeg ?? 0) * Math.PI) / 180;
      const clipTop = topCut > 0 ? -radius + topCut * 2 * radius : -radius * 1.68;
      const clipBottom = bottomCut > 0 ? radius - bottomCut * 2 * radius : radius * 1.68;
      const clipHeight = Math.max(4, clipBottom - clipTop);
      if (angleRad !== 0) cx.rotate(angleRad);
      cx.beginPath();
      cx.rect(-radius * 1.68, clipTop, radius * 3.36, clipHeight);
      cx.clip();
      if (angleRad !== 0) cx.rotate(-angleRad);
    }
    drawLocalOrbLayer(
      cx,
      isCoralTint,
      palette,
      spec.rippleRings ?? 0,
      (spec.rippleRings ?? 0) > 0 ? 1 : 0,
      orbAlpha,
      channels,
      ambientActive,
    );
    cx.restore();

    if (spec.underArc) {
      cx.save();
      cx.strokeStyle = palette.core;
      cx.lineCap = "round";
      cx.lineWidth = 3.5;
      cx.globalAlpha = mulCanvasNumbers(orbAlpha, 0.65);
      cx.beginPath();
      cx.arc(0, 14, radius + 6, Math.PI * 0.24, Math.PI * 0.76);
      cx.stroke();
      cx.globalAlpha = mulCanvasNumbers(orbAlpha, 0.34);
      cx.beginPath();
      cx.arc(0, 22, radius + 10, Math.PI * 0.28, Math.PI * 0.72);
      cx.stroke();
      cx.restore();
    }
    cx.restore();

    if (applyBlink) {
      const closedLineAlpha = mulCanvasNumbers(
        eyeAlpha,
        channels.blink.interpolate({ inputRange: [0, 0.9, 0.98, 1], outputRange: [0, 0, 0.45, 0.45] }),
      );
      cx.save();
      cx.strokeStyle = palette.stroke;
      cx.globalAlpha = closedLineAlpha;
      cx.lineWidth = 4;
      cx.lineCap = "round";
      cx.beginPath();
      cx.moveTo(-78, 0);
      cx.lineTo(78, 0);
      cx.stroke();
      cx.restore();
    }
  } else {
    cx.save();
    cx.globalAlpha = eyeAlpha;
    drawLocalSoftBloom(cx, radius * 1.28, palette);

    if (shape === "crescent_up") {
      cx.strokeStyle = palette.core;
      cx.lineWidth = 14;
      cx.lineCap = "round";
      cx.beginPath();
      cx.arc(0, 24, 62, Math.PI * 1.14, Math.PI * 1.86);
      cx.stroke();
    } else if (shape === "crescent_down") {
      cx.strokeStyle = palette.core;
      cx.lineWidth = 11;
      cx.lineCap = "round";
      cx.beginPath();
      cx.arc(0, -24, 60, Math.PI * 0.16, Math.PI * 0.84);
      cx.stroke();
    } else if (shape === "chevron") {
      const dir = index === 0 ? 1 : -1;
      cx.strokeStyle = palette.core;
      cx.lineWidth = 13;
      cx.lineCap = "round";
      cx.lineJoin = "round";
      cx.beginPath();
      cx.moveTo(-dir * 48, -34);
      cx.lineTo(dir * 38, 0);
      cx.lineTo(-dir * 48, 34);
      cx.stroke();
    } else if (shape === "heart") {
      const pulseScale: CanvasNumber = ambientActive
        ? sampleNativeWave(channels.ambientFast, 16, (p) => {
            const lub = Math.sin(clamp(p / 0.22, 0, 1) * Math.PI);
            const dub = Math.sin(clamp((p - 0.24) / 0.22, 0, 1) * Math.PI);
            return 1 + 0.075 * lub * lub + 0.048 * dub * dub;
          })
        : 1;
      cx.save();
      if (pulseScale !== 1) cx.scale(pulseScale, pulseScale);
      drawLocalHeart(cx, radius * 0.94, palette);
      cx.restore();
    } else if (shape === "star4") {
      const twinkle: CanvasNumber = ambientActive
        ? sampleNativeWave(
            channels.ambientFast,
            12,
            (p) => 1 + (index === 0 ? 1 : -1) * 0.075 * Math.sin(p * Math.PI * 2),
          )
        : 1;
      cx.save();
      if (twinkle !== 1) cx.scale(twinkle, twinkle);
      drawLocalFourPointStar(cx, radius * 0.96, palette.core);
      cx.restore();
    } else if (shape === "spiral") {
      const spinRad: CanvasNumber = ambientActive
        ? channels.ambientFast.interpolate({ inputRange: [0, 1], outputRange: [0, Math.PI * 2] })
        : 0;
      drawLocalSpiral(cx, radius * 0.9, index === 1, palette.core, 8.5, spinRad);
    }
    cx.restore();
  }

  if (includeBrow && spec.brow !== undefined) {
    drawLocalBrow(cx, spec.brow, eyeAlpha, palette.stroke);
  }
}

export function drawLocalBrow(
  cx: CanvasRenderingContext2D,
  brow: NonNullable<EyeSpec["brow"]>,
  eyeAlpha: CanvasNumber,
  strokeColor: CanvasPaint,
  liftOverride?: CanvasNumber,
  angleDegOverride?: CanvasNumber,
  spanOverride?: CanvasNumber,
): void {
  const radius = 92;
  const lift = liftOverride ?? (brow.lift ?? 0);
  const angleRad: CanvasNumber =
    angleDegOverride !== undefined
      ? mulCanvasNumbers(angleDegOverride, Math.PI / 180)
      : (brow.angleDeg * Math.PI) / 180;
  const span = spanOverride ?? clamp(brow.span ?? 1, 0.5, 1.5);

  cx.save();
  cx.translate(0, lift);
  cx.rotate(angleRad);
  cx.strokeStyle = strokeColor;
  cx.lineWidth = 4;
  cx.lineCap = "round";
  cx.globalAlpha = mulCanvasNumbers(eyeAlpha, 0.68);
  cx.beginPath();
  if (brow.flat) {
    cx.moveTo(mulCanvasNumbers(span, -36), -radius - 14);
    cx.lineTo(mulCanvasNumbers(span, 36), -radius - 14);
  } else {
    cx.arc(
      0,
      -radius + 26,
      48,
      addCanvasNumbers(Math.PI * 1.5, mulCanvasNumbers(span, -0.3 * Math.PI)),
      addCanvasNumbers(Math.PI * 1.5, mulCanvasNumbers(span, 0.3 * Math.PI)),
    );
  }
  cx.stroke();
  cx.restore();
}

export function drawNativeTransitionBrow(
  cx: CanvasRenderingContext2D,
  fromBrow: EyeSpec["brow"],
  toBrow: EyeSpec["brow"],
  eyeAlpha: CanvasNumber,
  u: NativeFaceChannels["exprU"],
  transitioning: boolean,
  strokeColor: CanvasPaint,
): void {
  if (!fromBrow && !toBrow) return;
  if (!transitioning) {
    if (toBrow) drawLocalBrow(cx, toBrow, eyeAlpha, strokeColor);
    return;
  }
  if (fromBrow && toBrow && Boolean(fromBrow.flat) === Boolean(toBrow.flat)) {
    drawLocalBrow(
      cx,
      toBrow,
      eyeAlpha,
      strokeColor,
      nativeLerp(u, fromBrow.lift ?? 0, toBrow.lift ?? 0, true),
      nativeLerp(u, fromBrow.angleDeg, toBrow.angleDeg, true),
      nativeLerp(u, clamp(fromBrow.span ?? 1, 0.5, 1.5), clamp(toBrow.span ?? 1, 0.5, 1.5), true),
    );
    return;
  }
  if (fromBrow) {
    const outAlpha = mulCanvasNumbers(
      eyeAlpha,
      u.interpolate({ inputRange: [0, 0.6, 1], outputRange: [1, 0, 0] }),
    );
    drawLocalBrow(
      cx,
      fromBrow,
      outAlpha,
      strokeColor,
      nativeLerp(u, fromBrow.lift ?? 0, (fromBrow.lift ?? 0) - 8, true),
    );
  }
  if (toBrow) {
    const inAlpha = mulCanvasNumbers(
      eyeAlpha,
      u.interpolate({ inputRange: [0, 0.35, 1], outputRange: [0, 0, 1] }),
    );
    drawLocalBrow(
      cx,
      toBrow,
      inAlpha,
      strokeColor,
      nativeLerp(u, (toBrow.lift ?? 0) - 8, toBrow.lift ?? 0, true),
    );
  }
}
