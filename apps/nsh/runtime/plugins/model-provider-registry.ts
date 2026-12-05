import {
  ModelProviderCatalogRegistry,
} from "@super-looi/runtime/agent/llm-providers";
import type { EffectScope, PluginManifest } from "./contracts.js";
import type {
  PluginModelProviderCapability,
  PluginModelProviderRegistration,
} from "./model-provider-contracts.js";

/**
 * Host microkernel broker owning dynamic LLM provider adapters contributed by
 * `ai.model_provider` plugins and tying their registrations to each plugin's `EffectScope`.
 */
export class HostModelProviderBroker {
  constructor(
    readonly catalog: ModelProviderCatalogRegistry = new ModelProviderCatalogRegistry(),
  ) {}

  createScopedCapability(
    manifest: PluginManifest,
    defaultScope: EffectScope,
  ): PluginModelProviderCapability | undefined {
    if (!manifest.permissions.includes("ai.model_provider")) {
      return undefined;
    }

    return {
      registerProvider: (
        spec: PluginModelProviderRegistration,
        scope: EffectScope = defaultScope,
      ): (() => void) => {
        if (!scope.active) {
          return () => {};
        }

        const disposeCatalog = this.catalog.registerProvider({
          ...spec,
          pluginId: manifest.id,
        });
        const detachScope = scope.onDispose(() => {
          disposeCatalog();
        });

        let cleaned = false;
        return () => {
          if (cleaned) return;
          cleaned = true;
          detachScope();
          disposeCatalog();
        };
      },
      listRegisteredProviderIds: () =>
        this.catalog
          .getAllProviderSpecs()
          .filter((item) => item.pluginId === manifest.id)
          .map((item) => item.channel.providerId),
    };
  }
}
