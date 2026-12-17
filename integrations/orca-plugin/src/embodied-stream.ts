import type { IncomingMessage, ServerResponse } from "node:http";
import type { EmbodiedCameraFace, EmbodiedCameraFacing, MobileCameraFrameResult } from "./generated/protocol.js";

const MJPEG_BOUNDARY = "superlooiframe";
const MAX_MJPEG_CLIENTS = 16;

export interface CachedCameraFrame {
  readonly seq: number;
  readonly facing: EmbodiedCameraFacing;
  readonly width: number;
  readonly height: number;
  readonly capturedAtMs: number;
  readonly hfovDeg?: number;
  readonly jpeg: Buffer;
  readonly jpegBase64: string;
  readonly byteLength: number;
  readonly faces: readonly EmbodiedCameraFace[];
  readonly receivedAtMs: number;
}

function buildMjpegChunk(jpeg: Buffer): Buffer {
  const header = Buffer.from(
    `--${MJPEG_BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.byteLength}\r\n\r\n`,
    "ascii",
  );
  const footer = Buffer.from("\r\n", "ascii");
  return Buffer.concat([header, jpeg, footer]);
}

function parseFramePayload(raw: Record<string, unknown>): CachedCameraFrame | null {
  if (
    typeof raw.seq !== "number" ||
    !Number.isFinite(raw.seq) ||
    (raw.facing !== "front" && raw.facing !== "back") ||
    typeof raw.width !== "number" ||
    typeof raw.height !== "number" ||
    typeof raw.capturedAtMs !== "number" ||
    typeof raw.jpegBase64 !== "string" ||
    !raw.jpegBase64
  ) {
    return null;
  }
  const jpeg = Buffer.from(raw.jpegBase64, "base64");
  if (jpeg.byteLength === 0) return null;
  const faces = Array.isArray(raw.faces) ? (raw.faces as EmbodiedCameraFace[]) : [];
  return {
    seq: raw.seq,
    facing: raw.facing,
    width: raw.width,
    height: raw.height,
    capturedAtMs: raw.capturedAtMs,
    ...(typeof raw.hfovDeg === "number" && Number.isFinite(raw.hfovDeg) ? { hfovDeg: raw.hfovDeg } : {}),
    jpeg,
    jpegBase64: raw.jpegBase64,
    byteLength: jpeg.byteLength,
    faces,
    receivedAtMs: Date.now(),
  };
}

/**
 * Buffers the latest JPEG frame from the mobile camera bridge and fans out
 * live MJPEG HTTP streams to desktop viewers (Orca Workbench, OpenCV, scripts).
 */
export class EmbodiedStreamHub {
  private latestFrame: CachedCameraFrame | null = null;
  private readonly mjpegClients = new Set<ServerResponse>();

  ingestFrame(rawPayload: Record<string, unknown> | MobileCameraFrameResult): CachedCameraFrame | null {
    const parsed = parseFramePayload(rawPayload as Record<string, unknown>);
    if (!parsed) return null;
    this.latestFrame = parsed;
    if (this.mjpegClients.size > 0) {
      const chunk = buildMjpegChunk(parsed.jpeg);
      for (const client of this.mjpegClients) {
        if (client.destroyed || client.writableEnded) {
          this.mjpegClients.delete(client);
          continue;
        }
        // Drop frame for slow clients whose socket buffer is still backpressured.
        if (client.writableNeedDrain) {
          continue;
        }
        try {
          client.write(chunk);
        } catch {
          this.mjpegClients.delete(client);
        }
      }
    }
    return parsed;
  }

  getLatestFrame(): CachedCameraFrame | null {
    return this.latestFrame;
  }

  getClientCount(): number {
    return this.mjpegClients.size;
  }

  attachMjpegClient(req: IncomingMessage, res: ServerResponse): void {
    if (this.mjpegClients.size >= MAX_MJPEG_CLIENTS) {
      res.writeHead(429, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(
        `[stage=workbench.camera.stream code=ERR_TOO_MANY_STREAM_CLIENTS] Too many active MJPEG stream clients (max ${MAX_MJPEG_CLIENTS})`,
      );
      return;
    }
    res.writeHead(200, {
      "Content-Type": `multipart/x-mixed-replace; boundary=${MJPEG_BOUNDARY}`,
      "Cache-Control": "no-store, no-cache, must-revalidate",
      Pragma: "no-cache",
      Connection: "keep-alive",
    });
    res.flushHeaders?.();
    this.mjpegClients.add(res);
    const cleanup = () => {
      this.mjpegClients.delete(res);
    };
    req.on("close", cleanup);
    req.on("error", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
    if (this.latestFrame) {
      try {
        res.write(buildMjpegChunk(this.latestFrame.jpeg));
      } catch {
        this.mjpegClients.delete(res);
        return;
      }
    }
  }

  clear(): void {
    this.latestFrame = null;
  }

  closeAllClients(): void {
    this.latestFrame = null;
    for (const client of this.mjpegClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    this.mjpegClients.clear();
  }
}
