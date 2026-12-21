import { effect } from "nsh";
import { expect, open, test } from "nsh/test";
import { computeStageLayout } from "./ui/stage/posture-geometry";
import {
  createIntelligentUiController,
  type IntelligentUiHostLike,
} from "./ui/stage/intelligent-ui/controller";
import type { Frame } from "./runtime/intelligent-ui/protocol";

function makeBaseTreeFrame(rev = 1, baseRev = 0, throughEvent = 0): Frame {
  return {
    v: 1,
    sid: "s1",
    epoch: "e1",
    rev,
    baseRev,
    throughEvent,
    attempt: 0,
    final: true,
    kind: "tree",
    root: {
      id: "n1",
      type: "Panel",
      key: "root",
      props: { title: "Trip Split" },
      events: {},
      children: [
        {
          id: "n2",
          type: "Slider",
          key: "people",
          props: { label: "People", min: 2, max: 10, step: 1, value: 4, unit: "ppl" },
          events: { change: "tok_n2_change", end: "tok_n2_end" },
          children: [],
        },
        {
          id: "n4",
          type: "Button",
          key: "help",
          props: { label: "Help", variant: "quiet" },
          events: { press: "tok_n4_help" },
          children: [],
        },
        {
          id: "n3",
          type: "Button",
          key: "send",
          props: { label: "Submit", actionKind: "submit", variant: "primary" },
          events: { press: "tok_n3_press" },
          children: [],
        },
      ],
    },
  };
}

test("Intelligent UI layout honors 844x390 cutouts and degrades to frameless floating_top on narrow landscape", () => {
  const std = computeStageLayout({
    viewport: { width: 844, height: 390 },
    insets: { top: 0, right: 44, bottom: 21, left: 44 },
    posture: { kind: "split_left", widthRatio: 0.32 },
    drawerDetent: "closed",
    hasDrawer: false,
    hasCapsule: false,
    hasCompanion: true,
  });
  expect(std.isSplitLeft).toBe(true);
  const stdRightW = 844 - std.canvas.left - std.canvas.right;
  const stdRightH = 390 - std.canvas.top - std.canvas.bottom;
  expect(stdRightW >= 360).toBe(true);
  expect(stdRightH >= 280).toBe(true);
  expect(Boolean(std.leftCompanion)).toBe(true);

  const asym = computeStageLayout({
    viewport: { width: 844, height: 390 },
    insets: { top: 0, right: 0, bottom: 21, left: 48 },
    posture: { kind: "split_left", widthRatio: 0.32 },
    drawerDetent: "closed",
    hasDrawer: false,
    hasCapsule: false,
    hasCompanion: true,
  });
  expect(asym.isSplitLeft).toBe(true);
  expect(asym.canvas.left > 48 + 200).toBe(true);

  const narrowVp = { width: 520, height: 320 };
  const narrowIns = { top: 0, right: 0, bottom: 0, left: 0 };
  const narrowSafeW = narrowVp.width - narrowIns.left - narrowIns.right;
  const narrowBoundary = narrowIns.left + Math.round(narrowSafeW * 0.32);
  const narrowRightW = narrowVp.width - (narrowBoundary + 8) - (narrowIns.right + 12);
  expect(narrowRightW < 360).toBe(true);

  const fallback = computeStageLayout({
    viewport: narrowVp,
    insets: narrowIns,
    posture: { kind: "floating_top", chrome: "frameless", scale: 0.18 },
    drawerDetent: "closed",
    hasDrawer: false,
    hasCapsule: false,
    hasCompanion: true,
  });
  expect(fallback.isSplitLeft).toBe(false);
  expect(fallback.face.scale).toBe(0.18);
  expect(fallback.face.pillOpacity).toBe(0);
});

test("P0-1 + P1-2: concurrent children patch during drag keeps rev synced, flushes visual on end, double-submit sends 1 actionId", async () => {
  const sentBodies: Array<Record<string, unknown>> = [];
  const actionIds: string[] = [];
  let hostRev = 1;
  let sliderValue = 4;

  const mockHost: IntelligentUiHostLike = {
    open: () => JSON.stringify({ v: 1, sid: "s1", epoch: "e1" }),
    step: async (raw) => {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      sentBodies.push(msg);
      if (msg.kind === "source") {
        if (msg.offset === 0) {
          return JSON.stringify({
            ok: true,
            result: { consumedTo: 5, frame: makeBaseTreeFrame(1, 0, 0) },
          });
        }
        // Structural children patch covering the actively dragged slider n2!
        hostRev = 2;
        return JSON.stringify({
          ok: true,
          result: {
            consumedTo: 10,
            frame: {
              v: 1,
              sid: "s1",
              epoch: "e1",
              rev: 2,
              baseRev: 1,
              throughEvent: 0,
              attempt: 0,
              final: true,
              kind: "patch",
              ops: [
                {
                  op: "children",
                  id: "n1",
                  children: [
                    {
                      id: "n2",
                      type: "Slider",
                      key: "people",
                      props: { label: "People", min: 2, max: 10, step: 1, value: 4, unit: "ppl" },
                      events: { change: "tok_n2_change", end: "tok_n2_end" },
                      children: [],
                    },
                    {
                      id: "n5",
                      type: "Text",
                      key: "note",
                      props: { text: "Updated note", tone: "muted", lines: 1 },
                      events: {},
                      children: [],
                    },
                    {
                      id: "n3",
                      type: "Button",
                      key: "send",
                      props: { label: "Submit", actionKind: "submit", variant: "primary" },
                      events: { press: "tok_n3_press" },
                      children: [],
                    },
                  ],
                },
              ],
            },
          },
        });
      }
      if (msg.kind === "event") {
        expect(msg.rev).toBe(hostRev); // Strictly no rev drift!
        hostRev += 1;
        if (msg.name === "end" && typeof msg.value === "number") {
          sliderValue = msg.value;
        }
        return JSON.stringify({
          ok: true,
          result: {
            frame: {
              v: 1,
              sid: "s1",
              epoch: "e1",
              rev: hostRev,
              baseRev: hostRev - 1,
              throughEvent: msg.eventSeq,
              attempt: 0,
              final: true,
              kind: "patch",
              ops:
                msg.name === "end"
                  ? [
                      {
                        op: "props",
                        id: "n2",
                        props: {
                          label: "People",
                          min: 2,
                          max: 10,
                          step: 1,
                          value: sliderValue,
                          unit: "ppl",
                        },
                        events: { change: "tok_n2_change", end: "tok_n2_end" },
                      },
                    ]
                  : [],
            },
          },
        });
      }
      if (msg.kind === "accept") {
        const lastEv = [...sentBodies].reverse().find((b) => b.kind === "event");
        const actions =
          lastEv && lastEv.name === "press"
            ? [{ kind: "submit", values: { people: sliderValue } }]
            : [];
        return JSON.stringify({ ok: true, result: { actions } });
      }
      return JSON.stringify({ ok: true, result: {} });
    },
    close: () => {},
  };

  let submitted: unknown = null;
  const ctrl = createIntelligentUiController({
    host: mockHost,
    sliderCoalesceMs: 30,
    ports: {
      action: async (req) => {
        actionIds.push(req.actionId);
        submitted = req.action;
        return { status: "completed" };
      },
    },
  });

  ctrl.openSession({ sid: "s1" });
  await ctrl.pushSource(0, 0, "head", false);
  expect(ctrl.projection.rev()).toBe(1);

  // Drag 4 -> 5 -> 6 while children patch arrives covering n2.
  ctrl.onSliderChange("n2", 5);
  ctrl.onSliderChange("n2", 6);
  await ctrl.pushSource(0, 5, "tail", true);

  // Protocol rev advanced to 2 (zero drift!), visual children stayed frozen during drag.
  expect(ctrl.projection.rev()).toBe(2);
  expect(ctrl.projection.hasDeferredVisual()).toBe(true);
  expect(ctrl.projection.getSlot("n1")?.childIds().includes("n5")).toBe(false);
  expect(ctrl.getSliderValue("n2", 4)).toBe(6);

  // Release at 6 and double-click submit synchronously -> only 1 actionId, end before press, value=6!
  ctrl.onSliderEnd("n2", 6);
  ctrl.onButtonPress("n3");
  expect(ctrl.submitting()).toBe(true);
  ctrl.onButtonPress("n3");
  await new Promise((r) => setTimeout(r, 90));

  expect(ctrl.projection.hasDeferredVisual()).toBe(false);
  expect(actionIds.length).toBe(1);
  expect(JSON.stringify(submitted)).toBe(JSON.stringify({ kind: "submit", values: { people: 6 } }));
  const evNames = sentBodies.filter((b) => b.kind === "event").map((b) => b.name);
  expect(evNames[evNames.length - 2]).toBe("end");
  expect(evNames[evNames.length - 1]).toBe("press");
  ctrl.dispose();
});

