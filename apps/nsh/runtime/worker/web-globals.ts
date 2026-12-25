/**
 * Production WHATWG `fetch` (full streaming SSE + AbortSignal) and `WebSocket`
 * adapters installed inside Runtime VM #2 over Rust `runtime_host/net.rs`.
 */

import type { PluginWebSocketConnection, PluginWebSocketOptions } from "../plugins/shared-types.js";

declare const __looi_http_create: () => string;
declare const __looi_http_cancel: (id: string) => void;
declare const __looi_http_open: (raw: string) => Promise<string>;
declare const __looi_http_read: (id: string) => Promise<string>;

declare const __looi_ws_connect: (raw: string) => Promise<string>;
declare const __looi_ws_send: (raw: string) => Promise<string>;
declare const __looi_ws_recv: (id: string) => Promise<string>;
declare const __looi_ws_close: (id: string) => void;

function decodeBase64(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, "base64"));
}

function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function makeAbortError(reason?: unknown): Error {
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string" && reason
        ? reason
        : "The operation was aborted.";
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

export class WorkerHeaders {
  private readonly entriesList: Array<[string, string]> = [];

  constructor(init?: HeadersInit | WorkerHeaders) {
    if (!init) return;
    if (init instanceof WorkerHeaders) {
      for (const [k, v] of init.entriesList) this.append(k, v);
    } else if (Array.isArray(init)) {
      for (const [k, v] of init) this.append(k, v);
    } else if (typeof (init as any)[Symbol.iterator] === "function") {
      for (const [k, v] of init as any) this.append(k, v);
    } else {
      for (const [k, v] of Object.entries(init)) {
        if (v !== undefined) this.append(k, String(v));
      }
    }
  }

  append(name: string, value: string): void {
    this.entriesList.push([name.toLowerCase(), String(value)]);
  }

  set(name: string, value: string): void {
    const key = name.toLowerCase();
    for (let i = this.entriesList.length - 1; i >= 0; i--) {
      if (this.entriesList[i]![0] === key) this.entriesList.splice(i, 1);
    }
    this.entriesList.push([key, String(value)]);
  }

  get(name: string): string | null {
    const key = name.toLowerCase();
    const matched = this.entriesList.filter(([k]) => k === key).map(([, v]) => v);
    return matched.length > 0 ? matched.join(", ") : null;
  }

  has(name: string): boolean {
    const key = name.toLowerCase();
    return this.entriesList.some(([k]) => k === key);
  }

  delete(name: string): void {
    const key = name.toLowerCase();
    for (let i = this.entriesList.length - 1; i >= 0; i--) {
      if (this.entriesList[i]![0] === key) this.entriesList.splice(i, 1);
    }
  }

  *entries(): IterableIterator<[string, string]> {
    const merged = new Map<string, string>();
    for (const [k, v] of this.entriesList) {
      const prev = merged.get(k);
      merged.set(k, prev === undefined ? v : `${prev}, ${v}`);
    }
    yield* merged.entries();
  }

  keys(): IterableIterator<string> {
    return Array.from(this.entries(), ([k]) => k)[Symbol.iterator]();
  }

  values(): IterableIterator<string> {
    return Array.from(this.entries(), ([, v]) => v)[Symbol.iterator]();
  }

  forEach(cb: (value: string, key: string, parent: this) => void): void {
    for (const [k, v] of this.entries()) cb(v, k, this);
  }

  [Symbol.iterator](): IterableIterator<[string, string]> {
    return this.entries();
  }

  toPairs(): Array<[string, string]> {
    return [...this.entriesList];
  }

  getSetCookie(): string[] {
    return this.entriesList
      .filter(([k]) => k === "set-cookie")
      .map(([, v]) => v);
  }
}

export class WorkerResponse {
  readonly status: number;
  readonly statusText: string;
  readonly url: string;
  readonly headers: WorkerHeaders;
  readonly body: ReadableStream<Uint8Array> | null;
  bodyUsed = false;

  constructor(
    body: ReadableStream<Uint8Array> | Uint8Array | string | null = null,
    init: { status?: number; statusText?: string; headers?: HeadersInit | WorkerHeaders; url?: string } = {},
  ) {
    this.status = init.status ?? 200;
    this.statusText = init.statusText ?? (this.status === 200 ? "OK" : "");
    this.url = init.url ?? "";
    this.headers = new WorkerHeaders(init.headers);
    if (body === null || body === undefined) {
      this.body = null;
    } else if (typeof body === "string") {
      const encoded = new TextEncoder().encode(body);
      this.body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoded);
          controller.close();
        },
      });
    } else if (body instanceof Uint8Array) {
      const copy = new Uint8Array(body);
      this.body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(copy);
          controller.close();
        },
      });
    } else {
      this.body = body;
    }
  }

  get ok(): boolean {
    return this.status >= 200 && this.status < 300;
  }

  async arrayBuffer(): Promise<ArrayBuffer> {
    const bytes = await this.bytes();
    return bytes.slice().buffer as ArrayBuffer;
  }

  async bytes(): Promise<Uint8Array> {
    this.bodyUsed = true;
    if (!this.body) return new Uint8Array(0);
    const reader = this.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }

  async text(): Promise<string> {
    const bytes = await this.bytes();
    return new TextDecoder().decode(bytes);
  }

  async json(): Promise<unknown> {
    return JSON.parse(await this.text());
  }

  clone(): WorkerResponse {
    if (this.bodyUsed) throw new TypeError("Response body is already used");
    if (!this.body) {
      return new WorkerResponse(null, {
        status: this.status,
        statusText: this.statusText,
        headers: this.headers,
        url: this.url,
      });
    }
    const [b1, b2] = this.body.tee();
    (this as { body: ReadableStream<Uint8Array> | null }).body = b1;
    return new WorkerResponse(b2, {
      status: this.status,
      statusText: this.statusText,
      headers: this.headers,
      url: this.url,
    });
  }

  static json(
    data: unknown,
    init: { status?: number; statusText?: string; headers?: HeadersInit | WorkerHeaders } = {},
  ): WorkerResponse {
    const headers = new WorkerHeaders(init.headers);
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
    return new WorkerResponse(JSON.stringify(data), { ...init, headers });
  }
}

