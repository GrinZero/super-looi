import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { EmbodiedStreamHub } from "./embodied-stream.js";
import { startWorkbenchWebServer } from "./workbench-server.js";

const execFileAsync = promisify(execFile);
const currentDir = path.dirname(fileURLToPath(import.meta.url));
const cliScriptPath = path.resolve(currentDir, "../bin/super-looi-bridge.mjs");

function makeSampleJpeg(markerByte: number): Buffer {
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, markerByte & 0xff, 0xaa, 0xbb, 0xff, 0xd9]);
}

test("WorkbenchWebServer isolates read-only cameraToken from RPC authToken and serves live MJPEG / latest.jpg", async (t) => {
  const hub = new EmbodiedStreamHub();
  const captures: Array<Record<string, unknown>> = [];

  const server = await startWorkbenchWebServer({
    workbenchDir: path.resolve(currentDir, "workbench"),
    cameraStream: hub,
    handleRpc: async (name, input) => {
      if (name === "mobile.camera.capture") {
        const rec = (input ?? {}) as Record<string, unknown>;
        captures.push(rec);
        const facing = rec.facing === "back" ? "back" : "front";
        const dim = rec.maxDimension === 1280 ? 1280 : rec.maxDimension === 320 ? 320 : 640;
        const jpeg = makeSampleJpeg(facing === "back" ? 88 : 77);
        const frame = {
          seq: captures.length,
          facing,
          width: dim,
          height: Math.round(dim * 0.75),
          capturedAtMs: Date.now(),
          jpegBase64: jpeg.toString("base64"),
          byteLength: jpeg.byteLength,
          faces: [],
        };
        hub.ingestFrame(frame);
        return frame;
      }
      return { ok: true };
    },
  });
  t.after(() => server.close());

  assert.notEqual(server.cameraToken, server.authToken);

  // Unauthenticated access and main authToken query param are rejected on camera endpoints.
  const unauth = await fetch(`${server.baseUrl}/api/camera/latest.jpg`);
  assert.equal(unauth.status, 401);
  const wrongQueryToken = await fetch(
    `${server.baseUrl}/api/camera/latest.jpg?token=${encodeURIComponent(server.authToken)}`,
  );
  assert.equal(wrongQueryToken.status, 401);

  // Read-only cameraToken MUST NOT be accepted on /api/rpc.
  const rpcWithCameraToken = await fetch(`${server.baseUrl}/api/rpc`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${server.cameraToken}`,
    },
    body: JSON.stringify({ name: "bridge.state" }),
  });
  assert.equal(rpcWithCameraToken.status, 401);

  // Invalid facing returns 400.
  const badFacing = await fetch(
    `${server.baseUrl}/api/camera/latest.jpg?facing=side&token=${encodeURIComponent(server.cameraToken)}`,
  );
  assert.equal(badFacing.status, 400);

  // Empty buffer returns 404 unless ?capture=1 is requested.
  const missing = await fetch(
    `${server.baseUrl}/api/camera/latest.jpg?token=${encodeURIComponent(server.cameraToken)}`,
  );
  assert.equal(missing.status, 404);

  // ?capture=1 triggers on-demand capture and returns JPEG bytes.
  const onDemandFront = await fetch(
    `${server.baseUrl}/api/camera/latest.jpg?capture=1&token=${encodeURIComponent(server.cameraToken)}`,
  );
  assert.equal(onDemandFront.status, 200);
  assert.equal(onDemandFront.headers.get("content-type"), "image/jpeg");
  assert.equal(onDemandFront.headers.get("x-frame-facing"), "front");
  assert.deepEqual(Buffer.from(await onDemandFront.arrayBuffer()), makeSampleJpeg(77));

  // ?capture=1&facing=back always captures fresh even when front frame is cached.
  const onDemandBack = await fetch(
    `${server.baseUrl}/api/camera/latest.jpg?capture=1&facing=back&token=${encodeURIComponent(server.cameraToken)}`,
  );
  assert.equal(onDemandBack.status, 200);
  assert.equal(onDemandBack.headers.get("x-frame-facing"), "back");
  assert.deepEqual(Buffer.from(await onDemandBack.arrayBuffer()), makeSampleJpeg(88));
  assert.equal(captures.length, 2);

  // Connect MJPEG stream with cameraToken and verify multipart frames are delivered live.
  const ac = new AbortController();
  const streamRes = await fetch(
    `${server.baseUrl}/api/camera/stream?token=${encodeURIComponent(server.cameraToken)}`,
    { signal: ac.signal },
  );
  assert.equal(streamRes.status, 200);
  assert.match(streamRes.headers.get("content-type") ?? "", /multipart\/x-mixed-replace; boundary=superlooiframe/);

  const reader = streamRes.body!.getReader();
  const firstChunk = await reader.read();
  assert.equal(firstChunk.done, false);
  const firstBuf = Buffer.from(firstChunk.value!);
  assert.ok(firstBuf.includes(Buffer.from("--superlooiframe\r\n")));
  assert.ok(firstBuf.includes(makeSampleJpeg(88)));

  const secondJpeg = makeSampleJpeg(99);
  hub.ingestFrame({
    seq: 3,
    facing: "front",
    width: 640,
    height: 480,
    capturedAtMs: Date.now(),
    jpegBase64: secondJpeg.toString("base64"),
    byteLength: secondJpeg.byteLength,
    faces: [],
  });
  const secondChunk = await reader.read();
  assert.equal(secondChunk.done, false);
  assert.ok(Buffer.from(secondChunk.value!).includes(secondJpeg));
  ac.abort();
});

test("super-looi-bridge CLI drives embodied status, camera snap/stream, body controls, and IMU heading end-to-end", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "looi-cli-e2e-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const sampleJpeg = makeSampleJpeg(55);
  const hub = new EmbodiedStreamHub();
  const rpcCalls: Array<{ name: string; input: unknown }> = [];

  const server = await startWorkbenchWebServer({
    workbenchDir: path.resolve(currentDir, "workbench"),
    cameraStream: hub,
    handleRpc: async (name, input) => {
      rpcCalls.push({ name, input });
      const rec = (input ?? {}) as Record<string, unknown>;
      if (name === "mobile.embodied.status") {
        return {
          modeActive: true,
          foregroundActive: true,
          camera: { active: true, facing: "front", maxDimension: 640, maxFps: 5, permission: "granted", hfovDeg: 68, framesSent: 2, latestSeq: 2, latestCapturedAtMs: 123 },
          body: { available: true, connected: true, isDocked: true, simulation: false, supervisorState: "ready", headDegrees: 20, lightOn: false, lightBrightness: 0, powerStatus: null, cliffState: null, servoActive: false, servoExpiresAtMs: null },
          motion: { availability: "available", headingDeg: 90, deltaDeg: 0, pitchDeg: 0, rollDeg: 0, monotonicMs: 100 },
          updatedAtMs: 123,
        };
      }
      if (name === "mobile.camera.latest") {
        return {
          seq: 5,
          facing: rec.facing ?? "front",
          width: 640,
          height: 480,
          capturedAtMs: 456,
          hfovDeg: 68,
          jpegBase64: sampleJpeg.toString("base64"),
          byteLength: sampleJpeg.byteLength,
          faces: [],
          fromCache: rec.fresh !== true,
        };
      }
      if (name === "mobile.camera.stream.start") {
        return { active: true, facing: rec.facing ?? "front", maxDimension: rec.maxDimension ?? 640, maxFps: rec.maxFps ?? 5 };
      }
      if (name === "mobile.camera.stream.stop") {
        return { active: false, facing: "front", maxDimension: 640, maxFps: 5 };
      }
      if (name === "mobile.body.pulse") {
        if (rec.action === "backward" && rec.durationMs === 3333) {
          throw new Error("[stage=mobile.embodied.gate code=ERR_EMBODIED_MODE_INACTIVE] Mode off");
        }
        return { action: rec.action, status: "verified", headDegrees: rec.headDegrees ?? 20, lightOn: rec.action === "light_on" || rec.action === "light_set", lightBrightness: rec.brightness ?? 100 };
      }
      if (name === "mobile.body.servo.drive") {
        return { active: true, speed: rec.speed, turn: rec.turn, ttlMs: rec.ttlMs ?? 600, expiresAtMs: Date.now() + 600 };
      }
      if (name === "mobile.body.stop") {
        return { stopped: true, servoReleased: true, stoppedAtMs: Date.now() };
      }
      if (name === "mobile.motion.heading") {
        return { availability: "available", headingDeg: rec.resetHeadingDeg ?? 45, deltaDeg: 1.5, pitchDeg: 0, rollDeg: 0, monotonicMs: 200 };
      }
      return {};
    },
  });
  t.after(() => server.close());

  const discoveryPath = path.join(tmpDir, "orca-bridge.json");
  fs.writeFileSync(
    discoveryPath,
    JSON.stringify({
      version: 1,
      pid: process.pid,
      baseUrl: server.baseUrl,
      rpcUrl: `${server.baseUrl}/api/rpc`,
      cameraStreamUrl: `${server.baseUrl}/api/camera/stream`,
      cameraLatestUrl: `${server.baseUrl}/api/camera/latest.jpg`,
      cameraToken: server.cameraToken,
      token: server.authToken,
      startedAt: Date.now(),
    }),
  );

  const runCli = async (...args: string[]) => {
    const { stdout } = await execFileAsync(process.execPath, [cliScriptPath, ...args], {
      env: { ...process.env, SUPER_LOOI_BRIDGE_INFO_PATH: discoveryPath },
    });
    return JSON.parse(stdout);
  };

  // 1. embodied status returns cameraToken-authenticated URLs (never authToken).
  const status = await runCli("embodied", "status");
  assert.equal(status.modeActive, true);
  assert.ok(status.localEndpoints.cameraStreamUrl.includes(encodeURIComponent(server.cameraToken)));
  assert.ok(!status.localEndpoints.cameraStreamUrl.includes(server.authToken));

  // 2. camera snap saves JPEG to --out and returns metadata without huge base64 blob.
  const outJpg = path.join(tmpDir, "arm-view.jpg");
  const snap = await runCli("camera", "snap", "--facing", "front", "--dim", "640", "--fresh", "--out", outJpg);
  assert.equal(snap.savedTo, outJpg);
  assert.equal(snap.fromCache, false);
  assert.equal(snap.jpegBase64, undefined);
  assert.deepEqual(fs.readFileSync(outJpg), sampleJpeg);

  // 3. camera stream start/stop.
  const started = await runCli("camera", "stream", "start", "--fps", "10");
  assert.equal(started.stream.active, true);
  assert.equal(started.stream.maxFps, 10);
  assert.ok(started.streamUrl.includes(encodeURIComponent(server.cameraToken)));

  const stopped = await runCli("camera", "stream", "stop");
  assert.equal(stopped.active, false);

  // 4. body move, head, light, drive, stop, motion heading.
  const moved = await runCli("body", "move", "forward", "--ms", "450");
  assert.equal(moved.action, "forward");

  const head = await runCli("body", "head", "35");
  assert.equal(head.headDegrees, 35);

  const light = await runCli("body", "light", "on", "--brightness", "80");
  assert.equal(light.lightBrightness, 80);

  const drive = await runCli("body", "drive", "--speed", "40", "--turn", "-15", "--ttl", "500");
  assert.equal(drive.active, true);
  assert.equal(drive.speed, 40);

  const stop = await runCli("body", "stop");
  assert.equal(stop.stopped, true);

  const heading = await runCli("motion", "heading", "--reset", "0");
  assert.equal(heading.headingDeg, 0);

  // 5. Transparent error propagation on non-zero exit.
  await assert.rejects(
    () => runCli("body", "move", "backward", "--ms", "3333"),
    (err: { stderr?: string }) => typeof err.stderr === "string" && err.stderr.includes("ERR_EMBODIED_MODE_INACTIVE"),
  );
  assert.ok(rpcCalls.length >= 10);
});