test("P0-1 failure guard: rejected slider end blocks submitting stale value 4", async () => {
  const sentEvents: Array<Record<string, unknown>> = [];
  const mockHost: IntelligentUiHostLike = {
    open: () => JSON.stringify({ v: 1, sid: "s1", epoch: "e1" }),
    step: async (raw) => {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      if (msg.kind === "source") {
        return JSON.stringify({
          ok: true,
          result: { consumedTo: 4, frame: makeBaseTreeFrame(1, 0, 0) },
        });
      }
      if (msg.kind === "event") {
        sentEvents.push(msg);
        if (msg.name === "end") {
          return JSON.stringify({
            ok: false,
            error: { stage: "ui.runtime", code: "E_END_REJECTED", reason: "rejected end value" },
          });
        }
      }
      return JSON.stringify({ ok: true, result: { actions: [{ kind: "submit", values: { people: 4 } }] } });
    },
    close: () => {},
  };

  let submitted = false;
  const ctrl = createIntelligentUiController({
    host: mockHost,
    ports: {
      action: async () => {
        submitted = true;
        return { status: "completed" };
      },
    },
  });

  ctrl.openSession({ sid: "s1" });
  await ctrl.pushSource(0, 0, "src", true);
  ctrl.onSliderChange("n2", 6);
  ctrl.onSliderEnd("n2", 6);
  ctrl.onButtonPress("n3");
  await new Promise((r) => setTimeout(r, 80));

  expect(submitted).toBe(false);
  expect(ctrl.submitting()).toBe(false);
  expect(sentEvents.some((e) => e.name === "press")).toBe(false);
  expect(ctrl.getSliderValue("n2", 4)).toBe(4);
  expect(ctrl.error()?.code).toBe("E_END_REJECTED");
  ctrl.dispose();
});

test("P0-2: queued normal button click is dropped if button mutates into submit, and slider domain change drops end", async () => {
  const sentEvents: Array<Record<string, unknown>> = [];
  let resolveSourceGate: (() => void) | null = null;
  let sourceCount = 0;

  const mockHost: IntelligentUiHostLike = {
    open: () => JSON.stringify({ v: 1, sid: "s1", epoch: "e1" }),
    step: async (raw) => {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      if (msg.kind === "source") {
        sourceCount += 1;
        if (sourceCount === 1) {
          return JSON.stringify({
            ok: true,
            result: { consumedTo: 4, frame: makeBaseTreeFrame(1, 0, 0) },
          });
        }
        await new Promise<void>((resolve) => {
          resolveSourceGate = resolve;
        });
        // Same id "n4" mutates from Help (normal) -> Submit (submit), and n2 max mutates 10 -> 8!
        return JSON.stringify({
          ok: true,
          result: {
            consumedTo: 8,
            frame: {
              v: 1,
              sid: "s1",
              epoch: "e1",
              rev: 2,
              baseRev: 1,
              throughEvent: 0,
              attempt: 0,
              final: true,
              kind: "patch",
              ops: [
                {
                  op: "children",
                  id: "n1",
                  children: [
                    {
                      id: "n2",
                      type: "Slider",
                      key: "people",
                      props: { label: "People", min: 2, max: 8, step: 1, value: 4, unit: "ppl" },
                      events: { change: "tok_n2_change_new", end: "tok_n2_end_new" },
                      children: [],
                    },
                    {
                      id: "n4",
                      type: "Button",
                      key: "help",
                      props: { label: "Submit", actionKind: "submit", variant: "primary" },
                      events: { press: "tok_n4_now_submit" },
                      children: [],
                    },
                  ],
                },
              ],
            },
          },
        });
      }
      if (msg.kind === "event") {
        sentEvents.push(msg);
      }
      return JSON.stringify({ ok: true, result: {} });
    },
    close: () => {},
  };

  const ctrl = createIntelligentUiController({ host: mockHost });
  ctrl.openSession({ sid: "s1" });
  await ctrl.pushSource(0, 0, "head", false);

  const pendingPatch = ctrl.pushSource(0, 4, "tail", true);
  // Click Help (n4) and release Slider (n2) while patch rev=2 is in-flight.
  ctrl.onButtonPress("n4");
  ctrl.onSliderChange("n2", 7);
  ctrl.onSliderEnd("n2", 7);
  await Promise.resolve();
  resolveSourceGate?.();
  await pendingPatch;
  await new Promise((r) => setTimeout(r, 60));

  expect(sentEvents.length).toBe(0);
  expect(ctrl.error()?.code).toBe("E_DOMAIN_CHANGED");
  ctrl.dispose();
});

test("P1-1: projection failure and accept failure send reject + snapshot and restore LKG; unmountable snapshot closes session", async () => {
  const seenKinds: string[] = [];
  let badSnapshot = false;
  let failAccept = false;
  let sourceIdx = 0;

  const mockHost: IntelligentUiHostLike = {
    open: () => JSON.stringify({ v: 1, sid: "s1", epoch: "e1" }),
    step: async (raw) => {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      seenKinds.push(String(msg.kind));
      if (msg.kind === "source") {
        sourceIdx += 1;
        if (sourceIdx === 1) {
          return JSON.stringify({
            ok: true,
            result: { consumedTo: 4, frame: makeBaseTreeFrame(1, 0, 0) },
          });
        }
        if (sourceIdx === 2) {
          // Invalid patch baseRev=99 fails projection validation atomically.
          return JSON.stringify({
            ok: true,
            result: {
              consumedTo: 8,
              frame: {
                v: 1,
                sid: "s1",
                epoch: "e1",
                rev: 100,
                baseRev: 99,
                throughEvent: 0,
                attempt: 0,
                final: true,
                kind: "patch",
                ops: [],
              },
            },
          });
        }
        if (sourceIdx === 3) {
          // Valid rev=2 patch whose accept fails -> must reject + snapshot rollback to rev=1.
          return JSON.stringify({
            ok: true,
            result: {
              consumedTo: 12,
              frame: {
                v: 1,
                sid: "s1",
                epoch: "e1",
                rev: 2,
                baseRev: 1,
                throughEvent: 0,
                attempt: 0,
                final: true,
                kind: "patch",
                ops: [
                  {
                    op: "props",
                    id: "n1",
                    props: { title: "Unaccepted Title" },
                    events: {},
                  },
                ],
              },
            },
          });
        }
        return JSON.stringify({
          ok: true,
          result: {
            consumedTo: 16,
            frame: {
              v: 1,
              sid: "s1",
              epoch: "e1",
              rev: 101,
              baseRev: 99,
              throughEvent: 0,
              attempt: 0,
              final: true,
              kind: "patch",
              ops: [],
            },
          },
        });
      }
      if (msg.kind === "accept" && failAccept) {
        return JSON.stringify({
          ok: false,
          error: { stage: "ui.runtime", code: "E_ACCEPT_REJECTED", reason: "host refused accept" },
        });
      }
      if (msg.kind === "reject") {
        return JSON.stringify({ ok: true, result: {} });
      }
      if (msg.kind === "snapshot") {
        if (badSnapshot) {
          return JSON.stringify({
            ok: true,
            result: {
              frame: { v: 1, sid: "s1", epoch: "e1", rev: 1, baseRev: 0, throughEvent: 0, attempt: 0, final: true, kind: "tree", root: { bad: true } },
            },
          });
        }
        return JSON.stringify({
          ok: true,
          result: { frame: makeBaseTreeFrame(1, 0, 0) },
        });
      }
      return JSON.stringify({ ok: true, result: {} });
    },
    close: () => {},
  };

  const ctrl = createIntelligentUiController({ host: mockHost });
  ctrl.openSession({ sid: "s1" });
  await ctrl.pushSource(0, 0, "head", false);
  expect(ctrl.projection.rev()).toBe(1);

  await ctrl.pushSource(0, 4, "bad1", true);
  expect(seenKinds.includes("reject")).toBe(true);
  expect(seenKinds.includes("snapshot")).toBe(true);
  expect(ctrl.hasActiveSession()).toBe(true);
  expect(ctrl.projection.rev()).toBe(1);
  expect(ctrl.title()).toBe("Trip Split");

  // Accept failure must reject + snapshot and roll back "Unaccepted Title" to "Trip Split".
  seenKinds.length = 0;
  failAccept = true;
  await ctrl.pushSource(0, 8, "badAccept", true);
  expect(seenKinds.includes("reject")).toBe(true);
  expect(seenKinds.includes("snapshot")).toBe(true);
  expect(ctrl.projection.rev()).toBe(1);
  expect(ctrl.title()).toBe("Trip Split");

  // Unmountable snapshot must close session immediately and return to face screen.
  failAccept = false;
  badSnapshot = true;
  await ctrl.pushSource(0, 12, "bad2", true);
  expect(ctrl.hasActiveSession()).toBe(false);
  expect(ctrl.visible()).toBe(false);
  ctrl.dispose();
});

