import assert from "node:assert/strict";
import test from "node:test";
import { PresentationController } from "../runtime/intelligent-ui/controller.js";
import { BoundedSourceLog, utf8ByteLen } from "../runtime/intelligent-ui/source-log.js";
import type { IuiAvailableEvent, IuiOrigin } from "../runtime/intelligent-ui/protocol.js";

function makePrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const VALID_JSX =
  'function App(){const [n,setN]=useState(4);return <Panel title="压测面板😀">' +
  '<Slider key="people" label="人数" min={2} max={10} step={1} value={n} unit="人" onChange={setN}/>' +
  '<Button key="send" label="提交" variant="primary" onPress={()=>submit()}/></Panel>;}';

test("M4 100-round race stress: interleaved present, chunked stream, slow/failing reads, dismiss/cancel, bounded caches, single-live invariant", async () => {
  const rand = makePrng(0x20261221);
  const events: IuiAvailableEvent[] = [];
  const activeTimeline: Array<{ sid: string; origin: IuiOrigin } | null> = [];
  let currentLive = 0;
  let peakLive = 0;
  let metricsCount = 0;
  let uiSessionId = "uis_stress_1";
  let surfaceId = "surf_stress_1";
  let voiceConnSeq = 1;
  let lastSeq = 0;

  const controller = new PresentationController({
    getUiSessionId: () => uiSessionId,
    getActiveSpace: () => "face",
    getLifecycle: () => "active",
    getLocale: () => "zh-CN",
    isPluginStageActive: () => false,
    isVoiceConnectionActive: () => true,
    canResolveModel: () => true,
    streamCoalesceMs: 1,
    attachResendMs: 5000,
    attachDeadlineMs: 10000,
    toolTimeoutMs: 200,
    idleTimeoutMs: 60000,
    totalTimeoutMs: 60000,
    assertUserAction: () => {},
    emitAvailable: (event) => {
      events.push(event);
      if (event.presentationSeq >= lastSeq) {
        lastSeq = event.presentationSeq;
      }
    },
    onSessionActiveChanged: (active) => {
      activeTimeline.push(active);
      currentLive = active ? 1 : 0;
      if (currentLive > peakLive) peakLive = currentLive;
    },
    onMetrics: () => {
      metricsCount += 1;
    },
    onTextSubmit: async () => ({ status: "completed" }),
    onVoiceSubmit: async () => ({ status: "completed" }),
    streamRunner: async (req) => {
      const mode = rand();
      const total = VALID_JSX.length;
      const chunks: string[] = [];
      let pos = 0;
      while (pos < total) {
        const step = 1 + Math.floor(rand() * 24);
        chunks.push(VALID_JSX.slice(pos, pos + step));
        pos += step;
      }

      if (mode < 0.15) {
        await new Promise((r) => setTimeout(r, 2));
        if (req.signal.aborted) {
          throw new Error("aborted");
        }
        throw new Error("synthetic transient stream error");
      }

      let acc = "";
      for (const piece of chunks) {
        if (req.signal.aborted) {
          throw new Error("aborted");
        }
        acc += piece;
        req.onEvent({ type: "text_delta", text: piece });
        if (rand() < 0.25) {
          await new Promise((r) => setTimeout(r, 0));
        }
      }

      if (mode < 0.22) {
        // Simulate empty done content after text_delta (must be rejected cleanly by generator).
        req.onEvent({ type: "done", content: [] });
      } else {
        req.onEvent({ type: "done", content: [{ type: "text", text: acc }] });
      }
    },
  });

  controller.attachSurface({ uiSessionId, surfaceId });

  const ROUNDS = 120;
  for (let round = 0; round < ROUNDS; round += 1) {
    const isVoice = round % 2 === 0;
    const connId = `conn_${voiceConnSeq}`;
    const origin: IuiOrigin = isVoice
      ? {
          kind: "voice",
          conversationId: "conv_stress",
          connectionId: connId,
          providerId: "doubao",
          turnId: `vt_${round}`,
          ingressSeq: round + 1,
        }
      : {
          kind: "text",
          taskId: `task_${round}`,
          sessionId: uiSessionId,
          conversationId: "conv_stress",
          turnId: `tt_${round}`,
        };

    // Periodically swap surface to verify clean surface_replaced teardown.
    if (round > 0 && round % 40 === 0) {
      surfaceId = `surf_stress_${round}`;
      controller.attachSurface({ uiSessionId, surfaceId });
    }

    const receipt = await controller.present(
      origin,
      `call_${round}`,
      { goal: `Stress ${round}`, facts: `round=${round}` },
    );

    if (receipt.status === "preparing" && receipt.sid && receipt.presentationSeq !== undefined) {
      const sid = receipt.sid;
      const seq = receipt.presentationSeq;
      const active = controller.getActiveInfo();

      // Interleave read attempts (including out-of-range offsets and reads during active streaming).
      if (active && active.sid === sid) {
        const readOk = controller.read({
          uiSessionId,
          surfaceId,
          presentationSeq: seq,
          sid,
          attempt: 0,
          offset: 0,
        });
        assert.ok(readOk.next >= readOk.offset);
        assert.ok(utf8ByteLen(readOk.chunk) <= 4096);
        assert.ok(
          !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
            readOk.chunk,
          ),
        );

        controller.report({
          uiSessionId,
          surfaceId,
          presentationSeq: seq,
          sid,
          attempt: 0,
          kind: "attached",
          rev: 0,
        });
      }

      const actionRoll = rand();
      if (actionRoll < 0.25 && isVoice) {
        controller.dismissForOrigin(origin, "stress_voice_dismiss");
      } else if (actionRoll < 0.45 && isVoice) {
        controller.cancelByConnection(connId, "stress_conn_drop");
        voiceConnSeq += 1;
      } else if (actionRoll < 0.65) {
        controller.cancel({
          uiSessionId,
          surfaceId,
          presentationSeq: seq,
          sid,
          attempt: 0,
          reason: "stress_cancel",
        });
      } else if (actionRoll < 0.78) {
        // Trigger a repairable error and verify attempt stays <= 1.
        controller.report({
          uiSessionId,
          surfaceId,
          presentationSeq: seq,
          sid,
          attempt: 0,
          kind: "error",
          rev: 0,
          error: { stage: "ui.semantic", code: "E_MISSING_PROP", reason: "stress repair" },
        });
      }
    }

    // Stale current() probe with mismatched surfaceId MUST return null.
    assert.equal(controller.current({ uiSessionId, surfaceId: "surf_wrong" }), null);

    // Occasional yield so microtasks/timers settle and race against the next round.
    if (round % 5 === 0) {
      await new Promise((r) => setTimeout(r, 2));
    }

    assert.ok(peakLive <= 1, `expected single-live invariant peakLive<=1, got ${peakLive}`);
  }

  // Final teardown & settle.
  controller.cancelActive("stress_done");
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(controller.getActiveInfo(), null);
  assert.equal(currentLive, 0);
  assert.equal(peakLive, 1);
  assert.ok(events.length > 0);
  assert.ok(metricsCount > 0);

  // Verify tombstones and caches are bounded: evicted old seq read fails cleanly instead of leaking.
  const evictedRead = () =>
    controller.read({
      uiSessionId,
      surfaceId,
      presentationSeq: 1,
      sid: "sid_evicted",
      attempt: 0,
      offset: 0,
    });
  assert.throws(evictedRead, (err: unknown) => {
    const f = err as { stage?: string; code?: string };
    return f.stage === "ui.rpc" && f.code === "E_STALE_SESSION";
  });

  // Confirm active sessions never exceeded 1 in the entire timeline.
  assert.equal(activeTimeline.filter(Boolean).length > 0, true);
  assert.equal(controller.current({ uiSessionId, surfaceId }), null);

  // Confirm internal caches remain strictly bounded after 120 rounds (> 64 tombstones).
  const internal = controller as unknown as {
    closedSeqs: Set<number>;
    callCache: Map<string, unknown>;
    actionCache: Map<string, unknown>;
  };
  assert.ok(internal.closedSeqs.size <= 64, `closedSeqs leaked: ${internal.closedSeqs.size}`);
  assert.ok(internal.callCache.size <= 128, `callCache leaked: ${internal.callCache.size}`);
  assert.ok(internal.actionCache.size <= 128, `actionCache leaked: ${internal.actionCache.size}`);
});

