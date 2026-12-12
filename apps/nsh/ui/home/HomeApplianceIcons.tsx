import { Canvas, token, View } from "nsh";
import { Button } from "nsh/base";
import type { ApplianceIconKind } from "@super-looi/home-devices";
import { ActionIcon } from "./HomeActionIcons";
import { resolveToneColor, type IconTone } from "./home-icon-tone";

/**
 * Semantic 24x24 Canvas vector icon for each of the smart home appliance categories,
 * enclosed in a subtle themed badge container with domain-aware active colors.
 */
export function ApplianceIcon(props: {
  kind: ApplianceIconKind;
  active?: boolean;
  size?: "sm" | "md" | "lg";
}) {
  const boxPx = () => (props.size === "lg" ? 44 : props.size === "sm" ? 28 : 34);
  const drawPx = () => (props.size === "lg" ? 24 : props.size === "sm" ? 16 : 19);

  const semanticDomain = () => {
    switch (props.kind) {
      case "light":
      case "desk_lamp":
        return "lighting";
      case "fan":
      case "ac":
      case "dehumidifier":
        return "airflow";
      case "purifier":
        return "air-quality";
      default:
        return "default";
    }
  };

  const containerClass = () => {
    const dim =
      props.size === "lg"
        ? "w-11 h-11 rounded-2xl"
        : props.size === "sm"
          ? "w-7 h-7 rounded-lg"
          : "w-8.5 h-8.5 rounded-xl";
    if (props.active) {
      const domain = semanticDomain();
      if (domain === "lighting") {
        return `${dim} bg-lighting-bg border border-lighting-border items-center justify-center`;
      }
      if (domain === "airflow") {
        return `${dim} bg-airflow-bg border border-airflow-border items-center justify-center`;
      }
      if (domain === "air-quality") {
        return `${dim} bg-air-quality-bg border border-air-quality-border items-center justify-center`;
      }
      return `${dim} bg-primary items-center justify-center`;
    }
    return `${dim} bg-muted border border-border items-center justify-center`;
  };

  return (
    <View
      class={containerClass()}
      style={{ width: boxPx(), height: boxPx(), pointerEvents: "none" }}
    >
      <Canvas
        style={{ width: drawPx(), height: drawPx(), pointerEvents: "none" }}
        draw={(cx, canvasSize) => {
          const w = canvasSize.width || drawPx();
          const h = canvasSize.height || drawPx();
          const domain = semanticDomain();
          const color = props.active
            ? domain === "lighting"
              ? token("lighting")
              : domain === "airflow"
                ? token("airflow")
                : domain === "air-quality"
                  ? token("air-quality")
                  : token("primary-foreground")
            : token("foreground");

          cx.save();
          cx.scale(w / 24, h / 24);
          cx.strokeStyle = color;
          cx.fillStyle = color;
          cx.lineWidth = 1.9;
          cx.lineCap = "round";
          cx.lineJoin = "round";

          switch (props.kind) {
            case "camera": {
              // PTZ Security Camera: dome head + center lens + base stand
              cx.beginPath();
              cx.arc(12, 10.2, 6.2, 0, Math.PI * 2);
              cx.stroke();
              cx.beginPath();
              cx.arc(12, 10.2, 2.2, 0, Math.PI * 2);
              cx.fill();
              cx.beginPath();
              cx.moveTo(8.5, 16.2);
              cx.lineTo(6.5, 19.8);
              cx.lineTo(17.5, 19.8);
              cx.lineTo(15.5, 16.2);
              cx.stroke();
              break;
            }
            case "vacuum": {
              // Robot Vacuum: circular body + front bumper arc + top lidar turret
              cx.beginPath();
              cx.arc(12, 12, 8.2, 0, Math.PI * 2);
              cx.stroke();
              cx.beginPath();
              cx.arc(12, 12, 5.2, -Math.PI * 0.75, -Math.PI * 0.25);
              cx.stroke();
              cx.beginPath();
              cx.arc(12, 13.2, 2.3, 0, Math.PI * 2);
              cx.stroke();
              break;
            }
            case "cooker": {
              // Rice Cooker: rounded pot + lid + steam lines
              cx.beginPath();
              cx.roundRect(4.5, 9.5, 15, 10, [2, 2, 5, 5]);
              cx.stroke();
              cx.beginPath();
              cx.moveTo(3.5, 12);
              cx.lineTo(20.5, 12);
              cx.moveTo(9.5, 7);
              cx.lineTo(14.5, 7);
              cx.stroke();
              cx.beginPath();
              cx.roundRect(9.5, 14.2, 5, 2.5, 1);
              cx.stroke();
              break;
            }
            case "washer":
            case "dishwasher": {
              // Front-load Washer / Dishwasher: outer cabinet + drum circle
              cx.beginPath();
              cx.roundRect(5, 3.8, 14, 16.4, 2.4);
              cx.stroke();
              cx.beginPath();
              cx.moveTo(5, 8);
              cx.lineTo(19, 8);
              cx.stroke();
              cx.beginPath();
              cx.arc(12, 14, 3.8, 0, Math.PI * 2);
              cx.stroke();
              break;
            }
            case "microwave": {
              cx.beginPath();
              cx.roundRect(3.5, 6, 17, 12, 2.2);
              cx.stroke();
              cx.beginPath();
              cx.roundRect(6, 8.5, 8.5, 7, 1.2);
              cx.stroke();
              cx.beginPath();
              cx.arc(17.2, 10.5, 1, 0, Math.PI * 2);
              cx.arc(17.2, 14, 1, 0, Math.PI * 2);
              cx.fill();
              break;
            }
            case "ac": {
              // Split wall AC + cool breeze lines
              cx.beginPath();
              cx.roundRect(3.5, 5, 17, 8, 2.2);
              cx.stroke();
              cx.beginPath();
              cx.moveTo(6.5, 10.5);
              cx.lineTo(17.5, 10.5);
              cx.stroke();
              cx.beginPath();
              cx.moveTo(8, 15.5);
              cx.quadraticCurveTo(7, 17.5, 8.5, 19);
              cx.moveTo(12, 15.5);
              cx.quadraticCurveTo(11, 17.5, 12.5, 19);
              cx.moveTo(16, 15.5);
              cx.quadraticCurveTo(15, 17.5, 16.5, 19);
              cx.stroke();
              break;
            }
            case "fan": {
              // Pedestal Fan: circular grille + 3 curved impeller blades + hub + stand & base
              cx.beginPath();
              cx.arc(12, 9.8, 6.2, 0, Math.PI * 2);
              cx.stroke();
              cx.beginPath();
              cx.arc(12, 9.8, 1.4, 0, Math.PI * 2);
              cx.fill();
              for (let i = 0; i < 3; i++) {
                const a = (i * Math.PI * 2) / 3 - Math.PI / 2;
                cx.beginPath();
                cx.moveTo(12 + Math.cos(a) * 1.5, 9.8 + Math.sin(a) * 1.5);
                cx.quadraticCurveTo(
                  12 + Math.cos(a + 0.55) * 4.8,
                  9.8 + Math.sin(a + 0.55) * 4.8,
                  12 + Math.cos(a + 0.12) * 4.8,
                  9.8 + Math.sin(a + 0.12) * 4.8,
                );
                cx.stroke();
              }
              cx.beginPath();
              cx.moveTo(12, 16);
              cx.lineTo(12, 20);
              cx.moveTo(8.2, 20);
              cx.lineTo(15.8, 20);
              cx.stroke();
              break;
            }
            case "purifier":
            case "dehumidifier": {
              cx.beginPath();
              cx.roundRect(6.5, 3.8, 11, 16.4, 2.5);
              cx.stroke();
              cx.beginPath();
              cx.moveTo(9, 8.5);
              cx.lineTo(15, 8.5);
              cx.moveTo(9, 14);
              cx.lineTo(15, 14);
              cx.moveTo(9, 16.8);
              cx.lineTo(15, 16.8);
              cx.stroke();
              break;
            }
            case "kettle": {
              cx.beginPath();
              cx.roundRect(6.5, 6, 10, 13.5, 2.2);
              cx.stroke();
              cx.beginPath();
              cx.moveTo(16.5, 8.5);
              cx.lineTo(19.5, 8.5);
              cx.lineTo(19.5, 14.5);
              cx.lineTo(16.5, 14.5);
              cx.stroke();
              cx.beginPath();
              cx.moveTo(11.5, 10);
              cx.lineTo(11.5, 15.5);
              cx.stroke();
              break;
            }
            case "blanket": {
              cx.beginPath();
              cx.roundRect(4.5, 6, 15, 12, 2.2);
              cx.stroke();
              cx.beginPath();
              cx.moveTo(9, 9);
              cx.quadraticCurveTo(10.5, 12, 9, 15);
              cx.moveTo(15, 9);
              cx.quadraticCurveTo(16.5, 12, 15, 15);
              cx.stroke();
              break;
            }
            case "light": {
              // Ceiling / Ambient Lightbulb silhouette + warm rays
              cx.beginPath();
              cx.arc(12, 10, 5.2, Math.PI * 0.78, Math.PI * 0.22, false);
              cx.lineTo(14.2, 15.8);
              cx.lineTo(9.8, 15.8);
              cx.closePath();
              cx.stroke();
              cx.beginPath();
              cx.moveTo(10, 18.8);
              cx.lineTo(14, 18.8);
              cx.stroke();
              break;
            }
            case "desk_lamp": {
              // Architect / Study Desk Lamp: angled arm + conical shade + weighted base
              cx.beginPath();
              cx.moveTo(6.5, 19.5);
              cx.lineTo(15.5, 19.5);
              cx.moveTo(10.5, 19.5);
              cx.lineTo(7.5, 12.5);
              cx.lineTo(13, 6.8);
              cx.stroke();
              cx.beginPath();
              cx.moveTo(11.5, 5.2);
              cx.lineTo(18.5, 8.2);
              cx.lineTo(16.2, 11.2);
              cx.lineTo(10.5, 8.5);
              cx.closePath();
              cx.stroke();
              break;
            }
            case "switch_gang": {
              // 3-gang wall switch panel
              cx.beginPath();
              cx.roundRect(4.2, 4.2, 15.6, 15.6, 2.5);
              cx.stroke();
              cx.beginPath();
              cx.moveTo(9.4, 6.5);
              cx.lineTo(9.4, 17.5);
              cx.moveTo(14.6, 6.5);
              cx.lineTo(14.6, 17.5);
              cx.stroke();
              break;
            }
            case "plug": {
              // Smart socket / power outlet
              cx.beginPath();
              cx.roundRect(4.5, 4.5, 15, 15, 3.5);
              cx.stroke();
              cx.beginPath();
              cx.moveTo(9.5, 9.5);
              cx.lineTo(9.5, 13.5);
              cx.moveTo(14.5, 9.5);
              cx.lineTo(14.5, 13.5);
              cx.stroke();
              break;
            }
            case "tv": {
              cx.beginPath();
              cx.roundRect(3.5, 5.2, 17, 11, 2);
              cx.stroke();
              cx.beginPath();
              cx.moveTo(8.5, 19.2);
              cx.lineTo(15.5, 19.2);
              cx.moveTo(12, 16.2);
              cx.lineTo(12, 19.2);
              cx.stroke();
              break;
            }
            case "speaker": {
              cx.beginPath();
              cx.roundRect(6.5, 4, 11, 16, 3.5);
              cx.stroke();
              cx.beginPath();
              cx.arc(12, 13.5, 2.8, 0, Math.PI * 2);
              cx.stroke();
              cx.beginPath();
              cx.arc(12, 7.8, 1, 0, Math.PI * 2);
              cx.fill();
              break;
            }
            case "feeder":
            case "waterer": {
              cx.beginPath();
              cx.roundRect(6.5, 4.5, 11, 9.5, 2);
              cx.stroke();
              cx.beginPath();
              cx.moveTo(4.5, 16);
              cx.lineTo(19.5, 16);
              cx.lineTo(17.5, 19.5);
              cx.lineTo(6.5, 19.5);
              cx.closePath();
              cx.stroke();
              break;
            }
            case "lock":
            case "bell": {
              cx.beginPath();
              cx.roundRect(6, 10.5, 12, 9.5, 2.2);
              cx.stroke();
              cx.beginPath();
              cx.arc(12, 8.5, 3.8, Math.PI, 0, false);
              cx.lineTo(15.8, 10.5);
              cx.moveTo(8.2, 8.5);
              cx.lineTo(8.2, 10.5);
              cx.stroke();
              break;
            }
            case "router": {
              cx.beginPath();
              cx.roundRect(4, 13, 16, 6, 2);
              cx.stroke();
              cx.beginPath();
              cx.moveTo(7.5, 13);
              cx.lineTo(6, 6);
              cx.moveTo(16.5, 13);
              cx.lineTo(18, 6);
              cx.stroke();
              break;
            }
            case "sensor":
            default: {
              cx.beginPath();
              cx.arc(12, 12, 2.4, 0, Math.PI * 2);
              cx.fill();
              cx.beginPath();
              cx.arc(12, 12, 5.8, -Math.PI * 0.35, Math.PI * 0.35);
              cx.stroke();
              cx.beginPath();
              cx.arc(12, 12, 5.8, Math.PI * 0.65, Math.PI * 1.35);
              cx.stroke();
              break;
            }
          }
          cx.restore();
        }}
      />
    </View>
  );
}