test("P1-3 + P1-4: invokeTool exception settles result frame without E_TX_PENDING, and pre-first-frame close drops late frame", async () => {
  const seenKinds: string[] = [];
  let rev = 1;
  let resolveLateFrame: (() => void) | null = null;

  const mockHost: IntelligentUiHostLike = {
    open: () => JSON.stringify({ v: 1, sid: "s1", epoch: "e1" }),
    step: async (raw) => {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      seenKinds.push(String(msg.kind));
      if (msg.kind === "source") {
        if (msg.chunk === "slow") {
          await new Promise<void>((r) => {
            resolveLateFrame = r;
          });
        }
        return JSON.stringify({
          ok: true,
          result: { consumedTo: 4, frame: makeBaseTreeFrame(1, 0, 0) },
        });
      }
      if (msg.kind === "event") {
        rev += 1;
        return JSON.stringify({
          ok: true,
          result: { frame: makeBaseTreeFrame(rev, rev - 1, Number(msg.eventSeq)) },
        });
      }
      if (msg.kind === "accept") {
        const lastEv = seenKinds.filter((k) => k === "event").length;
        const alreadyReturnedResult = seenKinds.includes("result");
        const actions =
          lastEv === 1 && !alreadyReturnedResult
            ? [{ kind: "invokeTool", requestId: "req_1", name: "cart.add", args: { id: "a" } }]
            : [];
        return JSON.stringify({ ok: true, result: { actions } });
      }
      if (msg.kind === "result") {
        rev += 1;
        expect(Boolean((msg.error as { code?: unknown } | undefined)?.code)).toBe(true);
        return JSON.stringify({
          ok: true,
          result: { frame: makeBaseTreeFrame(rev, rev - 1, 1) },
        });
      }
      return JSON.stringify({ ok: true, result: {} });
    },
    close: () => {},
  };

  // P1-4: Close while first-frame request is genuinely in-flight drops late frame cleanly.
  let slowStarted = false;
  let slowResolved = false;
  const origStep = mockHost.step;
  mockHost.step = async (raw) => {
    const msg = JSON.parse(raw) as Record<string, unknown>;
    if (msg.kind === "source" && msg.chunk === "slow") {
      slowStarted = true;
      const out = await origStep(raw);
      slowResolved = true;
      return out;
    }
    return origStep(raw);
  };
  const preCtrl = createIntelligentUiController({ host: mockHost });
  preCtrl.openSession({ sid: "s1" });
  expect(preCtrl.hasActiveSession()).toBe(true);
  expect(preCtrl.visible()).toBe(false);
  const late = preCtrl.pushSource(0, 0, "slow", true);
  await new Promise((r) => setTimeout(r, 10));
  expect(slowStarted).toBe(true);
  expect(slowResolved).toBe(false);
  preCtrl.close("plugin_preempt");
  expect(preCtrl.hasActiveSession()).toBe(false);
  resolveLateFrame?.();
  await late;
  expect(slowResolved).toBe(true);
  expect(preCtrl.visible()).toBe(false);
  preCtrl.dispose();
  mockHost.step = origStep;

  // P1-3: invokeTool exception still sends result + accepts next frame + allows subsequent event.
  seenKinds.length = 0;
  rev = 1;
  const ctrl = createIntelligentUiController({
    host: mockHost,
    ports: {
      action: async () => {
        throw new Error("tool boom");
      },
    },
  });
  ctrl.openSession({ sid: "s1" });
  await ctrl.pushSource(0, 0, "fast", true);
  ctrl.onButtonPress("n4");
  await new Promise((r) => setTimeout(r, 80));
  expect(seenKinds.includes("result")).toBe(true);
  expect(ctrl.error()?.code).toBe("E_TOOL_FAILED");

  // Follow-up interaction succeeds (proves transaction is NOT stuck in E_TX_PENDING).
  const beforeEvents = seenKinds.filter((k) => k === "event").length;
  ctrl.onButtonPress("n4");
  await new Promise((r) => setTimeout(r, 60));
  expect(seenKinds.filter((k) => k === "event").length).toBe(beforeEvents + 1);
  ctrl.dispose();
});

test("IntelligentUiProbe runs real Rust IntelligentUiHost end-to-end streaming, interaction, repair, preemption, and exit", async () => {
  const app = await open("./IntelligentUiProbe.tsx", { width: 844, height: 390 });
  expect(app.count("id:looi-face")).toBe(1);
  expect(app.shows("id:exit-intelligent-ui")).toBe(false);

  // 1. Stream head chunk (provisional, EOF=false)
  await app.press("id:probe-iui-stream-first");
  await app.waitFor("id:iui-panel");
  expect(app.count("id:looi-face")).toBe(1);
  expect(app.shows("id:exit-intelligent-ui")).toBe(true);
  expect(app.shows("id:subtitle-capsule")).toBe(false);
  expect(app.shows("id:wake-guide")).toBe(false);
  expect(app.shows("id:stage-iui-companion")).toBe(true);

  const exitBox = app.layout("id:exit-intelligent-ui")!;
  expect(exitBox.width >= 48).toBe(true);
  expect(exitBox.height >= 48).toBe(true);

  // 2. Push tail EOF -> Bars appear & panel becomes ready (final)
  await app.press("id:probe-iui-stream-tail");
  await app.wait(120);
  expect(app.shows("id:iui-submit-btn")).toBe(true);
  expect(app.texts().some((t) => t.includes("已生成"))).toBe(true);

  // 3. Toggle service fee switch (1800 -> 1980, per person 450 -> 495)
  await app.press("id:iui-switch-tax");
  await app.wait(120);
  expect(app.texts().some((t) => t.includes("1980"))).toBe(true);
  expect(app.texts().some((t) => t.includes("495"))).toBe(true);

  // 4. Push attempt=1 repair frame -> must preserve switched tax state & single RobotFace
  await app.press("id:probe-iui-repair");
  await app.wait(150);
  expect(app.texts().some((t) => t.includes("1980"))).toBe(true);
  expect(app.count("id:looi-face")).toBe(1);

  // 5. Submit -> closes panel and shows host-extracted scalar JSON
  await app.press("id:iui-submit-btn");
  await app.wait(150);
  expect(app.shows("id:iui-panel")).toBe(false);
  expect(app.shows("id:probe-iui-last-action")).toBe(true);
  expect(app.texts().some((t) => t.includes('"tax":true'))).toBe(true);
  expect(app.count("id:looi-face")).toBe(1);

  // 6. All 13 primitives render + asymmetric safe area + light/dark OLED dark panel + P2-2 Tab >= 48pt
  await app.press("id:probe-iui-cutout-asym");
  await app.press("id:probe-iui-theme-toggle");
  await app.press("id:probe-iui-all-prims");
  await app.waitFor("id:iui-panel");
  expect(app.texts().some((t) => t.includes("全原语预览"))).toBe(true);
  expect(app.count("id:looi-face")).toBe(1);
  const segBox = app.layout("id:iui-seg-mode-carpool");
  expect(Boolean(segBox)).toBe(true);
  expect(segBox!.height >= 48).toBe(true);

  // 7. System back press dismisses host panel cleanly
  await app.press("id:probe-iui-back");
  await app.wait(120);
  expect(app.shows("id:iui-panel")).toBe(false);
  expect(app.shows("id:exit-intelligent-ui")).toBe(false);

  // 8. Plugin preemption dismisses host panel and mounts plugin canvas exclusively
  await app.press("id:probe-iui-stream-first");
  await app.waitFor("id:iui-panel");
  await app.press("id:probe-iui-plugin-preempt");
  await app.wait(120);
  expect(app.shows("id:iui-panel")).toBe(false);
  expect(app.shows("id:probe-plugin-canvas")).toBe(true);
  expect(app.count("id:looi-face")).toBe(1);

  app.dispose();
});

