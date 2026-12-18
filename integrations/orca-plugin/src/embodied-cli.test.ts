import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, assert, test } from "orca/testing";
import { startWorkbenchWebServer, type WorkbenchWebServer } from "./workbench-server.js";

const execFileAsync = promisify(execFile);
const currentDir = path.dirname(fileURLToPath(import.meta.url));
const cliScriptPath = path.resolve(currentDir, "../bin/super-looi-bridge.mjs");

let activeServer: WorkbenchWebServer | undefined;

afterEach(async () => {
  if (activeServer) {
    await activeServer.close();
    activeServer = undefined;
  }
});

function makeSampleJpeg(markerByte: number): Buffer {
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, markerByte & 0xff, 0xaa, 0xbb, 0xff, 0xd9]);
}

test("WorkbenchWebServer removes legacy MJPEG endpoints (404) and transpiles WebRTC workbench modules cleanly", async () => {
  const server = await startWorkbenchWebServer({
    workbenchDir: path.resolve(currentDir, "workbench"),
    handleRpc: async () => ({ ok: true }),
  });
  activeServer = server;

  // Unauthenticated access to legacy MJPEG paths fails closed with 401.
  assert.equal((await fetch(`${server.baseUrl}/api/camera/stream`)).status, 401);
  assert.equal((await fetch(`${server.baseUrl}/api/camera/latest.jpg`)).status, 401);

  // Authenticated access to removed legacy MJPEG paths returns 404.
  const authHeaders = { Authorization: `Bearer ${server.authToken}` };
  assert.equal((await fetch(`${server.baseUrl}/api/camera/stream`, { headers: authHeaders })).status, 404);
  assert.equal((await fetch(`${server.baseUrl}/api/camera/latest.jpg`, { headers: authHeaders })).status, 404);

  // WebRTC workbench TypeScript modules transpile cleanly without type-only imports leaking to browser.
  const webrtcRes = await fetch(`${server.baseUrl}/webrtc-client.ts`, { headers: authHeaders });
  assert.equal(webrtcRes.status, 200);
  assert.ok((webrtcRes.headers.get("content-type") ?? "").includes("text/javascript"));
  const webrtcJs = await webrtcRes.text();
  assert.ok(webrtcJs.includes("export class EmbodiedWebRtcClient"));
  assert.equal(webrtcJs.includes("import type"), false);
  assert.equal(webrtcJs.includes("../generated/protocol.js"), false);
  assert.equal(webrtcJs.includes("../panel-contract.js"), false);

  const embodiedRes = await fetch(`${server.baseUrl}/views-embodied.ts`, { headers: authHeaders });
  assert.equal(embodiedRes.status, 200);
  const embodiedJs = await embodiedRes.text();
  assert.ok(embodiedJs.includes("renderEmbodiedView"));
  assert.equal(embodiedJs.includes("/api/camera/stream"), false);
});

