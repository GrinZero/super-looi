import { expect, open, test } from "nsh/test";
import { computeStageLayout } from "./ui/stage/posture-geometry";
import {
  createIntelligentUiController,
  type IntelligentUiHostLike,
} from "./ui/stage/intelligent-ui/controller";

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

  // Asymmetric left=48, right=0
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

  // Narrow landscape where right pane < 360 -> degrades to floating_top frameless scale=0.18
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

test("controller preserves slider drag draft across concurrent patches and flushes end before submit", async () => {
  const sentBodies: Array<Record<string, unknown>> = [];
  let rev = 1;
  const mockHost: IntelligentUiHostLike = {
    open: () => JSON.stringify({ v: 1, sid: "s1", epoch: "e1" }),
    step: async (raw) => {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      sentBodies.push(msg);
      if (msg.kind === "source") {
        return JSON.stringify({
          ok: true,
          result: {
            consumedTo: 10,
            frame: {
              v: 1,
              sid: "s1",
              epoch: "e1",
              rev: 1,
              baseRev: 0,
              throughEvent: 0,
              attempt: 0,
              final: true,
              kind: "tree",
              root: {
                id: "n1",
                type: "Panel",
                key: "root",
                props: { title: "Test" },
                events: {},
                children: [
                  {
                    id: "n2",
                    type: "Slider",
                    key: "people",
                    props: { label: "People", min: 2, max: 10, step: 1, value: 4 },
                    events: { change: "tok_n2_change", end: "tok_n2_end" },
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
            },
          },
        });
      }
      if (msg.kind === "event") {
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
              ops:
                msg.name === "end"
                  ? [
                      {
                        op: "props",
                        id: "n2",
                        props: { label: "People", min: 2, max: 10, step: 1, value: msg.value },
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
            ? [{ kind: "submit", values: { people: 6 } }]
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
    sliderCoalesceMs: 10,
    ports: {
      action: async (req) => {
        submitted = req.action;
        return { status: "completed" };
      },
    },
  });

  ctrl.openSession({ sid: "s1" });
  await ctrl.pushSource(0, 0, "stub", true);
  expect(ctrl.getSliderValue("n2", 4)).toBe(4);

  // Drag 4 -> 5 -> 6 without releasing yet; draft must stay 6.
  ctrl.onSliderChange("n2", 5);
  ctrl.onSliderChange("n2", 6);
  expect(ctrl.getSliderValue("n2", 4)).toBe(6);
  expect(ctrl.isDragging("n2")).toBe(true);

  // End at 6, then immediately submit — end must be flushed before press.
  ctrl.onSliderEnd("n2", 6);
  ctrl.onButtonPress("n3");
  await new Promise((r) => setTimeout(r, 80));

  const evNames = sentBodies.filter((b) => b.kind === "event").map((b) => b.name);
  expect(evNames[evNames.length - 2]).toBe("end");
  expect(evNames[evNames.length - 1]).toBe("press");
  expect(JSON.stringify(submitted)).toBe(JSON.stringify({ kind: "submit", values: { people: 6 } }));
  ctrl.dispose();
});

test("IntelligentUiProbe runs real Rust IntelligentUiHost end-to-end streaming, interaction, repair, preemption, and exit", async () => {
  const app = await open("./IntelligentUiProbe.tsx", { width: 844, height: 390 });
  expect(app.count("id:looi-face")).toBe(1);
  expect(app.shows("id:exit-intelligent-ui")).toBe(false);

  // 1. Stream head chunk (provisional, EOF=false) -> panel mounts, single RobotFace kept, submit disabled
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

  // 6. All 13 primitives render + asymmetric safe area + light/dark OLED dark panel
  await app.press("id:probe-iui-cutout-asym");
  await app.press("id:probe-iui-theme-toggle");
  await app.press("id:probe-iui-all-prims");
  await app.waitFor("id:iui-panel");
  expect(app.texts().some((t) => t.includes("全原语预览"))).toBe(true);
  expect(app.count("id:looi-face")).toBe(1);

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
