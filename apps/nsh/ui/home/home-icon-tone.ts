import { token } from "nsh";

export type ActionIconName =
  | "power"
  | "play"
  | "pause"
  | "stop"
  | "dock"
  | "dust"
  | "wash"
  | "dry"
  | "locate"
  | "dispense"
  | "sound_on"
  | "sound_off"
  | "refresh"
  | "scan"
  | "new_chat"
  | "back"
  | "pencil"
  | "trash"
  | "copy"
  | "close"
  | "edit"
  | "check"
  | "swap"
  | "move_left"
  | "move_right"
  | "move_up"
  | "move_down"
  | "plus"
  | "minus"
  | "sun"
  | "moon"
  | "shield"
  | "leaf"
  | "thermometer"
  | "droplet"
  | "more"
  | "rotate_left"
  | "rotate_right"
  | "display"
  | "outlet"
  | "video"
  | "eye"
  | "eye_off"
  | "cloud_off"
  | "sidebar_collapse"
  | "sidebar_expand"
  | "maximize"
  | "minimize";

export type IconTone =
  | "foreground"
  | "primary"
  | "primaryFg"
  | "muted"
  | "verified"
  | "warning"
  | "destructive"
  | "lighting"
  | "airflow"
  | "airQuality"
  | "stageFg"
  | "stageBg";

export function resolveToneColor(tone: IconTone): string {
  switch (tone) {
    case "primary":
      return token("primary");
    case "primaryFg":
      return token("primary-foreground");
    case "muted":
      return token("muted-foreground");
    case "verified":
      return token("verified");
    case "warning":
      return token("warning");
    case "destructive":
      return token("destructive");
    case "lighting":
      return token("lighting");
    case "airflow":
      return token("airflow");
    case "airQuality":
      return token("air-quality");
    case "stageFg":
      return token("stage-fg");
    case "stageBg":
      return token("stage-bg");
    case "foreground":
    default:
      return token("foreground");
  }
}
