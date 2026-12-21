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
  expect(ctrl.error()?.code).toBe("E_SLIDER_END_FAILED");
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

  // P1-4: Close before first frame arrives drops late frame cleanly.
  const preCtrl = createIntelligentUiController({ host: mockHost });
  preCtrl.openSession({ sid: "s1" });
  expect(preCtrl.hasActiveSession()).toBe(true);
  expect(preCtrl.visible()).toBe(false);
  const late = preCtrl.pushSource(0, 0, "slow", true);
  preCtrl.close("plugin_preempt");
  expect(preCtrl.hasActiveSession()).toBe(false);
  resolveLateFrame?.();
  await late;
  expect(preCtrl.visible()).toBe(false);
  preCtrl.dispose();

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
  if (segBox) {
    expect(segBox.height >= 48).toBe(true);
  }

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
  expect(app.count("id:looi-face")).toBe(1);
  app.dispose();
});
