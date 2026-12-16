import type { createLooiModelsRegistry } from "@super-looi/runtime/agent/llm-providers";
import type { LlmOAuthUiEvent } from "./types.js";

type MutableModels = ReturnType<typeof createLooiModelsRegistry>;

/**
 * Owns the transient OAuth device-code / manual-callback state machine for LLM providers.
 */
export class LlmOAuthFlow {
  private abort?: AbortController;
  private manualPrompt?: {
    resolve: (value: string) => void;
    reject: (error: Error) => void;
    providerId: string;
    authorizationUrl: string;
    validateManualCallback?: (
      raw: string,
      expectedState?: string,
      redirectUri?: string,
      expectedClientId?: string,
    ) => boolean | undefined;
  };

  get isActive(): boolean {
    return Boolean(this.abort);
  }

  async run(input: {
    providerId: string;
    modelsRegistry: MutableModels;
    getDeviceId: () => string;
    validateManualCallback?: (
      providerId: string,
      raw: string,
      expectedState?: string,
      redirectUri?: string,
      expectedClientId?: string,
    ) => boolean | undefined;
    onEvent: (event: LlmOAuthUiEvent) => void;
    afterLogin: (signal: AbortSignal) => Promise<void>;
  }): Promise<void> {
    const abort = new AbortController();
    this.abort = abort;
    let authorizationUrl = "";

    try {
      await input.modelsRegistry.login(
        input.providerId,
        "oauth",
        {
          signal: abort.signal,
          notify: (ev: {
            type: string;
            userCode?: string;
            verificationUri?: string;
            expiresInSeconds?: number;
            url?: string;
            instructions?: string;
            message?: string;
          }) => {
            if (ev.type === "device_code" && ev.userCode && ev.verificationUri) {
              input.onEvent({
                kind: "device_code",
                userCode: ev.userCode,
                verificationUri: ev.verificationUri,
                expiresInSeconds: ev.expiresInSeconds,
              });
            } else if (ev.type === "auth_url" && ev.url) {
              authorizationUrl = ev.url;
              input.onEvent({
                kind: "auth_url",
                url: ev.url,
                instructions: ev.instructions,
              });
            } else if (
              (ev.type === "progress" || ev.type === "info") &&
              typeof ev.message === "string"
            ) {
              input.onEvent({
                kind: "progress",
                message: ev.message,
              });
            }
          },
          prompt: async (p: {
            type: string;
            message: string;
            placeholder?: string;
            signal?: AbortSignal;
          }) => {
            if (p.type === "manual_code") {
              return await new Promise<string>((resolve, reject) => {
                const cleanupListeners = () => {
                  p.signal?.removeEventListener("abort", onAbort);
                  abort.signal.removeEventListener("abort", onAbort);
                };
                const prompt: NonNullable<LlmOAuthFlow["manualPrompt"]> = {
                  resolve: (value) => {
                    cleanupListeners();
                    resolve(value);
                  },
                  reject: (error) => {
                    cleanupListeners();
                    reject(error);
                  },
                  providerId: input.providerId,
                  authorizationUrl,
                  validateManualCallback: input.validateManualCallback
                    ? (raw, expectedState, redirectUri, expectedClientId) =>
                        input.validateManualCallback!(
                          input.providerId,
                          raw,
                          expectedState,
                          redirectUri,
                          expectedClientId,
                        )
                    : undefined,
                };
                this.manualPrompt = prompt;
                const onAbort = () => {
                  if (this.manualPrompt === prompt) {
                    this.manualPrompt = undefined;
                    prompt.reject(new Error("@looi:runtimeSigninCancelled"));
                  }
                };
                if (p.signal?.aborted || abort.signal.aborted) {
                  onAbort();
                  return;
                }
                p.signal?.addEventListener("abort", onAbort, { once: true });
                abort.signal.addEventListener("abort", onAbort, { once: true });
                input.onEvent({
                  kind: "awaiting_callback",
                  message: p.message,
                  placeholder: p.placeholder ?? "",
                });
              });
            }
            throw new Error("@looi:runtimeUnsupportedInteractionType");
          },
        },
        {
          getDeviceId: input.getDeviceId,
          agentName: "Super LOOI",
        },
      );

      await input.afterLogin(abort.signal);
    } finally {
      if (this.abort === abort) {
        this.abort = undefined;
        this.manualPrompt = undefined;
      }
    }
  }

  submitCallback(callbackUrl: string): void {
    const prompt = this.manualPrompt;
    if (!prompt) throw new Error("@looi:runtimeNoSigninIsAwaitingACallback");
    if (prompt.validateManualCallback) {
      let expectedState: string | undefined;
      let redirectUri: string | undefined;
      let expectedClientId: string | undefined;
      try {
        const params = new URL(prompt.authorizationUrl).searchParams;
        expectedState = params.get("state") ?? undefined;
        redirectUri = params.get("redirect_uri") ?? undefined;
        expectedClientId = params.get("client_id") ?? undefined;
      } catch {}
      const valid = prompt.validateManualCallback(
        callbackUrl,
        expectedState,
        redirectUri,
        expectedClientId,
      );
      if (valid === false) {
        throw new Error("@looi:runtimePasteFullChatgptCallbackUrl");
      }
    }
    this.manualPrompt = undefined;
    prompt.resolve(callbackUrl.trim());
  }

  cancel(): void {
    if (this.manualPrompt) {
      const prompt = this.manualPrompt;
      this.manualPrompt = undefined;
      prompt.reject(new Error("@looi:runtimeSigninCancelled"));
    }
    if (this.abort) {
      const abort = this.abort;
      this.abort = undefined;
      abort.abort();
    }
  }
}
