import { Canvas, token } from "nsh";

/** Vector status/control icon rendered via Canvas for the Voice Stage and call bar. */
export function VoiceInlineIcon(props: {
  kind: "mic" | "mic_off" | "stop" | "play" | "check";
  tone?: "foreground" | "primaryFg" | "muted";
  size?: number;
}) {
  const box = () => props.size ?? 16;
  const resolveColor = () => {
    if (props.tone === "primaryFg") return token("primary-foreground");
    if (props.tone === "muted") return token("muted-foreground");
    return token("foreground");
  };

  return (
    <Canvas
      accessibilityElementsHidden={true}
      style={{ width: box(), height: box() }}
      draw={(cx, size) => {
        cx.clearRect(0, 0, size.width, size.height);
        cx.save();
        cx.scale(size.width / 24, size.height / 24);
        const color = resolveColor();
        cx.strokeStyle = color;
        cx.fillStyle = color;
        cx.lineWidth = 2;
        cx.lineCap = "round";
        cx.lineJoin = "round";

        if (props.kind === "mic" || props.kind === "mic_off") {
          cx.beginPath();
          cx.moveTo(9, 6);
          cx.arc(12, 6, 3, Math.PI, 0, false);
          cx.lineTo(15, 11);
          cx.arc(12, 11, 3, 0, Math.PI, false);
          cx.closePath();
          cx.stroke();
          cx.beginPath();
          cx.arc(12, 11, 6.5, 0, Math.PI, false);
          cx.stroke();
          cx.beginPath();
          cx.moveTo(12, 17.5);
          cx.lineTo(12, 21);
          cx.moveTo(8.5, 21);
          cx.lineTo(15.5, 21);
          cx.stroke();
          if (props.kind === "mic_off") {
            cx.beginPath();
            cx.moveTo(4, 4);
            cx.lineTo(20, 20);
            cx.stroke();
          }
        } else if (props.kind === "stop") {
          cx.beginPath();
          cx.moveTo(8, 6.5);
          cx.lineTo(16, 6.5);
          cx.quadraticCurveTo(17.5, 6.5, 17.5, 8);
          cx.lineTo(17.5, 16);
          cx.quadraticCurveTo(17.5, 17.5, 16, 17.5);
          cx.lineTo(8, 17.5);
          cx.quadraticCurveTo(6.5, 17.5, 6.5, 16);
          cx.lineTo(6.5, 8);
          cx.quadraticCurveTo(6.5, 6.5, 8, 6.5);
          cx.closePath();
          cx.stroke();
        } else if (props.kind === "play") {
          cx.beginPath();
          cx.moveTo(8, 6);
          cx.lineTo(18, 12);
          cx.lineTo(8, 18);
          cx.closePath();
          cx.fill();
        } else if (props.kind === "check") {
          cx.lineWidth = 2.6;
          cx.beginPath();
          cx.moveTo(6, 12.5);
          cx.lineTo(10.2, 16.5);
          cx.lineTo(18, 8);
          cx.stroke();
        }
        cx.restore();
      }}
    />
  );
}