export class WorkerRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: WorkerHeaders;
  readonly body: unknown;
  readonly signal?: AbortSignal;

  constructor(input: string | URL | WorkerRequest, init: RequestInit = {}) {
    if (input instanceof WorkerRequest) {
      this.url = input.url;
      this.method = init.method ?? input.method;
      this.headers = new WorkerHeaders(init.headers ?? input.headers);
      this.body = init.body ?? input.body;
      this.signal = init.signal ?? input.signal;
    } else {
      this.url = typeof input === "string" ? input : input.toString();
      this.method = (init.method ?? "GET").toUpperCase();
      this.headers = new WorkerHeaders(init.headers);
      this.body = init.body;
      this.signal = init.signal ?? undefined;
    }
  }
}

async function workerFetch(
  input: string | URL | WorkerRequest,
  init: RequestInit = {},
): Promise<WorkerResponse> {
  const req = input instanceof WorkerRequest ? new WorkerRequest(input, init) : new WorkerRequest(input, init);
  const signal = req.signal;
  if (signal?.aborted) {
    throw makeAbortError(signal.reason);
  }
  const id = __looi_http_create();
  if (!id) {
    throw new Error("ENOBUFS: too many concurrent HTTP requests");
  }
  const onAbort = () => __looi_http_cancel(id);
  signal?.addEventListener("abort", onAbort, { once: true });

  const payload: Record<string, unknown> = {
    id,
    url: req.url,
    method: req.method,
    headers: req.headers.toPairs(),
    redirect: init.redirect ?? "follow",
  };
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === "string") {
      payload.body = req.body;
    } else if (req.body instanceof Uint8Array) {
      payload.bodyBase64 = encodeBase64(req.body);
    } else if (req.body instanceof ArrayBuffer) {
      payload.bodyBase64 = encodeBase64(new Uint8Array(req.body));
    } else if (ArrayBuffer.isView(req.body)) {
      payload.bodyBase64 = encodeBase64(
        new Uint8Array(req.body.buffer, req.body.byteOffset, req.body.byteLength),
      );
    } else if (req.body instanceof URLSearchParams) {
      payload.body = req.body.toString();
      if (!req.headers.has("content-type")) {
        (payload.headers as Array<[string, string]>).push([
          "content-type",
          "application/x-www-form-urlencoded;charset=UTF-8",
        ]);
      }
    } else {
      payload.body = String(req.body);
    }
  }

  let openRaw: string;
  try {
    openRaw = await __looi_http_open(JSON.stringify(payload));
  } catch (err) {
    signal?.removeEventListener("abort", onAbort);
    __looi_http_cancel(id);
    throw err;
  }

  const opened = JSON.parse(openRaw) as {
    value?: { status: number; statusText: string; url: string; headers: Array<[string, string]> };
    error?: string;
  };
  if (opened.error || !opened.value) {
    signal?.removeEventListener("abort", onAbort);
    __looi_http_cancel(id);
    if (opened.error === "ABORT_ERR" || signal?.aborted) {
      throw makeAbortError(signal?.reason);
    }
    throw new TypeError(opened.error ?? "HTTP request failed");
  }

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (signal?.aborted) {
        signal.removeEventListener("abort", onAbort);
        __looi_http_cancel(id);
        controller.error(makeAbortError(signal.reason));
        return;
      }
      try {
        const chunkRaw = await __looi_http_read(id);
        const parsed = JSON.parse(chunkRaw) as { value?: { base64: string } | null; error?: string };
        if (parsed.error) {
          signal?.removeEventListener("abort", onAbort);
          __looi_http_cancel(id);
          if (parsed.error === "ABORT_ERR" || signal?.aborted) {
            controller.error(makeAbortError(signal?.reason));
          } else {
            controller.error(new TypeError(parsed.error));
          }
          return;
        }
        if (parsed.value === null || parsed.value === undefined) {
          signal?.removeEventListener("abort", onAbort);
          controller.close();
          return;
        }
        controller.enqueue(decodeBase64(parsed.value.base64));
      } catch (err) {
        signal?.removeEventListener("abort", onAbort);
        __looi_http_cancel(id);
        controller.error(err);
      }
    },
    cancel() {
      signal?.removeEventListener("abort", onAbort);
      __looi_http_cancel(id);
    },
  });

  return new WorkerResponse(stream, {
    status: opened.value.status,
    statusText: opened.value.statusText,
    url: opened.value.url,
    headers: opened.value.headers,
  });
}

