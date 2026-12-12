import type { CanvasRenderingContext2D } from "nsh";
import type { FaceGlyphKind } from "../../ui/face-recipes";
import { clamp, lerp, type TintPalette, type TokenResolver } from "../../ui/face/palette";
import {
  drawBeamedNote,
  drawDroplet,
  drawOutlineHeart,
  drawSingleNote,
  drawZGlyph,
  fillCircle,
  fillFourPointStar,
  fillHeart,
} from "./shapes";

export function drawPrimaryGlyph(
  cx: CanvasRenderingContext2D,
  glyph: FaceGlyphKind,
  eyeCenters: ReadonlyArray<{ x: number; y: number; scale: number }>,
  ambientOpacity: number,
  palette: TintPalette,
  resolveToken: TokenResolver,
  timeSec = 0,
): boolean {
  switch (glyph) {
    case "blush": {
      for (let i = 0; i < 2; i++) {
        const bx = eyeCenters[i].x + (i === 0 ? -12 : 12);
        const by = eyeCenters[i].y + 88;
        cx.save();
        cx.translate(bx, by);
        cx.scale(1, 0.52);
        const grad = cx.createRadialGradient(0, 0, 4, 0, 0, 56);
        grad.addColorStop(0, resolveToken("face-rose-blush"));
        grad.addColorStop(1, resolveToken("face-rose-zero"));
        cx.fillStyle = grad;
        fillCircle(cx, 0, 0, 56);
        cx.restore();
      }
      break;
    }
    case "scan_trails": {
      const shimmer = 0.24 + 0.14 * Math.abs(Math.sin(timeSec * 3.4));
      const stretch = Math.sin(timeSec * 3.4) * 8;
      cx.strokeStyle = palette.stroke;
      cx.lineWidth = 3;
      cx.globalAlpha = ambientOpacity * shimmer;
      for (const eye of eyeCenters) {
        cx.beginPath();
        cx.moveTo(eye.x - 132 - stretch, eye.y - 46);
        cx.lineTo(eye.x - 86, eye.y - 46);
        cx.moveTo(eye.x - 142 + stretch * 0.6, eye.y + 38);
        cx.lineTo(eye.x - 90, eye.y + 38);
        cx.stroke();
      }
      break;
    }
    case "spark_exclaim": {
      const bobY = Math.sin(timeSec * 3.2) * 3;
      cx.strokeStyle = palette.core;
      cx.fillStyle = palette.core;
      cx.lineWidth = 6.5;
      cx.beginPath();
      cx.moveTo(310, 38 + bobY);
      cx.lineTo(310, 68 + bobY);
      cx.stroke();
      fillCircle(cx, 310, 84 + bobY, 4.2);
      break;
    }
    case "star_sparkle": {
      const twinkle = 1 + 0.14 * Math.sin(timeSec * 3.8);
      const subTwinkle = 1 - 0.2 * Math.sin(timeSec * 3.8);
      fillFourPointStar(cx, 582, 56, 22 * twinkle, resolveToken("face-amber-core"));
      fillCircle(cx, 602, 80, Math.max(1.5, 3.2 * subTwinkle));
      break;
    }
    case "forehead_star": {
      const twinkle = 1 + 0.12 * Math.sin(timeSec * 3.2);
      const bobY = Math.sin(timeSec * 2.2) * 2.5;
      fillFourPointStar(cx, 310, 74 + bobY, 30 * twinkle, palette.core);
      break;
    }
    case "question": {
      const bobY = Math.sin(timeSec * 2.8) * 3;
      const tilt = Math.sin(timeSec * 2.0) * 0.09;
      cx.save();
      cx.translate(582, 68 + bobY);
      cx.rotate(tilt);
      cx.translate(-582, -68);
      cx.strokeStyle = palette.core;
      cx.fillStyle = palette.core;
      cx.lineWidth = 5.5;
      cx.beginPath();
      cx.arc(582, 52, 13, Math.PI * 1.1, Math.PI * 0.35);
      cx.quadraticCurveTo(582, 70, 582, 76);
      cx.stroke();
      fillCircle(cx, 582, 90, 3.6);
      cx.restore();
      break;
    }
    case "heart_float": {
      const swayX = Math.sin(timeSec * 2.2) * 3.5;
      const bobY = -Math.sin(timeSec * 2.9) * 5;
      const pulse = 1 + 0.07 * Math.sin(timeSec * 2.9);
      drawOutlineHeart(
        cx,
        578 + swayX,
        66 + bobY,
        22 * pulse,
        resolveToken("face-rose-core"),
      );
      break;
    }
    case "teardrop": {
      const dripY = (1 - Math.cos(timeSec * 2.6)) * 3.5;
      drawDroplet(
        cx,
        eyeCenters[0].x - 36,
        eyeCenters[0].y + 86 + dripY,
        18,
        resolveToken("face-mist-core"),
      );
      break;
    }
    case "corner_tear": {
      const dripY = (1 - Math.cos(timeSec * 2.2)) * 2.2;
      drawDroplet(
        cx,
        eyeCenters[1].x + 56,
        eyeCenters[1].y + 18 + dripY,
        9,
        resolveToken("face-mist-core"),
      );
      break;
    }
    case "sweat_drop": {
      const dripY = (1 - Math.cos(timeSec * 2.8)) * 4;
      drawDroplet(cx, 582, 78 + dripY, 19, resolveToken("face-mist-core"));
      break;
    }
    case "gloom_lines": {
      const sinkY = (1 - Math.cos(timeSec * 2.4)) * 3.2;
      cx.strokeStyle = palette.stroke;
      cx.lineWidth = 4;
      const xs = [566, 580, 594];
      const ys = [42, 34, 46];
      for (let i = 0; i < 3; i++) {
        const stagger = (1 - Math.cos(timeSec * 2.4 + i * 0.55)) * 1.2;
        cx.beginPath();
        cx.moveTo(xs[i], ys[i] + sinkY + stagger);
        cx.lineTo(xs[i], ys[i] + 28 + sinkY + stagger);
        cx.stroke();
      }
      break;
    }
    case "sigh_puff": {
      const breath = 0.5 - 0.5 * Math.cos(timeSec * 2.1);
      const driftX = breath * 9;
      const driftY = -breath * 3;
      cx.save();
      cx.translate(driftX, driftY);
      cx.strokeStyle = palette.stroke;
      cx.lineWidth = 4.2;
      cx.globalAlpha = ambientOpacity * (0.78 - breath * 0.24);
      cx.beginPath();
      cx.moveTo(352, 266);
      cx.quadraticCurveTo(398, 278, 418, 258);
      cx.arc(408, 248, 12, Math.PI * 0.3, Math.PI * 1.45, true);
      cx.stroke();
      cx.restore();
      break;
    }
    case "zzz": {
      // 3 staggered Z glyphs continuously spawning near brow, swaying & rising, dissolving at top
      for (let i = 0; i < 3; i++) {
        const phase = ((timeSec * 0.36) + (i + 0.5) / 3) % 1;
        const env =
          phase < 0.22
            ? phase / 0.22
            : phase > 0.76
              ? (1 - phase) / 0.24
              : 1;
        const zx = lerp(512, 590, phase) + Math.sin(phase * Math.PI * 2) * 5;
        const zy = lerp(104, 26, phase);
        const zSize = lerp(11.5, 25.5, phase);
        if (env > 0.01) {
          drawZGlyph(cx, zx, zy, zSize, palette.core, ambientOpacity * env * 0.95);
        }
      }
      break;
    }
    case "coffee_cup": {
      cx.fillStyle = palette.core;
      cx.strokeStyle = palette.stroke;
      cx.lineWidth = 3.5;
      // Cup body
      cx.beginPath();
      cx.moveTo(286, 266);
      cx.lineTo(330, 266);
      cx.quadraticCurveTo(328, 300, 308, 300);
      cx.quadraticCurveTo(288, 300, 286, 266);
      cx.closePath();
      cx.fill();
      // Cup handle & saucer
      cx.beginPath();
      cx.arc(331, 281, 8, -Math.PI * 0.45, Math.PI * 0.45);
      cx.stroke();
      cx.beginPath();
      cx.moveTo(278, 306);
      cx.lineTo(338, 306);
      cx.stroke();
      // Two rising curling steam wisps
      cx.lineWidth = 3;
      const steamLanes = [300, 316];
      for (let i = 0; i < 2; i++) {
        const sx = steamLanes[i];
        const phase = ((timeSec * 0.46) + (i + 0.36) / 2) % 1;
        const env = Math.sin(phase * Math.PI);
        const baseY = 258 - phase * 16;
        const sway = Math.sin(phase * Math.PI * 2 + i * 1.6) * 4.2;
        cx.save();
        cx.globalAlpha = ambientOpacity * 0.78 * env;
        cx.beginPath();
        cx.moveTo(sx, baseY);
        cx.quadraticCurveTo(sx - 5 + sway, baseY - 10, sx + 2 + sway * 0.7, baseY - 18);
        cx.quadraticCurveTo(sx + 6 - sway * 0.5, baseY - 24, sx + sway * 0.4, baseY - 31);
        cx.stroke();
        cx.restore();
      }
      break;
    }
    case "chew_cheeks": {
      const chew = Math.sin(timeSec * 5.6);
      const puffR = Math.max(12, 18 + chew * 1.8);
      const puffDx = chew * 3.2;
      cx.strokeStyle = palette.core;
      cx.lineWidth = 5;
      cx.beginPath();
      cx.arc(258 - puffDx, 256, puffR, Math.PI * 0.68, Math.PI * 1.32);
      cx.stroke();
      cx.beginPath();
      cx.arc(362 + puffDx, 256, puffR, -Math.PI * 0.32, Math.PI * 0.32);
      cx.stroke();
      break;
    }
    case "straw_cup": {
      const bobY = Math.sin(timeSec * 3.4) * 1.5;
      cx.strokeStyle = palette.core;
      cx.lineWidth = 5.5;
      // Straw from mouth into cup
      cx.beginPath();
      cx.moveTo(304, 232);
      cx.lineTo(328, 256 + bobY * 0.5);
      cx.lineTo(318, 326 + bobY);
      cx.stroke();
      // Sipping droplet traveling smoothly up the straw (sipEnv = 0 at t = 0)
      const sipP = (timeSec * 0.72) % 1;
      const sipEnv = Math.sin(sipP * Math.PI);
      if (sipEnv > 0.01) {
        let bx = 318;
        let by = 320;
        if (sipP < 0.68) {
          const seg = sipP / 0.68;
          bx = lerp(318, 328, seg);
          by = lerp(322 + bobY, 256 + bobY * 0.5, seg);
        } else {
          const seg = (sipP - 0.68) / 0.32;
          bx = lerp(328, 304, seg);
          by = lerp(256 + bobY * 0.5, 232, seg);
        }
        cx.save();
        cx.globalAlpha = ambientOpacity * 0.85 * sipEnv;
        cx.fillStyle = palette.core;
        fillCircle(cx, bx, by, 4.2);
        cx.restore();
      }
      // Cup rim & sides
      cx.lineWidth = 4.5;
      cx.beginPath();
      cx.moveTo(266, 328 + bobY);
      cx.lineTo(262, 286 + bobY);
      cx.lineTo(358, 286 + bobY);
      cx.lineTo(354, 328 + bobY);
      cx.stroke();
      break;
    }
    case "music_notes": {
      const n1x = 42 + Math.sin(timeSec * 2.4) * 3.5;
      const n1y = 168 + Math.sin(timeSec * 3.8) * 7;
      const n2x = 566 + Math.sin(timeSec * 2.1 + 1.2) * 3.5;
      const n2y = 94 + Math.sin(timeSec * 3.8 + 1.9) * 7.5;
      const n3x = 582 + Math.sin(timeSec * 2.6 + 2.4) * 3;
      const n3y = 198 + Math.sin(timeSec * 3.8 + 3.8) * 6.5;
      drawSingleNote(cx, n1x, n1y, 0.9, palette.core);
      drawBeamedNote(cx, n2x, n2y, 1, palette.core);
      drawSingleNote(cx, n3x, n3y, 0.78, palette.core);
      break;
    }
    default:
      return false;
  }
  return true;
}
