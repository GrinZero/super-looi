import type { CanvasRenderingContext2D } from "nsh";
import type { FaceExpression } from "../../ui/face-recipes";
import { clamp, lerp, type TintPalette } from "../../ui/face/palette";

export interface AmbientKinematics {
  eyeDx: readonly [number, number];
  eyeDy: readonly [number, number];
  mouthDx: number;
  mouthDy: number;
  mouthScale: number;
}

const ZERO_KINEMATICS: AmbientKinematics = {
  eyeDx: [0, 0],
  eyeDy: [0, 0],
  mouthDx: 0,
  mouthDy: 0,
  mouthScale: 1,
};

export function computeAmbientKinematics(
  expression: FaceExpression,
  timeSec: number,
): AmbientKinematics {
  if (timeSec <= 0) return ZERO_KINEMATICS;
  switch (expression) {
    case "laughing": {
      const hop = -Math.abs(Math.sin(timeSec * 6.4));
      return {
        eyeDx: [0, 0],
        eyeDy: [hop * 5.5, hop * 5.5],
        mouthDx: 0,
        mouthDy: hop * 3.6,
        mouthScale: 1 + Math.abs(hop) * 0.04,
      };
    }
    case "excited_bounce": {
      const hop = -Math.abs(Math.sin(timeSec * 5.2));
      return {
        eyeDx: [0, 0],
        eyeDy: [hop * 6, hop * 6],
        mouthDx: 0,
        mouthDy: hop * 4,
        mouthScale: 1,
      };
    }
    case "dizzy_spiral": {
      const ox = Math.sin(timeSec * 3.0) * 3.5;
      const oy = Math.sin(timeSec * 6.0) * 2.2;
      return {
        eyeDx: [ox, -ox],
        eyeDy: [oy, -oy],
        mouthDx: Math.sin(timeSec * 3.0) * 2.5,
        mouthDy: 0,
        mouthScale: 1,
      };
    }
    case "munching": {
      const chew = Math.sin(timeSec * 5.6);
      return {
        eyeDx: [0, 0],
        eyeDy: [chew * 1.2, chew * 1.2],
        mouthDx: 0,
        mouthDy: chew * 2.8,
        mouthScale: 1 + chew * 0.06,
      };
    }
    case "sipping_straw": {
      const sip = Math.sin(timeSec * 3.4);
      return {
        eyeDx: [0, 0],
        eyeDy: [sip * 2, sip * 2],
        mouthDx: 0,
        mouthDy: 0,
        mouthScale: 1,
      };
    }
    case "music_vibe": {
      const nod = Math.sin(timeSec * 3.8);
      const sway = Math.sin(timeSec * 1.9);
      return {
        eyeDx: [sway * 2.5, sway * 2.5],
        eyeDy: [nod * 3.4, nod * 3.4],
        mouthDx: sway * 2,
        mouthDy: nod * 2.4,
        mouthScale: 1,
      };
    }
    case "reading_scan": {
      const p = (timeSec * 0.55) % 1;
      let scanDx = 0;
      if (p < 0.42) {
        scanDx = 14 * (p / 0.42);
      } else if (p < 0.58) {
        const r = (p - 0.42) / 0.16;
        scanDx = lerp(14, -14, 0.5 - 0.5 * Math.cos(r * Math.PI));
      } else {
        scanDx = -14 * (1 - (p - 0.58) / 0.42);
      }
      return {
        eyeDx: [scanDx, scanDx],
        eyeDy: [0, 0],
        mouthDx: scanDx * 0.18,
        mouthDy: 0,
        mouthScale: 1,
      };
    }
    default:
      return ZERO_KINEMATICS;
  }
}

export function easeOutBack(t: number, startValue: number, endValue: number): number {
  const x = clamp(t, 0, 1);
  const c1 = 1.45;
  const c3 = c1 + 1;
  const u = x - 1;
  const eased = 1 + c3 * u * u * u + c1 * u * u;
  return startValue + (endValue - startValue) * eased;
}

export function drawSoftEyeBloom(
  cx: CanvasRenderingContext2D,
  x: number,
  y: number,
  outerRadius: number,
  palette: TintPalette,
): void {
  const halo = cx.createRadialGradient(x, y, outerRadius * 0.15, x, y, outerRadius);
  halo.addColorStop(0, palette.haloCore);
  halo.addColorStop(0.55, palette.haloMid);
  halo.addColorStop(1, palette.haloZero);
  cx.fillStyle = halo;
  fillCircle(cx, x, y, outerRadius);
}

export function fillHeart(
  cx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
  palette: TintPalette,
): void {
  const topY = y - size * 0.34;
  const bottomY = y + size * 0.78;
  const grad = cx.createRadialGradient(x, y, 0, x, y, size);
  grad.addColorStop(0, palette.core);
  grad.addColorStop(1, palette.edge);
  cx.fillStyle = grad;
  cx.beginPath();
  cx.moveTo(x, bottomY);
  cx.bezierCurveTo(
    x - size * 1.05,
    y + size * 0.16,
    x - size * 0.98,
    y - size * 0.76,
    x,
    topY,
  );
  cx.bezierCurveTo(
    x + size * 0.98,
    y - size * 0.76,
    x + size * 1.05,
    y + size * 0.16,
    x,
    bottomY,
  );
  cx.closePath();
  cx.fill();
}

