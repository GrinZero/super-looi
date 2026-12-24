import type { PhoneCapability, PhoneFailure, PhoneOperation, PhoneSnapshot } from "@super-looi/contracts";
import type { PhoneRequest } from "@super-looi/orca-bridge-protocol";

export type PhoneCommand =
  | { op: "status" | "settings" }
  | { op: "authorize"; token: string; grant: string; source: string; title: string; request: PhoneRequest; occurrence: boolean }
  | { op: "approval" | "open" | "observe" | "check" | "stop"; token: string }
  | { op: "act"; token: string; action: PhoneOperation }
  | { op: "handoff"; token: string; reason: string }
  | { op: "revoke"; grant: string };

export interface PhoneReply {
  capability?: PhoneCapability;
  snapshot?: PhoneSnapshot;
  error?: PhoneFailure;
  pending?: boolean;
  remaining?: number;
  expires?: number;
}
export type PhoneDriver = (request: PhoneCommand) => PhoneReply;

export class PhoneError extends Error {
  constructor(readonly failure: PhoneFailure) {
    super(failure.reason);
  }
}

export function call(driver: PhoneDriver, command: PhoneCommand): PhoneReply {
  const reply = driver(command);
  if (reply.error) throw new PhoneError(reply.error);
  return reply;
}

/** A dispatched operation consumes the snapshot even if the driver loses its reply. */
export class PhoneSession {
  private latest?: PhoneSnapshot;
  private readonly actions = new Set<string>();
  private stopped = false;

  constructor(private driver: PhoneDriver, readonly token: string) {}

  send(command: PhoneCommand) {
    if (this.stopped) throw new PhoneError({ stage: command.op, code: "cancelled", reason: "已停止" });
    try {
      return call(this.driver, command);
    } catch (err) {
      if (err instanceof PhoneError || (command.op !== "open" && command.op !== "act")) throw err;
      throw new PhoneError({ stage: command.op, code: "outcome_unknown", reason: "动作已派发，未收到回执 · " + String(err) });
    }
  }

  observe() {
    this.latest = this.send({ op: "observe", token: this.token }).snapshot;
    return this.latest;
  }

  act(action: PhoneOperation) {
    if (this.actions.has(action.actionId)) {
      throw new PhoneError({ stage: "act", code: "duplicate_action", reason: "重复动作" });
    }
    if (this.latest?.snapshotId !== action.snapshotId) {
      throw new PhoneError({ stage: "act", code: "stale_snapshot", reason: "界面已变化" });
    }
    this.latest = undefined;
    this.actions.add(action.actionId);
    this.send({ op: "act", token: this.token, action });
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.latest = undefined;
    this.driver({ op: "stop", token: this.token });
  }
}
