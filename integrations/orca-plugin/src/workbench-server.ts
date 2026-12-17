import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import * as nodeModule from "node:module";
import type { Socket } from "node:net";
import path from "node:path";

import type { EmbodiedStreamHub } from "./embodied-stream.js";

function transpileWorkbenchTs(rawTs: string): string {
  const bunGlobal = (globalThis as unknown as {
    Bun?: {
      Transpiler?: new (opts: { loader: "ts" }) => { transformSync(code: string): string };
    };
  }).Bun;
  if (bunGlobal?.Transpiler) {
    return new bunGlobal.Transpiler({ loader: "ts" }).transformSync(rawTs);
  }
  const stripFn = (
    nodeModule as unknown as {
      stripTypeScriptTypes?: (code: string, opts?: { mode?: "strip" | "transform" }) => string;
    }
  ).stripTypeScriptTypes;
  if (typeof stripFn === "function") {
    return stripFn(rawTs, { mode: "transform" });
  }
  throw new Error(
    "[stage=workbench.asset.transpile code=ERR_TS_TRANSPILER_UNAVAILABLE] Neither Bun.Transpiler nor node:module.stripTypeScriptTypes is available",
  );
}

const MAX_RPC_BODY_BYTES = 8 * 1024 * 1024;
const SSE_KEEPALIVE_MS = 25_000;
const SESSION_COOKIE_NAME = "superlooi_wb";
const ALLOWED_TABS = new Set(["overview", "embodied", "tasks", "schedules", "memory", "workspace"]);
const SAFE_ASSET_NAME_RE = /^[A-Za-z0-9._-]+$/;

export type WorkbenchRpcHandler = (
  name: string,
  input: unknown,
  context: { surface: "editor" },
) => Promise<unknown>;

export interface WorkbenchWebServerOptions {
  readonly workbenchDir: string;
  readonly iconPath?: string;
  readonly handleRpc: WorkbenchRpcHandler;
  readonly cameraStream?: EmbodiedStreamHub;
  readonly host?: string;
  readonly port?: number;
}

export interface WorkbenchWebServer {
  readonly port: number;
  readonly baseUrl: string;
  readonly authUrl: string;
  readonly authToken: string;
  readonly cameraToken: string;
  buildAuthUrl(tab?: string): string;
  broadcast(event: string, payload: unknown): void;
  close(): Promise<void>;
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  for (const part of header.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key) out.set(key, val);
  }
  return out;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendText(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(text);
}

async function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error(`[stage=workbench.rpc.body code=ERR_PAYLOAD_TOO_LARGE] RPC body exceeds ${maxBytes} bytes`);
        (err as unknown as { status: number; code: string }).status = 413;
        (err as unknown as { status: number; code: string }).code = "too_large";
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

function isAllowedHost(hostHeader: string | undefined, bindHost: string, port: number): boolean {
  if (!hostHeader) return false;
  if (hostHeader === `127.0.0.1:${port}` || hostHeader === `localhost:${port}`) return true;
  if (bindHost === "::1" && hostHeader === `[::1]:${port}`) return true;
  return false;
}

