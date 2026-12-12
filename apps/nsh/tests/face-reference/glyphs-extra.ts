import type { CanvasRenderingContext2D } from "nsh";
import type { FaceGlyphKind } from "../../ui/face-recipes";
import { clamp, lerp, type TintPalette, type TokenResolver } from "../../ui/face/palette";
import { fillCircle, fillDiamond, fillFourPointStar } from "./shapes";

export function drawExtraGlyph(
  cx: CanvasRenderingContext2D,
  glyph: FaceGlyphKind,
  eyeCenters: ReadonlyArray<{ x: number; y: number; scale: number }>,
  ambientOpacity: number,
  palette: TintPalette,
  resolveToken: TokenResolver,
  timeSec = 0,
): void {
  switch (glyph) {
    case "glasses": {
      const left = eyeCenters[0];
      const right = eyeCenters[1];
      const leftFrameR = 96 * left.scale + 12;
      const rightFrameR = 96 * right.scale + 12;
      cx.strokeStyle = palette.core;
      cx.lineWidth = 4.5;
      cx.beginPath();
      cx.arc(left.x, left.y, leftFrameR, 0, Math.PI * 2);
      cx.stroke();
      cx.beginPath();
      cx.arc(right.x, right.y, rightFrameR, 0, Math.PI * 2);
      cx.stroke();
      // Bridge connecting inner rims & outer temple ticks
      cx.beginPath();
      cx.moveTo(left.x + leftFrameR, left.y - 4);
      cx.quadraticCurveTo(
        (left.x + right.x) / 2,
        (left.y + right.y) / 2 - 24,
        right.x - rightFrameR,
        right.y - 4,
      );
      cx.stroke();
      cx.beginPath();
      cx.moveTo(left.x - leftFrameR - 10, left.y - 4);
      cx.lineTo(left.x - leftFrameR, left.y - 4);
      cx.moveTo(right.x + rightFrameR, right.y - 4);
      cx.lineTo(right.x + rightFrameR + 10, right.y - 4);
      cx.stroke();
      break;
    }
    case "timer_clock": {
      const minAngle = -Math.PI / 2 + timeSec * 2.2;
      const hourAngle = Math.PI / 6 + timeSec * 0.22;
      cx.strokeStyle = palette.core;
      cx.lineWidth = 4.2;
      cx.beginPath();
      cx.arc(310, 68, 24, 0, Math.PI * 2);
      cx.stroke();
      // Top button & rotating hands
      cx.beginPath();
      cx.moveTo(303, 39);
      cx.lineTo(317, 39);
      cx.moveTo(310, 68);
      cx.lineTo(310 + Math.cos(minAngle) * 14, 68 + Math.sin(minAngle) * 14);
      cx.moveTo(310, 68);
      cx.lineTo(310 + Math.cos(hourAngle) * 11.5, 68 + Math.sin(hourAngle) * 11.5);
      cx.stroke();
      break;
    }
    case "confetti": {
      const amber = resolveToken("face-amber-core");
      const rose = resolveToken("face-rose-core");
      const sage = resolveToken("face-sage-core");
      const bob = (i: number) => Math.sin(timeSec * 3.2 + i * 1.1) * 5.5;
      const sway = (i: number) => Math.sin(timeSec * 2.1 + i * 1.7) * 3.2;
      const tw = (i: number) => 1 + 0.14 * Math.sin(timeSec * 4.2 + i * 1.3);
      fillFourPointStar(cx, 54 + sway(0), 128 + bob(0), 12 * tw(0), sage);
      fillFourPointStar(cx, 566 + sway(1), 98 + bob(1), 16 * tw(1), sage);
      fillFourPointStar(cx, 588 + sway(2), 168 + bob(2), 11 * tw(2), amber);
      fillDiamond(cx, 128 + sway(3), 66 + bob(3), 9 * tw(3), rose);
      fillDiamond(cx, 96 + sway(4), 268 + bob(4), 13 * tw(4), rose);
      cx.fillStyle = amber;
      fillCircle(cx, 392 + sway(5), 58 + bob(5), 6 * tw(5));
      fillCircle(cx, 546 + sway(6), 228 + bob(6), 7 * tw(6));
      cx.fillStyle = sage;
      fillCircle(cx, 286 + sway(7), 78 + bob(7), 5 * tw(7));
      break;
    }
    case "terminal_prompt": {
      const cursorAlpha = clamp(0.5 + Math.cos(timeSec * Math.PI * 2.2) * 1.4, 0.08, 1);
      cx.strokeStyle = palette.core;
      cx.lineWidth = 4.2;
      cx.beginPath();
      cx.moveTo(560, 44);
      cx.lineTo(574, 55);
      cx.lineTo(560, 66);
      cx.stroke();
      cx.save();
      cx.globalAlpha = ambientOpacity * cursorAlpha;
      cx.beginPath();
      cx.moveTo(580, 68);
      cx.lineTo(598, 68);
      cx.stroke();
      cx.restore();
      break;
    }
    case "magnifier": {
      const right = eyeCenters[1];
      const ox = Math.sin(timeSec * 2.6) * 7.5;
      const oy = (1 - Math.cos(timeSec * 2.6)) * 4.5;
      const mx = right.x + ox;
      const my = right.y + oy;
      const ringR = 92 * right.scale + 18;
      cx.strokeStyle = palette.core;
      cx.lineWidth = 5;
      cx.beginPath();
      cx.arc(mx, my, ringR, 0, Math.PI * 2);
      cx.stroke();
      cx.lineWidth = 10;
      cx.beginPath();
      cx.moveTo(mx + ringR * 0.72, my + ringR * 0.72);
      cx.lineTo(mx + ringR * 1.08, my + ringR * 1.08);
      cx.stroke();
      break;
    }
    case "checkmark": {
      const bobY = Math.sin(timeSec * 2.6) * 2.5;
      cx.strokeStyle = resolveToken("face-sage-edge");
      cx.lineWidth = 5.5;
      cx.beginPath();
      cx.moveTo(566, 54 + bobY);
      cx.lineTo(577, 66 + bobY);
      cx.lineTo(598, 42 + bobY);
      cx.stroke();
      break;
    }
    case "warning_bang": {
      const pulse = 0.78 + 0.22 * Math.cos(timeSec * 4.2);
      const bobY = Math.sin(timeSec * 4.2) * 2.2;
      const amber = resolveToken("face-amber-edge");
      cx.save();
      cx.globalAlpha = ambientOpacity * pulse;
      cx.strokeStyle = amber;
      cx.fillStyle = amber;
      cx.lineWidth = 6.5;
      cx.beginPath();
      cx.moveTo(584, 38 + bobY);
      cx.lineTo(584, 68 + bobY);
      cx.stroke();
      fillCircle(cx, 584, 84 + bobY, 4.2);
      cx.restore();
      break;
    }
    case "memory_dots": {
      const dots = [
        { x: 588, y: 86, r: 6 },
        { x: 578, y: 64, r: 8.5 },
        { x: 556, y: 52, r: 5.5 },
      ];
      cx.fillStyle = palette.core;
      for (let i = 0; i < dots.length; i++) {
        const d = dots[i];
        const phase = timeSec * 3.8 - i * 1.15 + 1.15;
        const wave = 0.5 + 0.5 * Math.cos(phase);
        const a = 0.38 + 0.62 * wave;
        const dy = -Math.sin(phase) * 2.4;
        cx.globalAlpha = ambientOpacity * a;
        fillCircle(cx, d.x, d.y + dy, d.r);
      }
      break;
    }
    case "hourglass": {
      const amber = resolveToken("face-amber-edge");
      cx.strokeStyle = amber;
      cx.lineWidth = 3.8;
      cx.beginPath();
      cx.moveTo(566, 40);
      cx.lineTo(594, 40);
      cx.moveTo(566, 82);
      cx.lineTo(594, 82);
      cx.moveTo(569, 40);
      cx.lineTo(591, 82);
      cx.moveTo(591, 40);
      cx.lineTo(569, 82);
      cx.stroke();
      const sandP = (timeSec * 0.95) % 1;
      const sandEnv = Math.sin(sandP * Math.PI);
      if (sandEnv > 0.01) {
        cx.save();
        cx.globalAlpha = ambientOpacity * 0.88 * sandEnv;
        cx.fillStyle = amber;
        fillCircle(cx, 580, lerp(61, 79, sandP), 2.3);
        cx.restore();
      }
      break;
    }
    case "offline_wave": {
      cx.strokeStyle = palette.stroke;
      cx.lineWidth = 3.8;
      const radii = [14, 26];
      for (let i = 0; i < radii.length; i++) {
        const pulse = 0.36 + 0.48 * (0.5 + 0.5 * Math.cos(timeSec * 2.8 - i * 1.0));
        cx.globalAlpha = ambientOpacity * pulse;
        cx.beginPath();
        cx.arc(578, 72, radii[i], -Math.PI * 0.78, -Math.PI * 0.22);
        cx.stroke();
      }
      // Slash across wave
      cx.globalAlpha = ambientOpacity * 0.78;
      cx.beginPath();
      cx.moveTo(562, 42);
      cx.lineTo(594, 74);
      cx.stroke();
      break;
    }
    case "lightning": {
      const bobY = Math.sin(timeSec * 2.8) * 3.5;
      const pulse = 1 + 0.065 * Math.sin(timeSec * 2.8);
      cx.save();
      cx.translate(311, 67 + bobY);
      cx.scale(pulse, pulse);
      cx.translate(-311, -67);
      cx.fillStyle = resolveToken("face-sage-edge");
      cx.beginPath();
      cx.moveTo(316, 36);
      cx.lineTo(294, 68);
      cx.lineTo(310, 68);
      cx.lineTo(304, 98);
      cx.lineTo(328, 62);
      cx.lineTo(312, 62);
      cx.closePath();
      cx.fill();
      cx.restore();
      break;
    }
    case "wifi_arcs": {
      cx.strokeStyle = palette.core;
      cx.lineWidth = 4.6;
      const radii = [22, 38, 54];
      for (let i = 0; i < radii.length; i++) {
        const wave = 0.32 + 0.68 * (0.5 + 0.5 * Math.cos(timeSec * 4.4 - i * 1.05));
        cx.globalAlpha = ambientOpacity * wave;
        cx.beginPath();
        cx.arc(544, 94, radii[i], -Math.PI * 0.46, -Math.PI * 0.04);
        cx.stroke();
      }
      break;
    }
    case "sun_rays": {
      const amber = resolveToken("face-amber-core");
      const spin = timeSec * 0.55;
      cx.fillStyle = amber;
      cx.strokeStyle = amber;
      fillCircle(cx, 576, 56, 12);
      cx.lineWidth = 3.2;
      for (let i = 0; i < 8; i++) {
        const a = (i * Math.PI) / 4 + spin;
        const outer = 23 + Math.sin(timeSec * 2.6 + (i % 2) * Math.PI) * 1.4;
        cx.beginPath();
        cx.moveTo(576 + Math.cos(a) * 17, 56 + Math.sin(a) * 17);
        cx.lineTo(576 + Math.cos(a) * outer, 56 + Math.sin(a) * outer);
        cx.stroke();
      }
      break;
    }
    case "raindrops": {
      cx.strokeStyle = resolveToken("face-mist-core");
      cx.lineWidth = 5;
      const lanes = [
        { x: 568, y: 26 },
        { x: 590, y: 34 },
        { x: 606, y: 24 },
      ];
      for (let i = 0; i < lanes.length; i++) {
        const phase = ((timeSec * 0.78) + (i + 0.25) / lanes.length) % 1;
        const env = Math.sin(phase * Math.PI);
        const rx = lanes[i].x - phase * 18;
        const ry = lanes[i].y + phase * 34;
        cx.save();
        cx.globalAlpha = ambientOpacity * 0.92 * env;
        cx.beginPath();
        cx.moveTo(rx, ry);
        cx.lineTo(rx - 12, ry + 21);
        cx.stroke();
        cx.restore();
      }
      break;
    }
    default:
      break;
  }
}
