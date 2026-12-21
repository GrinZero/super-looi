import assert from "node:assert/strict";
import test from "node:test";
import { BoundedSourceLog, utf8ByteLen } from "../runtime/intelligent-ui/source-log.js";
import { PresentationController } from "../runtime/intelligent-ui/controller.js";
import type { IuiAvailableEvent } from "../runtime/intelligent-ui/protocol.js";

test("BoundedSourceLog splits safely across surrogate pairs and enforces monotonic byte offsets", () => {
  const log = new BoundedSourceLog();
  const emoji = "😀";
  const high = emoji[0]!;
  const low = emoji[1]!;

  assert.equal(log.append(`const label = "${high}`).ok, true);
  const midRead = log.read(0);
  assert.equal(midRead.ok, true);
  if (midRead.ok) {
    assert.equal(midRead.value.chunk, 'const label = "');
    assert.equal(midRead.value.eof, false);
  }

  assert.equal(log.append(`${low}";`).ok, true);
  log.finish();

  const full = log.read(0);
  assert.equal(full.ok, true);
  if (full.ok) {
    assert.equal(full.value.chunk, `const label = "${emoji}";`);
    assert.equal(full.value.eof, true);
    assert.equal(full.value.next, utf8ByteLen(`const label = "${emoji}";`));
  }

  const tail = log.read(utf8ByteLen(`const label = "${emoji}";`));
  assert.equal(tail.ok, true);
  if (tail.ok) {
    assert.equal(tail.value.chunk, "");
    assert.equal(tail.value.eof, true);
  }
});

test("BoundedSourceLog slices chunks <= 4096 bytes without splitting multi-byte UTF-8", () => {
  const log = new BoundedSourceLog();
  const payload = "你".repeat(2000);
  assert.equal(log.append(payload).ok, true);
  log.finish();

  let offset = 0;
  let rebuilt = "";
  let eofSeen = false;
  while (!eofSeen) {
    const res = log.read(offset);
    assert.equal(res.ok, true);
    if (!res.ok) break;
    assert.ok(utf8ByteLen(res.value.chunk) <= 4096);
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(res.value.chunk));
    rebuilt += res.value.chunk;
    offset = res.value.next;
    eofSeen = res.value.eof;
  }
  assert.equal(rebuilt, payload);
  assert.equal(offset, utf8ByteLen(payload));
});

test("PresentationController coalesces 100 rapid chunks and serves monotonic offset reads with trailing empty EOF", async () => {
  const events: Array<{ ev: IuiAvailableEvent; urgent: boolean; coalesceKey?: string }> = [];
  let releaseStream!: () => void;
  const streamReady = new Promise<void>((resolve) => {
    releaseStream = resolve;
  });
  const totalChunks = 100;
  const chunkText = (i: number) => `/*c${i}*/`;
  const expectedFull = Array.from({ length: totalChunks }, (_, i) => chunkText(i)).join("");

  const controller = new PresentationController({
    getUiSessionId: () => "uis_1",
    getActiveSpace: () => "face",
    getLifecycle: () => "active",
    getLocale: () => "zh-CN",
    isPluginStageActive: () => false,
    canResolveModel: () => true,
    streamCoalesceMs: 16,
    attachResendMs: 5000,
    attachDeadlineMs: 10000,
    streamRunner: async () => {
      await streamReady;
      return {
        providerId: "mock",
        model: "mock-1",
        events: (async function* () {
          for (let i = 0; i < totalChunks; i += 1) {
            yield { type: "text_delta", delta: chunkText(i) };
          }
          yield {
            type: "done",
            message: {
              content: [{ type: "text", text: expectedFull }],
              stopReason: "stop",
            },
          };
        })(),
      };
    },
    emitAvailable: (ev, opts) => {
      events.push({ ev, urgent: opts.urgent, coalesceKey: opts.coalesceKey });
    },
    assertUserAction: () => {},
  });

  controller.attachSurface({ uiSessionId: "uis_1", surfaceId: "surf_1" });
  const receipt = await controller.present(
    { kind: "text", sessionId: "conv_1", taskId: "task_1", turnId: "turn_1", locale: "zh-CN" },
    "call_1",
    { goal: "Split trip bill", facts: "2 people\n100 yuan" },
  );
  assert.equal(receipt.status, "preparing");
  releaseStream();
  await new Promise((r) => setTimeout(r, 60));

  const streamEvents = events.filter((e) => e.ev.phase === "stream");
  assert.ok(streamEvents.length < totalChunks, "rapid chunks must coalesce");
  assert.ok(streamEvents.every((e) => e.coalesceKey === `iui.water:${receipt.sid}:0`));
  const eofEvent = events.find((e) => e.ev.phase === "eof");
  assert.ok(eofEvent && eofEvent.urgent);

  // Pull from offset 0 through EOF
  let offset = 0;
  let rebuilt = "";
  let done = false;
  while (!done) {
    const slice = controller.read({
      uiSessionId: "uis_1",
      surfaceId: "surf_1",
      presentationSeq: eofEvent.ev.presentationSeq,
      sid: eofEvent.ev.sid,
      attempt: 0,
      offset,
    });
    rebuilt += slice.chunk;
    offset = slice.next;
    done = slice.eof;
  }
  assert.equal(rebuilt, expectedFull);
  // Trailing empty read at EOF returns chunk="" and eof=true
  const tail = controller.read({
    uiSessionId: "uis_1",
    surfaceId: "surf_1",
    presentationSeq: eofEvent.ev.presentationSeq,
    sid: eofEvent.ev.sid,
    attempt: 0,
    offset,
  });
  assert.equal(tail.chunk, "");
  assert.equal(tail.eof, true);

  // Current snapshot recovers latest state on same-session rehydrate
  const cur = controller.current({ uiSessionId: "uis_1", surfaceId: "surf_1" });
  assert.equal(cur?.phase, "eof");
  assert.equal(cur?.bytes, utf8ByteLen(expectedFull));

  // Cancel records tombstone so `current` returns null and cannot resurrect
  controller.cancel({
    uiSessionId: "uis_1",
    surfaceId: "surf_1",
    presentationSeq: eofEvent.ev.presentationSeq,
    sid: eofEvent.ev.sid,
    attempt: 0,
    reason: "test_close",
  });
  assert.equal(controller.current({ uiSessionId: "uis_1", surfaceId: "surf_1" }), null);

  controller.closeAll("test_done");
});
