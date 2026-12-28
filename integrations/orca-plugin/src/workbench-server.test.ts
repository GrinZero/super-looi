import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, assert, test } from "orca/testing";
import { startWorkbenchWebServer, type WorkbenchWebServer } from "./workbench-server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKBENCH_DIR = path.resolve(__dirname, "workbench");
const ICON_PATH = path.resolve(__dirname, "../assets/icon.png");

let server: WorkbenchWebServer | undefined;

afterEach(async () => {
  if (server) {
    await server.close();
    server = undefined;
  }
});

function extractCookie(setCookieHeader: string | null): string {
  assert.ok(setCookieHeader, "Expected Set-Cookie header");
  const pair = setCookieHeader.split(";")[0] ?? "";
  assert.ok(pair.startsWith("superlooi_wb="));
  assert.ok(setCookieHeader.includes("HttpOnly"));
  assert.ok(setCookieHeader.includes("SameSite=Strict"));
  return pair;
}

function rawHttpGet(port: number, rawPath: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: rawPath, method: "GET", headers: { Host: `127.0.0.1:${port}`, ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("workbench web server enforces loopback, auth cookie exchange, TS transform, RPC origin check, and SSE broadcast", async () => {
  await assert.rejects(
    startWorkbenchWebServer({
      workbenchDir: WORKBENCH_DIR,
      host: "0.0.0.0",
      handleRpc: async () => null,
    }),
    /ERR_NON_LOOPBACK_HOST/,
  );

  server = await startWorkbenchWebServer({
    workbenchDir: WORKBENCH_DIR,
    iconPath: ICON_PATH,
    handleRpc: async (name, input, context) => {
      if (name === "bad.params") {
        const err = new Error("[stage=test.rpc code=ERR_INVALID_PARAMS] invalid input");
        (err as unknown as { code: string }).code = "invalid_params";
        throw err;
      }
      if (name === "boom") {
        throw new Error("[stage=test.boom code=ERR_BOOM] exploded");
      }
      return { name, input, surface: context.surface };
    },
  });

  // Unauthenticated requests fail closed with 401
  assert.equal((await fetch(`${server.baseUrl}/`)).status, 401);
  assert.equal((await fetch(`${server.baseUrl}/api/events`)).status, 401);
  assert.equal(
    (await fetch(`${server.baseUrl}/api/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "ping" }),
    })).status,
    401,
  );

  // Wrong token returns 403
  const badAuth = await fetch(`${server.baseUrl}/auth?token=wrong`, { redirect: "manual" });
  assert.equal(badAuth.status, 403);

  // Valid token sets HttpOnly cookie and redirects with ?tab=tasks
  const authRes = await fetch(server.buildAuthUrl("tasks"), { redirect: "manual" });
  assert.equal(authRes.status, 302);
  assert.equal(authRes.headers.get("location"), "/?tab=tasks");
  const cookie = extractCookie(authRes.headers.get("set-cookie"));

  // Serve HTML, favicon, CSS, and stripped TS modules cleanly
  const htmlRes = await fetch(`${server.baseUrl}/`, { headers: { Cookie: cookie } });
  assert.equal(htmlRes.status, 200);
  assert.ok((htmlRes.headers.get("content-type") ?? "").includes("text/html"));

  const cssRes = await fetch(`${server.baseUrl}/tokens.css`, { headers: { Cookie: cookie } });
  assert.equal(cssRes.status, 200);
  assert.ok((cssRes.headers.get("content-type") ?? "").includes("text/css"));

  const iconRes = await fetch(`${server.baseUrl}/favicon.png`, { headers: { Cookie: cookie } });
  assert.equal(iconRes.status, 200);
  assert.equal(iconRes.headers.get("content-type"), "image/png");

  for (const image of ["phone-rain.webp", "phone-timer.webp"]) {
    const res = await fetch(`${server.baseUrl}/${image}`, { headers: { Cookie: cookie } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/webp");
  }

  const mainRes = await fetch(`${server.baseUrl}/main.ts`, { headers: { Cookie: cookie } });
  assert.equal(mainRes.status, 200);
  assert.ok((mainRes.headers.get("content-type") ?? "").includes("text/javascript"));
  const mainJs = await mainRes.text();
  assert.ok(mainJs.includes("createBrowserHostApi"));
  assert.equal(mainJs.includes("import type"), false);

  const syncRes = await fetch(`${server.baseUrl}/sync.ts`, { headers: { Cookie: cookie } });
  assert.equal(syncRes.status, 200);
  const syncJs = await syncRes.text();
  assert.equal(syncJs.includes("../panel-contract.js"), false);
  assert.equal(syncJs.includes("../generated/protocol.js"), false);
  assert.ok(syncJs.includes("export class WorkbenchController"));

  for (const modName of ["virtual-code-viewer.ts", "json-summary.ts", "views-workspace.ts"]) {
    const modRes = await fetch(`${server.baseUrl}/${modName}`, { headers: { Cookie: cookie } });
    assert.equal(modRes.status, 200, `${modName} should be served cleanly`);
    const modJs = await modRes.text();
    assert.equal(modJs.includes("../generated/protocol.js"), false, `${modName} must not import protocol at runtime`);
  }

  // Path traversal & test files rejected
  assert.equal((await rawHttpGet(server.port, "/../worker.ts", { Cookie: cookie })).status, 404);
  assert.equal((await fetch(`${server.baseUrl}/%2e%2e/worker.ts`, { headers: { Cookie: cookie } })).status, 404);
  assert.equal((await fetch(`${server.baseUrl}/workbench.test.ts`, { headers: { Cookie: cookie } })).status, 404);

  // RPC dispatch + error preservation + cross-origin guard
  const rpcOk = await fetch(`${server.baseUrl}/api/rpc`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json", Origin: server.baseUrl },
    body: JSON.stringify({ name: "echo.test", input: { hello: 1 } }),
  });
  assert.equal(rpcOk.status, 200);
  assert.deepEqual(await rpcOk.json(), {
    ok: true,
    output: { name: "echo.test", input: { hello: 1 }, surface: "editor" },
  });

  const rpcInvalid = await fetch(`${server.baseUrl}/api/rpc`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "bad.params" }),
  });
  assert.equal(rpcInvalid.status, 400);
  const invalidJson = (await rpcInvalid.json()) as { ok: boolean; error: { code: string; message: string } };
  assert.equal(invalidJson.ok, false);
  assert.equal(invalidJson.error.code, "invalid_params");
  assert.ok(invalidJson.error.message.includes("ERR_INVALID_PARAMS"));

  const rpcBoom = await fetch(`${server.baseUrl}/api/rpc`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "boom" }),
  });
  assert.equal(rpcBoom.status, 500);
  const boomJson = (await rpcBoom.json()) as { error: { message: string } };
  assert.ok(boomJson.error.message.includes("ERR_BOOM"));

  const evilOrigin = await fetch(`${server.baseUrl}/api/rpc`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json", Origin: "https://evil.example" },
    body: JSON.stringify({ name: "echo.test" }),
  });
  assert.equal(evilOrigin.status, 403);

  // SSE broadcast delivery
  const ac = new AbortController();
  const sseRes = await fetch(`${server.baseUrl}/api/events`, {
    headers: { Cookie: cookie },
    signal: ac.signal,
  });
  assert.equal(sseRes.status, 200);
  assert.ok((sseRes.headers.get("content-type") ?? "").includes("text/event-stream"));
  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();
  let sseText = "";
  const firstChunk = await reader.read();
  sseText += decoder.decode(firstChunk.value, { stream: true });
  server.broadcast("bridge.state.changed", { status: "connected", rttMs: 9 });
  while (!sseText.includes('"status":"connected"')) {
    const next = await reader.read();
    if (next.done) break;
    sseText += decoder.decode(next.value, { stream: true });
  }
  assert.ok(sseText.includes("event: bridge.state.changed"));
  assert.ok(sseText.includes('"rttMs":9'));
  ac.abort();
  await reader.cancel().catch(() => {});
});
