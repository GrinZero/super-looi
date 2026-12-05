import { randomUUID } from "node:crypto";
import { HEARTBEAT_INTERVAL_MS } from "./generated/protocol.js";

export class BridgeHeartbeatController {
  private timer?: ReturnType<typeof setInterval>;
  private lastPongAt = 0;
  private readonly pendingPings = new Map<string, number>();

  start(options: {
    sendPing: (pingId: string) => Promise<void>;
    onTimeout: () => void;
  }): void {
    this.stop();
    this.lastPongAt = Date.now();
    this.pendingPings.clear();
    this.timer = setInterval(() => {
      if (Date.now() - this.lastPongAt > HEARTBEAT_INTERVAL_MS * 2.5) {
        options.onTimeout();
        return;
      }
      const pingId = randomUUID();
      this.pendingPings.set(pingId, Date.now());
      void options.sendPing(pingId).catch(() => {});
    }, HEARTBEAT_INTERVAL_MS);
    this.timer.unref?.();
  }

  recordPong(pingId: string): number | null {
    this.lastPongAt = Date.now();
    const started = this.pendingPings.get(pingId);
    this.pendingPings.delete(pingId);
    return started === undefined ? null : Math.max(0, Date.now() - started);
  }

  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.pendingPings.clear();
  }
}
