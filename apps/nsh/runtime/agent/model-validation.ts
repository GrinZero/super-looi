import type {
  CompatibleApiProtocol,
  CustomEndpointConfig,
} from "@super-looi/runtime/agent/llm-providers";
import type { ModelConfiguration } from "./types.js";

export function validateLegacyConfig(
  config: ModelConfiguration,
): ModelConfiguration {
  if (
    typeof config?.baseUrl !== "string" ||
    typeof config.model !== "string" ||
    typeof config.apiKey !== "string"
  ) {
    throw new Error("@looi:runtimeModelSettingsAreIncomplete");
  }
  let url: URL;
  try {
    url = new URL(config.baseUrl);
  } catch {
    throw new Error("@looi:runtimeUseAnHttpsModelUrlWithoutCredentialsOr");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("@looi:runtimeUseAnHttpsModelUrlWithoutCredentialsOr");
  }
  if (
    !config.model.trim() ||
    config.model.length > 256 ||
    !config.apiKey.trim() ||
    config.apiKey.length > 8192
  ) {
    throw new Error("@looi:runtimeEnterAModelNameAndApiKey");
  }
  return {
    baseUrl: url.href.replace(/\/$/, ""),
    model: config.model.trim(),
    apiKey: config.apiKey.trim(),
  };
}

export function isValidCustomEndpoint(custom?: CustomEndpointConfig): boolean {
  if (
    !custom ||
    typeof custom.baseUrl !== "string" ||
    typeof custom.modelId !== "string"
  ) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(custom.baseUrl);
  } catch {
    return false;
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    return false;
  }
  return Boolean(custom.modelId.trim() && custom.modelId.length <= 256);
}

export function validateCustomEndpoint(
  custom?: CustomEndpointConfig,
): CustomEndpointConfig {
  if (
    !custom ||
    typeof custom.baseUrl !== "string" ||
    typeof custom.modelId !== "string"
  ) {
    throw new Error("@looi:runtimeCustomEndpointSettingsAreIncomplete");
  }
  let url: URL;
  try {
    url = new URL(custom.baseUrl);
  } catch {
    throw new Error("@looi:runtimeUseAnHttpsModelUrlWithoutCredentialsOr");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("@looi:runtimeUseAnHttpsModelUrlWithoutCredentialsOr");
  }
  const model = custom.modelId.trim();
  if (!model || model.length > 256) throw new Error("@looi:runtimeEnterAModelName");
  const validProtocols: CompatibleApiProtocol[] = [
    "openai-completions",
    "openai-responses",
    "anthropic-messages",
  ];
  const api = validProtocols.includes(custom.api)
    ? custom.api
    : "openai-completions";
  return {
    api,
    baseUrl: url.href.replace(/\/$/, ""),
    modelId: model,
  };
}
