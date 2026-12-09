import type { CanvasNumber, CanvasPaint, CanvasRenderingContext2D } from "nsh";
import type { FaceGlyphKind } from "../face-recipes";
import {
  addCanvasNumbers,
  mulCanvasNumbers,
  sampleNativeWave,
  type NativeFaceChannels,
} from "./native-face-motion";
import type { TintPalette, TokenResolver } from "./palette";

export interface NativeEyeAnchor {
  readonly x: CanvasNumber;
  readonly y: CanvasNumber;
  readonly scale: number;
}

export function fillGlyphCircle(
  cx: CanvasRenderingContext2D,
  x: CanvasNumber,
  y: CanvasNumber,
  r: CanvasNumber,
): void {
  cx.beginPath();
  cx.arc(x, y, r, 0, Math.PI * 2);
  cx.fill();
}

export function fillGlyphFourPointStar(
  cx: CanvasRenderingContext2D,
  x: CanvasNumber,
  y: CanvasNumber,
  radius: number,
  color: CanvasPaint,
  scaleNode: CanvasNumber = 1,
): void {
  const inner = radius * 0.26;
  cx.save();
  cx.translate(x, y);
  if (scaleNode !== 1) cx.scale(scaleNode, scaleNode);
  cx.fillStyle = color;
  cx.beginPath();
  cx.moveTo(0, -radius);
  cx.quadraticCurveTo(inner, -inner, radius, 0);
  cx.quadraticCurveTo(inner, inner, 0, radius);
  cx.quadraticCurveTo(-inner, inner, -radius, 0);
  cx.quadraticCurveTo(-inner, -inner, 0, -radius);
  cx.closePath();
  cx.fill();
  cx.restore();
}

export function fillGlyphDiamond(
  cx: CanvasRenderingContext2D,
  x: CanvasNumber,
  y: CanvasNumber,
  radius: number,
  color: CanvasPaint,
  scaleNode: CanvasNumber = 1,
): void {
  cx.save();
  cx.translate(x, y);
  if (scaleNode !== 1) cx.scale(scaleNode, scaleNode);
  cx.fillStyle = color;
  cx.beginPath();
  cx.moveTo(0, -radius);
  cx.lineTo(radius, 0);
  cx.lineTo(0, radius);
  cx.lineTo(-radius, 0);
  cx.closePath();
  cx.fill();
  cx.restore();
}

function drawOutlineHeart(
  cx: CanvasRenderingContext2D,
  x: CanvasNumber,
  y: CanvasNumber,
  size: number,
  color: CanvasPaint,
  scaleNode: CanvasNumber = 1,
): void {
  const topY = -size * 0.32;
  const bottomY = size * 0.82;
  cx.save();
  cx.translate(x, y);
  if (scaleNode !== 1) cx.scale(scaleNode, scaleNode);
  cx.strokeStyle = color;
  cx.lineWidth = 4.6;
  cx.beginPath();
  cx.moveTo(0, bottomY);
  cx.bezierCurveTo(-size * 1.08, size * 0.16, -size * 0.98, -size * 0.78, 0, topY);
  cx.bezierCurveTo(size * 0.98, -size * 0.78, size * 1.08, size * 0.16, 0, bottomY);
  cx.closePath();
  cx.stroke();
  cx.restore();
}

function drawDroplet(
  cx: CanvasRenderingContext2D,
  x: CanvasNumber,
  y: CanvasNumber,
  radius: number,
  color: CanvasPaint,
): void {
  cx.save();
  cx.translate(x, y);
  cx.fillStyle = color;
  cx.beginPath();
  cx.moveTo(0, -radius * 1.45);
  cx.quadraticCurveTo(radius * 1.15, -radius * 0.1, radius * 0.88, radius * 0.48);
  cx.arc(0, radius * 0.36, radius * 0.92, Math.PI * 0.08, Math.PI * 0.92);
  cx.quadraticCurveTo(-radius * 1.15, -radius * 0.1, 0, -radius * 1.45);
  cx.closePath();
  cx.fill();
  cx.restore();
}

export function drawSingleNote(
  cx: CanvasRenderingContext2D,
  x: CanvasNumber,
  y: CanvasNumber,
  scale: number,
  color: CanvasPaint,
): void {
  cx.save();
  cx.translate(x, y);
  cx.fillStyle = color;
  cx.strokeStyle = color;
  cx.lineWidth = 3.8 * scale;
  fillGlyphCircle(cx, 0, 0, 6.5 * scale);
  cx.beginPath();
  cx.moveTo(5 * scale, 0);
  cx.lineTo(5 * scale, -26 * scale);
  cx.quadraticCurveTo(16 * scale, -22 * scale, 15 * scale, -12 * scale);
  cx.stroke();
  cx.restore();
}