test("P2-1: narrow landscape floating_top preserves inline companion summary and stacks Row with largeText", async () => {
  const app = await open("./IntelligentUiProbe.tsx", { width: 520, height: 320, fontScale: 1.4 });
  await app.press("id:probe-iui-stream-first");
  await app.waitFor("id:iui-panel");
  expect(app.shows("id:stage-iui-companion")).toBe(false);
  expect(app.shows("id:iui-panel-inline-summary")).toBe(true);
  expect(app.texts().some((t) => t.includes("我把人数和费用放到屏幕上"))).toBe(true);
  // Confirm the Row actually stacked vertically (second metric card sits below first).
  const totalBox = app.layout("text:总额");
  const perBox = app.layout("text:每人");
  expect(Boolean(totalBox) && Boolean(perBox)).toBe(true);
  expect(perBox!.y > totalBox!.y + 10).toBe(true);
  expect(app.count("id:looi-face")).toBe(1);
  app.dispose();
});

test("Round 2 P0-1: stale change(5) receipt does not clear end(6) draft, and rejected end(6) cancels submit", async () => {
  let rev = 1;
  let sliderVal = 4;
  let submitted = false;
  let releaseSource: (() => void) | null = null;
  let valueWhenEndSent: number | null = null;
  const sentEvents: Array<Record<string, unknown>> = [];
  let ctrlRef: ReturnType<typeof createIntelligentUiController> | null = null;

  const mockHost: IntelligentUiHostLike = {
    open: () => JSON.stringify({ v: 1, sid: "s1", epoch: "e1" }),
    step: async (raw) => {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      if (msg.kind === "source") {
        if (msg.chunk === "gate") {
          await new Promise<void>((r) => {
            releaseSource = r;
          });
          return JSON.stringify({
            ok: true,
            result: { consumedTo: 8, frame: makeBaseTreeFrame(1, 0, 0) },
          });
        }
        return JSON.stringify({
          ok: true,
          result: { consumedTo: 4, frame: makeBaseTreeFrame(1, 0, 0) },
        });
      }
      if (msg.kind === "event") {
        sentEvents.push(msg);
        if (msg.name === "change") {
          rev += 1;
          sliderVal = Number(msg.value);
          return JSON.stringify({
            ok: true,
            result: {
              frame: {
                v: 1,
                sid: "s1",
                epoch: "e1",
                rev,
                baseRev: rev - 1,
                throughEvent: msg.eventSeq,
                attempt: 0,
                final: true,
                kind: "patch",
                ops: [
                  {
                    op: "props",
                    id: "n2",
                    props: { label: "People", min: 2, max: 10, step: 1, value: sliderVal, unit: "ppl" },
                    events: { change: "tok_n2_change", end: "tok_n2_end" },
                  },
                ],
              },
            },
          });
        }
        if (msg.name === "end") {
          valueWhenEndSent = ctrlRef ? ctrlRef.getSliderValue("n2", sliderVal) : null;
          return JSON.stringify({
            ok: false,
            error: { stage: "ui.runtime", code: "E_END_REJECTED", reason: "rejected end(6)" },
          });
        }
      }
      if (msg.kind === "accept") {
        const lastEv = [...sentEvents].reverse()[0];
        return JSON.stringify({
          ok: true,
          result: {
            actions: lastEv?.name === "press" ? [{ kind: "submit", values: { people: sliderVal } }] : [],
          },
        });
      }
      return JSON.stringify({ ok: true, result: {} });
    },
    close: () => {},
  };

  const ctrl = createIntelligentUiController({
    host: mockHost,
    sliderCoalesceMs: 10,
    ports: {
      action: async () => {
        submitted = true;
        return { status: "completed" };
      },
    },
  });

  ctrlRef = ctrl;
  ctrl.openSession({ sid: "s1" });
  await ctrl.pushSource(0, 0, "init", false);

  // Block source so change(5) fires after 10ms while end(6) + submit queue behind it.
  // Verify displayed value stays 6 continuously across stale change(5) acceptance until end(6) is sent,
  // and only rolls back to the server-confirmed 5 after end(6) is rejected.
  const observedValues: number[] = [];
  let observingChange = true;
  const gateTask = ctrl.pushSource(0, 4, "gate", true);
  ctrl.onSliderChange("n2", 5);
  await new Promise((r) => setTimeout(r, 25));
  ctrl.onSliderEnd("n2", 6);
  expect(ctrl.getSliderValue("n2", 4)).toBe(6);
  ctrl.onButtonPress("n3");
  effect(() => {
    const val = ctrl.getSliderValue("n2", sliderVal);
    if (observingChange && valueWhenEndSent === null) {
      observedValues.push(val);
    }
  });
  releaseSource?.();
  await gateTask;
  await new Promise((r) => setTimeout(r, 80));
  observingChange = false;

  expect(valueWhenEndSent).toBe(6);
  expect(observedValues.length > 0).toBe(true);
  expect(observedValues.every((v) => v === 6)).toBe(true);
  expect(ctrl.getSliderValue("n2", sliderVal)).toBe(5);
  expect(submitted).toBe(false);
  expect(ctrl.submitting()).toBe(false);
  expect(sentEvents.some((e) => e.name === "press")).toBe(false);
  expect(ctrl.error()?.code).toBe("E_END_REJECTED");
  ctrl.dispose();
});

test("Round 2 P0-2: button press captures visible slot semantics during deferred visual swap and drops mismatch", async () => {
  const sentEvents: Array<Record<string, unknown>> = [];
  let submitted = false;

  const mockHost: IntelligentUiHostLike = {
    open: () => JSON.stringify({ v: 1, sid: "s1", epoch: "e1" }),
    step: async (raw) => {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      if (msg.kind === "source") {
        if (msg.chunk === "head") {
          return JSON.stringify({
            ok: true,
            result: { consumedTo: 4, frame: makeBaseTreeFrame(1, 0, 0) },
          });
        }
        // Children patch turns n4 (Help) into the sole Submit button while n2 is dragged (visual deferred!).
        return JSON.stringify({
          ok: true,
          result: {
            consumedTo: 8,
            frame: {
              v: 1,
              sid: "s1",
              epoch: "e1",
              rev: 2,
              baseRev: 1,
              throughEvent: 0,
              attempt: 0,
              final: true,
              kind: "patch",
              ops: [
                {
                  op: "children",
                  id: "n1",
                  children: [
                    {
                      id: "n2",
                      type: "Slider",
                      key: "people",
                      props: { label: "People", min: 2, max: 10, step: 1, value: 4, unit: "ppl" },
                      events: { change: "tok_n2_change", end: "tok_n2_end" },
                      children: [],
                    },
                    {
                      id: "n4",
                      type: "Button",
                      key: "help",
                      props: { label: "Submit", actionKind: "submit", variant: "primary" },
                      events: { press: "tok_n4_now_submit" },
                      children: [],
                    },
                  ],
                },
              ],
            },
          },
        });
      }
      if (msg.kind === "event") {
        sentEvents.push(msg);
      }
      return JSON.stringify({ ok: true, result: { actions: [{ kind: "submit", values: {} }] } });
    },
    close: () => {},
  };

  const ctrl = createIntelligentUiController({
    host: mockHost,
    sliderCoalesceMs: 100,
    ports: {
      action: async () => {
        submitted = true;
        return { status: "completed" };
      },
    },
  });

  ctrl.openSession({ sid: "s1" });
  await ctrl.pushSource(0, 0, "head", false);
  ctrl.onSliderChange("n2", 5);
  await ctrl.pushSource(0, 4, "swap", true);

  // Visible slot n4 still shows "Help" while committedTree mutated n4 into "Submit".
  expect(ctrl.projection.hasDeferredVisual()).toBe(true);
  expect((ctrl.projection.getSlot("n4")?.props() as { label?: string }).label).toBe("Help");
  expect((ctrl.projection.getCommittedNode("n4")?.props as { actionKind?: string }).actionKind).toBe("submit");

  // User taps visible "Help" -> must NOT lock submit and must be dropped!
  ctrl.onButtonPress("n4");
  expect(ctrl.submitting()).toBe(false);
  await new Promise((r) => setTimeout(r, 60));
  expect(submitted).toBe(false);
  expect(sentEvents.length).toBe(0);
  ctrl.dispose();
});