function isAllowedOrigin(origin: string | undefined, bindHost: string, port: number): boolean {
  if (!origin) return true;
  if (origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`) return true;
  if (bindHost === "::1" && origin === `http://[::1]:${port}`) return true;
  return false;
}

export async function startWorkbenchWebServer(
  options: WorkbenchWebServerOptions,
): Promise<WorkbenchWebServer> {
  const bindHost = options.host ?? "127.0.0.1";
  if (bindHost !== "127.0.0.1" && bindHost !== "::1") {
    throw new Error(
      `[stage=workbench.server.bind code=ERR_NON_LOOPBACK_HOST] Workbench web server must bind to loopback (127.0.0.1 or ::1), got ${bindHost}`,
    );
  }

  const workbenchRoot = path.resolve(options.workbenchDir);
  const authToken = randomBytes(32).toString("hex");
  const cameraToken = randomBytes(32).toString("hex");
  const sessionCookie = randomBytes(32).toString("hex");
  const tsCache = new Map<string, { mtimeMs: number; code: string }>();
  const sseClients = new Set<ServerResponse>();
  const sockets = new Set<Socket>();
  let actualPort = 0;

  const isAuthorized = (req: IncomingMessage): boolean => {
    const cookieVal = parseCookies(req.headers.cookie).get(SESSION_COOKIE_NAME);
    if (cookieVal && safeEqual(cookieVal, sessionCookie)) return true;
    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
      const token = authHeader.slice("Bearer ".length).trim();
      if (token && safeEqual(token, authToken)) return true;
    }
    return false;
  };

  const isCameraAuthorized = (req: IncomingMessage, parsedUrl: URL): boolean => {
    if (isAuthorized(req)) return true;
    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
      const token = authHeader.slice("Bearer ".length).trim();
      if (token && safeEqual(token, cameraToken)) return true;
    }
    const queryToken = parsedUrl.searchParams.get("token") ?? "";
    if (queryToken && safeEqual(queryToken, cameraToken)) return true;
    return false;
  };

  const handleAsset = async (res: ServerResponse, fileName: string): Promise<void> => {
    if (
      !SAFE_ASSET_NAME_RE.test(fileName) ||
      fileName === "." ||
      fileName === ".." ||
      fileName.endsWith(".test.ts") ||
      fileName.endsWith(".test.js")
    ) {
      sendText(res, 404, "Not found");
      return;
    }
    const ext = path.extname(fileName).toLowerCase();
    if (ext !== ".css" && ext !== ".ts" && ext !== ".js") {
      sendText(res, 404, "Not found");
      return;
    }

    const fullPath = path.resolve(workbenchRoot, fileName);
    if (!fullPath.startsWith(workbenchRoot + path.sep)) {
      sendText(res, 403, "Forbidden");
      return;
    }

    let stat;
    try {
      stat = await fs.stat(fullPath);
    } catch {
      sendText(res, 404, "Not found");
      return;
    }
    if (!stat.isFile()) {
      sendText(res, 404, "Not found");
      return;
    }

    if (ext === ".css") {
      const content = await fs.readFile(fullPath, "utf8");
      res.writeHead(200, { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "no-store" });
      res.end(content);
      return;
    }

    if (ext === ".js") {
      const content = await fs.readFile(fullPath, "utf8");
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" });
      res.end(content);
      return;
    }

    const cached = tsCache.get(fullPath);
    let jsCode: string;
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      jsCode = cached.code;
    } else {
      const rawTs = await fs.readFile(fullPath, "utf8");
      jsCode = transpileWorkbenchTs(rawTs);
      tsCache.set(fullPath, { mtimeMs: stat.mtimeMs, code: jsCode });
    }
    res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" });
    res.end(jsCode);
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      if (!isAllowedHost(req.headers.host, bindHost, actualPort)) {
        sendText(res, 403, "[stage=workbench.server.host code=ERR_INVALID_HOST] Invalid Host header");
        return;
      }

      const method = req.method ?? "GET";
      const parsedUrl = new URL(req.url ?? "/", `http://127.0.0.1:${actualPort}`);
      const pathname = parsedUrl.pathname;

      if (method === "GET" && pathname === "/auth") {
        const token = parsedUrl.searchParams.get("token") ?? "";
        if (!token || !safeEqual(token, authToken)) {
          sendText(res, 403, "[stage=workbench.auth code=ERR_INVALID_TOKEN] Invalid workbench auth token");
          return;
        }
        const rawTab = parsedUrl.searchParams.get("tab") ?? "";
        const location = ALLOWED_TABS.has(rawTab) ? `/?tab=${rawTab}` : "/";
        res.writeHead(302, {
          "Set-Cookie": `${SESSION_COOKIE_NAME}=${sessionCookie}; HttpOnly; SameSite=Strict; Path=/`,
          "Cache-Control": "no-store",
          Location: location,
        });
        res.end();
        return;
      }

      const isCameraPath = pathname === "/api/camera/stream" || pathname === "/api/camera/latest.jpg";
      const authed = isCameraPath ? isCameraAuthorized(req, parsedUrl) : isAuthorized(req);
      if (!authed) {
        if (pathname.startsWith("/api/")) {
          sendJson(res, 401, {
            ok: false,
            error: {
              code: "unauthorized",
              message: "[stage=workbench.auth code=ERR_UNAUTHORIZED] Missing or invalid workbench session",
            },
          });
        } else {
          sendText(res, 401, "[stage=workbench.auth code=ERR_UNAUTHORIZED] Missing or invalid workbench session");
        }
        return;
      }

      if (method === "GET" && pathname === "/") {
        const html = await fs.readFile(path.join(workbenchRoot, "index.html"), "utf8");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(html);
        return;
      }

      if (method === "GET" && pathname === "/favicon.png") {
        if (!options.iconPath) {
          sendText(res, 404, "Not found");
          return;
        }
        try {
          const icon = await fs.readFile(options.iconPath);
          res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=300" });
          res.end(icon);
        } catch {
          sendText(res, 404, "Not found");
        }
        return;
      }

      if (method === "GET" && pathname === "/api/camera/stream") {
        if (!options.cameraStream) {
          sendText(res, 503, "[stage=workbench.camera.stream code=ERR_CAMERA_STREAM_UNAVAILABLE] Camera stream hub is unavailable");
          return;
        }
        options.cameraStream.attachMjpegClient(req, res);
        return;
      }

      if (method === "GET" && pathname === "/api/camera/latest.jpg") {
        const rawFacing = parsedUrl.searchParams.get("facing");
        if (rawFacing !== null && rawFacing !== "front" && rawFacing !== "back") {
          sendText(
            res,
            400,
            `[stage=workbench.camera.latest code=ERR_INVALID_PARAMS] Invalid facing "${rawFacing}"; expected "front" or "back"`,
          );
          return;
        }
        const rawDimParam = parsedUrl.searchParams.get("maxDimension");
        let requestedDim: 320 | 640 | 1280 | undefined;
        if (rawDimParam !== null) {
          const parsedDim = Number(rawDimParam);
          if (parsedDim !== 320 && parsedDim !== 640 && parsedDim !== 1280) {
            sendText(
              res,
              400,
              `[stage=workbench.camera.latest code=ERR_INVALID_PARAMS] Invalid maxDimension "${rawDimParam}"; expected 320, 640, or 1280`,
            );
            return;
          }
          requestedDim = parsedDim;
        }

        const forceCapture = parsedUrl.searchParams.get("capture") === "1";
        let frame = forceCapture ? null : (options.cameraStream?.getLatestFrame() ?? null);
        if (
          frame &&
          ((rawFacing !== null && frame.facing !== rawFacing) ||
            (requestedDim !== undefined && Math.max(frame.width, frame.height) !== requestedDim))
        ) {
          frame = null;
        }

        if (forceCapture) {
          try {
            await options.handleRpc(
              "mobile.camera.capture",
              {
                ...(rawFacing !== null ? { facing: rawFacing } : {}),
                ...(requestedDim !== undefined ? { maxDimension: requestedDim } : {}),
              },
              { surface: "editor" },
            );
            frame = options.cameraStream?.getLatestFrame() ?? null;
          } catch (error) {
            sendText(
              res,
              502,
              error instanceof Error ? error.message : String(error),
            );
            return;
          }
        }
        if (!frame) {
          sendText(res, 404, "[stage=workbench.camera.latest code=ERR_NO_CAMERA_FRAME] No matching camera frame buffered yet");
          return;
        }
        res.writeHead(200, {
          "Content-Type": "image/jpeg",
          "Cache-Control": "no-store",
          "Content-Length": frame.jpeg.byteLength,
          "X-Frame-Seq": String(frame.seq),
          "X-Frame-Facing": frame.facing,
          "X-Frame-Width": String(frame.width),
          "X-Frame-Height": String(frame.height),
          "X-Frame-Captured-At": String(frame.capturedAtMs),
        });
        res.end(frame.jpeg);
        return;
      }

      if (method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.flushHeaders?.();
        res.write(": connected\n\n");
        sseClients.add(res);
        const cleanup = () => {
          sseClients.delete(res);
        };
        req.on("close", cleanup);
        res.on("close", cleanup);
        return;
      }

      if (method === "POST" && pathname === "/api/rpc") {
        if (!isAllowedOrigin(req.headers.origin, bindHost, actualPort)) {
          sendJson(res, 403, {
            ok: false,
            error: {
              code: "forbidden",
              message: "[stage=workbench.rpc.origin code=ERR_INVALID_ORIGIN] Forbidden Origin header",
            },
          });
          return;
        }

        let bodyText: string;
        try {
          bodyText = await readRequestBody(req, MAX_RPC_BODY_BYTES);
        } catch (error) {
          const errObj = error as { status?: number; code?: string; message?: string };
          sendJson(res, errObj.status ?? 400, {
            ok: false,
            error: {
              code: errObj.code ?? "invalid_request",
              message: errObj.message ?? String(error),
            },
          });
          return;
        }

        let payload: { name?: unknown; input?: unknown };
        try {
          payload = JSON.parse(bodyText) as { name?: unknown; input?: unknown };
        } catch (error) {
          sendJson(res, 400, {
            ok: false,
            error: {
              code: "invalid_params",
              message: `[stage=workbench.rpc.parse code=ERR_INVALID_PARAMS] ${error instanceof Error ? error.message : String(error)}`,
            },
          });
          return;
        }

        if (!payload || typeof payload.name !== "string" || !payload.name) {
          sendJson(res, 400, {
            ok: false,
            error: {
              code: "invalid_params",
              message: "[stage=workbench.rpc.validate code=ERR_INVALID_PARAMS] RPC payload requires a non-empty name string",
            },
          });
          return;
        }

        try {
          const output = await options.handleRpc(payload.name, payload.input, { surface: "editor" });
          sendJson(res, 200, { ok: true, output: output ?? null });
        } catch (error) {
          const code =
            error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
              ? (error as { code: string }).code
              : "action_failed";
          const message = error instanceof Error ? error.message : String(error);
          sendJson(res, code === "invalid_params" ? 400 : 500, {
            ok: false,
            error: { code, message },
          });
        }
        return;
      }

      if (method === "GET" && pathname.startsWith("/") && !pathname.slice(1).includes("/")) {
        await handleAsset(res, pathname.slice(1));
        return;
      }

      sendText(res, 404, "Not found");
    })().catch((error) => {
      if (!res.headersSent) {
        sendText(res, 500, `[stage=workbench.server.internal code=ERR_INTERNAL] ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once("error", onError);
    server.listen(options.port ?? 0, bindHost, () => {
      server.off("error", onError);
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("[stage=workbench.server.listen code=ERR_ADDR_UNAVAILABLE] Unable to resolve bound port"));
        return;
      }
      actualPort = addr.port;
      resolve();
    });
  });

  const keepaliveTimer = setInterval(() => {
    for (const client of sseClients) {
      if (client.destroyed || client.writableEnded) {
        sseClients.delete(client);
        continue;
      }
      try {
        client.write(": ping\n\n");
      } catch {
        sseClients.delete(client);
      }
    }
  }, SSE_KEEPALIVE_MS);
  keepaliveTimer.unref();

  const hostForUrl = bindHost === "::1" ? "[::1]" : bindHost;
  const baseUrl = `http://${hostForUrl}:${actualPort}`;
  const buildAuthUrl = (tab?: string): string => {
    const tabParam = tab && ALLOWED_TABS.has(tab) ? `&tab=${encodeURIComponent(tab)}` : "";
    return `${baseUrl}/auth?token=${encodeURIComponent(authToken)}${tabParam}`;
  };

  return {
    port: actualPort,
    baseUrl,
    authUrl: buildAuthUrl(),
    authToken,
    cameraToken,
    buildAuthUrl,
    broadcast(event: string, payload: unknown) {
      const frame = `event: ${event}\ndata: ${JSON.stringify(payload ?? null)}\n\n`;
      for (const client of sseClients) {
        if (client.destroyed || client.writableEnded) {
          sseClients.delete(client);
          continue;
        }
        try {
          client.write(frame);
        } catch {
          sseClients.delete(client);
        }
      }
    },
    async close() {
      clearInterval(keepaliveTimer);
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      options.cameraStream?.closeAllClients();
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      sockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
