import { decisionPayload, decisionResponse } from "./decision-providers.js";
import { decisionProviders, type DecisionProtocol, type DecisionProviderId } from "./decision-catalog.js";
import type { TraceContextLike } from "@super-looi/runtime/telemetry";
import type { Vault } from "./vault.js";
import { extractPluginFailure, PluginKernelError } from "./plugins/errors.js";
import { composeTimeoutSignal, createTimeoutError } from "./voice/timeout.js";

const DECISION_REQUEST_TIMEOUT_MS = 15_000;
import { readModelVaultApiKey } from "./openai-setup.js";

export type DecisionQuestion =
  | { type: "noul"; instructions: string; criteria?: { true?: string; false?: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string | null> }
  | { type: "score"; instructions: string; criteria: readonly string[] };

export interface DecisionRequest {
  state: string | Record<string, unknown> | readonly unknown[];
  questions: Record<string, DecisionQuestion>;
  traceContext?: TraceContextLike;
}

export type DecisionAnswer =
  | { type: "noul"; noul: number }
  | { type: "choice"; choice: string; confidence: number; probabilities: Record<string, number> }
  | { type: "score"; score: number; confidence: number; probabilities: Record<string, number>; legend: Record<string, string> };

export interface DecisionResult {
  model: string;
  answers: Record<string, DecisionAnswer>;
}

type SavedSettings = { endpoint: string; model: string; apiKey: string; protocol?: DecisionProtocol };
type DecisionConfiguration = {
  active: DecisionProviderId;
  profiles: Partial<Record<DecisionProviderId, SavedSettings>>;
};

export class DecisionModels {
  constructor(private readonly vault: Vault) {}

  private read(): DecisionConfiguration {
    const raw = this.vault.get("decision");
    if (!raw) return { active: "jev", profiles: {} };
    const stored: DecisionConfiguration | SavedSettings = JSON.parse(raw);
    if ("profiles" in stored) return stored;
    return { active: "jev", profiles: { jev: stored } };
  }

  private resolveModelVaultOpenAiKey(): string {
    return readModelVaultApiKey(this.vault, "openai");
  }

  secretValues(): string[] {
    try {
      const { profiles } = this.read();
      return Object.values(profiles)
        .map((profile) => profile?.apiKey?.trim() ?? "")
        .filter((key) => key.length >= 4);
    } catch {
      return [];
    }
  }

  private resolveProfileApiKey(
    id: DecisionProviderId,
    saved?: SavedSettings,
  ): string {
    const own = saved?.apiKey?.trim();
    if (own) return own;
    if (
      id === "openai" &&
      (!saved?.endpoint || saved.endpoint === decisionProviders.openai.endpoint)
    ) {
      return this.resolveModelVaultOpenAiKey();
    }
    return "";
  }

  private describe(config: DecisionConfiguration) {
    const profiles = (Object.keys(decisionProviders) as DecisionProviderId[]).map(id => {
      const defaults = decisionProviders[id];
      const saved = config.profiles[id];
      return { id, protocol: saved?.protocol ?? defaults.protocol, label: defaults.label, model: saved?.model ?? defaults.model,
        endpoint: saved?.endpoint ?? defaults.endpoint, hasKey: Boolean(this.resolveProfileApiKey(id, saved)) };
    });
    return { active: config.active, profiles };
  }

  snapshot() {
    return this.describe(this.read());
  }

  save(input: SavedSettings & { provider?: DecisionProviderId }) {
    const provider = input.provider ?? "jev";
    const endpoint = new URL(input.endpoint.trim());
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password) {
      throw new Error("@looi:decisionHttpsRequired");
    }
    const config = this.read();
    const previous = config.profiles[provider];
    const model = input.model.trim();
    const explicitKey = input.apiKey.trim();
    const reuseOwnKey = endpoint.href === previous?.endpoint ? (previous?.apiKey ?? "") : "";
    const hasSharedModelKey =
      provider === "openai" &&
      endpoint.href === decisionProviders.openai.endpoint &&
      Boolean(this.resolveModelVaultOpenAiKey());
    const apiKey = explicitKey || reuseOwnKey;
    if (!model || (!apiKey && !hasSharedModelKey)) {
      throw new Error("@looi:decisionCredentialsRequired");
    }
    const protocol = provider === "custom" ? input.protocol ?? previous?.protocol ?? "openai" : decisionProviders[provider].protocol;
    config.profiles[provider] = { protocol, endpoint: endpoint.href, model, apiKey };
    config.active = provider;
    this.vault.set("decision", JSON.stringify(config));
    return this.describe(config);
  }

  async decide(request: DecisionRequest): Promise<DecisionResult> {
    let stage = "decision.configuration";
    let secret = "";
    try {
      const { active, profiles } = this.read();
      const defaults = decisionProviders[active];
      const profile = profiles[active];
      const endpoint = profile?.endpoint || defaults.endpoint;
      const model = profile?.model || defaults.model;
      const apiKey = this.resolveProfileApiKey(active, profile);
      if (!endpoint || !model || !apiKey) {
        throw new PluginKernelError({ stage, code: "ERR_DECISION_UNCONFIGURED", reason: "Decision model credentials are missing" });
      }
      const protocol = profile?.protocol ?? defaults.protocol;
      secret = apiKey;
      stage = "decision.request";
      const timeout = composeTimeoutSignal(DECISION_REQUEST_TIMEOUT_MS);
      let result: DecisionResult;
      try {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: protocol === "google"
            ? { "x-goog-api-key": apiKey, "Content-Type": "application/json" }
            : { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify(decisionPayload(protocol, model, request)),
          signal: timeout.signal,
        });
        stage = "decision.response";
        if (!response.ok) {
          throw new PluginKernelError({ stage, code: response.status, reason: (await response.text()) || response.statusText || String(response.status) });
        }
        result = decisionResponse(protocol, model, await response.json());
      } catch (error) {
        if (timeout.timedOut()) {
          throw createTimeoutError(stage, `Decision request timed out after ${DECISION_REQUEST_TIMEOUT_MS}ms`);
        }
        throw error;
      } finally {
        timeout.cleanup();
      }
      if (typeof result?.model !== "string") throw new Error("Missing decision response model");
      for (const [name, question] of Object.entries(request.questions)) {
        const answer = result.answers?.[name];
        if ((answer as { type: string } | undefined)?.type === "refusal") {
          throw new PluginKernelError({ stage, code: "refusal", reason: `Decision service declined question "${name}"` });
        }
        if (answer && (answer.type === "choice" || answer.type === "score")) {
          const required = answer.type === "choice" ? ["confidence", "probabilities"] : ["confidence", "probabilities", "legend"];
          const missing = required.filter(field => !Object.hasOwn(answer, field));
          if (missing.length) throw new PluginKernelError({
            stage, code: "ERR_DECISION_INCOMPLETE_ANSWER",
            reason: `Model "${result.model}" omitted ${missing.join(", ")} for question "${name}"`,
          });
        }
        if (!answer || answer.type !== question.type || !validAnswer(answer, question, protocol)) {
          throw new Error(`Invalid ${question.type} answer for "${name}"`);
        }
      }
      return { model: result.model, answers: result.answers };
    } catch (error) {
      const nested = (error as { cause?: {code?: string} })?.cause;
      const failure = extractPluginFailure(error, stage, nested?.code ?? "ERR_DECISION_MODEL");
      throw new PluginKernelError({ ...failure, code: failure.code!, reason: secret ? failure.reason.split(secret).join("[redacted]") : failure.reason });
    }
  }
}

function validAnswer(answer: DecisionAnswer, question: DecisionQuestion, provider: DecisionProtocol): boolean {
  const probability = (n: number) => Number.isFinite(n) && n >= 0 && n <= 1;
  if (answer.type === "noul") return probability(answer.noul);
  if (!probability(answer.confidence) || !answer.probabilities) return false;
  if (question.type === "choice" && answer.type === "choice") {
    return Object.hasOwn(question.criteria, answer.choice) &&
      Object.keys(question.criteria).every(key => probability(answer.probabilities[key]));
  }
  return question.type === "score" && answer.type === "score" && Number.isFinite(answer.score) &&
    question.criteria.every((label, index) => (provider === "google" && label === "") ||
      (probability(answer.probabilities[index]) && typeof answer.legend?.[index] === "string"));
}
