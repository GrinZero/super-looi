import type { CanvasNumber, CanvasPaint, CanvasRenderingContext2D } from "nsh";
import type { MouthSpec } from "../face-recipes";
import { fillLocalCircle } from "./native-face-eyes";
import {
  mulCanvasNumbers,
  sampleNativeWave,
  type NativeFaceChannels,
} from "./native-face-motion";

export function drawLocalMouthShape(
  cx: CanvasRenderingContext2D,
  mouth: MouthSpec,
  alpha: CanvasNumber,
  strokePaint: CanvasPaint,
  corePaint: CanvasPaint,
  channels: NativeFaceChannels,
  ambientActive: boolean,
): void {
  if (mouth.kind === "none") return;
  cx.save();
  cx.globalAlpha = alpha;
  cx.strokeStyle = strokePaint;
  cx.fillStyle = corePaint;
  cx.lineCap = "round";
  cx.lineJoin = "round";

  switch (mouth.kind) {
    case "flat":
      cx.lineWidth = 4;
      cx.beginPath();
      cx.moveTo(-17, 0);
      cx.lineTo(17, 0);
      cx.stroke();
      break;
    case "dot":
      cx.fillStyle = strokePaint;
      fillLocalCircle(cx, 4.2);
      break;
    case "circle_o":
      cx.lineWidth = 4;
      cx.beginPath();
      cx.arc(0, 0, 10, 0, Math.PI * 2);
      cx.stroke();
      break;
    case "oval_yawn": {
      const rx = ambientActive
        ? sampleNativeWave(channels.ambientSlow, 12, (p) => Math.max(4, 16 * (1 - 0.05 * Math.sin(p * Math.PI * 2))))
        : 16;
      const ry = ambientActive
        ? sampleNativeWave(channels.ambientSlow, 12, (p) => Math.max(6, 26 * (1 + 0.14 * Math.sin(p * Math.PI * 2))))
        : 26;
      cx.fillStyle = corePaint;
      cx.beginPath();
      cx.ellipse(0, 2, rx, ry, 0, 0, Math.PI * 2);
      cx.fill();
      break;
    }
    case "wide_smile":
      cx.lineWidth = 6;
      cx.beginPath();
      cx.arc(0, -34, 48, Math.PI * 0.22, Math.PI * 0.78);
      cx.stroke();
      break;
    case "open_d":
      cx.lineWidth = 5.5;
      cx.beginPath();
      cx.arc(0, -6, 28, 0, Math.PI);
      cx.closePath();
      cx.stroke();
      break;
    case "smirk":
      cx.lineWidth = 5;
      cx.beginPath();
      cx.moveTo(-18, 2);
      cx.quadraticCurveTo(8, 6, 28, -10);
      cx.stroke();
      break;
    case "pout":
      cx.lineWidth = 5;
      cx.beginPath();
      cx.arc(0, 28, 30, Math.PI * 1.24, Math.PI * 1.76);
      cx.stroke();
      break;
    case "pout_puff":
      cx.lineWidth = 4.6;
      cx.beginPath();
      cx.arc(-4, 20, 20, Math.PI * 1.22, Math.PI * 1.78);
      cx.stroke();
      cx.beginPath();
      cx.arc(23, 4, 12, Math.PI * 0.72, Math.PI * 1.28);
      cx.stroke();
      break;
    case "wavy":
      cx.lineWidth = 4.6;
      cx.beginPath();
      cx.moveTo(-26, 2);
      cx.quadraticCurveTo(-13, -7, 0, 2);
      cx.quadraticCurveTo(13, 11, 26, 2);
      cx.stroke();
      break;
    case "cat_w":
      cx.lineWidth = 5;
      cx.beginPath();
      cx.arc(-14, -4, 14, Math.PI * 0.92, Math.PI * 0.04, true);
      cx.arc(14, -4, 14, Math.PI * 0.96, Math.PI * 0.08, true);
      cx.stroke();
      break;
    case "caret":
      cx.lineWidth = 5;
      cx.beginPath();
      cx.moveTo(-14, 6);
      cx.lineTo(0, -8);
      cx.lineTo(14, 6);
      cx.stroke();
      break;
    case "kiss_3":
      cx.lineWidth = 4.8;
      cx.beginPath();
      cx.arc(-2, -9 * 0.85, 9, -Math.PI * 0.45, Math.PI * 0.55);
      cx.arc(-2, 9 * 0.85, 9, -Math.PI * 0.55, Math.PI * 0.45);
      cx.stroke();
      break;
    case "mute_x":
      cx.lineWidth = 4.5;
      cx.beginPath();
      cx.moveTo(-11, -11);
      cx.lineTo(11, 11);
      cx.moveTo(11, -11);
      cx.lineTo(-11, 11);
      cx.stroke();
      break;
    case "dots_3":
      for (let i = 0; i < 3; i++) {
        const offset = -i * 1.05 + 2.1;
        const dotAlpha = ambientActive
          ? sampleNativeWave(channels.ambientFast, 12, (p) => 0.35 + 0.65 * (0.5 + 0.5 * Math.cos(p * Math.PI * 2 + offset)))
          : 0.35 + 0.65 * (0.5 + 0.5 * Math.cos(offset));
        const hopY = ambientActive
          ? sampleNativeWave(channels.ambientFast, 12, (p) => -3.2 * Math.max(0, Math.sin(p * Math.PI * 2 + offset)))
          : -3.2 * Math.max(0, Math.sin(offset));
        cx.save();
        cx.globalAlpha = mulCanvasNumbers(alpha, dotAlpha);
        cx.fillStyle = corePaint;
        cx.beginPath();
        cx.arc((i - 1) * 18, hopY, 4.6, 0, Math.PI * 2);
        cx.fill();
        cx.restore();
      }
      break;
    case "smile":
    default:
      cx.lineWidth = 5;
      cx.beginPath();
      cx.arc(0, -46, 53.5, Math.PI * 0.31, Math.PI * 0.69);
      cx.stroke();
      break;
  }
  cx.restore();
}
