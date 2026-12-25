export type PhoneAction = "observe" | "tap" | "setText" | "scroll";
export type PhoneCapability = {
  enabled: boolean;
  foreground: boolean;
  virtual: boolean;
  actions: PhoneAction[];
  reason?: string;
};

/** Ephemeral. Never include a snapshot in tool results, traces or run history. */
export interface PhoneSnapshot {
  snapshotId: string;
  app: string;
  displayId: number;
  rotation: number;
  width: number;
  height: number;
  nodes: {
    id: number;
    resource: string;
    text: string;
    clickable: boolean;
    editable: boolean;
    bounds: [number, number, number, number];
  }[];
}

export interface PhoneOperation {
  actionId: string;
  snapshotId: string;
  nodeId: number;
  kind: Exclude<PhoneAction, "observe">;
  value?: string;
}

export interface PhoneFailure {
  stage: string;
  code: string;
  reason: string;
}
