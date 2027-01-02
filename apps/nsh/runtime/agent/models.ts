import { randomUUID } from "node:crypto";
import {
  ModelProviderCatalogRegistry,
  VaultCredentialStore,
  createLooiModelsRegistry,
  syncLooiModelsRegistry,
  type ActiveLlmSelection,
  type CustomEndpointConfig,
  type LlmChannelSpec,
  type ModelVaultEnvelope,
} from "@super-looi/runtime/agent/llm-providers";
import {
  TierResolutionError,
  type AgentModelTier,
  type ResolvedModelCandidate,
  type TierExecutionPlan,
  type TierFallbackPolicy,
  type TierModelBinding,
} from "@super-looi/runtime/agent/tiered-models";
import type { UserActionRef } from "@super-looi/contracts";
import { uiMessage } from "../messages.js";
import { chooseConnectedModelId, OnlineModelFetchError, type OnlineModel } from "../model-list.js";
import { redactSecret } from "../openai-setup.js";
import type { UiActionGuard, Vault } from "../vault.js";
import {
  applyClearTierModel,
  applySetTierFallbackPolicy,
  applySetTierModel,
  buildLlmCatalogSnapshot,
  getAffectedTiersForPlugin,
  resolveTierPlanFromEnvelope,
} from "./model-tiers.js";
import { isValidCustomEndpoint } from "./model-validation.js";
import {
  applyRemoveCredentialMutation,
  applyTierBindingMutation,
  buildCandidateStreamConfig,
  collectVaultSecrets,
  doesRemovingCredentialAffectMain,
  fetchOnlineModelsForProvider,
  prepareSaveApiKeyInput,
  probeOnlineModelsForCredentials,
  recordCustomProviderModelIfUnknown,
} from "./model-vault-ops.js";
import { LlmOAuthFlow } from "./oauth.js";
import type {
  LlmCatalogSnapshot,
  LlmConnectionTestInput,
  LlmConnectionTestResult,
  LlmModelStreamConfig,
  LlmOAuthUiEvent,
} from "./types.js";

type MutableModels = ReturnType<typeof createLooiModelsRegistry>;

export interface ConversationState {
  id: string;
  persisted: boolean;
}

export interface LlmModelManagerHooks {
  vault: Vault;
  catalog?: ModelProviderCatalogRegistry;
  assertUiAction: UiActionGuard;
  isClosed: () => boolean;
  isForegroundBusy: () => boolean;
  hasExecutor: () => boolean;
  getConversationState: () => ConversationState;
  setConversationState: (state: ConversationState) => void;
  onBeforeExecutorRebuild: () => Promise<void>;
  onSelectionCommitted: (selection: ActiveLlmSelection) => void;
  onCatalogChanged?: (snapshot: LlmCatalogSnapshot) => void;
  onMutationSettled?: () => void;
}

/**
 * Owns the LLM provider catalog, credential CRUD, online model list caching,
 * transactional vault updates with executor rollback, and provider OAuth orchestration.
 */
export class LlmModelManager {
  readonly store: VaultCredentialStore;
  readonly registry: MutableModels;
  readonly catalog: ModelProviderCatalogRegistry;
  private readonly fetchedModels = new Map<string, OnlineModel[]>();
  private readonly modelFetchErrors = new Map<string, string>();
  private readonly modelFetchVersions = new Map<string, number>();
  private readonly oauth = new LlmOAuthFlow();
  private readonly catalogListeners = new Set<(snapshot: LlmCatalogSnapshot) => void>();
  private readonly catalogUnsubscribe: () => void;
  private mutating = false;

  constructor(private readonly hooks: LlmModelManagerHooks) {
    this.catalog = hooks.catalog ?? new ModelProviderCatalogRegistry();
    this.store = new VaultCredentialStore(hooks.vault, {
      conversationId: () => this.hooks.getConversationState().id,
    });
    this.registry = createLooiModelsRegistry(this.store, { catalog: this.catalog });
    this.catalogUnsubscribe = this.catalog.subscribe(() => {
      if (this.hooks.isClosed()) return;
      syncLooiModelsRegistry(
        this.registry,
        this.store.readEnvelope(),
        this.catalog,
        this.fetchedModelIdMap(),
      );
      const snap = this.snapshot();
      this.hooks.onCatalogChanged?.(snap);
      for (const listener of this.catalogListeners) listener(snap);
    });
  }

