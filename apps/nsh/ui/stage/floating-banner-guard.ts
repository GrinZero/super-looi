import type { PluginStagePresentation } from "../../runtime/plugins/shared-types.js";

export interface FloatingBannerStageLease {
  readonly pluginId: string;
  readonly presentation: Pick<PluginStagePresentation, "active">;
}

/**
 * Pure permission/lifecycle/exclusivity guard for mounting a plugin's `FloatingBanner`
 * slot, aligned with `stage-manager.ts` stage ownership checks.
 */
export function canMountFloatingBanner(input: {
  readonly pluginId: string;
  readonly enabled: boolean;
  readonly lifecycle: string;
  readonly permissions: readonly string[];
  readonly activeStage: FloatingBannerStageLease | null;
}): boolean {
  if (!input.enabled) return false;
  if (input.lifecycle !== "active") return false;
  if (!input.permissions.includes("stage.ui")) return false;
  if (
    input.activeStage?.presentation.active &&
    input.activeStage.pluginId !== input.pluginId
  ) {
    return false;
  }
  return true;
}
