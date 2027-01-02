import { signal, type Accessor, type Signal } from "nsh";
import {
  applyAndValidateFrame,
  validateFrame,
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

export interface ProjectionStateSnapshot {
  readonly tree: UiNode | null;
  readonly rev: number;
  readonly deferredVisual: boolean;
}

export interface TreeProjection {
  readonly rootId: Accessor<string | null>;
  readonly rev: Accessor<number>;
  getSlot(id: string): NodeSlot | undefined;
  getCommittedNode(id: string): UiNode | null;
  applyFrame(frame: Frame, frozenNodeId?: string | null): ValidationResult<{ deferred: boolean }>;
  flushDeferred(): void;
  hasDeferredVisual(): boolean;
  captureState(): ProjectionStateSnapshot;
  restoreState(state: ProjectionStateSnapshot): void;
  replaceFromSnapshot(frame: Frame): ValidationResult<void>;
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

function parentIdOf(node: UiNode, targetId: string, parentId: string | null = null): string | null | undefined {
  if (node.id === targetId) return parentId;
  for (const child of node.children) {
    const found = parentIdOf(child, targetId, node.id);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * Per-node reactive signal projection for Intelligent UI trees.
 * Nodes are keyed strictly by immutable host-assigned `id`. Protocol state
 * (`committedTree` / `committedRev`) always advances atomically on every valid
 * accepted frame, while visual structural swaps covering an actively dragged
 * node can be deferred safely until gesture end via `flushDeferred()`.
 */
export function createTreeProjection(): TreeProjection {
  const rootIdSig = signal<string | null>(null);
  const revSig = signal(0);
  const slots = new Map<string, NodeSlot>();
  let committedTree: UiNode | null = null;
  let committedNodes = new Map<string, UiNode>();
  let committedRev = 0;
  let deferredVisual = false;

  const setCommitted = (tree: UiNode | null, rev: number): void => {
    committedTree = tree ? cloneNode(tree) : null;
    committedNodes = new Map<string, UiNode>();
    if (committedTree) {
      collectNodes(committedTree, committedNodes);
    }
    committedRev = rev;
    revSig.set(rev);
  };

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
    for (const id of Array.from(slots.keys())) {
      if (!liveIds.has(id)) {
        slots.delete(id);
      }
    }
  };

  const syncVisualFromCommitted = (): void => {
    if (!committedTree) {
      slots.clear();
      if (rootIdSig() !== null) rootIdSig.set(null);
      deferredVisual = false;
      return;
    }
    upsertSubtree(committedTree);
    pruneRemoved(new Set(committedNodes.keys()));
    if (rootIdSig() !== committedTree.id) {
      rootIdSig.set(committedTree.id);
    }
    deferredVisual = false;
  };

  const visualSubtreeContains = (ancestorId: string, targetId: string): boolean => {
    if (ancestorId === targetId) return true;
    const slot = slots.get(ancestorId);
    if (!slot) return false;
    for (const childId of slot.childIds()) {
      if (visualSubtreeContains(childId, targetId)) return true;
    }
    return false;
  };

  const applyFrame = (
    frame: Frame,
    frozenNodeId?: string | null,
  ): ValidationResult<{ deferred: boolean }> => {
    // Validate atomically via shared M1 protocol validator before mutating any state.
    const validated = applyAndValidateFrame(committedTree, committedRev, frame);
    if (!validated.ok) {
      return validated as ValidationResult<{ deferred: boolean }>;
    }
    const nextTree = validated.value;
    let deferred = false;

    const liveNodes = new Map<string, UiNode>();
    collectNodes(nextTree, liveNodes);

    if (frame.kind === "tree") {
      if (frozenNodeId) {
        const nextNode = liveNodes.get(frozenNodeId);
        const existingSlot = slots.get(frozenNodeId);
        const prevParent = committedTree ? parentIdOf(committedTree, frozenNodeId) : undefined;
        const nextParent = parentIdOf(nextTree, frozenNodeId);
        if (
          !nextNode ||
          !existingSlot ||
          existingSlot.type !== nextNode.type ||
          existingSlot.key !== nextNode.key ||
          prevParent !== nextParent
        ) {
          // Keep active drag node mounted while still advancing protocol tree & rev.
          deferred = true;
        }
      }
      if (!deferred) {
        upsertSubtree(nextTree);
        pruneRemoved(new Set(liveNodes.keys()));
        if (rootIdSig() !== nextTree.id) {
          rootIdSig.set(nextTree.id);
        }
        deferredVisual = false;
      }
    } else {
      for (const op of frame.ops) {
        if (op.op === "props") {
          const slot = slots.get(op.id);
          const nextNode = liveNodes.get(op.id);
          if (!slot || !nextNode) continue;
          if (slot.type !== nextNode.type || slot.key !== nextNode.key) continue;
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
          if (frozenNodeId) {
            const existingPrev = committedNodes.get(op.id);
            const existingNext = liveNodes.get(op.id);
            const coversFrozen =
              visualSubtreeContains(op.id, frozenNodeId) ||
              Boolean(existingPrev && subtreeHasId(existingPrev, frozenNodeId)) ||
              Boolean(existingNext && subtreeHasId(existingNext, frozenNodeId));
            if (coversFrozen) {
              deferred = true;
              continue;
            }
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
      if (!deferred && !deferredVisual) {
        pruneRemoved(new Set(liveNodes.keys()));
      }
    }

    // ALWAYS advance committed protocol state & rev to match the accepted host frame.
    setCommitted(nextTree, frame.rev);
    if (deferred) {
      deferredVisual = true;
    }
    return { ok: true, value: { deferred } };
  };

  const getVisibleInputs = (): VisibleInputEntry[] => {
    const out: VisibleInputEntry[] = [];
    const walk = (node: UiNode) => {
      if (node.type === "Slider" || node.type === "Switch" || node.type === "Segments") {
        const p = node.props as { label: string };
        out.push({
          id: node.id,
          key: node.key,
          type: node.type,
          label: p.label,
          props: node.props,
        });
      }
      for (const child of node.children) {
        walk(child);
      }
    };
    if (committedTree) walk(committedTree);
    return out;
  };

  const findSubmitButton = (): SubmitButtonInfo | null => {
    if (!committedTree || committedTree.type !== "Panel") return null;
    const children = committedTree.children;
    if (children.length === 0) return null;
    const last = children[children.length - 1]!;
    if (last.type !== "Button") return null;
    const p = last.props as { disabled?: boolean; actionKind?: string };
    if (p.actionKind !== "submit") return null;
    const binding = last.events.press ?? "";
    if (!binding) return null;
    return {
      id: last.id,
      key: last.key,
      disabled: Boolean(p.disabled),
      binding,
    };
  };

  const containsNode = (ancestorId: string, targetId: string): boolean => {
    const node = committedNodes.get(ancestorId);
    if (!node) return false;
    return subtreeHasId(node, targetId);
  };

  return {
    rootId: () => rootIdSig(),
    rev: () => revSig(),
    getSlot: (id) => slots.get(id),
    getCommittedNode: (id) => committedNodes.get(id) ?? null,
    applyFrame,
    flushDeferred() {
      if (!deferredVisual) return;
      syncVisualFromCommitted();
    },
    hasDeferredVisual: () => deferredVisual,
    captureState: () => ({
      tree: committedTree ? cloneNode(committedTree) : null,
      rev: committedRev,
      deferredVisual,
    }),
    restoreState(state) {
      setCommitted(state.tree, state.rev);
      syncVisualFromCommitted();
      deferredVisual = state.deferredVisual;
    },
    replaceFromSnapshot(frame): ValidationResult<void> {
      const checked = validateFrame(frame);
      if (!checked.ok) {
        return checked as ValidationResult<void>;
      }
      if (checked.value.kind !== "tree") {
        return {
          ok: false,
          error: {
            stage: "protocol.frame",
            code: "E_INVALID_SNAPSHOT",
            reason: "snapshot frame must be kind=tree",
          },
        };
      }
      setCommitted(checked.value.root, checked.value.rev);
      syncVisualFromCommitted();
      return { ok: true, value: undefined };
    },
    getSnapshotTree: () => (committedTree ? cloneNode(committedTree) : null),
    getVisibleInputs,
    findSubmitButton,
    getNodeEventBinding: (id, name) =>
      (committedNodes.get(id)?.events as Partial<Record<EventName, string>> | undefined)?.[name] ??
      null,
    getNodeProps: (id) => committedNodes.get(id)?.props ?? null,
    getNodeType: (id) => committedNodes.get(id)?.type ?? null,
    containsNode,
    reset() {
      slots.clear();
      deferredVisual = false;
      setCommitted(null, 0);
      if (rootIdSig() !== null) rootIdSig.set(null);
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
