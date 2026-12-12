import { Canvas, token } from "nsh";

export type UiIconName =
  | "check"
  | "chevronDown"
  | "chevronUp"
  | "chevronLeft"
  | "chevronRight"
  | "arrowRight"
  | "arrowUpRight"
  | "moreHorizontal"
  | "caretRight"
  | "caretDown"
  | "close"
  | "terminal"
  | "chat"
  | "settings"
  | "zoomIn"
  | "eye"
  | "eyeOff"
  | "spark"
  | "home"
  | "robot"
  | "checkCircle"
  | "clock"
  | "grid"
  | "sliders"
  | "mic"
  | "shield"
  | "moon"
  | "sun"
  | "globe"
  | "plug"
  | "zap";

export type UiIconTone =
  | "foreground"
  | "muted"
  | "primaryFg"
  | "verified"
  | "warning"
  | "destructive"
  | "stageFg"
  | "stageMuted";

const TONE_TOKEN = {
  foreground: "foreground",
  muted: "muted-foreground",
  primaryFg: "primary-foreground",
  verified: "verified",
  warning: "warning",
  destructive: "destructive",
  stageFg: "stage-pill-fg",
  stageMuted: "stage-muted",
} as const;

/** Shared crisp vector icon primitive drawn on Canvas using theme tokens, replacing raw Unicode characters. */
export function UiIcon(props: {
  name: UiIconName;
  size?: number;
  tone?: UiIconTone;
  strokeWidth?: number;
}) {
  const px = () => props.size ?? 16;
  return (
    <Canvas
      style={{ width: px(), height: px(), flexShrink: 0, pointerEvents: "none" }}
      accessibilityElementsHidden={true}
      draw={(cx, canvasSize) => {
        const w = canvasSize.width || px();
        const h = canvasSize.height || px();
        cx.clearRect(0, 0, w, h);
        cx.save();
        cx.scale(w / 24, h / 24);
        const stroke = token(TONE_TOKEN[props.tone ?? "foreground"]);
        cx.strokeStyle = stroke;
        cx.fillStyle = stroke;
        cx.lineWidth = props.strokeWidth ?? 2;
        cx.lineCap = "round";
        cx.lineJoin = "round";

        switch (props.name) {
          case "check":
            cx.beginPath();
            cx.moveTo(5.5, 12.5);
            cx.lineTo(10, 17);
            cx.lineTo(18.5, 7.5);
            cx.stroke();
            break;
          case "chevronDown":
            cx.beginPath();
            cx.moveTo(6.5, 9.5);
            cx.lineTo(12, 15);
            cx.lineTo(17.5, 9.5);
            cx.stroke();
            break;
          case "chevronUp":
            cx.beginPath();
            cx.moveTo(6.5, 14.5);
            cx.lineTo(12, 9);
            cx.lineTo(17.5, 14.5);
            cx.stroke();
            break;
          case "chevronLeft":
            cx.beginPath();
            cx.moveTo(14.5, 6.5);
            cx.lineTo(9, 12);
            cx.lineTo(14.5, 17.5);
            cx.stroke();
            break;
          case "chevronRight":
            cx.beginPath();
            cx.moveTo(9.5, 6.5);
            cx.lineTo(15, 12);
            cx.lineTo(9.5, 17.5);
            cx.stroke();
            break;
          case "arrowRight":
            cx.beginPath();
            cx.moveTo(5, 12);
            cx.lineTo(19, 12);
            cx.moveTo(13.5, 6.5);
            cx.lineTo(19, 12);
            cx.lineTo(13.5, 17.5);
            cx.stroke();
            break;
          case "arrowUpRight":
            cx.beginPath();
            cx.moveTo(7, 17);
            cx.lineTo(17, 7);
            cx.moveTo(9.5, 7);
            cx.lineTo(17, 7);
            cx.lineTo(17, 14.5);
            cx.stroke();
            break;
          case "moreHorizontal":
            for (const x of [6.5, 12, 17.5]) {
              cx.beginPath();
              cx.arc(x, 12, 1.5, 0, Math.PI * 2);
              cx.fill();
            }
            break;
          case "caretRight":
            cx.beginPath();
            cx.moveTo(9.5, 7.5);
            cx.lineTo(15.5, 12);
            cx.lineTo(9.5, 16.5);
            cx.closePath();
            cx.fill();
            break;
          case "caretDown":
            cx.beginPath();
            cx.moveTo(7.5, 9.5);
            cx.lineTo(12, 15.5);
            cx.lineTo(16.5, 9.5);
            cx.closePath();
            cx.fill();
            break;
          case "close":
            cx.beginPath();
            cx.moveTo(7.5, 7.5);
            cx.lineTo(16.5, 16.5);
            cx.moveTo(16.5, 7.5);
            cx.lineTo(7.5, 16.5);
            cx.stroke();
            break;
          case "terminal":
            cx.beginPath();
            cx.moveTo(4, 6);
            cx.lineTo(10, 12);
            cx.lineTo(4, 18);
            cx.moveTo(13, 18);
            cx.lineTo(20, 18);
            cx.stroke();
            break;
          case "chat":
            cx.beginPath();
            cx.moveTo(7, 4.5);
            cx.lineTo(17, 4.5);
            cx.quadraticCurveTo(20.5, 4.5, 20.5, 8);
            cx.lineTo(20.5, 14.5);
            cx.quadraticCurveTo(20.5, 18, 17, 18);
            cx.lineTo(10, 18);
            cx.lineTo(5, 21);
            cx.lineTo(5, 17.5);
            cx.quadraticCurveTo(3.5, 16.5, 3.5, 14.5);
            cx.lineTo(3.5, 8);
            cx.quadraticCurveTo(3.5, 4.5, 7, 4.5);
            cx.closePath();
            cx.stroke();
            cx.beginPath();
            cx.moveTo(8, 10);
            cx.lineTo(16, 10);
            cx.moveTo(8, 13.5);
            cx.lineTo(13.5, 13.5);
            cx.stroke();
            break;
          case "settings":
            cx.beginPath();
            for (let tooth = 0; tooth < 8; tooth++) {
              for (let edge = 0; edge < 4; edge++) {
                const angle = ((tooth * 4 + edge) * Math.PI) / 16 - Math.PI / 2;
                const radius = edge === 1 || edge === 2 ? 10 : 7.7;
                const x = 12 + Math.cos(angle) * radius;
                const y = 12 + Math.sin(angle) * radius;
                if (tooth === 0 && edge === 0) cx.moveTo(x, y);
                else cx.lineTo(x, y);
              }
            }
            cx.closePath();
            cx.stroke();
            cx.beginPath();
            cx.arc(12, 12, 3, 0, Math.PI * 2);
            cx.stroke();
            break;
          case "zoomIn":
            cx.beginPath();
            cx.arc(10.5, 10.5, 6.5, 0, Math.PI * 2);
            cx.moveTo(15.5, 15.5);
            cx.lineTo(20, 20);
            cx.moveTo(7.5, 10.5);
            cx.lineTo(13.5, 10.5);
            cx.moveTo(10.5, 7.5);
            cx.lineTo(10.5, 13.5);
            cx.stroke();
            break;
          case "eye":
            cx.beginPath();
            cx.moveTo(2.5, 12);
            cx.quadraticCurveTo(12, 4.5, 21.5, 12);
            cx.quadraticCurveTo(12, 19.5, 2.5, 12);
            cx.closePath();
            cx.stroke();
            cx.beginPath();
            cx.arc(12, 12, 3, 0, Math.PI * 2);
            cx.stroke();
            break;
          case "eyeOff":
            cx.beginPath();
            cx.moveTo(2.5, 12);
            cx.quadraticCurveTo(12, 4.5, 21.5, 12);
            cx.quadraticCurveTo(12, 19.5, 2.5, 12);
            cx.stroke();
            cx.beginPath();
            cx.moveTo(4, 4);
            cx.lineTo(20, 20);
            cx.stroke();
            break;
          case "spark":
            cx.beginPath();
            cx.moveTo(12, 3);
            cx.quadraticCurveTo(12.6, 11.4, 21, 12);
            cx.quadraticCurveTo(12.6, 12.6, 12, 21);
            cx.quadraticCurveTo(11.4, 12.6, 3, 12);
            cx.quadraticCurveTo(11.4, 11.4, 12, 3);
            cx.closePath();
            cx.stroke();
            break;
          case "home":
            cx.beginPath();
            cx.moveTo(3.5, 11);
            cx.lineTo(12, 4);
            cx.lineTo(20.5, 11);
            cx.stroke();
            cx.beginPath();
            cx.moveTo(6, 9.5);
            cx.lineTo(6, 19.5);
            cx.lineTo(18, 19.5);
            cx.lineTo(18, 9.5);
            cx.stroke();
            break;
          case "robot":
            cx.beginPath();
            cx.moveTo(12, 3.5);
            cx.lineTo(12, 6.5);
            cx.moveTo(6.5, 6.5);
            cx.lineTo(17.5, 6.5);
            cx.quadraticCurveTo(20, 6.5, 20, 9);
            cx.lineTo(20, 16);
            cx.quadraticCurveTo(20, 18.5, 17.5, 18.5);
            cx.lineTo(6.5, 18.5);
            cx.quadraticCurveTo(4, 18.5, 4, 16);
            cx.lineTo(4, 9);
            cx.quadraticCurveTo(4, 6.5, 6.5, 6.5);
            cx.closePath();
            cx.stroke();
            cx.beginPath();
            cx.arc(9.2, 12.5, 1.35, 0, Math.PI * 2);
            cx.arc(14.8, 12.5, 1.35, 0, Math.PI * 2);
            cx.fill();
            break;
          case "checkCircle":
            cx.beginPath();
            cx.arc(12, 12, 8.5, 0, Math.PI * 2);
            cx.stroke();
            cx.beginPath();
            cx.moveTo(8.5, 12.2);
            cx.lineTo(11, 14.8);
            cx.lineTo(16, 9.4);
            cx.stroke();
            break;
          case "clock":
            cx.beginPath();
            cx.arc(12, 12, 8.5, 0, Math.PI * 2);
            cx.stroke();
            cx.beginPath();
            cx.moveTo(12, 7.5);
            cx.lineTo(12, 12.2);
            cx.lineTo(15.5, 14.2);
            cx.stroke();
            break;
          case "grid":
            for (const [x, y] of [
              [4.5, 4.5],
              [13.5, 4.5],
              [4.5, 13.5],
              [13.5, 13.5],
            ] as const) {
              cx.beginPath();
              cx.roundRect(x, y, 6, 6, 1.8);
              cx.stroke();
            }
            break;
          case "sliders":
            cx.beginPath();
            cx.moveTo(4, 7.5);
            cx.lineTo(20, 7.5);
            cx.moveTo(4, 12);
            cx.lineTo(20, 12);
            cx.moveTo(4, 16.5);
            cx.lineTo(20, 16.5);
            cx.stroke();
            cx.beginPath();
            cx.arc(9, 7.5, 2, 0, Math.PI * 2);
            cx.arc(15.5, 12, 2, 0, Math.PI * 2);
            cx.arc(10.5, 16.5, 2, 0, Math.PI * 2);
            cx.fill();
            break;
          case "mic":
            cx.beginPath();
            cx.roundRect(9, 3.5, 6, 10, 3);
            cx.stroke();
            cx.beginPath();
            cx.arc(12, 11.5, 6.2, 0, Math.PI, false);
            cx.moveTo(12, 17.7);
            cx.lineTo(12, 20.5);
            cx.moveTo(8.5, 20.5);
            cx.lineTo(15.5, 20.5);
            cx.stroke();
            break;
          case "shield":
            cx.beginPath();
            cx.moveTo(12, 3.5);
            cx.lineTo(19, 6.2);
            cx.lineTo(19, 12.2);
            cx.quadraticCurveTo(19, 17.5, 12, 20.5);
            cx.quadraticCurveTo(5, 17.5, 5, 12.2);
            cx.lineTo(5, 6.2);
            cx.closePath();
            cx.stroke();
            break;
          case "moon":
            cx.beginPath();
            cx.arc(12.5, 12, 7.5, 0.35 * Math.PI, 1.65 * Math.PI, false);
            cx.quadraticCurveTo(11, 12, 16, 18.6);
            cx.stroke();
            break;
          case "sun":
            cx.beginPath();
            cx.arc(12, 12, 4, 0, Math.PI * 2);
            cx.stroke();
            for (let i = 0; i < 8; i++) {
              const a = (i * Math.PI) / 4;
              cx.beginPath();
              cx.moveTo(12 + Math.cos(a) * 6.5, 12 + Math.sin(a) * 6.5);
              cx.lineTo(12 + Math.cos(a) * 9, 12 + Math.sin(a) * 9);
              cx.stroke();
            }
            break;
          case "globe":
            cx.beginPath();
            cx.arc(12, 12, 8.5, 0, Math.PI * 2);
            cx.moveTo(3.5, 12);
            cx.lineTo(20.5, 12);
            cx.stroke();
            cx.beginPath();
            cx.ellipse(12, 12, 4, 8.5, 0, 0, Math.PI * 2);
            cx.stroke();
            break;
          case "plug":
            cx.beginPath();
            cx.moveTo(9, 4);
            cx.lineTo(9, 8.5);
            cx.moveTo(15, 4);
            cx.lineTo(15, 8.5);
            cx.moveTo(6.5, 8.5);
            cx.lineTo(17.5, 8.5);
            cx.lineTo(17.5, 12);
            cx.quadraticCurveTo(17.5, 16.5, 12, 16.5);
            cx.quadraticCurveTo(6.5, 16.5, 6.5, 12);
            cx.closePath();
            cx.moveTo(12, 16.5);
            cx.lineTo(12, 20.5);
            cx.stroke();
            break;
          case "zap":
            cx.beginPath();
            cx.moveTo(13, 3.5);
            cx.lineTo(6.5, 13);
            cx.lineTo(12, 13);
            cx.lineTo(11, 20.5);
            cx.lineTo(17.5, 11);
            cx.lineTo(12, 11);
            cx.closePath();
            cx.stroke();
            break;
        }
        cx.restore();
      }}
    />
  );
}
