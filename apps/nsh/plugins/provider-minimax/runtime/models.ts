import type { DynamicProviderModelSpec } from "../../../runtime/plugins/model-provider-contracts.js";

export const MINIMAX_CN_MODELS: readonly DynamicProviderModelSpec[] = [
  {"id":"MiniMax-M2.7","name":"MiniMax-M2.7","api":"anthropic-messages","reasoning":true,"input":["text"],"contextWindow":204800,"maxTokens":131072,"cost":{"input":0.3137,"output":1.2549,"cacheRead":0.0627,"cacheWrite":0.3922}},
  {"id":"MiniMax-M2.7-highspeed","name":"MiniMax-M2.7-highspeed","api":"anthropic-messages","reasoning":true,"input":["text"],"contextWindow":204800,"maxTokens":131072,"cost":{"input":0.6275,"output":2.5098,"cacheRead":0.0627,"cacheWrite":0.3922}},
  {"id":"MiniMax-M3","name":"MiniMax-M3","api":"anthropic-messages","reasoning":true,"input":["text","image"],"contextWindow":1000000,"maxTokens":524288,"cost":{"input":0.3137,"output":1.2549,"cacheRead":0.0627,"cacheWrite":0,"tiers":[{"inputTokensAbove":512000,"input":0.6275,"output":2.5098,"cacheRead":0.1255,"cacheWrite":0}]}},
  {"id":"MiniMax-M3.1-Flash","name":"MiniMax-M3.1-Flash","api":"anthropic-messages","reasoning":true,"input":["text","image"],"contextWindow":1000000,"maxTokens":524288,"cost":{"input":0.1494,"output":0.5976,"cacheRead":0.0149,"cacheWrite":0},"compat":{"forceAdaptiveThinking":true}},
];

export const MINIMAX_GLOBAL_MODELS: readonly DynamicProviderModelSpec[] = [
  {"id":"MiniMax-M2.7","name":"MiniMax-M2.7","api":"anthropic-messages","reasoning":true,"input":["text"],"contextWindow":204800,"maxTokens":131072,"cost":{"input":0.3,"output":1.2,"cacheRead":0.06,"cacheWrite":0.375}},
  {"id":"MiniMax-M2.7-highspeed","name":"MiniMax-M2.7-highspeed","api":"anthropic-messages","reasoning":true,"input":["text"],"contextWindow":204800,"maxTokens":131072,"cost":{"input":0.6,"output":2.4,"cacheRead":0.06,"cacheWrite":0.375}},
  {"id":"MiniMax-M3","name":"MiniMax-M3","api":"anthropic-messages","reasoning":true,"input":["text","image"],"contextWindow":1000000,"maxTokens":524288,"cost":{"input":0.3,"output":1.2,"cacheRead":0.06,"cacheWrite":0,"tiers":[{"inputTokensAbove":512000,"input":0.6,"output":2.4,"cacheRead":0.12,"cacheWrite":0}]}},
  {"id":"MiniMax-M3.1-Flash","name":"MiniMax-M3.1-Flash","api":"anthropic-messages","reasoning":true,"input":["text","image"],"contextWindow":1000000,"maxTokens":524288,"cost":{"input":0.15,"output":0.6,"cacheRead":0.015,"cacheWrite":0},"compat":{"forceAdaptiveThinking":true}},
];