export async function connectWorkerWebSocket(
  url: string,
  options?: PluginWebSocketOptions & { protocols?: string[] },
): Promise<PluginWebSocketConnection> {
  const raw = await __looi_ws_connect(
    JSON.stringify({
      url,
      headers: options?.headers,
      protocols: options?.protocols,
      tlsPinnedSha256: options?.tlsPinnedSha256,
      tlsTofu: options?.tlsTofu,
    }),
  );
  const opened = JSON.parse(raw) as {
    value?: { id: string; protocol: string; tlsPeerSha256?: string | null };
    error?: string;
  };
  if (opened.error || !opened.value) {
    throw new Error(opened.error ?? "WebSocket connect failed");
  }
  const id = opened.value.id;
  const tlsPeerSha256 = opened.value.tlsPeerSha256 ?? null;
  let closed = false;
  let closeCode: number | null = null;
  let closeReason: string | null = null;
  let droppedDataFrames = 0;

  return {
    get closeCode() {
      return closeCode;
    },
    get closeReason() {
      return closeReason;
    },
    get tlsPeerSha256() {
      return tlsPeerSha256;
    },
    get droppedDataFrames() {
      return droppedDataFrames;
    },
    async write(data: string | Uint8Array): Promise<void> {
      if (closed) throw new Error("WebSocket is closed");
      const req =
        typeof data === "string"
          ? { id, text: data }
          : { id, base64: encodeBase64(data) };
      const res = JSON.parse(await __looi_ws_send(JSON.stringify(req))) as { error?: string };
      if (res.error) throw new Error(res.error);
    },
    async read(): Promise<string | Uint8Array | null> {
      if (closed) return null;
      const res = JSON.parse(await __looi_ws_recv(id)) as {
        value?:
          | { type: "text"; data: string; droppedDataFrames?: number }
          | { type: "binary"; base64: string; droppedDataFrames?: number }
          | { type: "close"; code: number; reason: string; droppedDataFrames?: number }
          | { type: "error"; message: string; droppedDataFrames?: number }
          | null;
        error?: string;
      };
      if (res.error) throw new Error(res.error);
      const ev = res.value;
      if (!ev) {
        closed = true;
        return null;
      }
      droppedDataFrames = ev.droppedDataFrames ?? droppedDataFrames;
      if (ev.type === "text") return ev.data;
      if (ev.type === "binary") return decodeBase64(ev.base64);
      if (ev.type === "close") {
        closed = true;
        closeCode = ev.code;
        closeReason = ev.reason;
        return null;
      }
      closed = true;
      throw new Error(ev.message);
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      __looi_ws_close(id);
    },
    dispose(): void {
      if (closed) return;
      closed = true;
      __looi_ws_close(id);
    },
  };
}

export function installWorkerWebGlobals(): void {
  const g = globalThis as any;
  g.Headers = WorkerHeaders;
  g.Response = WorkerResponse;
  g.Request = WorkerRequest;
  g.fetch = workerFetch;
  g.FormData ??= class FormData {};
}
