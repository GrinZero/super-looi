import type { CascadedLocalAsrModelId } from "./cascaded/model-types.js";
import type { Vault } from "../vault.js";
import { MOSS_DEFAULT_VOICE_ID } from "../../voice-defaults.js";
import { readModelVaultApiKey } from "../openai-setup.js";
import { normalizeWakeAckMode, type WakeAckMode } from "./wake-ack/catalog.js";

export type CascadedAsrMode = "local" | "cloud";
export type CascadedTtsSource = "auto" | "local" | "mimo" | "minimax" | "openai" | "custom" | "system";
export type CascadedPausePreset = "fast" | "balanced" | "patient";

export interface CascadedLlmOverride {
  providerId: string;
  modelId: string;
}

export interface CascadedVoiceConfig {
  asrMode: CascadedAsrMode;
  localAsrModel: CascadedLocalAsrModelId;
  cloudAsrBaseUrl: string;
  cloudAsrApiKey: string;
  cloudAsrModel: string;
  llmOverride: CascadedLlmOverride | null;
  ttsSource: CascadedTtsSource;
  ttsVoiceId: string;
  ttsCustomBaseUrl: string;
  ttsCustomApiKey: string;
  ttsCustomModel: string;
  pausePreset: CascadedPausePreset;
  streamingSubtitleEnabled: boolean;
}

export interface CascadedVoiceConfigurationSnapshot {
  asrMode: CascadedAsrMode;
  localAsrModel: CascadedLocalAsrModelId;
  cloudAsrBaseUrl: string;
  hasCloudAsrApiKey: boolean;
  cloudAsrKeyHint?: string;
  cloudAsrModel: string;
  llmOverride: CascadedLlmOverride | null;
  ttsSource: CascadedTtsSource;
  ttsVoiceId: string;
  ttsCustomBaseUrl: string;
  hasTtsCustomApiKey: boolean;
  ttsCustomKeyHint?: string;
  ttsCustomModel: string;
  pausePreset: CascadedPausePreset;
  streamingSubtitleEnabled: boolean;
}

export interface VoiceConfigurationSnapshot {
  hasKey: boolean;
  keyHint?: string;
  providerId: string;
  providerLabel: string;
  voiceId: string;
  configuredProviders: Record<string, boolean>;
  cascaded?: CascadedVoiceConfigurationSnapshot;
}

const VALID_LOCAL_ASR_MODELS = new Set<CascadedLocalAsrModelId>(["sensevoice", "whisper-small", "whisper-turbo"]);
const VALID_ASR_MODES = new Set<CascadedAsrMode>(["local", "cloud"]);
const VALID_TTS_SOURCES = new Set<CascadedTtsSource>(["auto", "local", "mimo", "minimax", "openai", "custom", "system"]);
const VALID_PAUSE_PRESETS = new Set<CascadedPausePreset>(["fast", "balanced", "patient"]);
const MIMO_MODEL_PROVIDERS = [
  "xiaomi",
  "xiaomi-token-plan-cn",
  "xiaomi-token-plan-sgp",
  "xiaomi-token-plan-ams",
] as const;

function defaultCascadedConfig(): CascadedVoiceConfig {
  return {
    asrMode: "local",
    localAsrModel: "sensevoice",
    cloudAsrBaseUrl: "",
    cloudAsrApiKey: "",
    cloudAsrModel: "",
    llmOverride: null,
    ttsSource: "auto",
    ttsVoiceId: "",
    ttsCustomBaseUrl: "",
    ttsCustomApiKey: "",
    ttsCustomModel: "",
    pausePreset: "balanced",
    streamingSubtitleEnabled: false,
  };
}

const trimString = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const keyHintFor = (secret: string): string | undefined =>
  secret.length >= 4 ? `••••••••${secret.slice(-4)}` : undefined;

function validateEnum<T extends string>(allowed: ReadonlySet<T>, value: unknown, fieldName: string): T {
  if (!allowed.has(value as T)) {
    throw new Error(`Invalid ${fieldName}: ${String(value)}`);
  }
  return value as T;
}