export function drawBeamedNote(
  cx: CanvasRenderingContext2D,
  x: CanvasNumber,
  y: CanvasNumber,
  scale: number,
  color: CanvasPaint,
): void {
  cx.save();
  cx.translate(x, y);
  cx.fillStyle = color;
  cx.strokeStyle = color;
  cx.lineWidth = 3.8 * scale;
  fillGlyphCircle(cx, 0, 0, 6.5 * scale);
  fillGlyphCircle(cx, 22 * scale, -5 * scale, 6.5 * scale);
  cx.beginPath();
  cx.moveTo(5 * scale, 0);
  cx.lineTo(5 * scale, -26 * scale);
  cx.lineTo(27 * scale, -31 * scale);
  cx.lineTo(27 * scale, -5 * scale);
  cx.stroke();
  cx.restore();
}

/** Draws emotion & reaction companion glyphs; returns true when handled. */
export function drawNativeEmotionGlyph(
  cx: CanvasRenderingContext2D,
  glyph: FaceGlyphKind,
  eyeCenters: readonly [NativeEyeAnchor, NativeEyeAnchor],
  alpha: CanvasNumber,
  palette: TintPalette,
  resolveToken: TokenResolver,
  channels: NativeFaceChannels,
  ambientActive: boolean,
): boolean {
  const waveFast = (fn: (p: number) => number, samples = 12): CanvasNumber =>
    ambientActive ? sampleNativeWave(channels.ambientFast, samples, fn) : fn(0);
  const waveSlow = (fn: (p: number) => number, samples = 12): CanvasNumber =>
    ambientActive ? sampleNativeWave(channels.ambientSlow, samples, fn) : fn(0);

  switch (glyph) {
    case "blush":
      for (let i = 0; i < 2; i++) {
        cx.save();
        cx.translate(
          addCanvasNumbers(eyeCenters[i].x, i === 0 ? -12 : 12),
          addCanvasNumbers(eyeCenters[i].y, 88),
        );
        cx.scale(1, 0.52);
        const grad = cx.createRadialGradient(0, 0, 4, 0, 0, 56);
        grad.addColorStop(0, resolveToken("face-rose-blush"));
        grad.addColorStop(1, resolveToken("face-rose-zero"));
        cx.fillStyle = grad;
        fillGlyphCircle(cx, 0, 0, 56);
        cx.restore();
      }
      return true;
    case "scan_trails": {
      const shimmer = waveFast((p) => 0.24 + 0.14 * Math.abs(Math.sin(p * Math.PI * 2)));
      const stretch = waveFast((p) => Math.sin(p * Math.PI * 2) * 8);
      cx.strokeStyle = palette.stroke;
      cx.lineWidth = 3;
      cx.globalAlpha = mulCanvasNumbers(alpha, shimmer);
      for (const eye of eyeCenters) {
        cx.save();
        cx.translate(eye.x, eye.y);
        cx.beginPath();
        cx.moveTo(addCanvasNumbers(-132, mulCanvasNumbers(stretch, -1)), -46);
        cx.lineTo(-86, -46);
        cx.moveTo(addCanvasNumbers(-142, mulCanvasNumbers(stretch, 0.6)), 38);
        cx.lineTo(-90, 38);
        cx.stroke();
        cx.restore();
      }
      return true;
    }
    case "spark_exclaim": {
      const bobY = waveFast((p) => Math.sin(p * Math.PI * 2) * 3);
      cx.save();
      cx.translate(0, bobY);
      cx.strokeStyle = palette.core;
      cx.fillStyle = palette.core;
      cx.lineWidth = 6.5;
      cx.beginPath();
      cx.moveTo(310, 38);
      cx.lineTo(310, 68);
      cx.stroke();
      fillGlyphCircle(cx, 310, 84, 4.2);
      cx.restore();
      return true;
    }
    case "star_sparkle": {
      const twinkle = waveFast((p) => 1 + 0.14 * Math.sin(p * Math.PI * 2));
      const subR = waveFast((p) => Math.max(1.5, 3.2 * (1 - 0.2 * Math.sin(p * Math.PI * 2))));
      const amber = resolveToken("face-amber-core");
      fillGlyphFourPointStar(cx, 582, 56, 22, amber, twinkle);
      cx.fillStyle = amber;
      fillGlyphCircle(cx, 602, 80, subR);
      return true;
    }
    case "forehead_star": {
      const twinkle = waveFast((p) => 1 + 0.12 * Math.sin(p * Math.PI * 2));
      const bobY = waveSlow((p) => 74 + Math.sin(p * Math.PI * 2) * 2.5);
      fillGlyphFourPointStar(cx, 310, bobY, 30, palette.core, twinkle);
      return true;
    }
    case "question": {
      const bobY = waveFast((p) => 68 + Math.sin(p * Math.PI * 2) * 3);
      const tilt = waveSlow((p) => Math.sin(p * Math.PI * 2) * 0.09);
      cx.save();
      cx.translate(582, bobY);
      cx.rotate(tilt);
      cx.translate(-582, -68);
      cx.strokeStyle = palette.core;
      cx.fillStyle = palette.core;
      cx.lineWidth = 5.5;
      cx.beginPath();
      cx.arc(582, 52, 13, Math.PI * 1.1, Math.PI * 0.35);
      cx.quadraticCurveTo(582, 70, 582, 76);
      cx.stroke();
      fillGlyphCircle(cx, 582, 90, 3.6);
      cx.restore();
      return true;
    }
    case "heart_float": {
      const swayX = waveSlow((p) => 578 + Math.sin(p * Math.PI * 2) * 3.5);
      const bobY = waveFast((p) => 66 - Math.sin(p * Math.PI * 2) * 5);
      const pulse = waveFast((p) => 1 + 0.07 * Math.sin(p * Math.PI * 2));
      drawOutlineHeart(cx, swayX, bobY, 22, resolveToken("face-rose-core"), pulse);
      return true;
    }
    case "teardrop": {
      const dripY = waveFast((p) => 86 + (1 - Math.cos(p * Math.PI * 2)) * 3.5);
      drawDroplet(
        cx,
        addCanvasNumbers(eyeCenters[0].x, -36),
        addCanvasNumbers(eyeCenters[0].y, dripY),
        18,
        resolveToken("face-mist-core"),
      );
      return true;
    }
    case "corner_tear": {
      const dripY = waveSlow((p) => 18 + (1 - Math.cos(p * Math.PI * 2)) * 2.2);
      drawDroplet(
        cx,
        addCanvasNumbers(eyeCenters[1].x, 56),
        addCanvasNumbers(eyeCenters[1].y, dripY),
        9,
        resolveToken("face-mist-core"),
      );
      return true;
    }
    case "sweat_drop": {
      const dripY = waveFast((p) => 78 + (1 - Math.cos(p * Math.PI * 2)) * 4);
      drawDroplet(cx, 582, dripY, 19, resolveToken("face-mist-core"));
      return true;
    }
    case "gloom_lines": {
      cx.strokeStyle = palette.stroke;
      cx.lineWidth = 4;
      const xs = [566, 580, 594];
      const ys = [42, 34, 46];
      for (let i = 0; i < 3; i++) {
        const dy = waveFast(
          (p) =>
            (1 - Math.cos(p * Math.PI * 2)) * 3.2 +
            (1 - Math.cos(p * Math.PI * 2 + i * 0.55)) * 1.2,
        );
        cx.save();
        cx.translate(0, dy);
        cx.beginPath();
        cx.moveTo(xs[i], ys[i]);
        cx.lineTo(xs[i], ys[i] + 28);
        cx.stroke();
        cx.restore();
      }
      return true;
    }
    case "sigh_puff": {
      const driftX = waveSlow((p) => (0.5 - 0.5 * Math.cos(p * Math.PI * 2)) * 9);
      const driftY = waveSlow((p) => -(0.5 - 0.5 * Math.cos(p * Math.PI * 2)) * 3);
      const puffAlpha = waveSlow((p) => 0.78 - (0.5 - 0.5 * Math.cos(p * Math.PI * 2)) * 0.24);
      cx.save();
      cx.translate(driftX, driftY);
      cx.strokeStyle = palette.stroke;
      cx.lineWidth = 4.2;
      cx.globalAlpha = mulCanvasNumbers(alpha, puffAlpha);
      cx.beginPath();
      cx.moveTo(352, 266);
      cx.quadraticCurveTo(398, 278, 418, 258);
      cx.arc(408, 248, 12, Math.PI * 0.3, Math.PI * 1.45, true);
      cx.stroke();
      cx.restore();
      return true;
    }
    default:
      return false;
  }
}
