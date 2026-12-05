export const OPENAI_BILLING_URL =
  "https://platform.openai.com/settings/organization/billing/overview";
export const OPENAI_API_KEYS_URL = "https://platform.openai.com/api-keys";
export const OPENAI_API_BASE_URL = "https://api.openai.com/v1";

export type OpenAiKeyVerificationStage =
  | "openai.key.validate"
  | "openai.key.request"
  | "openai.key.response"
  | "openai.key.save_voice"
  | "openai.key.save_decision";

export interface OpenAiKeyVerificationFailure {
  readonly stage: OpenAiKeyVerificationStage;
  readonly code: string | number;
  readonly reason: string;
}

export type OpenAiKeyVerificationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly failure: OpenAiKeyVerificationFailure };

/** Reads an explicit API key from `vault("model").credentials[providerId]`, never OAuth tokens. */
export function readModelVaultApiKey(
  vault: { get(key: string): string },
  providerId: string,
): string {
  try {
    const raw = vault.get("model");
    if (!raw) return "";
    const parsed = JSON.parse(raw) as {
      credentials?: Record<string, { type?: unknown; key?: unknown }>;
    };
    const credential = parsed?.credentials?.[providerId];
    return credential?.type === "api_key" && typeof credential.key === "string"
      ? credential.key.trim()
      : "";
  } catch {
    return "";
  }
}

export function isDecisionConfigured(
  settings: {
    active?: string;
    profiles?: ReadonlyArray<{ id: string; hasKey: boolean }>;
  } | null | undefined,
): boolean {
  if (!settings?.active || !settings.profiles) return false;
  return Boolean(
    settings.profiles.find((item) => item.id === settings.active)?.hasKey,
  );
}

export function redactSecret(text: string, secret: string): string {
  if (!secret || secret.length < 4) return text;
  return text.split(secret).join("[redacted]");
}

function extractErrorCode(error: unknown): string | undefined {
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

function createRequestSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    const timeoutError = new Error("Request timed out");
    timeoutError.name = "TimeoutError";
    controller.abort(timeoutError);
  }, timeoutMs);

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    },
  };
}

/**
 * Verifies an OpenAI Platform API key against `GET /v1/models` and preserves
 * the failure stage, underlying error code, and redacted provider reason.
 */
export async function verifyOpenAiApiKey(
  rawKey: string,
  options: {
    fetcher?: typeof fetch;
    signal?: AbortSignal;
    timeoutMs?: number;
    baseUrl?: string;
  } = {},
): Promise<OpenAiKeyVerificationResult> {
  const key = typeof rawKey === "string" ? rawKey.trim() : "";
  if (!key || key.length > 8192 || /\s/.test(key)) {
    return {
      ok: false,
      failure: {
        stage: "openai.key.validate",
        code: "ERR_INVALID_API_KEY",
        reason: "@looi:openAiGuideInvalidKey",
      },
    };
  }

  const fetcher = options.fetcher ?? fetch;
  const baseUrl = (options.baseUrl ?? OPENAI_API_BASE_URL).replace(/\/+$/, "");
  const requestSignal = createRequestSignal(
    options.timeoutMs ?? 10_000,
    options.signal,
  );

  let response: Awaited<ReturnType<typeof fetch>>;
  try {
    response = await fetcher(`${baseUrl}/models`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: "application/json",
      },
      signal: requestSignal.signal,
    });
  } catch (error) {
    if (options.signal?.aborted) {
      return {
        ok: false,
        failure: {
          stage: "openai.key.request",
          code: "ERR_ABORTED",
          reason: redactSecret(
            error instanceof Error ? error.message : String(error),
            key,
          ),
        },
      };
    }
    const isTimeout =
      requestSignal.didTimeout() ||
      (error instanceof Error && error.name === "TimeoutError");
    const code = isTimeout ? "ETIMEDOUT" : extractErrorCode(error) ?? "ERR_NETWORK";
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      failure: {
        stage: "openai.key.request",
        code,
        reason: redactSecret(reason, key),
      },
    };
  } finally {
    requestSignal.cleanup();
  }

  if (!response.ok) {
    const rawText = await response.text().catch(() => "");
    let errorCode: string | number = response.status;
    let errorMessage = "";
    try {
      const parsed = JSON.parse(rawText) as {
        error?: { code?: unknown; type?: unknown; message?: unknown };
      };
      const candidateCode = parsed?.error?.code ?? parsed?.error?.type;
      if (typeof candidateCode === "string" && candidateCode.trim()) {
        errorCode = candidateCode.trim();
      }
      if (typeof parsed?.error?.message === "string" && parsed.error.message.trim()) {
        errorMessage = parsed.error.message.trim();
      }
    } catch {
      // Non-JSON response body falls back to raw text below.
    }
    const reason = errorMessage
      ? `HTTP ${response.status}: ${errorMessage}`
      : rawText.trim() || response.statusText || `HTTP ${response.status}`;
    return {
      ok: false,
      failure: {
        stage: "openai.key.response",
        code: errorCode,
        reason: redactSecret(reason, key),
      },
    };
  }

  return { ok: true };
}

/**
 * Picks which downstream capabilities (Voice / Decision) to pre-check in Step 2:
 * unconfigured targets or targets already bound to OpenAI default to checked.
 */
export function resolveOpenAiSetupTargets(input: {
  voiceConfigured: boolean;
  voiceProviderId: string;
  decisionActive: string;
  decisionConfigured: boolean;
}): { voice: boolean; decision: boolean } {
  return {
    voice: !input.voiceConfigured || input.voiceProviderId === "openai",
    decision: !input.decisionConfigured || input.decisionActive === "openai",
  };
}