export function drawOutlineHeart(
  cx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
  color: string,
): void {
  const topY = y - size * 0.32;
  const bottomY = y + size * 0.82;
  cx.strokeStyle = color;
  cx.lineWidth = 4.6;
  cx.beginPath();
  cx.moveTo(x, bottomY);
  cx.bezierCurveTo(
    x - size * 1.08,
    y + size * 0.16,
    x - size * 0.98,
    y - size * 0.78,
    x,
    topY,
  );
  cx.bezierCurveTo(
    x + size * 0.98,
    y - size * 0.78,
    x + size * 1.08,
    y + size * 0.16,
    x,
    bottomY,
  );
  cx.closePath();
  cx.stroke();
}

export function fillFourPointStar(
  cx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  color: string,
): void {
  const inner = radius * 0.26;
  cx.fillStyle = color;
  cx.beginPath();
  cx.moveTo(x, y - radius);
  cx.quadraticCurveTo(x + inner, y - inner, x + radius, y);
  cx.quadraticCurveTo(x + inner, y + inner, x, y + radius);
  cx.quadraticCurveTo(x - inner, y + inner, x - radius, y);
  cx.quadraticCurveTo(x - inner, y - inner, x, y - radius);
  cx.closePath();
  cx.fill();
}

export function fillDiamond(
  cx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  color: string,
): void {
  cx.fillStyle = color;
  cx.beginPath();
  cx.moveTo(x, y - radius);
  cx.lineTo(x + radius, y);
  cx.lineTo(x, y + radius);
  cx.lineTo(x - radius, y);
  cx.closePath();
  cx.fill();
}

export function drawSpiralEye(
  cx: CanvasRenderingContext2D,
  x: number,
  y: number,
  maxRadius: number,
  mirror: boolean,
  color: string,
  lineWidth: number,
  spinRad = 0,
): void {
  const steps = 54;
  const maxTheta = Math.PI * 5.4;
  const dir = mirror ? -1 : 1;
  cx.save();
  cx.translate(x, y);
  if (spinRad !== 0) {
    cx.rotate(dir * spinRad);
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

export function drawDroplet(
  cx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  color: string,
): void {
  cx.fillStyle = color;
  cx.beginPath();
  cx.moveTo(x, y - radius * 1.45);
  cx.quadraticCurveTo(x + radius * 1.15, y - radius * 0.1, x + radius * 0.88, y + radius * 0.48);
  cx.arc(x, y + radius * 0.36, radius * 0.92, Math.PI * 0.08, Math.PI * 0.92);
  cx.quadraticCurveTo(x - radius * 1.15, y - radius * 0.1, x, y - radius * 1.45);
  cx.closePath();
  cx.fill();
}

export function drawZGlyph(
  cx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
  color: string,
  alpha: number,
): void {
  cx.save();
  cx.globalAlpha = alpha;
  cx.strokeStyle = color;
  cx.lineWidth = Math.max(3, size * 0.2);
  cx.beginPath();
  cx.moveTo(x - size * 0.45, y - size * 0.45);
  cx.lineTo(x + size * 0.45, y - size * 0.45);
  cx.lineTo(x - size * 0.45, y + size * 0.45);
  cx.lineTo(x + size * 0.45, y + size * 0.45);
  cx.stroke();
  cx.restore();
}

export function drawSingleNote(
  cx: CanvasRenderingContext2D,
  x: number,
  y: number,
  scale: number,
  color: string,
): void {
  cx.fillStyle = color;
  cx.strokeStyle = color;
  cx.lineWidth = 3.8 * scale;
  fillCircle(cx, x, y, 6.5 * scale);
  cx.beginPath();
  cx.moveTo(x + 5 * scale, y);
  cx.lineTo(x + 5 * scale, y - 26 * scale);
  cx.quadraticCurveTo(x + 16 * scale, y - 22 * scale, x + 15 * scale, y - 12 * scale);
  cx.stroke();
}

export function drawBeamedNote(
  cx: CanvasRenderingContext2D,
  x: number,
  y: number,
  scale: number,
  color: string,
): void {
  cx.fillStyle = color;
  cx.strokeStyle = color;
  cx.lineWidth = 3.8 * scale;
  fillCircle(cx, x, y, 6.5 * scale);
  fillCircle(cx, x + 22 * scale, y - 5 * scale, 6.5 * scale);
  cx.beginPath();
  cx.moveTo(x + 5 * scale, y);
  cx.lineTo(x + 5 * scale, y - 26 * scale);
  cx.lineTo(x + 27 * scale, y - 31 * scale);
  cx.lineTo(x + 27 * scale, y - 5 * scale);
  cx.stroke();
}

export function fillCircle(
  cx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
): void {
  cx.beginPath();
  cx.arc(x, y, r, 0, Math.PI * 2);
  cx.fill();
}
