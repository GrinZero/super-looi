import type { CanvasRenderingContext2D } from "nsh";
import type { ActionIconName } from "./home-icon-tone";

export function drawPrimaryActionIcon(
  cx: CanvasRenderingContext2D,
  name: ActionIconName,
): boolean {
  switch (name) {
          case "power": {
            // IEC Power symbol: vertical top bar + open circular arc
            cx.beginPath();
            cx.moveTo(12, 3.5);
            cx.lineTo(12, 11.5);
            cx.stroke();

            cx.beginPath();
            cx.arc(12, 13, 7.2, -Math.PI * 0.28, Math.PI * 1.28, false);
            cx.stroke();
            break;
          }
          case "play": {
            cx.beginPath();
            cx.moveTo(7.5, 5.2);
            cx.lineTo(18.5, 12);
            cx.lineTo(7.5, 18.8);
            cx.closePath();
            cx.fill();
            break;
          }
          case "pause": {
            cx.beginPath();
            cx.roundRect(6.5, 5, 3.8, 14, 1.5);
            cx.roundRect(13.7, 5, 3.8, 14, 1.5);
            cx.fill();
            break;
          }
          case "stop": {
            cx.beginPath();
            cx.roundRect(6.2, 6.2, 11.6, 11.6, 2.2);
            cx.fill();
            break;
          }
          case "dock": {
            // Home dock roof + charging bolt
            cx.beginPath();
            cx.moveTo(4, 11);
            cx.lineTo(12, 4.5);
            cx.lineTo(20, 11);
            cx.stroke();

            cx.beginPath();
            cx.moveTo(6.5, 10.5);
            cx.lineTo(6.5, 19);
            cx.lineTo(17.5, 19);
            cx.lineTo(17.5, 10.5);
            cx.stroke();

            cx.beginPath();
            cx.moveTo(12.6, 9.5);
            cx.lineTo(10.2, 13.2);
            cx.lineTo(13.2, 13.2);
            cx.lineTo(11.2, 16.8);
            cx.stroke();
            break;
          }
          case "dust": {
            // Cyclone / dust collection bin
            cx.beginPath();
            cx.roundRect(6.5, 6, 11, 13.5, 2);
            cx.stroke();
            cx.beginPath();
            cx.moveTo(5, 6);
            cx.lineTo(19, 6);
            cx.moveTo(9.5, 3.8);
            cx.lineTo(14.5, 3.8);
            cx.moveTo(10, 10);
            cx.lineTo(10, 15.5);
            cx.moveTo(14, 10);
            cx.lineTo(14, 15.5);
            cx.stroke();
            break;
          }
          case "wash": {
            // Water droplet + clean wave
            cx.beginPath();
            cx.moveTo(12, 4);
            cx.quadraticCurveTo(17.5, 10.5, 17.5, 14.2);
            cx.arc(12, 14.2, 5.5, 0, Math.PI, false);
            cx.quadraticCurveTo(6.5, 10.5, 12, 4);
            cx.stroke();
            break;
          }
          case "dry": {
            // Three warm rising air waves
            for (const x of [7.5, 12, 16.5]) {
              cx.beginPath();
              cx.moveTo(x, 18.5);
              cx.quadraticCurveTo(x - 2, 14.5, x, 12);
              cx.quadraticCurveTo(x + 2, 9.5, x, 5.5);
              cx.stroke();
            }
            break;
          }
          case "locate": {
            cx.beginPath();
            cx.arc(12, 12, 6.5, 0, Math.PI * 2);
            cx.stroke();
            cx.beginPath();
            cx.arc(12, 12, 2, 0, Math.PI * 2);
            cx.fill();
            cx.beginPath();
            cx.moveTo(12, 3);
            cx.lineTo(12, 5.5);
            cx.moveTo(12, 18.5);
            cx.lineTo(12, 21);
            cx.moveTo(3, 12);
            cx.lineTo(5.5, 12);
            cx.moveTo(18.5, 12);
            cx.lineTo(21, 12);
            cx.stroke();
            break;
          }
          case "dispense": {
            // Down arrow into pet bowl
            cx.beginPath();
            cx.moveTo(12, 4);
            cx.lineTo(12, 12.5);
            cx.moveTo(8.8, 9.5);
            cx.lineTo(12, 12.8);
            cx.lineTo(15.2, 9.5);
            cx.stroke();
            cx.beginPath();
            cx.moveTo(4.5, 15.5);
            cx.lineTo(19.5, 15.5);
            cx.lineTo(17.5, 19.5);
            cx.lineTo(6.5, 19.5);
            cx.closePath();
            cx.stroke();
            break;
          }
          case "sound_on":
          case "sound_off": {
            cx.beginPath();
            cx.moveTo(3, 9);
            cx.lineTo(7, 9);
            cx.lineTo(12, 5);
            cx.lineTo(12, 19);
            cx.lineTo(7, 15);
            cx.lineTo(3, 15);
            cx.closePath();
            cx.stroke();
            if (name === "sound_on") {
              for (const radius of [5, 9]) {
                cx.beginPath();
                cx.arc(12, 12, radius, -Math.PI / 4, Math.PI / 4);
                cx.stroke();
              }
            } else {
              cx.beginPath();
              cx.moveTo(16, 10);
              cx.lineTo(21, 15);
              cx.moveTo(21, 10);
              cx.lineTo(16, 15);
              cx.stroke();
            }
            break;
          }
          case "refresh": {
            cx.beginPath();
            cx.arc(12, 12, 7, Math.PI / 6, Math.PI * 1.75, false);
            cx.stroke();
            cx.beginPath();
            cx.moveTo(12.5, 7);
            cx.lineTo(17, 7);
            cx.lineTo(17, 2.5);
            cx.stroke();
            break;
          }
          case "scan": {
            // Radar sweep: nearby wireless discovery, distinct from refresh.
            cx.beginPath();
            cx.arc(12, 12, 8, 0, Math.PI * 2);
            cx.moveTo(16, 12);
            cx.arc(12, 12, 4, 0, Math.PI * 1.5);
            cx.moveTo(12, 12);
            cx.lineTo(17.7, 6.3);
            cx.stroke();
            cx.beginPath();
            cx.arc(12, 12, 1.3, 0, Math.PI * 2);
            cx.fill();
            break;
          }
          case "new_chat": {
            // Open speech bubble with a plus in its upper-right corner.
            cx.beginPath();
            cx.moveTo(13, 4.5);
            cx.lineTo(7, 4.5);
            cx.quadraticCurveTo(4, 4.5, 4, 7.5);
            cx.lineTo(4, 20);
            cx.lineTo(8.5, 17);
            cx.lineTo(16, 17);
            cx.quadraticCurveTo(19, 17, 19, 14);
            cx.lineTo(19, 12);
            cx.moveTo(18.5, 3);
            cx.lineTo(18.5, 9);
            cx.moveTo(15.5, 6);
            cx.lineTo(21.5, 6);
            cx.stroke();
            break;
          }
          case "back": {
            cx.beginPath();
            cx.moveTo(15, 5.5);
            cx.lineTo(8.5, 12);
            cx.lineTo(15, 18.5);
            cx.stroke();
            break;
          }
          case "pencil": {
            cx.beginPath();
            cx.moveTo(4, 20);
            cx.lineTo(8.5, 19);
            cx.lineTo(20, 7.5);
            cx.quadraticCurveTo(21, 6.5, 20, 5.5);
            cx.lineTo(18.5, 4);
            cx.quadraticCurveTo(17.5, 3, 16.5, 4);
            cx.lineTo(5, 15.5);
            cx.closePath();
            cx.moveTo(14.5, 6);
            cx.lineTo(18, 9.5);
            cx.stroke();
            break;
          }
          case "trash": {
            cx.beginPath();
            cx.moveTo(4, 7);
            cx.lineTo(20, 7);
            cx.moveTo(9, 7);
            cx.lineTo(9, 4.5);
            cx.lineTo(15, 4.5);
            cx.lineTo(15, 7);
            cx.moveTo(6.5, 7);
            cx.lineTo(7.3, 20);
            cx.lineTo(16.7, 20);
            cx.lineTo(17.5, 7);
            cx.moveTo(10, 10.5);
            cx.lineTo(10, 16);
            cx.moveTo(14, 10.5);
            cx.lineTo(14, 16);
            cx.stroke();
            break;
          }
          case "copy": {
            cx.beginPath();
            cx.roundRect(8, 8, 12, 13, 2);
            cx.moveTo(15, 5);
            cx.quadraticCurveTo(15, 3, 13, 3);
            cx.lineTo(5, 3);
            cx.quadraticCurveTo(3, 3, 3, 5);
            cx.lineTo(3, 15);
            cx.quadraticCurveTo(3, 17, 5, 17);
            cx.stroke();
            break;
          }
          case "close": {
            cx.beginPath();
            cx.moveTo(6, 6);
            cx.lineTo(18, 18);
            cx.moveTo(18, 6);
            cx.lineTo(6, 18);
            cx.stroke();
            break;
          }
          case "edit": {
            // 4 Bento grid squares
            cx.beginPath();
            cx.roundRect(4, 4, 6.8, 6.8, 1.5);
            cx.roundRect(13.2, 4, 6.8, 6.8, 1.5);
            cx.roundRect(4, 13.2, 6.8, 6.8, 1.5);
            cx.roundRect(13.2, 13.2, 6.8, 6.8, 1.5);
            cx.stroke();
            break;
          }
          case "check": {
            cx.beginPath();
            cx.moveTo(5, 12.5);
            cx.lineTo(9.8, 17.2);
            cx.lineTo(19, 7);
            cx.stroke();
            break;
          }
          case "swap": {
            cx.beginPath();
            cx.moveTo(6, 8.5);
            cx.lineTo(18, 8.5);
            cx.moveTo(14.5, 5.2);
            cx.lineTo(18, 8.5);
            cx.lineTo(14.5, 11.8);
            cx.moveTo(18, 15.5);
            cx.lineTo(6, 15.5);
            cx.moveTo(9.5, 12.2);
            cx.lineTo(6, 15.5);
            cx.lineTo(9.5, 18.8);
            cx.stroke();
            break;
          }
    default:
      return false;
  }
  return true;
}
