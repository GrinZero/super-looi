import type {
  CompatibleApiProtocol,
  CustomEndpointConfig,
} from "@super-looi/runtime/agent/llm-providers";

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