function validateOptionalUrl(raw: unknown, fieldName: string): string {
  if (typeof raw !== "string") throw new Error(`Invalid ${fieldName}: expected string`);
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${fieldName}: malformed URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid ${fieldName}: expected http or https URL`);
  }
  return trimmed;
}

function validateOptionalSecret(raw: unknown, fieldName: string): string {
  if (typeof raw !== "string" || raw.length > 8192 || /[\r\n]/.test(raw)) {
    throw new Error(`Invalid ${fieldName}`);
  }
  return raw.trim();
}

function validateOptionalLine(raw: unknown, fieldName: string, maxLen = 256): string {
  if (typeof raw !== "string" || /[\r\n]/.test(raw)) {
    throw new Error(`Invalid ${fieldName}`);
  }
  const trimmed = raw.trim();
  if (trimmed.length > maxLen) {
    throw new Error(`Invalid ${fieldName}: exceeds ${maxLen} characters`);
  }
  return trimmed;
}

function normalizePersistedCascadedConfig(raw: unknown): CascadedVoiceConfig {
  const defaults = defaultCascadedConfig();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaults;
  const r = raw as Record<string, unknown>;
  let llmOverride: CascadedLlmOverride | null = null;
  if (r.llmOverride && typeof r.llmOverride === "object") {
    const o = r.llmOverride as Record<string, unknown>;
    const providerId = trimString(o.providerId);
    const modelId = trimString(o.modelId);
    if (providerId && modelId) llmOverride = { providerId, modelId };
  }
  return {
    asrMode: VALID_ASR_MODES.has(r.asrMode as CascadedAsrMode) ? (r.asrMode as CascadedAsrMode) : defaults.asrMode,
    localAsrModel: VALID_LOCAL_ASR_MODELS.has(r.localAsrModel as CascadedLocalAsrModelId)
      ? (r.localAsrModel as CascadedLocalAsrModelId)
      : defaults.localAsrModel,
    cloudAsrBaseUrl: trimString(r.cloudAsrBaseUrl),
    cloudAsrApiKey: trimString(r.cloudAsrApiKey),
    cloudAsrModel: trimString(r.cloudAsrModel),
    llmOverride,
    ttsSource: VALID_TTS_SOURCES.has(r.ttsSource as CascadedTtsSource) ? (r.ttsSource as CascadedTtsSource) : defaults.ttsSource,
    ttsVoiceId: trimString(r.ttsVoiceId),
    ttsCustomBaseUrl: trimString(r.ttsCustomBaseUrl),
    ttsCustomApiKey: trimString(r.ttsCustomApiKey),
    ttsCustomModel: trimString(r.ttsCustomModel),
    pausePreset: VALID_PAUSE_PRESETS.has(r.pausePreset as CascadedPausePreset)
      ? (r.pausePreset as CascadedPausePreset)
      : defaults.pausePreset,
    streamingSubtitleEnabled: Boolean(r.streamingSubtitleEnabled),
  };
}

/**
 * Owns cross-session voice credential persistence, model-vault API key fallback,
 * speaker ID validation, wake preference storage, and cascaded pipeline config.
 */
export class VoiceCredentialStore {
  private apiKeys: Record<string, string> = {};
  private selectedVoiceId = "";
  private voiceIds: Record<string, string> = {};
  private selectedProvider = "";
  private wake = true;
  private wakeAutoTurn = true;
  private wakeAck: WakeAckMode = "voice";
  private cascadedState: CascadedVoiceConfig = defaultCascadedConfig();
  private cascadedPersisted = false;
  readonly corruptOnLoad: boolean;

  constructor(private readonly vault: Vault) {
    let corrupt = false;
    try {
      const saved = vault.get("voice");
      if (saved) {
        const config = JSON.parse(saved);
        if (config.apiKeys && typeof config.apiKeys === "object") {
          this.apiKeys = { ...config.apiKeys };
        }
        if (typeof config.apiKey === "string" && config.apiKey.trim()) {
          this.apiKeys.doubao ??= config.apiKey.trim();
        }
        if (config.voiceIds && typeof config.voiceIds === "object") {
          this.voiceIds = { ...config.voiceIds };
        }
        if (typeof config.voiceId === "string") {
          this.selectedVoiceId = config.voiceId.trim();
          if (this.selectedVoiceId) {
            this.voiceIds.doubao ??= this.selectedVoiceId;
          }
        }
        if (typeof config.providerId === "string") {
          this.selectedProvider = config.providerId.trim();
        }
        if (config.cascaded !== undefined) {
          this.cascadedState = normalizePersistedCascadedConfig(config.cascaded);
          this.cascadedPersisted = true;
        }
        this.wake = config.wakeEnabled !== false;
        this.wakeAutoTurn = config.wakeAutoTurnEnabled !== false;
        this.wakeAck = normalizeWakeAckMode(config.wakeAckMode);
      }
    } catch {
      corrupt = true;
    }
    this.corruptOnLoad = corrupt;
  }

  get wakeEnabled(): boolean {
    return this.wake;
  }

  get wakeAutoTurnEnabled(): boolean {
    return this.wakeAutoTurn;
  }

  get wakeAckMode(): WakeAckMode {
    return this.wakeAck;
  }

  get selectedProviderId(): string {
    return this.selectedProvider;
  }

  get voiceId(): string {
    return this.selectedVoiceId;
  }

  get cascadedConfig(): CascadedVoiceConfig {
    return {
      ...this.cascadedState,
      llmOverride: this.cascadedState.llmOverride ? { ...this.cascadedState.llmOverride } : null,
    };
  }

  voiceIdFor(providerId: string): string {
    if (providerId === "doubao") return this.voiceIds.doubao ?? this.selectedVoiceId;
    if (providerId === "cascaded") return this.cascadedState.ttsVoiceId;
    return this.voiceIds[providerId] ?? (providerId === "moss" ? MOSS_DEFAULT_VOICE_ID : "");
  }

  usesModelApiKey(providerId: string): boolean {
    return providerId !== "doubao" && providerId !== "cascaded" && !this.apiKeys[providerId];
  }

  resolveApiKey(providerId: string): string {
    if (providerId === "cascaded") return "";
    const own = this.apiKeys[providerId];
    if (own) return own;
    if (providerId === "doubao") return "";
    return this.resolveModelVaultKey(providerId);
  }

  isProviderReady(providerId: string, options?: { isLocalAsrReady?: boolean; isLocalTtsReady?: boolean }): boolean {
    return providerId === "cascaded"
      ? this.isCascadedReady(options?.isLocalAsrReady, options?.isLocalTtsReady)
      : Boolean(this.resolveApiKey(providerId));
  }

  cascadedSnapshot(): CascadedVoiceConfigurationSnapshot {
    const cloudHint = keyHintFor(this.cascadedState.cloudAsrApiKey);
    const ttsCustomHint = keyHintFor(this.cascadedState.ttsCustomApiKey);
    return {
      asrMode: this.cascadedState.asrMode,
      localAsrModel: this.cascadedState.localAsrModel,
      cloudAsrBaseUrl: this.cascadedState.cloudAsrBaseUrl,
      hasCloudAsrApiKey: Boolean(this.cascadedState.cloudAsrApiKey),
      ...(cloudHint ? { cloudAsrKeyHint: cloudHint } : {}),
      cloudAsrModel: this.cascadedState.cloudAsrModel,
      llmOverride: this.cascadedState.llmOverride ? { ...this.cascadedState.llmOverride } : null,
      ttsSource: this.cascadedState.ttsSource,
      ttsVoiceId: this.cascadedState.ttsVoiceId,
      ttsCustomBaseUrl: this.cascadedState.ttsCustomBaseUrl,
      hasTtsCustomApiKey: Boolean(this.cascadedState.ttsCustomApiKey),
      ...(ttsCustomHint ? { ttsCustomKeyHint: ttsCustomHint } : {}),
      ttsCustomModel: this.cascadedState.ttsCustomModel,
      pausePreset: this.cascadedState.pausePreset,
      streamingSubtitleEnabled: this.cascadedState.streamingSubtitleEnabled,
    };
  }

  configuration(providerId: string, options?: { isLocalAsrReady?: boolean; isLocalTtsReady?: boolean }): VoiceConfigurationSnapshot {
    const providerLabel =
      providerId === "doubao"
        ? "@looi:runtimeDoubao"
        : providerId === "moss"
          ? "MOSS-Live"
          : providerId === "openai"
            ? "OpenAI"
            : providerId === "cascaded"
              ? "@looi:runtimeCascadedVoice"
              : providerId;
    const isCascaded = providerId === "cascaded";
    const key = isCascaded ? "" : this.resolveApiKey(providerId);
    const tail = key.length >= 4 ? key.slice(-4) : "";
    const cascadedReady = this.isCascadedReady(options?.isLocalAsrReady, options?.isLocalTtsReady);
    return {
      hasKey: isCascaded ? cascadedReady : Boolean(key),
      ...(tail ? { keyHint: `••••••••${tail}` } : {}),
      providerId,
      providerLabel,
      voiceId: this.voiceIdFor(providerId),
      configuredProviders: {
        doubao: Boolean(this.resolveApiKey("doubao")),
        moss: Boolean(this.resolveApiKey("moss")),
        openai: Boolean(this.resolveApiKey("openai")),
        cascaded: cascadedReady,
      },
      ...(isCascaded ? { cascaded: this.cascadedSnapshot() } : {}),
    };
  }

  clearApiKey(providerId: string): void {
    if (providerId === "cascaded") {
      this.cascadedState = { ...this.cascadedState, cloudAsrApiKey: "", ttsCustomApiKey: "" };
      this.cascadedPersisted = true;
      this.save(true);
      return;
    }
    delete this.apiKeys[providerId];
    this.save(true);
  }

  setApiKey(providerId: string, rawValue: unknown): string {
    if (typeof rawValue !== "string" || !rawValue.trim() || rawValue.length > 8192 || /[\r\n]/.test(rawValue)) {
      throw new Error("@looi:runtimeEnterAValidVoiceApiKey");
    }
    const next = rawValue.trim();
    this.apiKeys[providerId] = next;
    this.save(true);
    return next;
  }

  setVoiceId(providerId: string, rawValue: string): void {
    if (!["doubao", "moss", "openai", "cascaded"].includes(providerId)) {
      throw new Error("@looi:runtimeThisVoiceServiceDoesNotSupportDoubaoSpeaker");
    }
    if (providerId === "cascaded") {
      this.cascadedState = { ...this.cascadedState, ttsVoiceId: validateOptionalLine(rawValue, "ttsVoiceId") };
      this.cascadedPersisted = true;
      this.save();
      return;
    }
    const next = rawValue.trim();
    if (next && !/^[A-Za-z0-9_-]{1,256}$/.test(next)) {
      throw new Error("@looi:runtimeEnterAValidDoubaoSpeakerId");
    }
    if (providerId === "doubao") this.selectedVoiceId = next;
    if (next) this.voiceIds[providerId] = next;
    else delete this.voiceIds[providerId];
    this.save();
  }

  setCascadedConfig(patch: Partial<CascadedVoiceConfig>): CascadedVoiceConfig {
    const next: CascadedVoiceConfig = {
      ...this.cascadedState,
      llmOverride: this.cascadedState.llmOverride ? { ...this.cascadedState.llmOverride } : null,
    };
    if (patch.asrMode !== undefined) next.asrMode = validateEnum(VALID_ASR_MODES, patch.asrMode, "asrMode");
    if (patch.localAsrModel !== undefined) {
      next.localAsrModel = validateEnum(VALID_LOCAL_ASR_MODELS, patch.localAsrModel, "localAsrModel");
    }
    if (patch.cloudAsrBaseUrl !== undefined) next.cloudAsrBaseUrl = validateOptionalUrl(patch.cloudAsrBaseUrl, "cloudAsrBaseUrl");
    if (patch.cloudAsrApiKey !== undefined) next.cloudAsrApiKey = validateOptionalSecret(patch.cloudAsrApiKey, "cloudAsrApiKey");
    if (patch.cloudAsrModel !== undefined) next.cloudAsrModel = validateOptionalLine(patch.cloudAsrModel, "cloudAsrModel");
    if (patch.llmOverride !== undefined) {
      if (patch.llmOverride === null) {
        next.llmOverride = null;
      } else {
        const providerId = validateOptionalLine(patch.llmOverride.providerId, "llmOverride.providerId");
        const modelId = validateOptionalLine(patch.llmOverride.modelId, "llmOverride.modelId");
        if (!providerId || !modelId) throw new Error("Invalid llmOverride: providerId and modelId must be non-empty");
        next.llmOverride = { providerId, modelId };
      }
    }
    if (patch.ttsSource !== undefined) next.ttsSource = validateEnum(VALID_TTS_SOURCES, patch.ttsSource, "ttsSource");
    if (patch.ttsVoiceId !== undefined) next.ttsVoiceId = validateOptionalLine(patch.ttsVoiceId, "ttsVoiceId");
    if (patch.ttsCustomBaseUrl !== undefined) next.ttsCustomBaseUrl = validateOptionalUrl(patch.ttsCustomBaseUrl, "ttsCustomBaseUrl");
    if (patch.ttsCustomApiKey !== undefined) next.ttsCustomApiKey = validateOptionalSecret(patch.ttsCustomApiKey, "ttsCustomApiKey");
    if (patch.ttsCustomModel !== undefined) next.ttsCustomModel = validateOptionalLine(patch.ttsCustomModel, "ttsCustomModel");
    if (patch.pausePreset !== undefined) next.pausePreset = validateEnum(VALID_PAUSE_PRESETS, patch.pausePreset, "pausePreset");
    if (patch.streamingSubtitleEnabled !== undefined) {
      if (typeof patch.streamingSubtitleEnabled !== "boolean") {
        throw new Error("Invalid streamingSubtitleEnabled: expected boolean");
      }
      next.streamingSubtitleEnabled = patch.streamingSubtitleEnabled;
    }

    const writesSecret = patch.cloudAsrApiKey !== undefined || patch.ttsCustomApiKey !== undefined;
    this.cascadedState = next;
    this.cascadedPersisted = true;
    this.save(writesSecret);
    return this.cascadedConfig;
  }

  setProviderId(providerId: string): void {
    this.selectedProvider = providerId.trim();
    this.save();
  }

  setWakeEnabled(enabled: boolean): void {
    this.wake = enabled;
    this.save();
  }

  setWakeAutoTurnEnabled(enabled: boolean): void {
    this.wakeAutoTurn = enabled;
    this.save();
  }

  setWakeAckMode(mode: WakeAckMode): void {
    this.wakeAck = normalizeWakeAckMode(mode);
    this.save();
  }

  private resolveModelVaultKey(providerId: string): string {
    return readModelVaultApiKey(this.vault, providerId);
  }

  private isCascadedReady(isLocalAsrReady = false, isLocalTtsReady = false): boolean {
    if (this.corruptOnLoad) return false;
    const asrReady =
      this.cascadedState.asrMode === "local"
        ? isLocalAsrReady
        : Boolean(this.cascadedState.cloudAsrApiKey);
    if (!asrReady) return false;
    switch (this.cascadedState.ttsSource) {
      case "local":
        return isLocalTtsReady;
      case "auto":
      case "system":
        return true;
      case "minimax":
        return ["minimax-cn", "minimax"].some((id) => Boolean(this.resolveModelVaultKey(id)));
      case "mimo":
        return MIMO_MODEL_PROVIDERS.some((id) => Boolean(this.resolveModelVaultKey(id)));
      case "openai":
        return Boolean(this.resolveApiKey("openai"));
      case "custom":
        return Boolean(this.cascadedState.ttsCustomBaseUrl);
    }
  }

  private save(requireVault = false): void {
    const hasSecrets =
      Object.keys(this.apiKeys).length > 0 ||
      Boolean(this.cascadedState.cloudAsrApiKey) ||
      Boolean(this.cascadedState.ttsCustomApiKey);
    try {
      this.vault.set(
        "voice",
        JSON.stringify({
          ...(this.apiKeys.doubao ? { apiKey: this.apiKeys.doubao } : {}),
          apiKeys: this.apiKeys,
          wakeEnabled: this.wake,
          wakeAutoTurnEnabled: this.wakeAutoTurn,
          wakeAckMode: this.wakeAck,
          ...(this.selectedVoiceId ? { voiceId: this.selectedVoiceId } : {}),
          ...(Object.keys(this.voiceIds).length > 0 ? { voiceIds: this.voiceIds } : {}),
          ...(this.selectedProvider ? { providerId: this.selectedProvider } : {}),
          ...(this.cascadedPersisted ? { cascaded: this.cascadedState } : {}),
        }),
      );
    } catch (error) {
      if (requireVault || hasSecrets) throw error;
    }
  }
}
