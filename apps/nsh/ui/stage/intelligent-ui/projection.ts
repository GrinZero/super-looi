import { signal, type Accessor, type Signal } from "nsh";
import {
  applyAndValidateFrame,
  type DataProps,
  type EventName,
  type Frame,
  type Primitive,
  type UiFailure,
  type UiNode,
  type ValidationResult,
} from "../../../runtime/intelligent-ui/protocol";

export interface NodeSlot {
  readonly id: string;
  readonly type: Primitive;
  readonly key: string;
  readonly props: Signal<DataProps>;
  readonly events: Signal<Partial<Record<EventName, string>>>;
  readonly childIds: Signal<readonly string[]>;
}

export interface VisibleInputEntry {
  readonly id: string;
  readonly key: string;
  readonly type: "Slider" | "Switch" | "Segments";
  readonly label: string;
  readonly props: DataProps;
}

export interface SubmitButtonInfo {
  readonly id: string;
  readonly key: string;
  readonly disabled: boolean;
  readonly binding: string;
}

export interface TreeProjection {
  readonly rootId: Accessor<string | null>;
  readonly rev: Accessor<number>;
  getSlot(id: string): NodeSlot | undefined;
  applyFrame(frame: Frame, frozenNodeId?: string | null): ValidationResult<{ deferred: boolean }>;
  getSnapshotTree(): UiNode | null;
  getVisibleInputs(): VisibleInputEntry[];
  findSubmitButton(): SubmitButtonInfo | null;
  getNodeEventBinding(id: string, name: EventName): string | null;
  getNodeProps(id: string): DataProps | null;
  getNodeType(id: string): Primitive | null;
  containsNode(ancestorId: string, targetId: string): boolean;
  reset(): void;
}

function shallowRecordEqual(
  a: Readonly<Record<string, unknown>>,
  b: Readonly<Record<string, unknown>>,
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    const va = a[key];
    const vb = b[key];
    if (Object.is(va, vb)) continue;
    if (Array.isArray(va) && Array.isArray(vb)) {
      if (va.length !== vb.length) return false;
      for (let i = 0; i < va.length; i++) {
        const ia = va[i];
        const ib = vb[i];
        if (Object.is(ia, ib)) continue;
        if (
          ia &&
          ib &&
          typeof ia === "object" &&
          typeof ib === "object" &&
          !shallowRecordEqual(ia as Record<string, unknown>, ib as Record<string, unknown>)
        ) {
          return false;
        }
        if (!ia || !ib || typeof ia !== "object" || typeof ib !== "object") {
          return false;
        }
      }
      continue;
    }
    return false;
  }
  return true;
}

function stringListEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function cloneNode(node: UiNode): UiNode {
  return {
    id: node.id,
    type: node.type,
    key: node.key,
    props: { ...node.props } as DataProps,
    events: { ...node.events },
    children: node.children.map(cloneNode),
  } as UiNode;
}

function subtreeHasId(node: UiNode, targetId: string): boolean {
  if (node.id === targetId) return true;
  for (const child of node.children) {
    if (subtreeHasId(child, targetId)) return true;
  }
  return false;
}

function collectNodes(node: UiNode, out: Map<string, UiNode>): void {
  out.set(node.id, node);
  for (const child of node.children) {
    collectNodes(child, out);
  }
}

/**
 * Per-node reactive signal projection for Intelligent UI trees.
 * Nodes are keyed strictly by immutable host-assigned `id` so streaming patches
 * only update changed prop/event/children signals without remounting siblings,
 * losing scroll offset, or resetting active gestures.
 */