test("Round 2 P0-3: dropped Segments change rolls back stale local draft and cancels queued submit", async () => {
  let submitted = false;
  let releaseRepair: (() => void) | null = null;
  const sentEvents: Array<Record<string, unknown>> = [];

  const segTree = (rev: number, baseRev: number, optBLabel: string): Frame => ({
    v: 1,
    sid: "s1",
    epoch: "e1",
    rev,
    baseRev,
    throughEvent: 0,
    attempt: 0,
    final: true,
    kind: "tree",
    root: {
      id: "n1",
      type: "Panel",
      key: "root",
      props: { title: "Seg Test" },
      events: {},
      children: [
        {
          id: "seg1",
          type: "Segments",
          key: "mode",
          props: {
            label: "Mode",
            value: "a",
            options: [
              { value: "a", label: "Opt A" },
              { value: "b", label: optBLabel },
            ],
          },
          events: { change: "tok_seg_change" },
          children: [],
        },
        {
          id: "btn_sub",
          type: "Button",
          key: "send",
          props: { label: "Submit", actionKind: "submit", variant: "primary" },
          events: { press: "tok_sub" },
          children: [],
        },
      ],
    },
  });

  const mockHost: IntelligentUiHostLike = {
    open: () => JSON.stringify({ v: 1, sid: "s1", epoch: "e1" }),
    step: async (raw) => {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      if (msg.kind === "source") {
        if (msg.chunk === "repair") {
          await new Promise<void>((r) => {
            releaseRepair = r;
          });
          return JSON.stringify({
            ok: true,
            result: { consumedTo: 8, frame: segTree(2, 1, "Opt B Renamed") },
          });
        }
        return JSON.stringify({
          ok: true,
          result: { consumedTo: 4, frame: segTree(1, 0, "Opt B") },
        });
      }
      if (msg.kind === "event") {
        sentEvents.push(msg);
      }
      return JSON.stringify({ ok: true, result: { actions: [{ kind: "submit", values: { mode: "a" } }] } });
    },
    close: () => {},
  };

  const ctrl = createIntelligentUiController({
    host: mockHost,
    ports: {
      action: async () => {
        submitted = true;
        return { status: "completed" };
      },
    },
  });

  ctrl.openSession({ sid: "s1" });
  await ctrl.pushSource(0, 0, "init", true);
  const repairTask = ctrl.pushSource(0, 4, "repair", true);
  await new Promise((r) => setTimeout(r, 10));
  ctrl.onSegmentChange("seg1", "b");
  ctrl.onButtonPress("btn_sub");
  expect(ctrl.getSegmentValue("seg1", "a")).toBe("b");
  expect(typeof releaseRepair).toBe("function");
  releaseRepair?.();
  await repairTask;
  await new Promise((r) => setTimeout(r, 60));

  expect(ctrl.getSegmentValue("seg1", "a")).toBe("a");
  expect(submitted).toBe(false);
  expect(ctrl.submitting()).toBe(false);
  expect(sentEvents.length).toBe(0);
  expect(ctrl.error()?.code).toBe("E_DOMAIN_CHANGED");
  ctrl.dispose();
});

test("Round 2 P1-1 + P1-2: removed dragging slider unfreezes on end, and button props patch refreshes selectionSummary", async () => {
  let rev = 1;
  const mockHost: IntelligentUiHostLike = {
    open: () => JSON.stringify({ v: 1, sid: "s1", epoch: "e1" }),
    step: async (raw) => {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      if (msg.kind === "source") {
        if (msg.chunk === "init") {
          return JSON.stringify({
            ok: true,
            result: { consumedTo: 4, frame: makeBaseTreeFrame(1, 0, 0) },
          });
        }
        // Remove dragged slider n2 in a full tree frame (deferred visually while dragging).
        rev = 3;
        return JSON.stringify({
          ok: true,
          result: {
            consumedTo: 8,
            frame: {
              v: 1,
              sid: "s1",
              epoch: "e1",
              rev: 3,
              baseRev: 2,
              throughEvent: 0,
              attempt: 0,
              final: true,
              kind: "tree",
              root: {
                id: "n1",
                type: "Panel",
                key: "root",
                props: { title: "No Slider" },
                events: {},
                children: [
                  {
                    id: "n_txt",
                    type: "Text",
                    key: "done",
                    props: { text: "Slider removed", tone: "muted", lines: 1 },
                    events: {},
                    children: [],
                  },
                ],
              },
            },
          },
        });
      }
      if (msg.kind === "event" && msg.id === "n4") {
        rev = 2;
        return JSON.stringify({
          ok: true,
          result: {
            frame: {
              v: 1,
              sid: "s1",
              epoch: "e1",
              rev: 2,
              baseRev: 1,
              throughEvent: msg.eventSeq,
              attempt: 0,
              final: true,
              kind: "patch",
              ops: [
                {
                  op: "props",
                  id: "n2",
                  props: { label: "People", min: 2, max: 10, step: 1, value: 9, unit: "ppl" },
                  events: { change: "tok_n2_change", end: "tok_n2_end" },
                },
              ],
            },
          },
        });
      }
      return JSON.stringify({ ok: true, result: {} });
    },
    close: () => {},
  };

  const ctrl = createIntelligentUiController({ host: mockHost, sliderCoalesceMs: 100 });
  const observedSummaries: string[] = [];
  let observingSummary = true;
  effect(() => {
    const s = ctrl.selectionSummary();
    if (observingSummary) observedSummaries.push(s);
  });
  ctrl.openSession({ sid: "s1" });
  await ctrl.pushSource(0, 0, "init", true);
  expect(ctrl.selectionSummary().includes("4ppl")).toBe(true);

  // P1-2: Normal button mutates slider state 4 -> 9; reactive summary listener auto-refreshes.
  ctrl.onButtonPress("n4");
  await new Promise((r) => setTimeout(r, 60));
  observingSummary = false;
  expect(observedSummaries.some((s) => s.includes("4ppl"))).toBe(true);
  expect(observedSummaries.some((s) => s.includes("9ppl"))).toBe(true);
  expect(ctrl.selectionSummary().includes("9ppl")).toBe(true);

  // P1-1: Drag slider n2, then new tree removes n2 (visually deferred); onSliderEnd unfreezes & flushes.
  ctrl.onSliderChange("n2", 7);
  await ctrl.pushSource(0, 4, "remove", true);
  expect(ctrl.projection.hasDeferredVisual()).toBe(true);
  ctrl.onSliderEnd("n2", 7);
  await new Promise((r) => setTimeout(r, 60));
  expect(ctrl.isDragging("n2")).toBe(false);
  expect(ctrl.projection.hasDeferredVisual()).toBe(false);
  expect(Boolean(ctrl.projection.getSlot("n2"))).toBe(false);
  expect(Boolean(ctrl.projection.getSlot("n_txt"))).toBe(true);
  ctrl.dispose();
});

