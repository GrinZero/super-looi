import type { HubFloorplanScene, HubFloorplanPoint } from "./floorplan.js";

export interface Robot {
  id: string;
  name: string;
  online: boolean;
  mode: string;
  estop: boolean;
  permitted: boolean;
  busy: boolean;
  mapId: string;
}

export interface State {
  gateway: string;
  fingerprint: string;
  status: "offline" | "connecting" | "online";
  robot: Robot | null;
  ble: boolean;
  floor: HubFloorplanScene | null;
  pose: HubFloorplanPoint | null;
  driving: boolean;
  navigating: boolean;
  reset: number;
  notice: string;
  error: string;
}

export type Command =
  | { type: "pair"; address: string; pin: string; claimCode?: string; fingerprint?: string }
  | { type: "connect" | "forget" | "open" | "map" | "cancel" | "stop" }
  | { type: "joystick"; speed: number; turn: number; reset: number }
  | { type: "release"; reset: number }
  | { type: "goto"; mapId: string; revision: number; x: number; y: number; reset: number };

export function motionBlocked(state: State): boolean {
  const robot = state.robot;
  return (
    state.status !== "online" ||
    !robot?.online ||
    state.ble ||
    robot.estop ||
    robot.busy ||
    state.navigating ||
    /FOLLOW|MAP(?!LESS)|NAV|ROAM|EXPLORE|ESTOP/i.test(robot.mode)
  );
}
