// Lease feedback and 12 Hz keepalive adapted from tassada400, 79fd6dd and 64ec83a (GPL-3.0-only).
import type { Fields, Lane } from "./connection.js";

export function voiceStop(text: string) {
  if (text.length > 64) return false;
  return /^(?:机器人[，,\s]*)?(?:请)?(?:(?:马上|立刻|快)?(?:停|停下|停止|停下来|急停|紧急停止|别动)|emergency\s+stop|stop(?:\s+now)?|e-?stop|halt)[!！。.,，\s]*$/i.test(
    text.trim(),
  );
}

export function leaseLoss(topic: string, data: Fields, clientId: string) {
  if (topic === "lease.preempted" && data.preempted_client_id === clientId) {
    return "其他设备已接管控制";
  }
  if (topic !== "lease.rejected" || data.op !== "robot.teleop") return;
  if (data.client_id && data.client_id !== clientId) return;
  switch (data.code) {
    case "ESTOP_ACTIVE":
      return "急停制动中";
    case "TX_IN_PROGRESS":
      return "正在保存地图";
    case "BUSY_CRITICAL_TASK":
      return "正在执行关键任务";
    default:
      return "其他设备正在控制";
  }
}

export class Joystick {
  private held?: { target: string; linear: number; angular: number };
  private timer?: ReturnType<typeof setInterval>;
  private seq = 0;

  constructor(
    private readonly lane: Lane,
    private readonly failed: (error: unknown) => void,
  ) {}

  move(target: string, speed: number, turn: number) {
    const normalize = (value: number) => Math.max(-1, Math.min(1, value / 127));
    this.held = { target, linear: normalize(speed), angular: normalize(turn) };
    if (this.timer === undefined) {
      this.send(target, this.held.linear, this.held.angular, 250);
      this.timer = setInterval(() => {
        const vector = this.held;
        if (vector) this.send(vector.target, vector.linear, vector.angular, 250);
      }, 83);
    }
  }

  release(sendZero: boolean) {
    const previous = this.held;
    this.held = undefined;
    clearInterval(this.timer);
    this.timer = undefined;
    // Preemption resets the UI, which can fire a second release after ownership has changed.
    if (previous && sendZero) this.send(previous.target, 0, 0, 100);
  }

  pulse(target: string, speed: number, turn: number, ttl: number) {
    const limit = (value: number) => Math.max(-1, Math.min(1, value));
    return this.write(
      "robot.drive",
      target,
      limit(speed),
      limit(turn),
      Math.min(500, Math.max(100, Math.round(ttl))),
    );
  }

  private send(target: string, linear: number, angular: number, ttl: number) {
    void this.write("robot.teleop", target, linear, angular, ttl).catch(this.failed);
  }

  private write(op: string, target: string, linear: number, angular: number, ttl: number) {
    return this.lane.stream({
      op,
      target,
      seq: ++this.seq,
      mono_ms: Date.now(),
      ttl_ms: ttl,
      data: { mode: "norm", u_lin: linear, u_ang: angular, u_lat: 0 },
    });
  }
}