test("Round 3 P0: submit cancels and unlocks if end receipt introduces an unseen default-on field", async () => {
  let submitted = false;
  const sentEvents: Array<Record<string, unknown>> = [];

  const mockHost: IntelligentUiHostLike = {
    open: () => JSON.stringify({ v: 1, sid: "s1", epoch: "e1" }),
    step: async (raw) => {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      if (msg.kind === "source") {
        return JSON.stringify({
          ok: true,
          result: { consumedTo: 4, frame: makeBaseTreeFrame(1, 0, 0) },
        });
      }
      if (msg.kind === "event") {
        sentEvents.push(msg);
        if (msg.name === "end") {
          // end(6) conditionally adds an unseen default-on Switch `service`!
          return JSON.stringify({
            ok: true,
            result: {
              frame: {
                v: 1,
                sid: "s1",
                epoch: "e1",
                rev: 2,
                baseRev: 1,
                throughEvent: msg.eventSeq,
                attempt: 0,
                final: true,
                kind: "patch",
                ops: [
                  {
                    op: "children",
                    id: "n1",
                    children: [
                      {
                        id: "n2",
                        type: "Slider",
                        key: "people",
                        props: { label: "People", min: 2, max: 10, step: 1, value: 6, unit: "ppl" },
                        events: { change: "tok_n2_change", end: "tok_n2_end" },
                        children: [],
                      },
                      {
                        id: "n_svc",
                        type: "Switch",
                        key: "service",
                        props: { label: "Service Fee", checked: true },
                        events: { change: "tok_svc_change" },
                        children: [],
                      },
                      {
                        id: "n3",
                        type: "Button",
                        key: "send",
                        props: { label: "Submit", actionKind: "submit", variant: "primary" },
                        events: { press: "tok_n3_press" },
                        children: [],
                      },
                    ],
                  },
                ],
              },
            },
          });
        }
        if (msg.name === "press") {
          return JSON.stringify({
            ok: true,
            result: {
              frame: {
                v: 1,
                sid: "s1",
                epoch: "e1",
                rev: 3,
                baseRev: 2,
                throughEvent: msg.eventSeq,
                attempt: 0,
                final: true,
                kind: "patch",
                ops: [],
              },
            },
          });
        }
      }
      if (msg.kind === "accept") {
        const lastEv = [...sentEvents].reverse()[0];
        return JSON.stringify({
          ok: true,
          result: {
            actions:
              lastEv?.name === "press"
                ? [{ kind: "submit", values: { people: 6, service: true } }]
                : [],
          },
        });
      }
      return JSON.stringify({ ok: true, result: {} });
    },
    close: () => {},
  };

  const ctrl = createIntelligentUiController({
    host: mockHost,
    sliderCoalesceMs: 100,
    ports: {
      action: async () => {
        submitted = true;
        return { status: "completed" };
      },
    },
  });

  ctrl.openSession({ sid: "s1" });
  await ctrl.pushSource(0, 0, "init", true);
  ctrl.onSliderChange("n2", 6);
  ctrl.onSliderEnd("n2", 6);
  ctrl.onButtonPress("n3");
  await new Promise((r) => setTimeout(r, 80));

  expect(submitted).toBe(false);
  expect(ctrl.submitting()).toBe(false);
  expect(sentEvents.some((e) => e.name === "press")).toBe(false);
  expect(ctrl.error()?.code).toBe("E_VISIBLE_INPUTS_CHANGED");
  expect(Boolean(ctrl.projection.getSlot("n_svc"))).toBe(true);

  // Now that the user sees `service`, a second submit succeeds with the fresh snapshot.
  ctrl.onButtonPress("n3");
  await new Promise((r) => setTimeout(r, 80));
  expect(submitted).toBe(true);
  ctrl.dispose();
});

test("M2 final seal: submit aborts if Slider.unit changes (minutes -> hours) on end receipt", async () => {
  let submitted = false;
  const sentEvents: Array<Record<string, unknown>> = [];
  const makeUnitTree = (rev: number, baseRev: number, value: number, unit: string): Frame => ({
    v: 1,
    sid: "s_unit",
    epoch: "e1",
    rev,
    baseRev,
    throughEvent: 0,
    attempt: 0,
    final: true,
    kind: "tree",
    root: {
      id: "n1",
      type: "Panel",
      key: "root",
      props: { title: "Timer" },
      events: {},
      children: [
        {
          id: "n2",
          type: "Slider",
          key: "duration",
          props: { label: "Duration", min: 1, max: 12, step: 1, value, unit },
          events: { change: "tok_d_ch", end: "tok_d_end" },
          children: [],
        },
        {
          id: "n3",
          type: "Button",
          key: "send",
          props: { label: "Submit", actionKind: "submit", variant: "primary" },
          events: { press: "tok_sub" },
          children: [],
        },
      ],
    },
  });

  const mockHost: IntelligentUiHostLike = {
    open: () => JSON.stringify({ v: 1, sid: "s_unit", epoch: "e1" }),
    step: async (raw) => {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      if (msg.kind === "source") {
        return JSON.stringify({
          ok: true,
          result: { consumedTo: 4, frame: makeUnitTree(1, 0, 4, "分钟") },
        });
      }
      if (msg.kind === "event") {
        sentEvents.push(msg);
        if (msg.name === "end") {
          return JSON.stringify({
            ok: true,
            result: {
              frame: {
                v: 1,
                sid: "s_unit",
                epoch: "e1",
                rev: 2,
                baseRev: 1,
                throughEvent: msg.eventSeq,
                attempt: 0,
                final: true,
                kind: "patch",
                ops: [
                  {
                    op: "props",
                    id: "n2",
                    props: { label: "Duration", min: 1, max: 12, step: 1, value: 6, unit: "小时" },
                    events: { change: "tok_d_ch", end: "tok_d_end" },
                  },
                ],
              },
            },
          });
        }
      }
      if (msg.kind === "accept") {
        const lastEv = [...sentEvents].reverse()[0];
        return JSON.stringify({
          ok: true,
          result: {
            actions:
              lastEv?.name === "press"
                ? [{ kind: "submit", values: { duration: 6 } }]
                : [],
          },
        });
      }
      return JSON.stringify({ ok: true, result: {} });
    },
    close: () => {},
  };

  const ctrl = createIntelligentUiController({
    host: mockHost,
    sliderCoalesceMs: 100,
    ports: {
      action: async () => {
        submitted = true;
        return { status: "completed" };
      },
    },
  });
  ctrl.openSession({ sid: "s_unit" });
  await ctrl.pushSource(0, 0, "init", true);
  ctrl.onSliderChange("n2", 6);
  ctrl.onSliderEnd("n2", 6);
  ctrl.onButtonPress("n3");
  await new Promise((r) => setTimeout(r, 80));

  expect(submitted).toBe(false);
  expect(ctrl.submitting()).toBe(false);
  expect(sentEvents.some((e) => e.name === "press")).toBe(false);
  expect(ctrl.error()?.code).toBe("E_VISIBLE_INPUTS_CHANGED");
  ctrl.dispose();
});