/**
 * Unmistakable circular Power Icon button (`⏻`):
 * - Lit (`isOn = true`): `bg-primary` with `primary-foreground` power icon
 * - Off (`isOn = false`): `bg-muted border-border` with `muted-foreground` power icon
 * Eliminates ambiguous "开启" / "关闭" button text while remaining language-agnostic.
 */
export function PowerIconButton(props: {
  isOn: boolean;
  disabled?: boolean;
  size?: "sm" | "md" | "lg";
  testID?: string;
  accessibilityLabel: string;
  onPress: () => void;
}) {
  const dimClass = () => {
    if (props.size === "lg") return "w-12 h-12 rounded-full";
    if (props.size === "sm") return "w-9 h-9 rounded-full";
    return "w-10 h-10 rounded-full";
  };

  const surfaceClass = () => {
    if (props.isOn) {
      return `${dimClass()} bg-primary border border-transparent items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35`;
    }
    return `${dimClass()} bg-muted border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35`;
  };

  const iconPx = () => (props.size === "lg" ? 22 : props.size === "sm" ? 16 : 18);

  return (
    <Button
      testID={props.testID}
      selected={props.isOn}
      disabled={props.disabled}
      hitSlop={6}
      accessibilityLabel={props.accessibilityLabel}
      onPress={() => props.onPress()}
      class={surfaceClass()}
    >
      <ActionIcon
        name="power"
        tone={props.isOn ? "primaryFg" : "muted"}
        size={iconPx()}
      />
    </Button>
  );
}
