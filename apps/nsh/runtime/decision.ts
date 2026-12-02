import type { Vault } from "./vault.js";
import { extractPluginFailure, PluginKernelError } from "./plugins/errors.js";

export type DecisionQuestion =
  | { type: "noul"; instructions: string; criteria?: { true?: string; false?: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string | null> }
  | { type: "score"; instructions: string; criteria: readonly string[] };

export interface DecisionRequest {
  state: string | Record<string, unknown> | readonly unknown[];
  questions: Record<string, DecisionQuestion>;
}

export type DecisionAnswer =
  | { type: "noul"; noul: number }
  | { type: "choice"; choice: string; confidence: number; probabilities: Record<string, number> }
  | { type: "score"; score: number; confidence: number; probabilities: Record<string, number>; legend: Record<string, string> };

export interface DecisionResult {
  model: string;
  answers: Record<string, DecisionAnswer>;
}

export const defaultDecisionSettings = {
  endpoint: "https://api.typesafe.ai/v1/systemone",
  model: "jev-latest",
  hasKey: false,
};

type SavedSettings = { endpoint: string; model: string; apiKey: string };

export class DecisionModels {
  constructor(private readonly vault: Vault) {}

  private read(): SavedSettings {
    const raw = this.vault.get("decision");
    return raw ? JSON.parse(raw) : { ...defaultDecisionSettings, apiKey: "" };
  }

  snapshot() {
    const { endpoint, model, apiKey } = this.read();
    return { endpoint, model, hasKey: Boolean(apiKey) };
  }

  save(input: SavedSettings) {
    const endpoint = new URL(input.endpoint.trim());
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password) {
      throw new Error("@looi:decisionHttpsRequired");
    }
    const previous = this.read();
    const model = input.model.trim();
    const apiKey = input.apiKey.trim() || (endpoint.href === previous.endpoint ? previous.apiKey : "");
    if (!model || !apiKey) throw new Error("@looi:decisionCredentialsRequired");
    this.vault.set("decision", JSON.stringify({ endpoint: endpoint.href, model, apiKey }));
    return { endpoint: endpoint.href, model, hasKey: true };
  }

  async decide(request: DecisionRequest): Promise<DecisionResult> {
    let stage = "decision.configuration";
    let secret = "";
    try {
      const { endpoint, model, apiKey } = this.read();
      secret = apiKey;
      if (!apiKey) throw new PluginKernelError({ stage, code: "ERR_DECISION_UNCONFIGURED", reason: "Decision model credentials are missing" });
      stage = "decision.request";
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model, state: request.state, questions: request.questions }),
      });
      stage = "decision.response";
      if (!response.ok) {
        throw new PluginKernelError({ stage, code: response.status, reason: (await response.text()) || response.statusText || String(response.status) });
      }
      const result = await response.json() as DecisionResult;
      if (typeof result?.model !== "string") throw new Error("Missing decision response model");
      for (const [name, question] of Object.entries(request.questions)) {
        const answer = result.answers?.[name];
        if (!answer || answer.type !== question.type || !validAnswer(answer, question)) {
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

function validAnswer(answer: DecisionAnswer, question: DecisionQuestion): boolean {
  const probability = (n: number) => Number.isFinite(n) && n >= 0 && n <= 1;
  if (answer.type === "noul") return probability(answer.noul);
  if (!probability(answer.confidence) || !answer.probabilities) return false;
  if (question.type === "choice" && answer.type === "choice") {
    return Object.hasOwn(question.criteria, answer.choice) &&
      Object.keys(question.criteria).every(key => probability(answer.probabilities[key]));
  }
  return question.type === "score" && answer.type === "score" && Number.isFinite(answer.score) &&
    question.criteria.every((_, index) => probability(answer.probabilities[index]) && typeof answer.legend?.[index] === "string");
}
