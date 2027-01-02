import * as translations from "../../i18n";
import { signal } from "nsh";
import { visionPersonTrackerUiModule } from "../../plugins/vision-person-tracker/ui";
import type { PluginUiModule } from "./ui-contracts";

declare function __nsh_import(
  id: string,
  deps: string[],
): Promise<{ createUi?: (translations: object) => PluginUiModule }>;

const uiModules = signal<Record<string, PluginUiModule>>({
  [visionPersonTrackerUiModule.pluginId]: visionPersonTrackerUiModule,
});
const loadedDigests = new Map<string, string>();
const inflightLoads = new Map<string, Promise<void>>();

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
  loadedDigests.delete(pluginId);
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

export function listPluginUiModules(): readonly PluginUiModule[] {
  return Object.values(uiModules());
}

export function preparePluginUi(id: string, factory?: (translations: object) => PluginUiModule): () => void {
  if (!factory) return () => unregisterPluginUiModule(id);
  const ui = factory(translations);
  if (ui.pluginId !== id) throw new Error(`Unexpected plugin UI: ${ui.pluginId}`);
  return () => registerPluginUiModule(ui);
}

/**
 * Loads the signed `ui.mjs` entry of an installed plugin directly inside UI VM #1.
 * Deduplicated by `(id, digest)` so reattaching to the singleton Runtime VM never reloads unchanged UIs.
 */
export async function loadPluginUiModule(id: string, digest: string): Promise<void> {
  if (id === visionPersonTrackerUiModule.pluginId) return;
  if (loadedDigests.get(id) === digest && getPluginUiModule(id)) return;
  const key = `${id}:${digest}`;
  const existing = inflightLoads.get(key);
  if (existing) return existing;
  const job = (async () => {
    if (typeof __nsh_import !== "function") return;
    const mod = await __nsh_import(`looi-plugin-ui-${id}-${digest}.js`, []);
    if (typeof mod.createUi !== "function") {
      throw new Error(`Signed plugin UI ${id} does not export createUi`);
    }
    const ui = mod.createUi(translations);
    if (ui.pluginId !== id) {
      throw new Error(`Unexpected plugin UI: ${ui.pluginId}`);
    }
    loadedDigests.set(id, digest);
    registerPluginUiModule(ui);
  })().finally(() => {
    inflightLoads.delete(key);
  });
  inflightLoads.set(key, job);
  return job;
}

export async function syncInstalledPluginUis(
  entries: ReadonlyArray<{ readonly id: string; readonly digest: string }>,
): Promise<void> {
  const keep = new Set(entries.map((entry) => entry.id));
  for (const id of Array.from(loadedDigests.keys())) {
    if (!keep.has(id)) {
      unregisterPluginUiModule(id);
    }
  }
  const results = await Promise.allSettled(
    entries.map((entry) => loadPluginUiModule(entry.id, entry.digest)),
  );
  results.forEach((result, index) => {
    if (result.status === "rejected") {
      const entry = entries[index]!;
      console.error(
        `[plugin.ui] failed to load ${entry.id}@${entry.digest.slice(0, 12)}:`,
        result.reason,
      );
    }
  });
}