export function createTreeProjection(): TreeProjection {
  const rootIdSig = signal<string | null>(null);
  const revSig = signal(0);
  const slots = new Map<string, NodeSlot>();
  let committedTree: UiNode | null = null;
  let committedRev = 0;

  const upsertSubtree = (node: UiNode): void => {
    const existing = slots.get(node.id);
    const nextChildIds = node.children.map((c) => c.id);
    if (existing && existing.type === node.type && existing.key === node.key) {
      if (
        !shallowRecordEqual(
          existing.props() as unknown as Record<string, unknown>,
          node.props as unknown as Record<string, unknown>,
        )
      ) {
        existing.props.set({ ...node.props } as DataProps);
      }
      if (
        !shallowRecordEqual(
          existing.events() as unknown as Record<string, unknown>,
          node.events as unknown as Record<string, unknown>,
        )
      ) {
        existing.events.set({ ...node.events });
      }
      if (!stringListEqual(existing.childIds(), nextChildIds)) {
        existing.childIds.set(nextChildIds);
      }
    } else {
      slots.set(node.id, {
        id: node.id,
        type: node.type,
        key: node.key,
        props: signal<DataProps>({ ...node.props } as DataProps),
        events: signal<Partial<Record<EventName, string>>>({ ...node.events }),
        childIds: signal<readonly string[]>(nextChildIds),
      });
    }
    for (const child of node.children) {
      upsertSubtree(child);
    }
  };

  const pruneRemoved = (liveIds: Set<string>): void => {
    for (const id of [...slots.keys()]) {
      if (!liveIds.has(id)) {
        slots.delete(id);
      }
    }
  };

  const applyFrame = (
    frame: Frame,
    frozenNodeId?: string | null,
  ): ValidationResult<{ deferred: boolean }> => {
    // Validate atomically via shared M1 protocol validator before mutating any signal.
    const validated = applyAndValidateFrame(committedTree, committedRev, frame);
    if (!validated.ok) {
      return validated as ValidationResult<{ deferred: boolean }>;
    }
    const nextTree = validated.value;
    let deferred = false;

    const liveNodes = new Map<string, UiNode>();
    collectNodes(nextTree, liveNodes);

    if (frame.kind === "tree") {
      // If a control is actively being dragged and vanishes structurally, defer structural swap
      // until gesture end while still advancing rev only if compatible.
      if (frozenNodeId && !liveNodes.has(frozenNodeId)) {
        return { ok: true, value: { deferred: true } };
      }
      upsertSubtree(nextTree);
      pruneRemoved(new Set(liveNodes.keys()));
      if (rootIdSig() !== nextTree.id) {
        rootIdSig.set(nextTree.id);
      }
    } else {
      for (const op of frame.ops) {
        if (op.op === "props") {
          const slot = slots.get(op.id);
          if (!slot) continue;
          const nextNode = liveNodes.get(op.id);
          if (!nextNode) continue;
          if (
            !shallowRecordEqual(
              slot.props() as unknown as Record<string, unknown>,
              op.props as unknown as Record<string, unknown>,
            )
          ) {
            slot.props.set({ ...op.props } as DataProps);
          }
          if (
            !shallowRecordEqual(
              slot.events() as unknown as Record<string, unknown>,
              op.events as unknown as Record<string, unknown>,
            )
          ) {
            slot.events.set({ ...op.events });
          }
        } else {
          const parentSlot = slots.get(op.id);
          if (!parentSlot) continue;
          // Freeze structural replacement of the subtree containing an actively dragged node.
          if (
            frozenNodeId &&
            committedTree &&
            (() => {
              const prevParent = new Map<string, UiNode>();
              collectNodes(committedTree, prevParent);
              const existing = prevParent.get(op.id);
              return Boolean(existing && subtreeHasId(existing, frozenNodeId));
            })()
          ) {
            deferred = true;
            continue;
          }
          const nextChildIds = op.children.map((c) => c.id);
          for (const child of op.children) {
            upsertSubtree(child);
          }
          if (!stringListEqual(parentSlot.childIds(), nextChildIds)) {
            parentSlot.childIds.set(nextChildIds);
          }
        }
      }
      if (!deferred) {
        pruneRemoved(new Set(liveNodes.keys()));
      }
    }

    if (!deferred) {
      committedTree = cloneNode(nextTree);
      committedRev = frame.rev;
      revSig.set(frame.rev);
    }
    return { ok: true, value: { deferred } };
  };

  const getVisibleInputs = (): VisibleInputEntry[] => {
    const out: VisibleInputEntry[] = [];
    const walk = (id: string) => {
      const slot = slots.get(id);
      if (!slot) return;
      if (slot.type === "Slider" || slot.type === "Switch" || slot.type === "Segments") {
        const p = slot.props() as { label: string };
        out.push({
          id: slot.id,
          key: slot.key,
          type: slot.type,
          label: p.label,
          props: slot.props(),
        });
      }
      for (const childId of slot.childIds()) {
        walk(childId);
      }
    };
    const root = rootIdSig();
    if (root) walk(root);
    return out;
  };

  const findSubmitButton = (): SubmitButtonInfo | null => {
    const root = rootIdSig();
    if (!root) return null;
    const panelSlot = slots.get(root);
    if (!panelSlot || panelSlot.type !== "Panel") return null;
    const children = panelSlot.childIds();
    if (children.length === 0) return null;
    const lastId = children[children.length - 1]!;
    const lastSlot = slots.get(lastId);
    if (!lastSlot || lastSlot.type !== "Button") return null;
    const p = lastSlot.props() as { disabled?: boolean; actionKind?: string };
    if (p.actionKind !== "submit") return null;
    const binding = lastSlot.events().press ?? "";
    if (!binding) return null;
    return {
      id: lastSlot.id,
      key: lastSlot.key,
      disabled: Boolean(p.disabled),
      binding,
    };
  };

  const containsNode = (ancestorId: string, targetId: string): boolean => {
    if (ancestorId === targetId) return true;
    const slot = slots.get(ancestorId);
    if (!slot) return false;
    for (const childId of slot.childIds()) {
      if (containsNode(childId, targetId)) return true;
    }
    return false;
  };

  return {
    rootId: () => rootIdSig(),
    rev: () => revSig(),
    getSlot: (id) => slots.get(id),
    applyFrame,
    getSnapshotTree: () => (committedTree ? cloneNode(committedTree) : null),
    getVisibleInputs,
    findSubmitButton,
    getNodeEventBinding: (id, name) => slots.get(id)?.events()[name] ?? null,
    getNodeProps: (id) => slots.get(id)?.props() ?? null,
    getNodeType: (id) => slots.get(id)?.type ?? null,
    containsNode,
    reset() {
      slots.clear();
      committedTree = null;
      committedRev = 0;
      rootIdSig.set(null);
      revSig.set(0);
    },
  };
}

export function makeNativeRenderFailure(error: unknown): UiFailure {
  return {
    stage: "ui.native.render",
    code: "E_NATIVE_RENDER",
    reason: error instanceof Error ? error.message : String(error),
  };
}
