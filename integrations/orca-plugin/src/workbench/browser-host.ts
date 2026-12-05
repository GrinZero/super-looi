import type { HostErrorCode, JsonValue } from "orca/host";
import type { FrameEvents, OrcaFrameApi, SaveAsOptions } from "orca/frame";

const THEME_STORAGE_KEY = "superlooi:theme";
const STORE_PREFIX = "superlooi:store:";
const THEME_EVENT = "superlooi:theme";

export function getInitialBrowserColorScheme(): "light" | "dark" {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // Ignore storage access restriction.
  }
  if (typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  return "dark";
}

export function toggleBrowserColorScheme(current: "light" | "dark"): "light" | "dark" {
  const next: "light" | "dark" = current === "dark" ? "light" : "dark";
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, next);
  } catch {
    // Ignore storage access restriction.
  }
  window.dispatchEvent(new CustomEvent(THEME_EVENT, { detail: { colorScheme: next } }));
  return next;
}

function toBlobPart(data: SaveAsOptions["data"]): BlobPart {
  if (typeof data === "string" || data instanceof ArrayBuffer) return data;
  const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy.buffer;
}

export function createBrowserHostApi(): OrcaFrameApi {
  let eventSource: EventSource | null = null;
  const sseRegistry = new Map<string, Map<(payload: unknown) => void, (ev: Event) => void>>();

  const ensureEventSource = (): EventSource | null => {
    if (typeof EventSource === "undefined") return null;
    if (!eventSource) {
      eventSource = new EventSource("/api/events", { withCredentials: true });
    }
    return eventSource;
  };

  const maybeCloseEventSource = (): void => {
    if (!eventSource) return;
    for (const listeners of sseRegistry.values()) {
      if (listeners.size > 0) return;
    }
    eventSource.close();
    eventSource = null;
  };

  return {
    api: { major: 1, minor: 10 },
    locale: typeof navigator !== "undefined" && navigator.language ? navigator.language : "zh-CN",
    host: {
      call: () =>
        Promise.reject(
          Object.assign(
            new Error("[stage=browser.host code=ERR_HOST_UNAVAILABLE] Host API unavailable in standalone browser"),
            { code: "unavailable" as HostErrorCode, retryable: false },
          ),
        ),
      has: () => false,
    } as OrcaFrameApi["host"],
    on<E extends keyof FrameEvents>(event: E, handler: (payload: FrameEvents[E]) => unknown) {
      if (event !== "theme") return { dispose() {} };
      const onCustom = (ev: Event) => {
        const detail = (ev as CustomEvent<FrameEvents["theme"]>).detail;
        if (detail?.colorScheme === "light" || detail?.colorScheme === "dark") {
          handler(detail as FrameEvents[E]);
        }
      };
      window.addEventListener(THEME_EVENT, onCustom);

      const mql = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: light)") : null;
      const onMedia = () => {
        try {
          if (window.localStorage.getItem(THEME_STORAGE_KEY)) return;
        } catch {
          // Ignore storage access restriction.
        }
        handler({ colorScheme: mql?.matches ? "light" : "dark" } as FrameEvents[E]);
      };
      mql?.addEventListener("change", onMedia);

      return {
        dispose() {
          window.removeEventListener(THEME_EVENT, onCustom);
          mql?.removeEventListener("change", onMedia);
        },
      };
    },
    plugin: {
      async request(name: string, input?: unknown) {
        const res = await fetch("/api/rpc", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, input }),
        });
        const body = (await res.json().catch(() => null)) as {
          ok?: boolean;
          output?: unknown;
          error?: { code?: string; message?: string };
        } | null;
        if (!res.ok || !body || body.ok !== true) {
          const msg =
            body?.error?.message ||
            `[stage=browser.rpc code=ERR_HTTP_${res.status}] RPC ${name} failed with HTTP ${res.status}`;
          const err = new Error(msg);
          if (body?.error?.code) {
            (err as unknown as { code: string }).code = body.error.code;
          }
          throw err;
        }
        return body.output as never;
      },
      on(event: string, handler: (payload: unknown) => void) {
        const es = ensureEventSource();
        if (!es) return { dispose() {} };
        let map = sseRegistry.get(event);
        if (!map) {
          map = new Map();
          sseRegistry.set(event, map);
        }
        const listener = (ev: Event) => {
          const msg = ev as MessageEvent<string>;
          try {
            handler(JSON.parse(msg.data));
          } catch {
            handler(undefined);
          }
        };
        map.set(handler, listener);
        es.addEventListener(event, listener);
        return {
          dispose() {
            const currentMap = sseRegistry.get(event);
            const registered = currentMap?.get(handler);
            if (registered && eventSource) {
              eventSource.removeEventListener(event, registered);
            }
            currentMap?.delete(handler);
            maybeCloseEventSource();
          },
        };
      },
    } as OrcaFrameApi["plugin"],
    storage: {
      async get(key: string): Promise<JsonValue | null> {
        try {
          const raw = window.localStorage.getItem(STORE_PREFIX + key);
          return raw === null ? null : (JSON.parse(raw) as JsonValue);
        } catch {
          return null;
        }
      },
      async set(key: string, value: JsonValue): Promise<void> {
        try {
          window.localStorage.setItem(STORE_PREFIX + key, JSON.stringify(value));
        } catch {
          // Ignore quota/storage errors.
        }
      },
      async delete(key: string): Promise<void> {
        try {
          window.localStorage.removeItem(STORE_PREFIX + key);
        } catch {
          // Ignore storage errors.
        }
      },
      async keys(): Promise<string[]> {
        try {
          const out: string[] = [];
          for (let i = 0; i < window.localStorage.length; i++) {
            const k = window.localStorage.key(i);
            if (k?.startsWith(STORE_PREFIX)) out.push(k.slice(STORE_PREFIX.length));
          }
          return out;
        } catch {
          return [];
        }
      },
      onDidChange: () => ({ dispose() {} }),
    },
    settings: {
      get: async () => ({}) as never,
      set: async () => {},
      onDidChange: () => ({ dispose() {} }),
    },
    secrets: {
      get: async () => null,
      set: async () => {},
      delete: async () => {},
    },
    shell: {
      async openExternal(url: string) {
        window.open(url, "_blank", "noopener,noreferrer");
        return { opened: true };
      },
    },
    files: {
      async saveAs(options: SaveAsOptions) {
        const blob = new Blob([toBlobPart(options.data)], {
          type: options.mimeType || "application/octet-stream",
        });
        const objectUrl = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = objectUrl;
        anchor.download = options.suggestedName || "download.bin";
        anchor.style.display = "none";
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
        return { status: "saved" };
      },
    },
  };
}