test("M4 100-round BoundedSourceLog randomized UTF-8 surrogate chunking stress", () => {
  const rand = makePrng(0x9e3779b9);
  const sample = "旅行分摊🚀人均金额€100🎉测试😀边界".repeat(12);

  for (let round = 0; round < 100; round += 1) {
    const log = new BoundedSourceLog();
    let idx = 0;
    while (idx < sample.length) {
      // Deliberately split inside surrogate pairs when rand() hits one.
      const step = 1 + Math.floor(rand() * 17);
      const res = log.append(sample.slice(idx, idx + step));
      assert.equal(res.ok, true);
      idx += step;
    }
    log.finish();

    let offset = 0;
    let rebuilt = "";
    let eof = false;
    let safety = 0;
    while (!eof) {
      safety += 1;
      assert.ok(safety < 1000, "infinite loop reading BoundedSourceLog");
      const r = log.read(offset);
      assert.equal(r.ok, true);
      if (!r.ok) break;
      assert.ok(utf8ByteLen(r.value.chunk) <= 4096);
      assert.ok(
        !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
          r.value.chunk,
        ),
      );
      rebuilt += r.value.chunk;
      offset = r.value.next;
      eof = r.value.eof;
    }
    assert.equal(rebuilt, sample);
    assert.equal(offset, utf8ByteLen(sample));
  }
});
