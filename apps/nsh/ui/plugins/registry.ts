import * as translations from "../../i18n";
import { signal } from "nsh";
import { visionPersonTrackerUiModule } from "../../plugins/vision-person-tracker/ui";
import type { PluginUiModule } from "./ui-contracts";

const uiModules = signal<Record<string, PluginUiModule>>({
  [visionPersonTrackerUiModule.pluginId]: visionPersonTrackerUiModule,
});

const revisions = signal<Record<string, number>>({});
export function pluginUiRevision(id: string) { return revisions()[id] ?? 0; }

export function registerPluginUiModule(module: PluginUiModule): void {
  uiModules.update((current) => ({
    ...current,
    [module.pluginId]: module,
  }));
  revisions.update(current => ({...current, [module.pluginId]: (current[module.pluginId] ?? 0) + 1}));
}

export function unregisterPluginUiModule(pluginId: string): void {
  uiModules.update((current) => {
    const next = { ...current };
    delete next[pluginId];
    return next;
  });
}

export function getPluginUiModule(pluginId: string): PluginUiModule | undefined {
  const modules = uiModules();
  return Object.hasOwn(modules, pluginId) ? modules[pluginId] : undefined;
}

export function preparePluginUi(id: string, factory?: (translations: object) => PluginUiModule): () => void {
  if (!factory) return () => unregisterPluginUiModule(id);
  const ui = factory(translations);
  if (ui.pluginId !== id) throw new Error(`Unexpected plugin UI: ${ui.pluginId}`);
  return () => registerPluginUiModule(ui);
}
