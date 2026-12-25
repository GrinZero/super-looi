import type { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import * as buffer from "node:buffer";
import * as childProcess from "node:child_process";
import * as stringDecoder from "node:string_decoder";
import * as otelApi from "@opentelemetry/api";
import { visionPersonTrackerManifest } from "../../plugins/vision-person-tracker/manifest.js";
import { PLUGIN_ID_RE } from "./package-loader.js";
import type {
  PluginDefinition,
  PluginManifest,
  PluginSnapshot,
} from "./contracts.js";
import { PluginKernelError, extractPluginFailure } from "./errors.js";
import {
  HOST_PLUGIN_API_VERSION,
  type PluginUpdateInfo,
} from "./shared-types.js";
import {
  computePluginUpdateInfo,
  fetchPackageBytesWithRetry,
  fetchPublishedCatalog,
  parsePersistedCatalog,
  type BlockedReleaseEntry,
  type CatalogEntry,
  type PersistedCatalogPayload,
} from "./catalog-releases.js";

export const runtimeModules: Record<string, unknown> = {
  "node:fs": fs,
  "node:path": path,
  "node:crypto": crypto,
  "node:buffer": buffer,
  "node:child_process": childProcess,
  "node:string_decoder": stringDecoder,
  "@opentelemetry/api": otelApi,
};
export type PluginUiFactory = (translations: object) => {
  readonly pluginId: string;
};
export type PluginUiLoader = (
  id: string,
  factory?: PluginUiFactory,
) => () => void;
export type PluginUiLifecycleEvent =
  | { readonly kind: "mounted"; readonly pluginId: string; readonly digest: string }
  | { readonly kind: "unmounted"; readonly pluginId: string };

interface SignedPlugin {
  createRuntime(
    modules: Record<string, unknown>,
    options: object,
  ): PluginDefinition<any, any>;
  createUi?: PluginUiFactory;
}
declare const __nsh_import: (
  name: string,
  dependencies: readonly string[],
) => Promise<SignedPlugin>;

async function loadSignedRuntimeModule(
  id: string,
  digest: string,
): Promise<SignedPlugin> {
  const nativeLoader = (
    globalThis as {
      __looi_load_plugin_runtime?: (raw: string) => Promise<string>;
    }
  ).__looi_load_plugin_runtime;
  if (typeof nativeLoader === "function") {
    const raw = await nativeLoader(JSON.stringify({ plugin: id, digest }));
    const parsed = JSON.parse(raw) as { value?: string; error?: string };
    if (parsed.error || typeof parsed.value !== "string") {
      throw new Error(parsed.error ?? `plugin.module.read: ${id}`);
    }
    const body = parsed.value.replace(
      /\bexport\s+function\s+createRuntime\b/,
      "return function createRuntime",
    );
    const factory = new Function(body)() as SignedPlugin["createRuntime"];
    if (typeof factory !== "function") {
      throw new Error(`plugin.module.export: ${id} lacks createRuntime`);
    }
    return { createRuntime: factory };
  }
  return __nsh_import(`looi-plugin-runtime-${id}-${digest}.js`, []);
}

const DEFAULT_CATALOG_THROTTLE_MS = 6 * 60 * 60 * 1000;

interface DevelopmentEntry {
  manifest: PluginManifest;
  digest: string;
  tools: string[];
}

interface DevelopmentCatalog {
  entries: DevelopmentEntry[];
  errors: string[];
}

export interface DevelopmentPackages {
  readonly bundledCatalog?: DevelopmentCatalog;
  catalog(): Promise<DevelopmentCatalog>;
  stage(digest: string, tool: boolean): Promise<void>;
}

export class PluginDistribution {
  private readonly errors = new Map<
    string,
    ReturnType<typeof extractPluginFailure>
  >();
  private entries: CatalogEntry[];
  private blockedReleases: BlockedReleaseEntry[];
  private checkedAt?: string;
  private developmentEntries: DevelopmentEntry[] = [];
  developmentBuildErrors: string[] = [];
  developmentUpdates() {
    if (!this.developmentEntries.length) return [];
    const installed = new Map(this.installed().map((row) => [row.id, row.digest]));
    return this.developmentEntries.filter(
      ({ manifest, digest }) =>
        installed.has(manifest.id) && installed.get(manifest.id) !== digest,
    );
  }
  private refreshing?: Promise<void>;

  constructor(
    private readonly db: DatabaseSync,
    private readonly runtimeOptions: object,
    private readonly prepareUi?: PluginUiLoader,
    private readonly directory = "/home/plugin-packages",
    private readonly development?: DevelopmentPackages,
    private readonly onUiLifecycle?: (event: PluginUiLifecycleEvent) => void,
  ) {
    this.developmentEntries = development?.bundledCatalog?.entries ?? [];
    this.developmentBuildErrors = development?.bundledCatalog?.errors ?? [];
    db.exec(
      "CREATE TABLE IF NOT EXISTS plugin_packages (id TEXT PRIMARY KEY, digest TEXT NOT NULL, manifest TEXT)",
    );
    if (
      !db
        .prepare("PRAGMA table_info(plugin_packages)")
        .all()
        .some((column) => column.name === "manifest")
    ) {
      db.exec("ALTER TABLE plugin_packages ADD COLUMN manifest TEXT");
    }
    db.exec(
      "CREATE TABLE IF NOT EXISTS plugin_catalog (id INTEGER PRIMARY KEY, entries TEXT NOT NULL)",
    );
    const row = db
      .prepare("SELECT entries FROM plugin_catalog WHERE id = 1")
      .get();
    const persisted = row
      ? parsePersistedCatalog(String(row.entries))
      : { entries: [], blocked: [] };
    this.entries = persisted.entries;
    this.blockedReleases = persisted.blocked ?? [];
    this.checkedAt = persisted.checkedAt;
    fs.mkdirSync(this.directory, { recursive: true });
  }

  lastCheckedAt(): string | undefined {
    return this.checkedAt;
  }

  isCatalogFresh(throttleMs = DEFAULT_CATALOG_THROTTLE_MS): boolean {
    if (!this.checkedAt || throttleMs <= 0) return false;
    if (this.entries.some((entry) => !entry.sha256)) return false;
    const ms = Date.parse(this.checkedAt);
    return Number.isFinite(ms) && Date.now() - ms < throttleMs;
  }

  refresh(
    isClosed: () => boolean,
    options?: {
      readonly manual?: boolean;
      readonly throttleMs?: number;
    },
  ) {
    const development = this.development;
    if (development) {
      return development.catalog().then(({ entries, errors }) => {
        if (isClosed()) return;
        this.developmentEntries = entries;
        this.developmentBuildErrors = errors;
      }, error => {
        if (!isClosed() && development.bundledCatalog) {
          this.developmentEntries = development.bundledCatalog.entries;
          this.developmentBuildErrors = development.bundledCatalog.errors;
        }
        throw error;
      });
    }
    if (
      options?.manual === false &&
      this.isCatalogFresh(options?.throttleMs ?? DEFAULT_CATALOG_THROTTLE_MS)
    ) {
      return Promise.resolve();
    }
    this.refreshing ??= fetchPublishedCatalog()
      .then(({ entries, blocked, errors }) => {
        if (isClosed()) return;
        const checkedAt = new Date().toISOString();
        const payload: PersistedCatalogPayload = { entries, blocked, checkedAt };
        this.db
          .prepare(
            "INSERT OR REPLACE INTO plugin_catalog (id, entries) VALUES (1, ?)",
          )
          .run(JSON.stringify(payload));
        this.entries = entries;
        this.blockedReleases = blocked;
        this.checkedAt = checkedAt;
        if (errors.length) {
          throw new PluginKernelError({
            stage: "plugin.catalog",
            code: "ERR_PLUGIN_RELEASE_MANIFEST",
            reason: errors.join("\n"),
          });
        }
      })
      .finally(() => {
        this.refreshing = undefined;
      });
    return this.refreshing;
  }

  async prepare(id: string, digest: string) {
    if (
      !PLUGIN_ID_RE.test(id) ||
      id === visionPersonTrackerManifest.id ||
      !/^[a-f0-9]{64}$/.test(digest)
    ) {
      throw new PluginKernelError({
        stage: "plugin.install.identity",
        code: "ERR_PLUGIN_PACKAGE_ID",
        reason: id,
      });
    }
    // Runtime VM #2 verifies the content-addressed `.nshpkg` archive natively and loads only `runtime.mjs`.
    const module = await loadSignedRuntimeModule(id, digest);
    const definition = module.createRuntime(
      runtimeModules,
      this.runtimeOptions,
    );
    if (
      definition.manifest.id !== id ||
      definition.manifest.builtinCore ||
      definition.manifest.minHostApiVersion > HOST_PLUGIN_API_VERSION
    ) {
      throw new PluginKernelError({
        stage: "plugin.install.definition",
        code: "ERR_PLUGIN_INCOMPATIBLE",
        reason: id,
      });
    }
    const legacyApplyUi = module.createUi
      ? this.prepareUi?.(id, module.createUi)
      : undefined;
    return {
      definition,
      applyUi: () => {
        legacyApplyUi?.();
        this.onUiLifecycle?.({ kind: "mounted", pluginId: id, digest });
      },
    };
  }

  installed() {
    return this.db
      .prepare("SELECT id, digest FROM plugin_packages")
      .all() as Array<{ id: string; digest: string }>;
  }

  failed(id: string, error: unknown) {
    this.errors.set(id, extractPluginFailure(error, "plugin.restore"));
  }

  async download(
    id: string,
    options?: { readonly maxAttempts?: number; readonly retryDelayMs?: number },
  ) {
    if (this.development) {
      const entry = this.developmentEntries.find((e) => e.manifest.id === id);
      if (!entry) {
        throw new PluginKernelError({
          stage: "plugin.dev.catalog",
          code: "ERR_PLUGIN_NO_RELEASE",
          reason: id,
        });
      }
      for (const digest of entry.tools) await this.development.stage(digest, true);
      await this.development.stage(entry.digest, false);
      return { digest: entry.digest, version: entry.manifest.version };
    }
    const entry = this.entries.find((e) => e.manifest.id === id);
    if (!entry) {
      throw new PluginKernelError({
        stage: "plugin.catalog",
        code: "ERR_PLUGIN_NO_RELEASE",
        reason: id,
      });
    }
    const {
      url,
      sha256: expectedSha256,
      manifest: { version },
    } = entry;
    const bytes = await fetchPackageBytesWithRetry(url, options);
    const digest = crypto.createHash("sha256").update(bytes).digest("hex");
    if (expectedSha256 && digest !== expectedSha256) {
      throw new PluginKernelError({
        stage: "plugin.download.integrity",
        code: "ERR_PLUGIN_DIGEST_MISMATCH",
        reason: `Package digest mismatch for ${id}@${version}: expected ${expectedSha256}, got ${digest}`,
      });
    }
    const file = path.join(this.directory, digest + ".nshpkg");
    const temporary = file + ".part";
    try {
      fs.writeFileSync(temporary, bytes);
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    return { digest, version };
  }

  save(manifest: PluginManifest, digest: string) {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO plugin_packages (id, digest, manifest) VALUES (?, ?, ?)",
      )
      .run(manifest.id, digest, JSON.stringify(manifest));
    this.errors.delete(manifest.id);
  }

  remove(id: string) {
    this.db.prepare("DELETE FROM plugin_packages WHERE id = ?").run(id);
    this.errors.delete(id);
    this.prepareUi?.(id)?.();
    this.onUiLifecycle?.({ kind: "unmounted", pluginId: id });
  }

  prune() {
    const installed = new Set(
      this.installed().map((row) => row.digest + ".nshpkg"),
    );
    for (const name of fs.readdirSync(this.directory)) {
      if (
        /^[0-9a-f]{64}\.nshpkg(?:\.part)?$/.test(name) &&
        !installed.has(name)
      ) {
        fs.unlinkSync(path.join(this.directory, name));
      }
    }
  }

  updateInfoFor(id: string, installedVersion: string): PluginUpdateInfo {
    if (this.development) {
      return { status: "up_to_date", currentVersion: installedVersion };
    }
    return computePluginUpdateInfo({
      id,
      installedVersion,
      compatible: this.entries.find((e) => e.manifest.id === id),
      blocked: this.blockedReleases.find((b) => b.id === id),
      checkedAt: this.checkedAt,
    });
  }

  catalog(installed: PluginSnapshot<any>[]): PluginSnapshot<any>[] {
    const installedWithUpdates = installed.map((item) => {
      if (item.manifest?.builtinCore) return item;
      const update = this.updateInfoFor(item.id, item.version);
      const updateError = this.errors.get(item.id);
      return { ...item, update, ...(updateError && !item.lastError ? { lastError: updateError } : {}) };
    });

    const sourceEntries = this.development
      ? this.developmentEntries.map((entry) => ({
          manifest: entry.manifest,
          releaseNotes: undefined as string | undefined,
        }))
      : this.entries.map((entry) => ({
          manifest: entry.manifest,
          releaseNotes: entry.releaseNotes,
        }));

    const manifests = new Map<
      string,
      { manifest: PluginManifest; releaseNotes?: string }
    >(sourceEntries.map((item) => [item.manifest.id, item]));

    for (const id of this.errors.keys()) {
      const row = this.db
        .prepare("SELECT manifest FROM plugin_packages WHERE id = ?")
        .get(id);
      if (!row) continue;
      if (row.manifest) {
        manifests.set(id, {
          manifest: JSON.parse(String(row.manifest)) as PluginManifest,
        });
      } else if (!manifests.has(id)) {
        // An archive written before manifests were retained may be unreadable.
        // Preserve its local identity so the user can remove it while offline.
        const installation = this.db
          .prepare(
            "SELECT installed_version FROM plugin_installations WHERE id = ?",
          )
          .get(id);
        manifests.set(id, {
          manifest: {
            id,
            version: String(installation?.installed_version ?? ""),
            minHostApiVersion: 1,
            category: "utilities",
            icon: "package",
            author: { name: "" },
            permissions: [],
            name: { "zh-CN": id, "en-US": id },
            summary: { "zh-CN": "", "en-US": "" },
          },
        });
      }
    }

    return [
      ...installedWithUpdates,
      ...[...manifests.values()]
        .filter((entry) => !installed.some((p) => p.id === entry.manifest.id))
        .map(({ manifest, releaseNotes }) => {
          const isFailed = this.errors.has(manifest.id);
          return {
            id: manifest.id,
            manifest,
            name: manifest.name["zh-CN"],
            description: manifest.summary["zh-CN"],
            version: manifest.version,
            category: manifest.category,
            installed: isFailed,
            enabled: false,
            lifecycle: isFailed ? ("failed" as const) : ("stopped" as const),
            configuration: {},
            state: {},
            dependencies: [],
            ...(releaseNotes ? { releaseNotes } : {}),
            ...(isFailed ? { lastError: this.errors.get(manifest.id) } : {}),
          };
        }),
    ];
  }
}
