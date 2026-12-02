export const decisionProtocols = {
  jev: "System One",
  openai: "OpenAI Decisions",
  google: "Gemini Decisions",
} as const;

export type DecisionProtocol = keyof typeof decisionProtocols;

export const decisionProviders = {
  jev: {
    label: "TypeSafe · Jev", protocol: "jev", endpoint: "https://api.typesafe.ai/v1/systemone", model: "jev-latest",
    docs: "https://docs.typesafe.ai/introduction/quickstart", keys: "https://console.typesafe.ai/keys",
  },
  openai: {
    label: "OpenAI", protocol: "openai", endpoint: "https://api.openai.com/v1/decisions", model: "gpt-6-luna",
    docs: "https://developers.openai.com/api/docs/guides/decisions", keys: "https://platform.openai.com/api-keys",
  },
  google: {
    label: "Google", protocol: "google", endpoint: "https://generativelanguage.googleapis.com/v1beta/decisions", model: "gemini-decision-1",
    docs: "https://aistudio.google.com/docs/decisions-api", keys: "https://aistudio.google.com/apikey",
  },
  openrouter: {
    label: "OpenRouter", protocol: "jev", endpoint: "https://openrouter.ai/api/alpha/decisions", model: "typesafe/jev-1.13",
    docs: "https://openrouter.ai/blog/tutorials/jev-vs-llm-when-to-use-each/", keys: "https://openrouter.ai/settings/keys",
  },
  vercel: {
    label: "Vercel AI Gateway", protocol: "openai", endpoint: "https://ai-gateway.vercel.sh/v1/decisions", model: "openai/gpt-6-luna-decisions",
    docs: "https://vercel.com/changelog/openai-decisions-api-now-available-on-ai-gateway",
    keys: "https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai-gateway%2Fapi-keys&title=AI+Gateway+API+Keys",
  },
  custom: { label: "", protocol: "openai", endpoint: "", model: "", docs: "", keys: "" },
} as const;

export type DecisionProviderId = keyof typeof decisionProviders;

export function isCustomDecision(id: DecisionProviderId) {
  return id === "openrouter" || id === "vercel" || id === "custom";
}