test("Round 3 P1: stale end(5) receipt does not release a newer drag(6) or trigger idle_timeout mid-drag", async () => {
  let rev = 1;
  let releaseEnd5: (() => void) | null = null;
  let end5Started = false;
  let closedReason: string | null = null;

  const mockHost: IntelligentUiHostLike = {
    open: () => JSON.stringify({ v: 1, sid: "s1", epoch: "e1" }),
    step: async (raw) => {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      if (msg.kind === "source") {
        return JSON.stringify({
          ok: true,
          result: { consumedTo: 4, frame: makeBaseTreeFrame(1, 0, 0) },
        });
      }
      if (msg.kind === "event" && msg.name === "end" && msg.value === 5) {
        end5Started = true;
        await new Promise<void>((r) => {
          releaseEnd5 = r;
        });
        rev += 1;
        return JSON.stringify({
          ok: true,
          result: {
            frame: {
              v: 1,
              sid: "s1",
              epoch: "e1",
              rev,
              baseRev: rev - 1,
              throughEvent: msg.eventSeq,
              attempt: 0,
              final: true,
              kind: "patch",
              ops: [
                {
                  op: "props",
                  id: "n2",
                  props: { label: "People", min: 2, max: 10, step: 1, value: 5, unit: "ppl" },
                  events: { change: "tok_n2_change", end: "tok_n2_end" },
                },
              ],
            },
          },
        });
      }
      return JSON.stringify({ ok: true, result: {} });
    },
    close: (_sid, _epoch, reason) => {
      closedReason = reason;
    },
  };

  const ctrl = createIntelligentUiController({
    host: mockHost,
    sliderCoalesceMs: 120,
    idleTimeoutMs: 60,
  });

  ctrl.openSession({ sid: "s1" });
  await ctrl.pushSource(0, 0, "init", true);
  ctrl.onSliderChange("n2", 5);
  ctrl.onSliderEnd("n2", 5);
  await new Promise((r) => setTimeout(r, 10));
  expect(end5Started).toBe(true);

  // Start a NEW drag to 6 while end(5) is still in-flight!
  ctrl.onSliderChange("n2", 6);
  expect(ctrl.isDragging("n2")).toBe(true);
  releaseEnd5?.();
  await new Promise((r) => setTimeout(r, 100));

  // Old end(5) MUST NOT release drag(6) or trigger idle_timeout during drag(6)!
  expect(ctrl.isDragging("n2")).toBe(true);
  expect(ctrl.getSliderValue("n2", 5)).toBe(6);
  expect(ctrl.hasActiveSession()).toBe(true);
  expect(closedReason).toBe(null);
  ctrl.dispose();
});

test("M2 final seal: standalone onSliderEnd without prior change gets its own dragGen and cannot release a newer drag", async () => {
  let rev = 1;
  let releaseEnd5: (() => void) | null = null;
  let end5Started = false;
  let closedReason: string | null = null;

  const mockHost: IntelligentUiHostLike = {
    open: () => JSON.stringify({ v: 1, sid: "s1", epoch: "e1" }),
    step: async (raw) => {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      if (msg.kind === "source") {
        return JSON.stringify({
          ok: true,
          result: { consumedTo: 4, frame: makeBaseTreeFrame(1, 0, 0) },
        });
      }
      if (msg.kind === "event" && msg.name === "end" && msg.value === 5) {
        end5Started = true;
        await new Promise<void>((r) => {
          releaseEnd5 = r;
        });
        rev += 1;
        return JSON.stringify({
          ok: true,
          result: {
            frame: {
              v: 1,
              sid: "s1",
              epoch: "e1",
              rev,
              baseRev: rev - 1,
              throughEvent: msg.eventSeq,
              attempt: 0,
              final: true,
              kind: "patch",
              ops: [
                {
                  op: "props",
                  id: "n2",
                  props: { label: "People", min: 2, max: 10, step: 1, value: 5, unit: "ppl" },
                  events: { change: "tok_n2_change", end: "tok_n2_end" },
                },
              ],
            },
          },
        });
      }
      return JSON.stringify({ ok: true, result: {} });
    },
    close: (_sid, _epoch, reason) => {
      closedReason = reason;
    },
  };

  const ctrl = createIntelligentUiController({
    host: mockHost,
    sliderCoalesceMs: 120,
    idleTimeoutMs: 60,
  });

  ctrl.openSession({ sid: "s1" });
  await ctrl.pushSource(0, 0, "init", true);
  // Standalone end(5) with NO prior onSliderChange!
  ctrl.onSliderEnd("n2", 5);
  await new Promise((r) => setTimeout(r, 10));
  expect(end5Started).toBe(true);

  ctrl.onSliderChange("n2", 6);
  expect(ctrl.isDragging("n2")).toBe(true);
  releaseEnd5?.();
  await new Promise((r) => setTimeout(r, 100));

  expect(ctrl.isDragging("n2")).toBe(true);
  expect(ctrl.getSliderValue("n2", 5)).toBe(6);
  expect(ctrl.hasActiveSession()).toBe(true);
  expect(closedReason).toBe(null);
  ctrl.dispose();
});

test("M3 handleAvailable recovers from dropped begin, consumes trailing empty EOF, blocks resurrection, and gates text submit", async () => {
  const pushed: Array<{ offset: number; chunk: string; eof: boolean }> = [];
  const full = "partA-partB";
  const mockHost: IntelligentUiHostLike = {
    open: (raw) => {
      const req = JSON.parse(raw) as { sid: string };
      return JSON.stringify({ v: 1, sid: req.sid, epoch: "e_m3" });
    },
    step: async (raw) => {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      if (msg.kind === "source") {
        pushed.push({
          offset: Number(msg.offset ?? 0),
          chunk: String(msg.chunk ?? ""),
          eof: Boolean(msg.eof),
        });
        const nextOffset = Number(msg.offset ?? 0) + String(msg.chunk ?? "").length;
        return JSON.stringify({
          ok: true,
          result: {
            consumedTo: nextOffset,
            ...(msg.eof
              ? {
                  frame: {
                    ...makeBaseTreeFrame(1, 0, 0),
                    sid: msg.sid,
                    epoch: msg.epoch,
                  },
                }
              : {}),
          },
        });
      }
      return JSON.stringify({ ok: true, result: {} });
    },
    close: () => {},
  };

  const ctrl = createIntelligentUiController({
    host: mockHost,
    ports: {
      read: async (req) => {
        if (req.offset === 0) {
          return { offset: 0, next: 6, chunk: "partA-", eof: false };
        }
        if (req.offset === 6) {
          return { offset: 6, next: full.length, chunk: "partB", eof: false };
        }
        return { offset: full.length, next: full.length, chunk: "", eof: true };
      },
    },
  });

  // Drop begin intentionally; send eof directly for text origin task_m3
  const baseEv = {
    type: "iui.available" as const,
    uiSessionId: "uis_1",
    surfaceId: "surf_1",
    presentationSeq: 10,
    sid: "iui_m3",
    attempt: 0 as const,
    bytes: full.length,
    allow: [] as const,
    originKind: "text" as const,
    taskId: "task_m3",
    summaryText: "Preparing",
  };
  ctrl.handleAvailable({ ...baseEv, phase: "eof" });
  await new Promise((r) => setTimeout(r, 80));

  expect(pushed.map((p) => p.chunk).join("")).toBe(full);
  expect(pushed.at(-1)?.chunk).toBe("");
  expect(pushed.at(-1)?.eof).toBe(true);
  // Text submit must stay gated until originating task completes
  expect(ctrl.isFinal()).toBe(true);
  expect(ctrl.canSubmit()).toBe(false);
  ctrl.markOriginTaskDone("task_m3");
  expect(ctrl.canSubmit()).toBe(true);

  // Closed presentationSeq cannot be resurrected by a late begin event
  ctrl.handleAvailable({ ...baseEv, phase: "closed" });
  expect(ctrl.hasActiveSession()).toBe(false);
  ctrl.handleAvailable({ ...baseEv, phase: "begin", bytes: 0 });
  expect(ctrl.hasActiveSession()).toBe(false);
  ctrl.dispose();
});