test("super-looi-bridge CLI drives embodied status, camera snap, webrtc status/close, body controls, and IMU heading", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "looi-cli-e2e-"));
  const sampleJpeg = makeSampleJpeg(55);
  const rpcCalls: Array<{ name: string; input: unknown }> = [];

  try {
    const server = await startWorkbenchWebServer({
      workbenchDir: path.resolve(currentDir, "workbench"),
      handleRpc: async (name, input) => {
        rpcCalls.push({ name, input });
        const rec = (input ?? {}) as Record<string, unknown>;
        if (name === "mobile.embodied.status") {
          return {
            modeActive: true,
            foregroundActive: true,
            camera: { facing: "front", permission: "granted", hfovDeg: 68, latestCapturedAtMs: 123 },
            webrtc: {
              active: true,
              sessionId: "wb-live-1",
              state: "connected",
              facing: "front",
              maxDimension: 1280,
              maxFps: 30,
              audioReceive: true,
              audioSend: true,
              videoCodec: "video/H264",
              audioCodec: "audio/opus",
              dataChannelOpen: true,
              videoFramesSent: 120,
              audioFramesSent: 90,
              audioFramesReceived: 12,
              updatedAtMs: 123,
            },
            body: {
              available: true,
              connected: true,
              isDocked: true,
              simulation: false,
              supervisorState: "ready",
              headDegrees: 20,
              lightOn: false,
              lightBrightness: 0,
              powerStatus: null,
              cliffState: null,
              servoActive: false,
              servoExpiresAtMs: null,
            },
            motion: { availability: "available", headingDeg: 90, deltaDeg: 0, pitchDeg: 0, rollDeg: 0, monotonicMs: 100 },
            updatedAtMs: 123,
          };
        }
        if (name === "mobile.camera.capture") {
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
          };
        }
        if (name === "mobile.webrtc.close") {
          return {
            active: false,
            sessionId: null,
            state: "closed",
            facing: "front",
            maxDimension: 1280,
            maxFps: 30,
            audioReceive: false,
            audioSend: false,
            videoCodec: null,
            audioCodec: null,
            dataChannelOpen: false,
            videoFramesSent: 120,
            audioFramesSent: 90,
            audioFramesReceived: 12,
            updatedAtMs: Date.now(),
          };
        }
        if (name === "mobile.body.pulse") {
          if (rec.action === "backward" && rec.durationMs === 3333) {
            throw new Error("[stage=mobile.embodied.gate code=ERR_EMBODIED_MODE_INACTIVE] Mode off");
          }
          return {
            action: rec.action,
            status: "verified",
            headDegrees: rec.headDegrees ?? 20,
            lightOn: rec.action === "light_on" || rec.action === "light_set",
            lightBrightness: rec.brightness ?? 100,
          };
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
    activeServer = server;

    const discoveryPath = path.join(tmpDir, "orca-bridge.json");
    fs.writeFileSync(
      discoveryPath,
      JSON.stringify({
        version: 1,
        pid: process.pid,
        baseUrl: server.baseUrl,
        rpcUrl: `${server.baseUrl}/api/rpc`,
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

    // 1. embodied status returns pure MobileEmbodiedStatus (no legacy MJPEG localEndpoints).
    const status = await runCli("embodied", "status");
    assert.equal(status.modeActive, true);
    assert.equal(status.webrtc.state, "connected");
    assert.equal(status.localEndpoints, undefined);

    // 2. camera snap / capture calls mobile.camera.capture and saves JPEG to --out.
    const outJpg = path.join(tmpDir, "arm-view.jpg");
    const snap = await runCli("camera", "snap", "--facing", "front", "--dim", "640", "--out", outJpg);
    assert.equal(snap.savedTo, outJpg);
    assert.equal(snap.jpegBase64, undefined);
    assert.deepEqual(fs.readFileSync(outJpg), sampleJpeg);
    assert.equal(rpcCalls.some((c) => c.name === "mobile.camera.capture"), true);

    // 3. Removed legacy MJPEG camera stream subcommand fails cleanly.
    await assert.rejects(
      () => runCli("camera", "stream", "start"),
      (err: unknown) =>
        Boolean(err && typeof err === "object" && "stderr" in err && typeof err.stderr === "string" && err.stderr.includes("ERR_UNKNOWN_SUBCOMMAND")),
    );

    // 4. webrtc status & webrtc close.
    const rtcStatus = await runCli("webrtc", "status");
    assert.equal(rtcStatus.sessionId, "wb-live-1");
    assert.equal(rtcStatus.dataChannelOpen, true);

    const rtcClosed = await runCli("webrtc", "close", "--session", "wb-live-1", "--reason", "cli_test");
    assert.equal(rtcClosed.state, "closed");
    const closeCall = rpcCalls.find((c) => c.name === "mobile.webrtc.close");
    assert.deepEqual(closeCall?.input, { sessionId: "wb-live-1", reason: "cli_test" });

    // 5. body move, head, light, drive, stop, motion heading.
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

    // 6. Transparent error propagation on non-zero exit.
    await assert.rejects(
      () => runCli("body", "move", "backward", "--ms", "3333"),
      (err: unknown) =>
        Boolean(err && typeof err === "object" && "stderr" in err && typeof err.stderr === "string" && err.stderr.includes("ERR_EMBODIED_MODE_INACTIVE")),
    );
    assert.ok(rpcCalls.length >= 10);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
