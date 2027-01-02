import { uiMessage } from "./messages.js";
export interface OnlineModel {
  id: string;
  name: string;
}

export function chooseConnectedModelId(
  models: readonly OnlineModel[] | undefined,
  previousId: string,
  defaultId: string,
  fallbackId: string,
  recommendedIds?: readonly string[],
): string {
  if (models?.length) {
    if (models.some((model) => model.id === previousId)) return previousId;
    for (const recId of recommendedIds ?? []) {
      const trimmed = recId.trim();
      if (trimmed && models.some((model) => model.id === trimmed)) return trimmed;
    }
    if (models.some((model) => model.id === defaultId)) return defaultId;
    return models[0].id;
  }
  return (
    previousId ||
    recommendedIds?.find((id) => Boolean(id.trim()))?.trim() ||
    defaultId ||
    fallbackId
  );
}

export class OnlineModelFetchError extends Error {
  readonly stage: "llm.models.request" | "llm.models.response";
  readonly code: string | number;
  readonly status?: number;

  constructor(
    message: string,
    options: {
      stage: "llm.models.request" | "llm.models.response";
      code: string | number;
      status?: number;
      cause?: unknown;
    },
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "OnlineModelFetchError";
    this.stage = options.stage;
    this.code = options.code;
    this.status = options.status;
  }
}

function extractNetworkErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const record = error as { code?: unknown; cause?: unknown };
  const nestedCode =
    record.cause && typeof record.cause === "object"
      ? (record.cause as { code?: unknown }).code
      : undefined;
  if (typeof nestedCode === "string" || typeof nestedCode === "number") {
    return String(nestedCode);
  }
  if (typeof record.code === "string" || typeof record.code === "number") {
    return String(record.code);
  }
  return undefined;
}

/** OpenAI subscription returns `models`; OpenAI-compatible and Anthropic APIs return `data`. */
export async function fetchOnlineModels(
  baseUrl: string,
  headers: Record<string, string>,
  options: {
    knownChatIds?: ReadonlySet<string>;
    signal?: AbortSignal;
    fetcher?: typeof fetch;
    timeoutMs?: number;
  } = {},
): Promise<OnlineModel[]> {
  const { knownChatIds, signal, fetcher = fetch, timeoutMs = 10_000 } = options;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  let response: Awaited<ReturnType<typeof fetch>>;
  try {
    response = await fetcher(`${baseUrl.replace(/\/+$/, "")}/models`, {
      headers,
      signal: combinedSignal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    const isTimeout =
      timeoutSignal.aborted ||
      (error instanceof Error && error.name === "TimeoutError");
    if (isTimeout) {
      throw new OnlineModelFetchError("@looi:connectionTestTimedOut", {
        stage: "llm.models.request",
        code: "ETIMEDOUT",
        cause: error,
      });
    }
    const code = extractNetworkErrorCode(error) ?? "ERR_NETWORK";
    const reason = error instanceof Error ? error.message : String(error);
    throw new OnlineModelFetchError(reason || code, {
      stage: "llm.models.request",
      code,
      cause: error,
    });
  }
  if (!response.ok) {
    let detail = "";
    const rawText = await response.text().catch(() => "");
    if (rawText.trim()) {
      try {
        const parsed = JSON.parse(rawText) as {
          error?: { message?: unknown };
          message?: unknown;
        };
        const msg = parsed?.error?.message ?? parsed?.message;
        if (typeof msg === "string" && msg.trim()) {
          detail = msg.trim();
        }
      } catch {
        detail = rawText.trim().slice(0, 200);
      }
    }
    const message = detail
      ? `HTTP ${response.status}: ${detail}`
      : uiMessage("loadModelsFailed", { status: response.status });
    throw new OnlineModelFetchError(message, {
      stage: "llm.models.response",
      code: response.status,
      status: response.status,
    });
  }
  const payload: unknown = await response.json();
  const body = payload && typeof payload === "object"
    ? payload as Record<string, unknown>
    : {};
  const subscriptionModels = Array.isArray(body.models);
  const entries: unknown = subscriptionModels ? body.models : body.data;
  if (!Array.isArray(entries)) {
    throw new OnlineModelFetchError("@looi:runtimeUnsupportedModelListFormat", {
      stage: "llm.models.response",
      code: "ERR_UNSUPPORTED_MODEL_LIST",
    });
  }
  const models = new Map<string, OnlineModel>();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    if (subscriptionModels && item.visibility !== "list") continue;
    const id = subscriptionModels ? item.slug : item.id;
    if (typeof id !== "string" || !id.trim()) continue;
    if (knownChatIds && !knownChatIds.has(id)) continue;
    const name = subscriptionModels ? item.display_name : (item.name ?? item.display_name);
    models.set(id, {
      id,
      name: typeof name === "string" && name.trim() ? name : id,
    });
  }
  return [...models.values()];
}