test("M3 Round 1: repairable error waits for VM2 without tombstoning, restart seq=1 works, current=null closes stale, and userAction captured at press", async () => {
  const reported: Array<{ kind: string; attempt: number; code?: string }> = [];
  const actionsSeen: Array<{ userAction?: unknown }> = [];
  let pressCount = 0;
  let seq1ReadResolver: (() => void) | null = null;
  let activeReadCalls = 0;

  const mockHost: IntelligentUiHostLike = {
    open: (raw) => {
      const req = JSON.parse(raw) as { sid: string };
      return JSON.stringify({ v: 1, sid: req.sid, epoch: "e_r1" });
    },
    step: async (raw) => {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      if (msg.kind === "source") {
        const nextOffset = Number(msg.offset ?? 0) + String(msg.chunk ?? "").length;
        return JSON.stringify({
          ok: true,
          result: {
            consumedTo: nextOffset,
            ...(msg.eof
              ? {
                  frame: {
                    ...makeBaseTreeFrame(1, 0, 0),
                    sid: msg.sid,
                    epoch: msg.epoch,
                    attempt: msg.attempt,
                  },
                }
              : {}),
          },
        });
      }
      if (msg.kind === "event" && msg.name === "press") {
        return JSON.stringify({
          ok: true,
          result: {
            frame: {
              ...makeBaseTreeFrame(2, Number(msg.eventSeq ?? 1), 1),
              sid: msg.sid,
              epoch: msg.epoch,
              attempt: 1,
            },
          },
        });
      }
      if (msg.kind === "accept" && msg.rev === 2) {
        return JSON.stringify({ ok: true, result: { actions: [{ kind: "submit", values: { ppl: 4 } }] } });
      }
      return JSON.stringify({ ok: true, result: {} });
    },
    close: () => {},
  };

  const ctrl = createIntelligentUiController({
    host: mockHost,
    captureUserAction: () => ({ event_id: `real_tap_${++pressCount}` }),
    ports: {
      read: async (req) => {
        activeReadCalls += 1;
        if (req.sid === "sid_slow" && seq1ReadResolver === null) {
          await new Promise<void>((r) => {
            seq1ReadResolver = r;
          });
        }
        return { offset: 0, next: 3, chunk: "abc", eof: true };
      },
      report: (evt) => {
        reported.push({
          kind: evt.kind,
          attempt: evt.attempt,
          code: evt.error ? String(evt.error.code) : undefined,
        });
      },
      action: async (req) => {
        actionsSeen.push({ userAction: req.userAction });
        return { status: "completed" };
      },
    },
  });

  // 1) Stale slow read in session A must NOT clear read lock of session B; resetSurface allows seq=1 again.
  ctrl.handleAvailable({
    type: "iui.available",
    uiSessionId: "uis_a",
    surfaceId: "surf_1",
    presentationSeq: 1,
    sid: "sid_slow",
    attempt: 0,
    bytes: 3,
    phase: "eof",
    allow: [],
    originKind: "voice",
    summaryText: "A",
  });
  ctrl.resetSurface("restart");
  ctrl.handleAvailable({
    type: "iui.available",
    uiSessionId: "uis_b",
    surfaceId: "surf_1",
    presentationSeq: 1,
    sid: "sid_new",
    attempt: 0,
    bytes: 3,
    phase: "eof",
    allow: [],
    originKind: "voice",
    summaryText: "B",
  });
  seq1ReadResolver?.();
  await new Promise((r) => setTimeout(r, 60));
  expect(ctrl.hasActiveSession()).toBe(true);
  expect(activeReadCalls).toBe(2);

  // 2) Repairable error waits for VM2 repair instead of tombstoning; repair advances to attempt 1 & press captures userAction.
  ctrl.reportRenderError({ stage: "ui.semantic", code: "E_MISSING_PROP", reason: "missing title" });
  expect(ctrl.hasActiveSession()).toBe(true);
  expect(reported.some((r) => r.kind === "error" && r.code === "E_MISSING_PROP")).toBe(true);
  ctrl.handleAvailable({
    type: "iui.available",
    uiSessionId: "uis_b",
    surfaceId: "surf_1",
    presentationSeq: 1,
    sid: "sid_new",
    attempt: 1,
    bytes: 3,
    phase: "repair",
    allow: [],
    originKind: "voice",
    summaryText: "B",
  });
  ctrl.handleAvailable({
    type: "iui.available",
    uiSessionId: "uis_b",
    surfaceId: "surf_1",
    presentationSeq: 1,
    sid: "sid_new",
    attempt: 1,
    bytes: 3,
    phase: "eof",
    allow: [],
    originKind: "voice",
    summaryText: "B",
  });
  await new Promise((r) => setTimeout(r, 60));
  expect(ctrl.isFinal()).toBe(true);
  ctrl.onButtonPress("n3");
  await new Promise((r) => setTimeout(r, 60));
  expect((actionsSeen[0]?.userAction as { event_id?: string } | undefined)?.event_id).toBe("real_tap_1");

  // 3) Reconciling with current=null drops stale replies if a newer begin arrived, and closes only matching snapshotToken.
  const staleToken = ctrl.getSnapshotToken();
  ctrl.handleAvailable({
    type: "iui.available",
    uiSessionId: "uis_b",
    surfaceId: "surf_1",
    presentationSeq: 2,
    sid: "sid_newer",
    attempt: 0,
    bytes: 3,
    phase: "begin",
    allow: [],
    originKind: "voice",
    summaryText: "C",
  });
  expect(ctrl.hasActiveSession()).toBe(true);
  // Stale null captured before seq=2 MUST NOT close seq=2
  ctrl.reconcileCurrent("uis_b", "surf_1", null, staleToken);
  expect(ctrl.hasActiveSession()).toBe(true);
  // Fresh token matching seq=2 closes stale active panel cleanly
  ctrl.reconcileCurrent("uis_b", "surf_1", null, ctrl.getSnapshotToken());
  expect(ctrl.hasActiveSession()).toBe(false);
  ctrl.dispose();
});

test("M4: onRevoked ignores mismatched (sid,epoch), closes matching session with E_SYSTEM_PRESSURE, and unsubscribes on dispose", async () => {
  let listener: ((payloadJson: string) => void) | null = null;
  let unsubscribed = 0;
  let lastCloseReason = "";
  const reported: Array<{ kind: string; stage?: string; code?: string; reason?: string }> = [];
  const notices: string[] = [];

  const mockHost: IntelligentUiHostLike = {
    open: (raw) => {
      const req = JSON.parse(raw) as { sid: string };
      return JSON.stringify({ v: 1, sid: req.sid, epoch: "ep_live" });
    },
    step: async (raw) => {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      if (msg.kind === "source") {
        return JSON.stringify({
          ok: true,
          result: { consumedTo: 4, frame: makeBaseTreeFrame(1, 0, 0) },
        });
      }
      return JSON.stringify({ ok: true, result: {} });
    },
    close: (_sid, _epoch, reason) => {
      lastCloseReason = reason;
    },
    onRevoked: (cb) => {
      listener = cb;
      return () => {
        unsubscribed += 1;
        listener = null;
      };
    },
  };

  const ctrl = createIntelligentUiController({
    host: mockHost,
    onNotice: (text) => notices.push(text),
    ports: {
      report: (evt) => {
        reported.push({
          kind: evt.kind,
          stage: evt.error?.stage,
          code: evt.error ? String(evt.error.code) : undefined,
          reason: evt.error?.reason,
        });
      },
    },
  });

  ctrl.openSession({ sid: "s1", uiSessionId: "uis_1", surfaceId: "surf_1", presentationSeq: 1 });
  expect(ctrl.hasActiveSession()).toBe(true);
  expect(Boolean(listener)).toBe(true);

  // Mismatched sid or epoch must be ignored completely.
  listener!(JSON.stringify({ sid: "other", epoch: "ep_live", reason: "low_memory" }));
  listener!(JSON.stringify({ sid: "s1", epoch: "ep_stale", reason: "low_memory" }));
  expect(ctrl.hasActiveSession()).toBe(true);
  expect(lastCloseReason).toBe("");

  // Matching (sid, epoch) revokes immediately, reports E_SYSTEM_PRESSURE, notices user, and closes panel.
  listener!(JSON.stringify({ sid: "s1", epoch: "ep_live", reason: "thermal_critical" }));
  expect(ctrl.hasActiveSession()).toBe(false);
  expect(ctrl.visible()).toBe(false);
  expect(lastCloseReason).toBe("pressure_thermal_critical");
  expect(notices.length).toBe(1);
  expect(
    reported.some(
      (r) =>
        r.kind === "error" &&
        r.stage === "ui.pressure" &&
        r.code === "E_SYSTEM_PRESSURE" &&
        r.reason === "thermal_critical",
    ),
  ).toBe(true);

  ctrl.dispose();
  expect(unsubscribed).toBe(1);
});
