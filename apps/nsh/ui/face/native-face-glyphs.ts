import type { CanvasNumber, CanvasRenderingContext2D } from "nsh";
import type { FaceGlyphKind } from "../face-recipes";
import {
  drawBeamedNote,
  drawNativeEmotionGlyph,
  drawSingleNote,
  fillGlyphCircle as fillCircle,
  fillGlyphDiamond as fillDiamond,
  fillGlyphFourPointStar as fillFourPointStar,
  type NativeEyeAnchor,
} from "./native-face-glyph-emotion";
import {
  addCanvasNumbers,
  mulCanvasNumbers,
  sampleNativeWave,
  shiftNativeCycle,
  type NativeFaceChannels,
} from "./native-face-motion";
import type { TintPalette, TokenResolver } from "./palette";

export type { NativeEyeAnchor };

export function drawNativeGlyph(
  cx: CanvasRenderingContext2D,
  glyph: FaceGlyphKind,
  eyeCenters: readonly [NativeEyeAnchor, NativeEyeAnchor],
  alpha: CanvasNumber,
  palette: TintPalette,
  resolveToken: TokenResolver,
  channels: NativeFaceChannels,
  ambientActive: boolean,
): void {
  const fast = channels.ambientFast;
  const slow = channels.ambientSlow;
  const waveFast = (fn: (p: number) => number, samples = 12): CanvasNumber =>
    ambientActive ? sampleNativeWave(fast, samples, fn) : fn(0);
  const waveSlow = (fn: (p: number) => number, samples = 12): CanvasNumber =>
    ambientActive ? sampleNativeWave(slow, samples, fn) : fn(0);

  cx.save();
  cx.globalAlpha = alpha;
  cx.lineCap = "round";
  cx.lineJoin = "round";

  if (
    drawNativeEmotionGlyph(
      cx,
      glyph,
      eyeCenters,
      alpha,
      palette,
      resolveToken,
      channels,
      ambientActive,
    )
  ) {
    cx.restore();
    return;
  }

  switch (glyph) {
    case "zzz": {
      for (let i = 0; i < 3; i++) {
        const shift = (i + 0.5) / 3;
        const ph = ambientActive ? shiftNativeCycle(slow, shift) : null;
        const zx: CanvasNumber = ph
          ? sampleNativeWave(ph, 12, (p) => 512 + 78 * p + Math.sin(p * Math.PI * 2) * 5)
          : 512 + 78 * shift + Math.sin(shift * Math.PI * 2) * 5;
        const zy: CanvasNumber = ph
          ? ph.interpolate({ inputRange: [0, 1], outputRange: [104, 26] })
          : 104 - 78 * shift;
        const zScale: CanvasNumber = ph
          ? ph.interpolate({ inputRange: [0, 1], outputRange: [11.5 / 20, 25.5 / 20] })
          : (11.5 + 14 * shift) / 20;
        const zAlpha: CanvasNumber = ph
          ? ph.interpolate({
              inputRange: [0, 0.22, 0.76, 1],
              outputRange: [0, 0.95, 0.95, 0],
            })
          : (shift < 0.22 ? shift / 0.22 : shift > 0.76 ? (1 - shift) / 0.24 : 1) * 0.95;
        cx.save();
        cx.globalAlpha = mulCanvasNumbers(alpha, zAlpha);
        cx.translate(zx, zy);
        cx.scale(zScale, zScale);
        cx.strokeStyle = palette.core;
        cx.lineWidth = 4;
        cx.beginPath();
        cx.moveTo(-9, -9);
        cx.lineTo(9, -9);
        cx.lineTo(-9, 9);
        cx.lineTo(9, 9);
        cx.stroke();
        cx.restore();
      }
      break;
    }
    case "coffee_cup": {
      cx.fillStyle = palette.core;
      cx.strokeStyle = palette.stroke;
      cx.lineWidth = 3.5;
      cx.beginPath();
      cx.moveTo(286, 266);
      cx.lineTo(330, 266);
      cx.quadraticCurveTo(328, 300, 308, 300);
      cx.quadraticCurveTo(288, 300, 286, 266);
      cx.closePath();
      cx.fill();
      cx.beginPath();
      cx.arc(331, 281, 8, -Math.PI * 0.45, Math.PI * 0.45);
      cx.stroke();
      cx.beginPath();
      cx.moveTo(278, 306);
      cx.lineTo(338, 306);
      cx.stroke();
      cx.lineWidth = 3;
      const steamLanes = [300, 316];
      for (let i = 0; i < 2; i++) {
        const shift = (i + 0.36) / 2;
        const ph = ambientActive ? shiftNativeCycle(slow, shift) : null;
        const dy: CanvasNumber = ph
          ? ph.interpolate({ inputRange: [0, 1], outputRange: [0, -16] })
          : -16 * shift;
        const dx: CanvasNumber = ph
          ? sampleNativeWave(ph, 12, (p) => Math.sin(p * Math.PI * 2 + i * 1.6) * 3.5)
          : Math.sin(shift * Math.PI * 2 + i * 1.6) * 3.5;
        const env: CanvasNumber = ph
          ? sampleNativeWave(ph, 12, (p) => 0.78 * Math.sin(p * Math.PI))
          : 0.78 * Math.sin(shift * Math.PI);
        const sx = steamLanes[i];
        cx.save();
        cx.globalAlpha = mulCanvasNumbers(alpha, env);
        cx.translate(dx, dy);
        cx.beginPath();
        cx.moveTo(sx, 258);
        cx.quadraticCurveTo(sx - 5, 248, sx + 2, 240);
        cx.quadraticCurveTo(sx + 6, 234, sx, 227);
        cx.stroke();
        cx.restore();
      }
      break;
    }
    case "chew_cheeks": {
      const puffDx = waveFast((p) => Math.sin(p * Math.PI * 4) * 3.2, 16);
      const puffScale = waveFast((p) => 1 + 0.1 * Math.sin(p * Math.PI * 4), 16);
      cx.strokeStyle = palette.core;
      cx.lineWidth = 5;
      cx.save();
      cx.translate(addCanvasNumbers(258, mulCanvasNumbers(puffDx, -1)), 256);
      cx.scale(puffScale, puffScale);
      cx.beginPath();
      cx.arc(0, 0, 18, Math.PI * 0.68, Math.PI * 1.32);
      cx.stroke();
      cx.restore();
      cx.save();
      cx.translate(addCanvasNumbers(362, puffDx), 256);
      cx.scale(puffScale, puffScale);
      cx.beginPath();
      cx.arc(0, 0, 18, -Math.PI * 0.32, Math.PI * 0.32);
      cx.stroke();
      cx.restore();
      break;
    }
    case "straw_cup": {
      const bobY = waveFast((p) => Math.sin(p * Math.PI * 2) * 1.5);
      cx.save();
      cx.translate(0, bobY);
      cx.strokeStyle = palette.core;
      cx.lineWidth = 5.5;
      cx.beginPath();
      cx.moveTo(304, 232);
      cx.lineTo(328, 256);
      cx.lineTo(318, 326);
      cx.stroke();
      const bx = waveFast((p) => (p < 0.68 ? 318 + 10 * (p / 0.68) : 328 - 24 * ((p - 0.68) / 0.32)), 14);
      const by = waveFast((p) => (p < 0.68 ? 322 - 66 * (p / 0.68) : 256 - 24 * ((p - 0.68) / 0.32)), 14);
      const bAlpha = waveFast((p) => 0.85 * Math.sin(p * Math.PI), 14);
      cx.save();
      cx.globalAlpha = mulCanvasNumbers(alpha, bAlpha);
      cx.fillStyle = palette.core;
      fillCircle(cx, bx, by, 4.2);
      cx.restore();
      cx.lineWidth = 4.5;
      cx.beginPath();
      cx.moveTo(266, 328);
      cx.lineTo(262, 286);
      cx.lineTo(358, 286);
      cx.lineTo(354, 328);
      cx.stroke();
      cx.restore();
      break;
    }
    case "music_notes": {
      const n1x = waveSlow((p) => 42 + Math.sin(p * Math.PI * 2) * 3.5);
      const n1y = waveFast((p) => 168 + Math.sin(p * Math.PI * 2) * 7);
      const n2x = waveSlow((p) => 566 + Math.sin(p * Math.PI * 2 + 1.2) * 3.5);
      const n2y = waveFast((p) => 94 + Math.sin(p * Math.PI * 2 + 1.9) * 7.5);
      const n3x = waveSlow((p) => 582 + Math.sin(p * Math.PI * 2 + 2.4) * 3);
      const n3y = waveFast((p) => 198 + Math.sin(p * Math.PI * 2 + 3.8) * 6.5);
      drawSingleNote(cx, n1x, n1y, 0.9, palette.core);
      drawBeamedNote(cx, n2x, n2y, 1, palette.core);
      drawSingleNote(cx, n3x, n3y, 0.78, palette.core);
      break;
    }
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
      cx.beginPath();
      cx.moveTo(addCanvasNumbers(left.x, leftFrameR), addCanvasNumbers(left.y, -4));
      cx.quadraticCurveTo(
        mulCanvasNumbers(addCanvasNumbers(left.x, right.x), 0.5),
        addCanvasNumbers(mulCanvasNumbers(addCanvasNumbers(left.y, right.y), 0.5), -24),
        addCanvasNumbers(right.x, -rightFrameR),
        addCanvasNumbers(right.y, -4),
      );
      cx.stroke();
      cx.beginPath();
      cx.moveTo(addCanvasNumbers(left.x, -leftFrameR - 10), addCanvasNumbers(left.y, -4));
      cx.lineTo(addCanvasNumbers(left.x, -leftFrameR), addCanvasNumbers(left.y, -4));
      cx.moveTo(addCanvasNumbers(right.x, rightFrameR), addCanvasNumbers(right.y, -4));
      cx.lineTo(addCanvasNumbers(right.x, rightFrameR + 10), addCanvasNumbers(right.y, -4));
      cx.stroke();
      break;
    }
    case "timer_clock": {
      const minRot = ambientActive
        ? fast.interpolate({ inputRange: [0, 1], outputRange: [0, Math.PI * 2] })
        : 0;
      const hourRot = ambientActive
        ? slow.interpolate({ inputRange: [0, 1], outputRange: [0, Math.PI * 2] })
        : 0;
      cx.strokeStyle = palette.core;
      cx.lineWidth = 4.2;
      cx.beginPath();
      cx.arc(310, 68, 24, 0, Math.PI * 2);
      cx.stroke();
      cx.beginPath();
      cx.moveTo(303, 39);
      cx.lineTo(317, 39);
      cx.stroke();
      cx.save();
      cx.translate(310, 68);
      cx.rotate(minRot);
      cx.beginPath();
      cx.moveTo(0, 0);
      cx.lineTo(0, -14);
      cx.stroke();
      cx.restore();
      cx.save();
      cx.translate(310, 68);
      cx.rotate(addCanvasNumbers(Math.PI / 6, hourRot));
      cx.beginPath();
      cx.moveTo(0, 0);
      cx.lineTo(11.5, 0);
      cx.stroke();
      cx.restore();
      break;
    }
    case "confetti": {
      const amber = resolveToken("face-amber-core");
      const rose = resolveToken("face-rose-core");
      const sage = resolveToken("face-sage-core");
      const bob = (i: number) => waveFast((p) => Math.sin(p * Math.PI * 2 + i * 1.1) * 5.5);
      const sway = (i: number) => waveSlow((p) => Math.sin(p * Math.PI * 2 + i * 1.7) * 3.2);
      const tw = (i: number) => waveFast((p) => 1 + 0.14 * Math.sin(p * Math.PI * 2 + i * 1.3));
      fillFourPointStar(cx, addCanvasNumbers(54, sway(0)), addCanvasNumbers(128, bob(0)), 12, sage, tw(0));
      fillFourPointStar(cx, addCanvasNumbers(566, sway(1)), addCanvasNumbers(98, bob(1)), 16, sage, tw(1));
      fillFourPointStar(cx, addCanvasNumbers(588, sway(2)), addCanvasNumbers(168, bob(2)), 11, amber, tw(2));
      fillDiamond(cx, addCanvasNumbers(128, sway(3)), addCanvasNumbers(66, bob(3)), 9, rose, tw(3));
      fillDiamond(cx, addCanvasNumbers(96, sway(4)), addCanvasNumbers(268, bob(4)), 13, rose, tw(4));
      cx.fillStyle = amber;
      fillCircle(cx, addCanvasNumbers(392, sway(5)), addCanvasNumbers(58, bob(5)), mulCanvasNumbers(6, tw(5)));
      fillCircle(cx, addCanvasNumbers(546, sway(6)), addCanvasNumbers(228, bob(6)), mulCanvasNumbers(7, tw(6)));
      cx.fillStyle = sage;
      fillCircle(cx, addCanvasNumbers(286, sway(7)), addCanvasNumbers(78, bob(7)), mulCanvasNumbers(5, tw(7)));
      break;
    }
    case "terminal_prompt": {
      const cursorAlpha = waveFast(
        (p) => Math.max(0.08, Math.min(1, 0.5 + Math.cos(p * Math.PI * 4) * 1.4)),
        12,
      );
      cx.strokeStyle = palette.core;
      cx.lineWidth = 4.2;
      cx.beginPath();
      cx.moveTo(560, 44);
      cx.lineTo(574, 55);
      cx.lineTo(560, 66);
      cx.stroke();
      cx.save();
      cx.globalAlpha = mulCanvasNumbers(alpha, cursorAlpha);
      cx.beginPath();
      cx.moveTo(580, 68);
      cx.lineTo(598, 68);
      cx.stroke();
      cx.restore();
      break;
    }
    case "magnifier": {
      const right = eyeCenters[1];
      const ox = waveFast((p) => Math.sin(p * Math.PI * 2) * 7.5);
      const oy = waveFast((p) => (1 - Math.cos(p * Math.PI * 2)) * 4.5);
      const ringR = 92 * right.scale + 18;
      cx.save();
      cx.translate(addCanvasNumbers(right.x, ox), addCanvasNumbers(right.y, oy));
      cx.strokeStyle = palette.core;
      cx.lineWidth = 5;
      cx.beginPath();
      cx.arc(0, 0, ringR, 0, Math.PI * 2);
      cx.stroke();
      cx.lineWidth = 10;
      cx.beginPath();
      cx.moveTo(ringR * 0.72, ringR * 0.72);
      cx.lineTo(ringR * 1.08, ringR * 1.08);
      cx.stroke();
      cx.restore();
      break;
    }
    case "checkmark": {
      const bobY = waveFast((p) => Math.sin(p * Math.PI * 2) * 2.5);
      cx.save();
      cx.translate(0, bobY);
      cx.strokeStyle = resolveToken("face-sage-edge");
      cx.lineWidth = 5.5;
      cx.beginPath();
      cx.moveTo(566, 54);
      cx.lineTo(577, 66);
      cx.lineTo(598, 42);
      cx.stroke();
      cx.restore();
      break;
    }
    case "warning_bang": {
      const pulse = waveFast((p) => 0.78 + 0.22 * Math.cos(p * Math.PI * 2));
      const bobY = waveFast((p) => Math.sin(p * Math.PI * 2) * 2.2);
      const amber = resolveToken("face-amber-edge");
      cx.save();
      cx.globalAlpha = mulCanvasNumbers(alpha, pulse);
      cx.translate(0, bobY);
      cx.strokeStyle = amber;
      cx.fillStyle = amber;
      cx.lineWidth = 6.5;
      cx.beginPath();
      cx.moveTo(584, 38);
      cx.lineTo(584, 68);
      cx.stroke();
      fillCircle(cx, 584, 84, 4.2);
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
        const phaseOffset = -i * 1.15 + 1.15;
        const dotAlpha = waveFast(
          (p) => 0.38 + 0.62 * (0.5 + 0.5 * Math.cos(p * Math.PI * 2 + phaseOffset)),
        );
        const dy = waveFast((p) => -Math.sin(p * Math.PI * 2 + phaseOffset) * 2.4);
        cx.save();
        cx.globalAlpha = mulCanvasNumbers(alpha, dotAlpha);
        fillCircle(cx, d.x, addCanvasNumbers(d.y, dy), d.r);
        cx.restore();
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
      const sandY = waveFast((p) => 61 + 18 * p);
      const sandAlpha = waveFast((p) => 0.88 * Math.sin(p * Math.PI));
      cx.save();
      cx.globalAlpha = mulCanvasNumbers(alpha, sandAlpha);
      cx.fillStyle = amber;
      fillCircle(cx, 580, sandY, 2.3);
      cx.restore();
      break;
    }
    case "offline_wave": {
      cx.strokeStyle = palette.stroke;
      cx.lineWidth = 3.8;
      const radii = [14, 26];
      for (let i = 0; i < radii.length; i++) {
        const pulse = waveFast(
          (p) => 0.36 + 0.48 * (0.5 + 0.5 * Math.cos(p * Math.PI * 2 - i)),
        );
        cx.save();
        cx.globalAlpha = mulCanvasNumbers(alpha, pulse);
        cx.beginPath();
        cx.arc(578, 72, radii[i], -Math.PI * 0.78, -Math.PI * 0.22);
        cx.stroke();
        cx.restore();
      }
      cx.save();
      cx.globalAlpha = mulCanvasNumbers(alpha, 0.78);
      cx.beginPath();
      cx.moveTo(562, 42);
      cx.lineTo(594, 74);
      cx.stroke();
      cx.restore();
      break;
    }
    case "lightning": {
      const bobY = waveFast((p) => 67 + Math.sin(p * Math.PI * 2) * 3.5);
      const pulse = waveFast((p) => 1 + 0.065 * Math.sin(p * Math.PI * 2));
      cx.save();
      cx.translate(311, bobY);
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
        const wave = waveFast(
          (p) => 0.32 + 0.68 * (0.5 + 0.5 * Math.cos(p * Math.PI * 2 - i * 1.05)),
        );
        cx.save();
        cx.globalAlpha = mulCanvasNumbers(alpha, wave);
        cx.beginPath();
        cx.arc(544, 94, radii[i], -Math.PI * 0.46, -Math.PI * 0.04);
        cx.stroke();
        cx.restore();
      }
      break;
    }
    case "sun_rays": {
      const amber = resolveToken("face-amber-core");
      const spin = ambientActive
        ? slow.interpolate({ inputRange: [0, 1], outputRange: [0, Math.PI * 2] })
        : 0;
      cx.fillStyle = amber;
      cx.strokeStyle = amber;
      fillCircle(cx, 576, 56, 12);
      cx.save();
      cx.translate(576, 56);
      cx.rotate(spin);
      cx.lineWidth = 3.2;
      for (let i = 0; i < 8; i++) {
        const a = (i * Math.PI) / 4;
        cx.beginPath();
        cx.moveTo(Math.cos(a) * 17, Math.sin(a) * 17);
        cx.lineTo(Math.cos(a) * 23, Math.sin(a) * 23);
        cx.stroke();
      }
      cx.restore();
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
        const shift = (i + 0.25) / lanes.length;
        const ph = ambientActive ? shiftNativeCycle(fast, shift) : null;
        const rx: CanvasNumber = ph
          ? ph.interpolate({ inputRange: [0, 1], outputRange: [lanes[i].x, lanes[i].x - 18] })
          : lanes[i].x - 18 * shift;
        const ry: CanvasNumber = ph
          ? ph.interpolate({ inputRange: [0, 1], outputRange: [lanes[i].y, lanes[i].y + 34] })
          : lanes[i].y + 34 * shift;
        const env: CanvasNumber = ph
          ? sampleNativeWave(ph, 12, (p) => 0.92 * Math.sin(p * Math.PI))
          : 0.92 * Math.sin(shift * Math.PI);
        cx.save();
        cx.globalAlpha = mulCanvasNumbers(alpha, env);
        cx.translate(rx, ry);
        cx.beginPath();
        cx.moveTo(0, 0);
        cx.lineTo(-12, 21);
        cx.stroke();
        cx.restore();
      }
      break;
    }
  }

  cx.restore();
}