  subscribeCatalog(listener: (snapshot: LlmCatalogSnapshot) => void): () => void {
    this.catalogListeners.add(listener);
    return () => this.catalogListeners.delete(listener);
  }

  dispose(): void {
    this.cancelOAuth();
    this.catalogUnsubscribe();
    this.catalogListeners.clear();
  }

  get isBusy(): boolean {
    return this.mutating || this.oauth.isActive;
  }

  get isOAuthActive(): boolean {
    return this.oauth.isActive;
  }

  private assertCanMutate(allowDuringOAuth = false): void {
    if (
      this.hooks.isClosed() ||
      this.hooks.isForegroundBusy() ||
      this.mutating ||
      (!allowDuringOAuth && this.oauth.isActive)
    ) {
      throw new Error("@looi:runtimeStopTheCurrentTaskOrCancelSigninFirst");
    }
  }

  private findChannel(providerId: string): LlmChannelSpec {
    const channel = this.catalog.getChannelSpec(providerId);
    if (channel) return channel;
    throw new Error(uiMessage("unknownProvider", { provider: providerId }));
  }

  private isSelectableSelection(envelope: ModelVaultEnvelope, selection?: ActiveLlmSelection): selection is ActiveLlmSelection {
    if (!selection || !envelope.credentials[selection.providerId]) return false;
    return selection.providerId === "custom" ? this.isValidCustomEndpoint(envelope.custom) : true;
  }

