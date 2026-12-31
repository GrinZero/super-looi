import { Canvas, token } from "nsh";
import type { MacTaskStatus } from "@super-looi/orca-bridge-protocol";

export type OrcaNotifGlyphName =
  | MacTaskStatus
  | "speaker"
  | "speakerActive"
  | "stop"
  | "spark";

export type OrcaNotifGlyphTone =
  | "stageSage"
  | "stageAmber"
  | "stageRose"
  | "stageFg"
  | "stageMuted"
  | "stageEye"
  | "verified"
  | "warning"
  | "destructive"
  | "foreground"
  | "muted"
  | "primaryFg";

const TONE_TOKEN = {
  stageSage: "face-sage-core",
  stageAmber: "face-amber-core",
  stageRose: "face-rose-core",
  stageFg: "stage-pill-fg",
  stageMuted: "stage-pill-muted",
  stageEye: "eye-core",
  verified: "verified",
  warning: "warning",
  destructive: "destructive",
  foreground: "foreground",
  muted: "muted-foreground",
  primaryFg: "primary-foreground",
} as const satisfies Record<OrcaNotifGlyphTone, string>;

/** Crisp semantic vector glyph rendered on Canvas using theme.json tokens (no raw colors or emoji). */
export function OrcaNotifGlyph(props: {
  readonly name: OrcaNotifGlyphName;
  readonly tone: OrcaNotifGlyphTone;
  readonly size?: number;
  readonly strokeWidth?: number;
}) {
  const px = () => props.size ?? 16;
  return (
    <Canvas
      accessibilityElementsHidden={true}
      style={{ width: px(), height: px(), flexShrink: 0, pointerEvents: "none" }}
      draw={(cx, canvasSize) => {
        const w = canvasSize.width || px();
        const h = canvasSize.height || px();
        cx.clearRect(0, 0, w, h);
        cx.save();
        cx.scale(w / 24, h / 24);
        const ink = token(TONE_TOKEN[props.tone]);
        cx.strokeStyle = ink;
        cx.fillStyle = ink;
        cx.lineWidth = props.strokeWidth ?? 2;
        cx.lineCap = "round";
        cx.lineJoin = "round";

        switch (props.name) {
          case "completed":
            cx.beginPath();
            cx.arc(12, 12, 8.5, 0, Math.PI * 2);
            cx.stroke();
            cx.beginPath();
            cx.moveTo(8.3, 12.3);
            cx.lineTo(10.9, 14.9);
            cx.lineTo(16.1, 9.4);
            cx.stroke();
            break;

          case "needs_input":
            cx.beginPath();
            cx.arc(12, 12, 8.5, 0, Math.PI * 2);
            cx.stroke();
            cx.beginPath();
            cx.moveTo(12, 7.6);
            cx.lineTo(12, 12.6);
            cx.stroke();
            cx.beginPath();
            cx.arc(12, 16.2, 1.15, 0, Math.PI * 2);
            cx.fill();
            break;

          case "failed":
            cx.beginPath();
            cx.arc(12, 12, 8.5, 0, Math.PI * 2);
            cx.stroke();
            cx.beginPath();
            cx.moveTo(9, 9);
            cx.lineTo(15, 15);
            cx.moveTo(15, 9);
            cx.lineTo(9, 15);
            cx.stroke();
            break;

          case "speaker":
            cx.beginPath();
            cx.moveTo(4.5, 9.5);
            cx.lineTo(8.5, 9.5);
            cx.lineTo(13, 5.8);
            cx.lineTo(13, 18.2);
            cx.lineTo(8.5, 14.5);
            cx.lineTo(4.5, 14.5);
            cx.closePath();
            cx.stroke();
            cx.beginPath();
            cx.arc(14.5, 12, 3.3, -Math.PI * 0.34, Math.PI * 0.34);
            cx.stroke();
            break;

          case "speakerActive":
            cx.beginPath();
            cx.moveTo(3.8, 9.5);
            cx.lineTo(7.6, 9.5);
            cx.lineTo(12, 5.8);
            cx.lineTo(12, 18.2);
            cx.lineTo(7.6, 14.5);
            cx.lineTo(3.8, 14.5);
            cx.closePath();
            cx.stroke();
            cx.beginPath();
            cx.arc(13.2, 12, 3.2, -Math.PI * 0.34, Math.PI * 0.34);
            cx.stroke();
            cx.beginPath();
            cx.arc(13.2, 12, 6.4, -Math.PI * 0.38, Math.PI * 0.38);
            cx.stroke();
            break;

          case "stop":
            cx.beginPath();
            cx.roundRect(7, 7, 10, 10, 2.2);
            cx.fill();
            break;

          case "spark":
            cx.beginPath();
            cx.moveTo(12, 3.5);
            cx.quadraticCurveTo(12.8, 11.2, 20.5, 12);
            cx.quadraticCurveTo(12.8, 12.8, 12, 20.5);
            cx.quadraticCurveTo(11.2, 12.8, 3.5, 12);
            cx.quadraticCurveTo(11.2, 11.2, 12, 3.5);
            cx.closePath();
            cx.fill();
            break;
        }
        cx.restore();
      }}
    />
  );
}
