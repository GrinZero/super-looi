import { Canvas } from "nsh";
import { drawPrimaryActionIcon } from "./home-action-draw-a";
import { drawSecondaryActionIcon } from "./home-action-draw-b";
import { resolveToneColor, type ActionIconName, type IconTone } from "./home-icon-tone";

export type { ActionIconName, IconTone };

/**
 * Crisp 24x24 normalized Canvas vector icon for smart home actions & controls.
 */
export function ActionIcon(props: {
  name: ActionIconName;
  tone?: IconTone;
  size?: number;
}) {
  const iconSize = () => props.size ?? 18;

  return (
    <Canvas
      style={{
        width: iconSize(),
        height: iconSize(),
        pointerEvents: "none",
      }}
      accessibilityElementsHidden={true}
      draw={(cx, canvasSize) => {
        const w = canvasSize.width || iconSize();
        const h = canvasSize.height || iconSize();
        const strokeColor = resolveToneColor(props.tone ?? "foreground");

        cx.save();
        cx.scale(w / 24, h / 24);
        cx.strokeStyle = strokeColor;
        cx.fillStyle = strokeColor;
        cx.lineWidth = 2.1;
        cx.lineCap = "round";
        cx.lineJoin = "round";

        if (!drawPrimaryActionIcon(cx, props.name)) {
          drawSecondaryActionIcon(cx, props.name);
        }
        cx.restore();
      }}
    />
  );
}