  private fetchedModelIdMap(): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const [providerId, models] of this.fetchedModels.entries()) {
      out.set(
        providerId,
        models.map((m) => m.id),
      );
    }
    return out;
  }

  private emitCatalogSnapshot(snapshot: LlmCatalogSnapshot): void {
    this.hooks.onCatalogChanged?.(snapshot);
    for (const listener of this.catalogListeners) listener(snapshot);
  }

  private mainSelection(envelope: ModelVaultEnvelope): ActiveLlmSelection | undefined {
    try {
      const plan = resolveTierPlanFromEnvelope({
        tier: "main",
        envelope,
        catalog: this.catalog,
        modelsRegistry: this.registry,
        fetchedModels: this.fetchedModels,
      });
      const lead = plan.candidates[0];
      if (!lead) return undefined;
      const cred = envelope.credentials[lead.providerId];
      const authType =
        lead.authType === "oauth" || (lead.authType !== "api_key" && cred?.type === "oauth")
          ? "oauth"
          : "api_key";
      return { providerId: lead.providerId, modelId: lead.modelId, authType };
    } catch {
      return undefined;
    }
  }

  isValidCustomEndpoint(custom?: CustomEndpointConfig): boolean {
    return isValidCustomEndpoint(custom);
  }

  private bumpModelFetchVersion(providerId: string): number {
    const version = (this.modelFetchVersions.get(providerId) ?? 0) + 1;
    this.modelFetchVersions.set(providerId, version);
    this.modelFetchErrors.delete(providerId);
    return version;
  }

  private invalidateFetchedModels(providerId: string): number {
    const version = this.bumpModelFetchVersion(providerId);
    this.fetchedModels.delete(providerId);
    return version;
  }

  private async commitVaultTransaction(options: {
    willRebuildExecutor: boolean;
    nextConversationId?: string;
    signal?: AbortSignal;
    mutate: (draft: ModelVaultEnvelope) => ModelVaultEnvelope;
  }): Promise<ModelVaultEnvelope> {
    const prevEnvelope = this.store.readEnvelope();
    const prevConversation = this.hooks.getConversationState();

    this.mutating = true;
    try {
      let nextEnvelope: ModelVaultEnvelope;
      try {
        if (options.willRebuildExecutor) await this.hooks.onBeforeExecutorRebuild();
        if (this.hooks.isClosed()) throw new Error("@looi:runtimePageClosed");
        options.signal?.throwIfAborted();
        nextEnvelope = await this.store.updateEnvelopeAsync(
          options.mutate,
          options.signal ? { signal: options.signal } : undefined,
        );
      } catch (error) {
        this.hooks.setConversationState(prevConversation);
        syncLooiModelsRegistry(this.registry, prevEnvelope, this.catalog, this.fetchedModelIdMap());
        const prevSelection = this.mainSelection(prevEnvelope);
        if (options.willRebuildExecutor && !this.hooks.isClosed() && this.isSelectableSelection(prevEnvelope, prevSelection)) {
          this.hooks.onSelectionCommitted(prevSelection);
        }
        throw error;
      }

      if (options.nextConversationId) {
        this.hooks.setConversationState({ id: options.nextConversationId, persisted: true });
      }
      syncLooiModelsRegistry(this.registry, nextEnvelope, this.catalog, this.fetchedModelIdMap());
      const nextSelection = this.mainSelection(nextEnvelope);
      if (options.willRebuildExecutor && !this.hooks.isClosed() && this.isSelectableSelection(nextEnvelope, nextSelection)) {
        this.hooks.onSelectionCommitted(nextSelection);
      }
      return nextEnvelope;
    } finally {
      this.mutating = false;
      this.hooks.onMutationSettled?.();
    }
  }

  buildModelStreamConfig(candidate: Pick<ResolvedModelCandidate, "providerId" | "modelId">): LlmModelStreamConfig {
    return buildCandidateStreamConfig({
      envelope: this.store.readEnvelope(),
      catalog: this.catalog,
      registry: this.registry,
      candidate,
    });
  }

  resolveTierPlan(tier: AgentModelTier, override?: TierModelBinding): TierExecutionPlan {
    return resolveTierPlanFromEnvelope({
      tier,
      override,
      envelope: this.store.readEnvelope(),
      catalog: this.catalog,
      modelsRegistry: this.registry,
      fetchedModels: this.fetchedModels,
    });
  }

  getAffectedTiersForPlugin(pluginId: string) {
    return getAffectedTiersForPlugin(
      pluginId,
      this.store.readEnvelope(),
      this.catalog,
      this.registry,
      this.fetchedModels,
    );
  }

  resolveStreamConfig(): LlmModelStreamConfig | undefined {
    const envelope = this.store.readEnvelope();
    try {
      const plan = resolveTierPlanFromEnvelope({
        tier: "main",
        envelope,
        catalog: this.catalog,
        modelsRegistry: this.registry,
        fetchedModels: this.fetchedModels,
      });
      const lead = plan.candidates[0];
      if (!lead || !envelope.credentials[lead.providerId]) return undefined;
      if (lead.providerId === "custom" && !this.isValidCustomEndpoint(envelope.custom)) return undefined;
      return this.buildModelStreamConfig({ providerId: lead.providerId, modelId: lead.modelId });
    } catch (error) {
      if (error instanceof TierResolutionError) return undefined;
      throw error;
    }
  }

  secretValues(): string[] {
    return collectVaultSecrets(this.store.readEnvelope());
  }

  private redactProbeMessage(message: string, extraSecret?: string): string {
    let scrubbed = message;
    if (extraSecret) {
      scrubbed = redactSecret(scrubbed, extraSecret);
    }
    for (const secret of this.secretValues()) {
      scrubbed = redactSecret(scrubbed, secret);
    }
    return scrubbed.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]");
  }

  async testConnection(
    input: LlmConnectionTestInput,
    options: { signal?: AbortSignal; fetcher?: typeof fetch } = {},
  ): Promise<LlmConnectionTestResult> {
    const providerId = input.providerId;
    const rawKey = input.apiKey?.trim();
    let channel: LlmChannelSpec;
    let prepared: ReturnType<typeof prepareSaveApiKeyInput>;
    try {
      channel = this.findChannel(providerId);
      const envelope = this.store.readEnvelope();
      const effectiveCustom =
        providerId === "custom" ? (input.custom ?? envelope.custom) : undefined;
      prepared = prepareSaveApiKeyInput({
        providerId,
        apiKey: input.apiKey,
        modelId: input.modelId,
        custom: effectiveCustom,
        channel,
        existingCred: envelope.credentials[providerId],
      });
    } catch (error) {
      const reason = this.redactProbeMessage(
        error instanceof Error ? error.message : String(error),
        rawKey,
      );
      return {
        ok: false,
        providerId,
        stage: "llm.test.validate",
        code: "ERR_VALIDATION",
        reason,
      };
    }

    const secretToRedact =
      prepared.nextCred.type === "api_key" ? prepared.nextCred.key : rawKey;
    try {
      const models = await probeOnlineModelsForCredentials({
        providerId,
        nextCred: prepared.nextCred,
        validatedCustom: prepared.validatedCustom,
        channel,
        registry: this.registry,
        hasDraftApiKey: Boolean(rawKey),
        signal: options.signal,
        fetcher: options.fetcher,
      });
      options.signal?.throwIfAborted();
      return {
        ok: true,
        providerId,
        models,
      };
    } catch (error) {
      if (options.signal?.aborted) {
        return {
          ok: false,
          providerId,
          stage: "llm.test.request",
          code: "ERR_ABORTED",
          reason: this.redactProbeMessage(
            error instanceof Error ? error.message : "Aborted",
            secretToRedact,
          ),
        };
      }
      if (error instanceof OnlineModelFetchError) {
        return {
          ok: false,
          providerId,
          stage: error.stage,
          code: error.code,
          reason: this.redactProbeMessage(error.message, secretToRedact),
        };
      }
      return {
        ok: false,
        providerId,
        stage: "llm.test.request",
        code: "ERR_NETWORK",
        reason: this.redactProbeMessage(
          error instanceof Error ? error.message : "@looi:runtimeCouldNotLoadOnlineModels",
          secretToRedact,
        ),
      };
    }
  }

  snapshot(): LlmCatalogSnapshot {
    return buildLlmCatalogSnapshot({
      envelope: this.store.readEnvelope(),
      catalog: this.catalog,
      registry: this.registry,
      fetchedModels: this.fetchedModels,
      modelFetchErrors: this.modelFetchErrors,
    });
  }

  async refreshModels(providerId: string, signal?: AbortSignal): Promise<LlmCatalogSnapshot> {
    const envelope = this.store.readEnvelope();
    if (!envelope.credentials[providerId]) return this.snapshot();
    const channel = this.findChannel(providerId);
    const version = this.bumpModelFetchVersion(providerId);
    try {
      const models = await fetchOnlineModelsForProvider({
        providerId,
        envelope,
        channel,
        registry: this.registry,
        signal,
      });
      signal?.throwIfAborted();
      if (models && this.modelFetchVersions.get(providerId) === version) {
        this.fetchedModels.set(providerId, models);
        syncLooiModelsRegistry(
          this.registry,
          this.store.readEnvelope(),
          this.catalog,
          this.fetchedModelIdMap(),
        );
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      if (this.modelFetchVersions.get(providerId) === version) {
        const rawMessage =
          error instanceof Error ? error.message : "@looi:runtimeCouldNotLoadOnlineModels";
        this.modelFetchErrors.set(providerId, this.redactProbeMessage(rawMessage));
      }
    }
    const snap = this.snapshot();
    if (!this.hooks.isClosed()) {
      this.emitCatalogSnapshot(snap);
    }
    return snap;
  }

  async saveApiKey(
    input: { providerId: string; apiKey?: string; modelId?: string; custom?: CustomEndpointConfig; setActive?: boolean },
    action: UserActionRef,
  ): Promise<LlmCatalogSnapshot> {
    this.assertCanMutate();
    this.hooks.assertUiAction(action);

    const channel = this.findChannel(input.providerId);
    const envelope = this.store.readEnvelope();
    const { nextCred, validatedCustom, targetModelId } = prepareSaveApiKeyInput({
      providerId: input.providerId,
      apiKey: input.apiKey,
      modelId: input.modelId,
      custom: input.custom,
      channel,
      existingCred: envelope.credentials[input.providerId],
    });

    const isKnownModel = Boolean(this.registry.getModel(input.providerId, targetModelId));
    const shouldSetActive = input.setActive !== false;
    const willRebuildExecutor =
      shouldSetActive ||
      !envelope.tiers?.main ||
      envelope.tiers.main.providerId === input.providerId;
    const nextConversationId = shouldSetActive ? `session_${randomUUID()}` : undefined;

    await this.commitVaultTransaction({
      willRebuildExecutor,
      nextConversationId,
      mutate: (draft) => {
        draft.credentials[input.providerId] = nextCred;
        if (validatedCustom) draft.custom = validatedCustom;
        recordCustomProviderModelIfUnknown(draft, input.providerId, targetModelId, isKnownModel, this.fetchedModels);
        if (shouldSetActive && nextConversationId) {
          draft.conversationId = nextConversationId;
          return applySetTierModel(
            draft,
            "main",
            { providerId: input.providerId, modelId: targetModelId, authType: nextCred.type === "oauth" ? "oauth" : "api_key" },
            this.catalog,
          );
        }
        return draft;
      },
    });
    this.invalidateFetchedModels(input.providerId);
    syncLooiModelsRegistry(
      this.registry,
      this.store.readEnvelope(),
      this.catalog,
      this.fetchedModelIdMap(),
    );
    return this.snapshot();
  }

  private async bindTierSelection(
    input: { tier: AgentModelTier; providerId: string; modelId: string; authType?: TierModelBinding["authType"]; syncCustomModelId?: boolean },
    action: UserActionRef,
  ): Promise<LlmCatalogSnapshot> {
    this.assertCanMutate();
    this.hooks.assertUiAction(action);

    const providerId = input.providerId.trim();
    const modelId = input.modelId.trim();
    if (!providerId || !modelId) throw new Error("@looi:runtimeSelectOrEnterAModelId");

    const envelope = this.store.readEnvelope();
    const cred = envelope.credentials[providerId];
    if (!cred) throw new Error("@looi:runtimeConfigureThisProvidersApiKeyOrSignIn");

    const isKnownModel = Boolean(this.registry.getModel(providerId, modelId));
    const isMain = input.tier === "main";
    const current = envelope.tiers?.[input.tier];
    const changed = current?.providerId !== providerId || current?.modelId !== modelId;
    const nextConversationId = isMain && changed ? `session_${randomUUID()}` : undefined;

    await this.commitVaultTransaction({
      willRebuildExecutor: isMain && (changed || !this.hooks.hasExecutor()),
      nextConversationId,
      mutate: (draft) =>
        applyTierBindingMutation({
          draft,
          tier: input.tier,
          binding: {
            providerId,
            modelId,
            authType: input.authType ?? (cred.type === "oauth" ? "oauth" : "api_key"),
          },
          isKnownModel,
          fetchedModels: this.fetchedModels,
          catalog: this.catalog,
          nextConversationId,
          syncCustomModelId: input.syncCustomModelId,
        }),
    });
    return this.snapshot();
  }

  async selectActive(
    input: { providerId: string; modelId: string; addCustomModel?: boolean },
    action: UserActionRef,
  ): Promise<LlmCatalogSnapshot> {
    return this.bindTierSelection(
      { tier: "main", providerId: input.providerId, modelId: input.modelId, syncCustomModelId: true },
      action,
    );
  }

  async setTierModel(
    input: { tier: AgentModelTier; binding: TierModelBinding },
    action: UserActionRef,
  ): Promise<LlmCatalogSnapshot> {
    return this.bindTierSelection(
      {
        tier: input.tier,
        providerId: input.binding.providerId,
        modelId: input.binding.modelId,
        authType: input.binding.authType,
      },
      action,
    );
  }

  async clearTierModel(tier: AgentModelTier, action: UserActionRef): Promise<LlmCatalogSnapshot> {
    this.assertCanMutate();
    this.hooks.assertUiAction(action);
    const isMain = tier === "main";
    const nextConversationId = isMain ? `session_${randomUUID()}` : undefined;
    await this.commitVaultTransaction({
      willRebuildExecutor: isMain,
      nextConversationId,
      mutate: (draft) => {
        if (nextConversationId) draft.conversationId = nextConversationId;
        return applyClearTierModel(draft, tier);
      },
    });
    return this.snapshot();
  }

  async setTierFallbackPolicy(
    input: { tier: AgentModelTier; policy?: TierFallbackPolicy },
    action: UserActionRef,
  ): Promise<LlmCatalogSnapshot> {
    this.assertCanMutate();
    this.hooks.assertUiAction(action);
    await this.commitVaultTransaction({
      willRebuildExecutor: false,
      mutate: (draft) => applySetTierFallbackPolicy(draft, input.tier, input.policy),
    });
    return this.snapshot();
  }

  async removeCredential(providerId: string, action: UserActionRef): Promise<LlmCatalogSnapshot> {
    this.assertCanMutate();
    this.hooks.assertUiAction(action);
    const envelope = this.store.readEnvelope();
    const affectsMain = doesRemovingCredentialAffectMain(envelope, providerId);
    const nextConversationId = affectsMain ? `session_${randomUUID()}` : undefined;
    await this.commitVaultTransaction({
      willRebuildExecutor: affectsMain,
      nextConversationId,
      mutate: (draft) => applyRemoveCredentialMutation(draft, providerId, nextConversationId),
    });
    this.invalidateFetchedModels(providerId);
    return this.snapshot();
  }

  async startOAuth(
    providerId: string,
    action: UserActionRef,
    onEvent: (event: LlmOAuthUiEvent) => void,
  ): Promise<LlmCatalogSnapshot> {
    this.assertCanMutate();
    this.hooks.assertUiAction(action);
    const targetChannel = this.findChannel(providerId);
    const previousCredential = this.store.readEnvelope().credentials[providerId];
    const previousModels = this.fetchedModels.get(providerId);

    await this.oauth.run({
      providerId,
      modelsRegistry: this.registry,
      getDeviceId: () => this.store.ensureDeviceId(),
      validateManualCallback: (pid, raw, state, redirectUri, expectedClientId) =>
        this.catalog.validateManualOAuthCallback(
          pid,
          raw,
          state,
          redirectUri,
          expectedClientId,
        ),
      onEvent,
      afterLogin: async (signal) => {
        signal.throwIfAborted();
        await this.refreshModels(providerId, signal);
        const models = this.fetchedModels.get(providerId);
        if (targetChannel.onlineModelListOnly && !models?.length) {
          if (previousCredential?.type === "api_key") {
            const reason = this.modelFetchErrors.get(providerId) ??
              "@looi:runtimeNoOnlineModels";
            await this.store.modify(providerId, async () => previousCredential);
            this.invalidateFetchedModels(providerId);
            if (previousModels) this.fetchedModels.set(providerId, previousModels);
            syncLooiModelsRegistry(
              this.registry,
              this.store.readEnvelope(),
              this.catalog,
              this.fetchedModelIdMap(),
            );
            if (!this.hooks.isClosed()) {
              this.emitCatalogSnapshot(this.snapshot());
            }
            throw new Error(reason);
          }
          await this.commitVaultTransaction({
            willRebuildExecutor: true,
            signal,
            mutate: (draft) => draft,
          });
          if (!this.hooks.isClosed()) {
            this.emitCatalogSnapshot(this.snapshot());
          }
          return;
        }

        const envelope = this.store.readEnvelope();
        const targetModelId = chooseConnectedModelId(
          models,
          envelope.tiers?.main?.providerId === providerId ? envelope.tiers.main.modelId : "",
          targetChannel.defaultModelId,
          this.registry.getModels(providerId)[0]?.id ?? "",
          targetChannel.recommendedModels?.main,
        );
        const conversationId = `session_${randomUUID()}`;
        await this.commitVaultTransaction({
          willRebuildExecutor: true,
          nextConversationId: conversationId,
          signal,
          mutate: (draft) => {
            draft.conversationId = conversationId;
            return applySetTierModel(
              draft,
              "main",
              { providerId, modelId: targetModelId, authType: "oauth" },
              this.catalog,
            );
          },
        });
      },
    });
    return this.snapshot();
  }

  submitOAuthCallback(callbackUrl: string): void {
    this.oauth.submitCallback(callbackUrl);
  }

  cancelOAuth(): void {
    this.oauth.cancel();
  }
}
