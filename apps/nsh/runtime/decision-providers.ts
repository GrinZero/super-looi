import type { DecisionAnswer, DecisionRequest, DecisionResult } from "./decision.js";
import { PluginKernelError } from "./plugins/errors.js";

export const decisionProviders = {
  jev: { label: "TypeSafe · Jev", endpoint: "https://api.typesafe.ai/v1/systemone", model: "jev-latest" },
  openai: { label: "OpenAI", endpoint: "https://api.openai.com/v1/decisions", model: "gpt-6-luna" },
  google: { label: "Google", endpoint: "https://generativelanguage.googleapis.com/v1beta/decisions", model: "gemini-decision-1" },
} as const;
export type DecisionProviderId = keyof typeof decisionProviders;

export function decisionPayload(provider: DecisionProviderId, model: string, request: DecisionRequest) {
  const { questions, state } = request;
  if (provider === "jev") return { model, state, questions };
  const input = typeof state === "string" ? state : JSON.stringify(state);
  if (provider === "google") {
    const entries = Object.entries(questions).map(([name, q]) => {
      if (q.type === "noul" && q.criteria) {
        return [name, { ...q, criteria: { true_description: q.criteria.true, false_description: q.criteria.false } }];
      }
      if (q.type === "choice") {
        const criteria = Object.fromEntries(Object.entries(q.criteria).map(([key, description]) => [key, description ?? key]));
        return [name, { ...q, criteria }];
      }
      return [name, q];
    });
    return { model, input, questions: Object.fromEntries(entries) };
  }
  return { model, input, questions: Object.entries(questions).map(([name, q]) => {
    if (q.type === "choice") {
      const choices = Object.entries(q.criteria).map(([value, description]) => ({ value, description: description ?? undefined }));
      return { name, type: q.type, instructions: q.instructions, choices };
    }
    if (q.type === "score") {
      return { name, type: q.type, instructions: q.instructions, levels: q.criteria.map(label => ({ label })) };
    }
    const instructions = [q.instructions];
    if (q.criteria?.true) instructions.push("True: " + q.criteria.true);
    if (q.criteria?.false) instructions.push("False: " + q.criteria.false);
    return { name, type: "predicate", instructions: instructions.join("\n") };
  }) };
}

type OpenAiAnswer = { name: string } & (
  | { type: "refusal" }
  | { type: "predicate"; probability: number }
  | { type: "choice"; choice: string; confidence: number; probabilities: { value: string; probability: number }[] }
  | { type: "score"; score: number; confidence: number; probabilities: { value: number; label: string; probability: number }[] }
);

function openAiAnswer(answer: OpenAiAnswer): DecisionAnswer {
  if (answer.type === "refusal") throw new PluginKernelError({
    stage: "decision.response", code: "refusal", reason: `OpenAI declined question "${answer.name}"`,
  });
  if (answer.type === "predicate") return { type: "noul", noul: answer.probability };
  const probabilities = Object.fromEntries(answer.probabilities.map(p => [p.value, p.probability]));
  if (answer.type === "choice") return { type: "choice", choice: answer.choice, confidence: answer.confidence, probabilities };
  const legend = Object.fromEntries(answer.probabilities.map(p => [p.value, p.label]));
  return { type: "score", score: answer.score, confidence: answer.confidence, probabilities, legend };
}

export function decisionResponse(provider: DecisionProviderId, model: string, body: unknown): DecisionResult {
  if (provider === "openai") {
    const data = body as { model: string; answers: OpenAiAnswer[] };
    return { model: data.model, answers: Object.fromEntries(data.answers.map(answer => [answer.name, openAiAnswer(answer)])) };
  }
  if (provider === "google") {
    const data = body as { answers: DecisionResult["answers"]; prompt_feedback?: { block_reason?: string; block_reason_message?: string } };
    const feedback = data.prompt_feedback;
    if (feedback?.block_reason) throw new PluginKernelError({
      stage: "decision.response", code: feedback.block_reason, reason: feedback.block_reason_message || feedback.block_reason,
    });
    return { model, answers: data.answers };
  }
  return body as DecisionResult;
}
