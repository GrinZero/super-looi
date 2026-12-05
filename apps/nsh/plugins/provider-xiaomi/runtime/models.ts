import type { DynamicProviderModelSpec } from "../../../runtime/plugins/model-provider-contracts.js";

export const XIAOMI_MODELS: readonly DynamicProviderModelSpec[] = [
  {"id":"mimo-v2.6-flash","name":"MiMo-V2.6-Flash","api":"openai-completions","reasoning":true,"input":["text","image"],"contextWindow":1048576,"maxTokens":131072,"cost":{"input":0.14,"output":0.28,"cacheRead":0.0028,"cacheWrite":0},"compat":{"supportsStrictMode":true,"supportsReasoningEffort":false,"requiresReasoningContentOnAssistantMessages":true,"thinkingFormat":"deepseek"}},
  {"id":"mimo-v2.6-pro","name":"MiMo-V2.6-Pro","api":"openai-completions","reasoning":true,"input":["text","image"],"contextWindow":1048576,"maxTokens":131072,"cost":{"input":0.435,"output":0.87,"cacheRead":0.0036,"cacheWrite":0},"compat":{"supportsStrictMode":true,"supportsReasoningEffort":false,"requiresReasoningContentOnAssistantMessages":true,"thinkingFormat":"deepseek"}},
  {"id":"mimo-v2.6-pro-ultraspeed","name":"MiMo-V2.6-Pro-UltraSpeed","api":"openai-completions","reasoning":true,"input":["text","image"],"contextWindow":1048576,"maxTokens":131072,"cost":{"input":4.35,"output":8.7,"cacheRead":0.036,"cacheWrite":0},"compat":{"supportsStrictMode":true,"supportsReasoningEffort":false,"requiresReasoningContentOnAssistantMessages":true,"thinkingFormat":"deepseek"}},
];

export const XIAOMI_TOKEN_PLAN_CN_MODELS: readonly DynamicProviderModelSpec[] = [
  {"id":"mimo-v2.6-flash","name":"MiMo-V2.6-Flash","api":"openai-completions","reasoning":true,"input":["text","image"],"contextWindow":1048576,"maxTokens":131072,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0},"compat":{"supportsStrictMode":true,"supportsReasoningEffort":false,"requiresReasoningContentOnAssistantMessages":true,"thinkingFormat":"deepseek"}},
  {"id":"mimo-v2.6-pro","name":"MiMo-V2.6-Pro","api":"openai-completions","reasoning":true,"input":["text","image"],"contextWindow":1048576,"maxTokens":131072,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0},"compat":{"supportsStrictMode":true,"supportsReasoningEffort":false,"requiresReasoningContentOnAssistantMessages":true,"thinkingFormat":"deepseek"}},
];

export const XIAOMI_TOKEN_PLAN_SGP_MODELS: readonly DynamicProviderModelSpec[] = [
  {"id":"mimo-v2.6-flash","name":"MiMo-V2.6-Flash","api":"openai-completions","reasoning":true,"input":["text","image"],"contextWindow":1048576,"maxTokens":131072,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0},"compat":{"supportsStrictMode":true,"supportsReasoningEffort":false,"requiresReasoningContentOnAssistantMessages":true,"thinkingFormat":"deepseek"}},
  {"id":"mimo-v2.6-pro","name":"MiMo-V2.6-Pro","api":"openai-completions","reasoning":true,"input":["text","image"],"contextWindow":1048576,"maxTokens":131072,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0},"compat":{"supportsStrictMode":true,"supportsReasoningEffort":false,"requiresReasoningContentOnAssistantMessages":true,"thinkingFormat":"deepseek"}},
];

export const XIAOMI_TOKEN_PLAN_AMS_MODELS: readonly DynamicProviderModelSpec[] = [
  {"id":"mimo-v2.6-flash","name":"MiMo-V2.6-Flash","api":"openai-completions","reasoning":true,"input":["text","image"],"contextWindow":1048576,"maxTokens":131072,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0},"compat":{"supportsStrictMode":true,"supportsReasoningEffort":false,"requiresReasoningContentOnAssistantMessages":true,"thinkingFormat":"deepseek"}},
  {"id":"mimo-v2.6-pro","name":"MiMo-V2.6-Pro","api":"openai-completions","reasoning":true,"input":["text","image"],"contextWindow":1048576,"maxTokens":131072,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0},"compat":{"supportsStrictMode":true,"supportsReasoningEffort":false,"requiresReasoningContentOnAssistantMessages":true,"thinkingFormat":"deepseek"}},
];
