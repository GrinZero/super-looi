import type { CanvasRenderingContext2D } from "nsh";
import type { ActionIconName } from "./home-icon-tone";

export function drawSecondaryActionIcon(
  cx: CanvasRenderingContext2D,
  name: ActionIconName,
): void {
  switch (name) {
          case "move_left": {
            cx.beginPath();
            cx.moveTo(14.5, 6.5);
            cx.lineTo(9, 12);
            cx.lineTo(14.5, 17.5);
            cx.stroke();
            break;
          }
          case "move_right": {
            cx.beginPath();
            cx.moveTo(9.5, 6.5);
            cx.lineTo(15, 12);
            cx.lineTo(9.5, 17.5);
            cx.stroke();
            break;
          }
          case "move_up": {
            cx.beginPath();
            cx.moveTo(6.5, 14.5);
            cx.lineTo(12, 9);
            cx.lineTo(17.5, 14.5);
            cx.stroke();
            break;
          }
          case "move_down": {
            cx.beginPath();
            cx.moveTo(6.5, 9.5);
            cx.lineTo(12, 15);
            cx.lineTo(17.5, 9.5);
            cx.stroke();
            break;
          }
          case "plus": {
            cx.beginPath();
            cx.moveTo(12, 5.5);
            cx.lineTo(12, 18.5);
            cx.moveTo(5.5, 12);
            cx.lineTo(18.5, 12);
            cx.stroke();
            break;
          }
          case "minus": {
            cx.beginPath();
            cx.moveTo(5.5, 12);
            cx.lineTo(18.5, 12);
            cx.stroke();
            break;
          }
          case "sun": {
            cx.beginPath();
            cx.arc(12, 12, 4.2, 0, Math.PI * 2);
            cx.stroke();
            for (let i = 0; i < 8; i++) {
              const a = (i * Math.PI) / 4;
              cx.beginPath();
              cx.moveTo(12 + Math.cos(a) * 6.8, 12 + Math.sin(a) * 6.8);
              cx.lineTo(12 + Math.cos(a) * 9.2, 12 + Math.sin(a) * 9.2);
              cx.stroke();
            }
            break;
          }
          case "moon": {
            cx.beginPath();
            cx.arc(13, 12, 6.8, Math.PI * 0.25, Math.PI * 1.45, false);
            cx.quadraticCurveTo(10, 12, 16.5, 16.8);
            cx.stroke();
            break;
          }
          case "shield": {
            cx.beginPath();
            cx.moveTo(12, 3.8);
            cx.lineTo(18.5, 6.5);
            cx.lineTo(18.5, 12.2);
            cx.quadraticCurveTo(18.5, 17.8, 12, 20.5);
            cx.quadraticCurveTo(5.5, 17.8, 5.5, 12.2);
            cx.lineTo(5.5, 6.5);
            cx.closePath();
            cx.stroke();
            break;
          }
          case "leaf": {
            cx.beginPath();
            cx.moveTo(6, 18);
            cx.quadraticCurveTo(5.5, 8.5, 18.5, 5.5);
            cx.quadraticCurveTo(17.5, 17.5, 6, 18);
            cx.stroke();
            cx.beginPath();
            cx.moveTo(5.5, 18.5);
            cx.quadraticCurveTo(10.5, 14, 15, 9.5);
            cx.stroke();
            break;
          }
          case "thermometer": {
            cx.beginPath();
            cx.moveTo(10, 5.5);
            cx.arc(12, 5.5, 2, Math.PI, 0, false);
            cx.lineTo(14, 13.5);
            cx.arc(12, 16.5, 3.6, -Math.PI * 0.32, Math.PI * 1.32, false);
            cx.closePath();
            cx.stroke();
            cx.beginPath();
            cx.arc(12, 16.5, 1.5, 0, Math.PI * 2);
            cx.fill();
            cx.beginPath();
            cx.moveTo(12, 9.5);
            cx.lineTo(12, 15.5);
            cx.stroke();
            break;
          }
          case "droplet": {
            cx.beginPath();
            cx.moveTo(12, 4.2);
            cx.quadraticCurveTo(17.5, 10.8, 17.5, 14.5);
            cx.arc(12, 14.5, 5.5, 0, Math.PI, false);
            cx.quadraticCurveTo(6.5, 10.8, 12, 4.2);
            cx.closePath();
            cx.stroke();
            break;
          }
          case "more": {
            for (const x of [6, 12, 18]) {
              cx.beginPath();
              cx.arc(x, 12, 1.6, 0, Math.PI * 2);
              cx.fill();
            }
            break;
          }
          case "rotate_left": {
            cx.beginPath();
            cx.arc(12, 13, 6.2, -Math.PI * 0.25, Math.PI * 1.2, true);
            cx.stroke();
            cx.beginPath();
            cx.moveTo(8.5, 4.8);
            cx.lineTo(6.2, 7.8);
            cx.lineTo(9.8, 9.2);
            cx.stroke();
            break;
          }
          case "rotate_right": {
            cx.beginPath();
            cx.arc(12, 13, 6.2, -Math.PI * 0.75, Math.PI * 0.2, false);
            cx.stroke();
            cx.beginPath();
            cx.moveTo(15.5, 4.8);
            cx.lineTo(17.8, 7.8);
            cx.lineTo(14.2, 9.2);
            cx.stroke();
            break;
          }
          case "display": {
            // Monitor screen + stand base
            cx.beginPath();
            cx.roundRect(3.5, 4.5, 17, 11.5, 2);
            cx.stroke();
            cx.beginPath();
            cx.moveTo(12, 16);
            cx.lineTo(12, 19.5);
            cx.moveTo(8, 19.5);
            cx.lineTo(16, 19.5);
            cx.stroke();
            break;
          }
          case "outlet": {
            // Smart plug / wall outlet with two vertical prongs
            cx.beginPath();
            cx.roundRect(5, 4.5, 14, 15, 3.5);
            cx.stroke();
            cx.beginPath();
            cx.moveTo(9.5, 9.5);
            cx.lineTo(9.5, 14.5);
            cx.moveTo(14.5, 9.5);
            cx.lineTo(14.5, 14.5);
            cx.stroke();
            break;
          }
          case "video": {
            // Security / video camera body with front cone lens
            cx.beginPath();
            cx.roundRect(3.5, 6.5, 12, 11, 2.5);
            cx.stroke();
            cx.beginPath();
            cx.moveTo(15.5, 9.5);
            cx.lineTo(20.5, 6.8);
            cx.lineTo(20.5, 17.2);
            cx.lineTo(15.5, 14.5);
            cx.closePath();
            cx.stroke();
            break;
          }
          case "eye": {
            // Open eye with iris
            cx.beginPath();
            cx.moveTo(3, 12);
            cx.quadraticCurveTo(12, 4.5, 21, 12);
            cx.quadraticCurveTo(12, 19.5, 3, 12);
            cx.stroke();
            cx.beginPath();
            cx.arc(12, 12, 2.8, 0, Math.PI * 2);
            cx.fill();
            break;
          }
          case "eye_off": {
            // Strikethrough eye
            cx.beginPath();
            cx.moveTo(3, 12);
            cx.quadraticCurveTo(12, 4.5, 21, 12);
            cx.quadraticCurveTo(12, 19.5, 3, 12);
            cx.stroke();
            cx.beginPath();
            cx.arc(12, 12, 2.8, 0, Math.PI * 2);
            cx.fill();
            cx.beginPath();
            cx.moveTo(4, 4);
            cx.lineTo(20, 20);
            cx.stroke();
            break;
          }
          case "sidebar_collapse": {
            // Split panel with left sidebar divider and inward left chevron
            cx.beginPath();
            cx.roundRect(3.5, 4.5, 17, 15, 3);
            cx.moveTo(9.5, 4.5);
            cx.lineTo(9.5, 19.5);
            cx.moveTo(16, 9.5);
            cx.lineTo(13, 12);
            cx.lineTo(16, 14.5);
            cx.stroke();
            break;
          }
          case "sidebar_expand": {
            // Split panel with left sidebar divider and outward right chevron
            cx.beginPath();
            cx.roundRect(3.5, 4.5, 17, 15, 3);
            cx.moveTo(9.5, 4.5);
            cx.lineTo(9.5, 19.5);
            cx.moveTo(13, 9.5);
            cx.lineTo(16, 12);
            cx.lineTo(13, 14.5);
            cx.stroke();
            break;
          }
          case "cloud_off": {
            // Cloud outline with diagonal slash
            cx.beginPath();
            cx.moveTo(7.2, 17.5);
            cx.lineTo(17.5, 17.5);
            cx.arc(17.5, 14, 3.5, Math.PI * 0.5, -Math.PI * 0.45, true);
            cx.arc(12.2, 10, 4.6, -Math.PI * 0.1, -Math.PI * 0.92, true);
            cx.arc(6.8, 13.8, 3.7, -Math.PI * 0.75, Math.PI * 0.5, true);
            cx.stroke();
            cx.beginPath();
            cx.moveTo(4, 4);
            cx.lineTo(20, 20);
            cx.stroke();
            break;
          }
          case "maximize": {
            // Diagonal outward corners
            cx.beginPath();
            cx.moveTo(14.5, 4.5);
            cx.lineTo(19.5, 4.5);
            cx.lineTo(19.5, 9.5);
            cx.moveTo(13.5, 10.5);
            cx.lineTo(19.5, 4.5);
            cx.moveTo(9.5, 19.5);
            cx.lineTo(4.5, 19.5);
            cx.lineTo(4.5, 14.5);
            cx.moveTo(10.5, 13.5);
            cx.lineTo(4.5, 19.5);
            cx.stroke();
            break;
          }
          case "minimize": {
            // Diagonal inward corners
            cx.beginPath();
            cx.moveTo(19.5, 9.5);
            cx.lineTo(14.5, 9.5);
            cx.lineTo(14.5, 4.5);
            cx.moveTo(19.5, 4.5);
            cx.lineTo(14.5, 9.5);
            cx.moveTo(4.5, 14.5);
            cx.lineTo(9.5, 14.5);
            cx.lineTo(9.5, 19.5);
            cx.moveTo(4.5, 19.5);
            cx.lineTo(9.5, 14.5);
            cx.stroke();
            break;
          }
    default:
      break;
  }
}
