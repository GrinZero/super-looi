import assert from "node:assert/strict";
import test from "node:test";
import {
  BridgeProtocolError,
  ReplayWindow,
  decodePairingCode,
  encodePairingCode,
  generateKeyB64,
  generatePairToken,
  openFrame,
  sealFrame,
  validateMacMethodCall,
  validateMobileManagementCall,
  validateWireFrame,
} from "../src/index.js";

test("AES-256-GCM frame encryption round-trips and rejects tampering", async () => {
  const key = generateKeyB64();
  const frame = await sealFrame(
    key,
    { phase: "session", dir: "m2d", seq: 1, deviceId: "mob-1" },
    JSON.stringify({ kind: "heartbeat", role: "ping", id: "hb-1", sentAt: 100 }),
  );
  const plain = await openFrame(key, frame, "m2d", "session", "mob-1");
  assert.equal(JSON.parse(plain).id, "hb-1");

  // Tamper ciphertext byte
  const badCt = frame.ct.slice(0, -2) + (frame.ct.endsWith("AA") ? "BB" : "AA");
  await assert.rejects(
    openFrame(key, { ...frame, ct: badCt }, "m2d", "session", "mob-1"),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_DECRYPT_FAILED",
  );

  // Wrong direction / replay reflection
  await assert.rejects(
    openFrame(key, frame, "d2m", "session", "mob-1"),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_UNEXPECTED_DIRECTION",
  );

  // Tamper sequence (AAD mismatch)
  await assert.rejects(
    openFrame(key, { ...frame, seq: 2 }, "m2d", "session", "mob-1"),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_DECRYPT_FAILED",
  );

  // Wrong key
  await assert.rejects(
    openFrame(generateKeyB64(), frame, "m2d", "session", "mob-1"),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_DECRYPT_FAILED",
  );
});

test("ReplayWindow enforces monotonic window, rejects duplicates and stale frames", () => {
  const win = new ReplayWindow(4);
  win.accept(1);
  win.accept(3);
  win.accept(2); // out of order within window
  win.accept(6); // advances window: valid range is [3..6]

  assert.throws(
    () => win.accept(3),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_REPLAY_DETECTED",
  );
  assert.throws(
    () => win.accept(6),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_REPLAY_DETECTED",
  );
  assert.throws(
    () => win.accept(2),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_REPLAY_DETECTED",
  );
  assert.throws(
    () => win.accept(0),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_REPLAY_DETECTED",
  );
});

test("Pairing code encodes, decodes, and rejects expired payloads", () => {
  const payload = {
    v: 1 as const,
    host: "192.168.1.42",
    port: 39417,
    pairToken: generatePairToken(),
    initialKeyB64: generateKeyB64(),
    macId: "mac-1",
    deviceName: "MacBook Pro",
    expiresAt: 20_000,
  };
  const code = encodePairingCode(payload);
  assert.deepEqual(decodePairingCode(code, 10_000), payload);

  assert.throws(
    () => decodePairingCode(code, 20_001),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_PAIRING_EXPIRED",
  );
  assert.throws(
    () => decodePairingCode("https://example.com", 10_000),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_INVALID_PAIRING_CODE",
  );
});

test("Mac and Mobile validators enforce P0 whitelist, clamping, and L3/L4 deny", () => {
  const read = validateMacMethodCall("mac.terminal.read", { terminalId: "t1", maxLines: 9999 });
  assert.equal(read.params.maxLines, 200);

  const send = validateMacMethodCall("mac.cli.agent.send", {
    sessionId: "orca_session_id:1234",
    text: "run tests",
    now: true,
  });
  assert.equal(send.params.now, true);

  for (const denied of ["mac.exec", "orca_exec", "mac.terminal.create", "mac.computer"]) {
    assert.throws(
      () => validateMacMethodCall(denied, {}),
      (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_RISK_TIER_DENIED",
    );
  }

  const tasks = validateMobileManagementCall("mobile.tasks.list", { offset: -5, limit: 100 });
  assert.deepEqual(tasks.params, { offset: 0, limit: 50 });

  const exportTrace = validateMobileManagementCall("mobile.tasks.exportTrace", { taskId: "task-export-1" });
  assert.deepEqual(exportTrace.params, { taskId: "task-export-1" });
  assert.throws(
    () => validateMobileManagementCall("mobile.tasks.exportTrace", { taskId: "   " }),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_INVALID_PARAMS",
  );

  const wsRead = validateMobileManagementCall("mobile.workspace.read", {
    path: ".looi-traces/t.json",
    maxBytes: 99_999_999,
  });
  assert.deepEqual(wsRead.params, {
    path: ".looi-traces/t.json",
    maxBytes: 256 * 1024,
  });

  const chunk = validateMobileManagementCall("mobile.workspace.readChunk", {
    path: "bundle.tgz",
    offset: 1024,
    length: 99_999_999,
    mode: "preview",
  });
  assert.deepEqual(chunk.params, {
    path: "bundle.tgz",
    offset: 1024,
    length: 4 * 1024 * 1024,
    mode: "preview",
  });
  assert.throws(
    () => validateMobileManagementCall("mobile.workspace.readChunk", { path: "a.txt", mode: "evil" }),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_INVALID_PARAMS",
  );

  assert.throws(
    () => validateWireFrame({ v: 2 }),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_INVALID_WIRE_FRAME",
  );
});

test("Mobile schedule management validators enforce schema and sandboxed precheck entries", () => {
  const created = validateMobileManagementCall("mobile.schedules.create", {
    id: "pr-watch",
    title: "Watch PR",
    prompt: "Check PR status",
    trigger: { kind: "interval", everySeconds: 300 },
    executionPolicy: "check_only",
    precheck: { kind: "script", entry: "check.py", runtime: "python3", timeoutSeconds: 15 },
    precheckScript: "print('{\"matched\": true}')",
    stopOnMatch: true,
  });
  assert.equal(created.method, "mobile.schedules.create");
  assert.equal((created.params.trigger as { everySeconds: number }).everySeconds, 300);

  const runs = validateMobileManagementCall("mobile.schedules.runs.list", { ruleId: "pr-watch", limit: 999 });
  assert.equal(runs.params.ruleId, "pr-watch");
  assert.equal(runs.params.limit, 200);

  const toggle = validateMobileManagementCall("mobile.schedules.setEnabled", { ruleId: "pr-watch", enabled: false });
  assert.equal(toggle.params.enabled, false);

  const updated = validateMobileManagementCall("mobile.schedules.update", {
    ruleId: "pr-watch",
    patch: { title: "Updated PR Watch", precheck: null },
  });
  assert.equal((updated.params.patch as { precheck: null }).precheck, null);

  assert.throws(
    () =>
      validateMobileManagementCall("mobile.schedules.create", {
        title: "Too fast",
        prompt: "p",
        trigger: { kind: "interval", everySeconds: 10 },
      }),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_INVALID_PARAMS",
  );

  assert.throws(
    () =>
      validateMobileManagementCall("mobile.schedules.create", {
        title: "Escape precheck",
        prompt: "p",
        trigger: { kind: "interval", everySeconds: 120 },
        precheck: { kind: "script", entry: "../escape.py" },
      }),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_INVALID_PARAMS",
  );

  assert.throws(
    () => validateMobileManagementCall("mobile.schedules.delete", { ruleId: "../bad" }),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_INVALID_PARAMS",
  );
});
