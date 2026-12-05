import type { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import * as buffer from "node:buffer";
import * as childProcess from "node:child_process";
import * as stringDecoder from "node:string_decoder";
import * as otelApi from "@opentelemetry/api";
import { visionPersonTrackerManifest } from "../../plugins/vision-person-tracker/manifest.js";
import { PLUGIN_ID_RE, validateNshPkgManifest } from "./package-loader.js";
import type {
  PluginDefinition,
  PluginManifest,
  PluginSnapshot,
} from "./contracts.js";
import { PluginKernelError, extractPluginFailure } from "./errors.js";
import { compareSemVer } from "./semver.js";
import { HOST_PLUGIN_API_VERSION } from "./shared-types.js";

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
interface SignedPlugin {
  createRuntime(
    modules: Record<string, unknown>,
    options: object,
  ): PluginDefinition<any, any>;
  createUi: PluginUiFactory;
}
declare const __nsh_import: (
  name: string,
  dependencies: readonly string[],
) => Promise<SignedPlugin>;

const releases = "https://api.github.com/repos/GrinZero/super-looi/releases";
interface PublishedRelease {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  assets: { id: number; name: string; browser_download_url: string }[];
}

interface CatalogEntry {
  manifest: PluginManifest;
  url: string;
  manifestAsset: number;
}

// Each release contributes its own manifest. Concurrent publishers never rewrite a shared file.
async function publishedCatalog(cached: CatalogEntry[]) {
  const releasesByVersion: {
    id: string;
    version: string;
    manifestAsset: PublishedRelease["assets"][number];
    url: string;
  }[] = [];
  for (let page = 1; ; page++) {
    const response = await request(`${releases}?per_page=100&page=${page}`);
    const rows = (await response.json()) as PublishedRelease[];
    for (const release of rows) {
      if (release.draft || release.prerelease) continue;
      const tag =
        /^plugin-([a-z0-9][a-z0-9-]{1,47})-v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/.exec(
          release.tag_name,
        );
      if (!tag || tag[1] === visionPersonTrackerManifest.id) continue;
      const id = tag[1]!;
      const manifestAsset = release.assets.find(
        (asset) => asset.name === "manifest.json",
      );
      const archive = release.assets.find(
        (asset) => asset.name === `${id}.nshpkg`,
      );
      if (manifestAsset && archive)
        releasesByVersion.push({
          id,
          version: tag[2]!,
          manifestAsset,
          url: archive.browser_download_url,
        });
    }
    if (rows.length < 100) break;
  }
  const latest = new Map<string, CatalogEntry>();
  const errors: string[] = [];
  releasesByVersion.sort((a, b) => compareSemVer(b.version, a.version));
  for (const { id, version, manifestAsset, url } of releasesByVersion) {
    if (latest.has(id)) continue;
    try {
      const previous = cached.find(
        (entry) =>
          entry.manifest.id === id &&
          entry.manifest.version === version &&
          entry.manifestAsset === manifestAsset.id,
      );
      const raw =
        previous?.manifest ??
        (await (await request(manifestAsset.browser_download_url)).json());
      if (raw.minHostApiVersion > HOST_PLUGIN_API_VERSION) continue;
      const manifest = validateNshPkgManifest(raw, HOST_PLUGIN_API_VERSION);
      if (
        manifest.id !== id ||
        manifest.version !== version ||
        manifest.builtinCore
      )
        throw new Error("Manifest identity differs from release");
      latest.set(id, { manifest, url, manifestAsset: manifestAsset.id });
    } catch (error) {
      const failure = extractPluginFailure(error, "plugin.catalog");
      errors.push(
        `${id}@${version} [${failure.stage} ${failure.code ?? ""}] ${failure.reason}`,
      );
    }
  }
  return { entries: [...latest.values()], errors };
}

async function request(url: string) {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { "User-Agent": "Super-LOOI" },
      signal: AbortSignal.timeout(120_000),
    });
  } catch (error) {
    const failure = extractPluginFailure(
      error,
      "plugin.download",
      "ERR_PLUGIN_FETCH",
    );
    throw new PluginKernelError({
      stage: failure.stage,
      code: failure.code ?? "ERR_PLUGIN_FETCH",
      reason: `${url}: ${failure.reason}`,
      cause: error,
    });
  }
  if (!response.ok)
    throw new PluginKernelError({
      stage: "plugin.download",
      code: response.status,
      reason: url + " " + response.statusText,
    });
  return response;
}

const RETRYABLE_PACKAGE_HTTP = new Set([408, 429, 500, 502, 503, 504]);

function isRetryablePackageFailure(error: unknown): boolean {
  if (!(error instanceof PluginKernelError)) return true;
  if (typeof error.code === "number") return RETRYABLE_PACKAGE_HTTP.has(error.code);
  return error.code === "ERR_PLUGIN_FETCH";
}

async function fetchPackageBytesWithRetry(
  url: string,
  options?: { readonly maxAttempts?: number; readonly retryDelayMs?: number },
): Promise<Uint8Array> {
  const maxAttempts = Math.max(1, options?.maxAttempts ?? 3);
  const retryDelayMs = Math.max(0, options?.retryDelayMs ?? 600);
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await request(url);
      return new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      if (attempt >= maxAttempts || !isRetryablePackageFailure(error)) {
        throw error;
      }
      if (retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
      }
    }
  }
}

interface DevelopmentEntry {
  manifest: PluginManifest;
  digest: string;
  tools: string[];
}

export interface DevelopmentPackages {
  catalog(): Promise<{ entries: DevelopmentEntry[]; errors: string[] }>;
  stage(digest: string, tool: boolean): Promise<void>;
}

export class PluginDistribution {
  private readonly errors = new Map<
    string,
    ReturnType<typeof extractPluginFailure>
  >();
  private entries: CatalogEntry[];
  private developmentEntries: DevelopmentEntry[] = [];
  developmentBuildErrors: string[] = [];
  developmentUpdates() {
    const installed = new Map(this.installed().map(row => [row.id, row.digest]));
    return this.developmentEntries.filter(({manifest,digest}) => installed.has(manifest.id) && installed.get(manifest.id) !== digest);
  }
  private refreshing?: Promise<void>;

  constructor(
    private readonly db: DatabaseSync,
    private readonly runtimeOptions: object,
    private readonly prepareUi?: PluginUiLoader,
    private readonly directory = "/home/plugin-packages",
    private readonly development?: DevelopmentPackages,
  ) {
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
    this.entries = row ? JSON.parse(String(row.entries)) : [];
    fs.mkdirSync(this.directory, { recursive: true });
  }

  refresh(isClosed: () => boolean) {
    if (this.development) return this.development.catalog().then(({entries, errors}) => {
      if (isClosed()) return;
      this.developmentEntries = entries;
      this.developmentBuildErrors = errors;
    });
    this.refreshing ??= publishedCatalog(this.entries)
      .then(({ entries, errors }) => {
        if (isClosed()) return;
        this.db
          .prepare(
            "INSERT OR REPLACE INTO plugin_catalog (id, entries) VALUES (1, ?)",
          )
          .run(JSON.stringify(entries));
        this.entries = entries;
        if (errors.length)
          throw new PluginKernelError({
            stage: "plugin.catalog",
            code: "ERR_PLUGIN_RELEASE_MANIFEST",
            reason: errors.join("\n"),
          });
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
    // The mobile engine reads this content-addressed archive, verifies its signing chain
    // and package ID, then supplies its ES module to QuickJS's release chunk loader.
    const module = await __nsh_import(`looi-plugin-${id}-${digest}.js`, []);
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
    return { definition, applyUi: this.prepareUi?.(id, module.createUi) };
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
      const entry = this.developmentEntries.find(entry => entry.manifest.id === id);
      if (!entry) throw new PluginKernelError({stage:"plugin.dev.catalog", code:"ERR_PLUGIN_NO_RELEASE",reason:id});
      for (const digest of entry.tools) await this.development.stage(digest, true);
      await this.development.stage(entry.digest, false);
      return { digest:entry.digest, version:entry.manifest.version };
    }
    const entry = this.entries.find((entry) => entry.manifest.id === id);
    if (!entry)
      throw new PluginKernelError({
        stage: "plugin.catalog",
        code: "ERR_PLUGIN_NO_RELEASE",
        reason: id,
      });
    const {
      url,
      manifest: { version },
    } = entry;
    const bytes = await fetchPackageBytesWithRetry(url, options);
    const digest = crypto.createHash("sha256").update(bytes).digest("hex");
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
  }

  prune() {
    const installed = new Set(
      this.installed().map((row) => row.digest + ".nshpkg"),
    );
    for (const name of fs.readdirSync(this.directory)) {
      if (
        /^[0-9a-f]{64}\.nshpkg(?:\.part)?$/.test(name) &&
        !installed.has(name)
      )
        fs.unlinkSync(path.join(this.directory, name));
    }
  }

  catalog(installed: PluginSnapshot<any>[]): PluginSnapshot<any>[] {
    const manifests = new Map(
      (this.development ? this.developmentEntries : this.entries).map(entry => entry.manifest).map(manifest => [manifest.id, manifest]),
    );
    for (const id of this.errors.keys()) {
      const row = this.db
        .prepare("SELECT manifest FROM plugin_packages WHERE id = ?")
        .get(id);
      if (!row) continue;
      if (row.manifest) manifests.set(id, JSON.parse(String(row.manifest)));
      else if (!manifests.has(id)) {
        // An archive written before manifests were retained may be unreadable.
        // Preserve its local identity so the user can remove it while offline.
        const installation = this.db
          .prepare(
            "SELECT installed_version FROM plugin_installations WHERE id = ?",
          )
          .get(id);
        manifests.set(id, {
          id,
          version: String(installation?.installed_version ?? ""),
          minHostApiVersion: 1,
          category: "utilities",
          icon: "package",
          author: { name: "" },
          permissions: [],
          name: { "zh-CN": id, "en-US": id },
          summary: { "zh-CN": "", "en-US": "" },
        });
      }
    }
    return [
      ...installed,
      ...[...manifests.values()]
        .filter((m) => !installed.some((p) => p.id === m.id))
        .map((manifest) => ({
          id: manifest.id,
          manifest,
          name: manifest.name["zh-CN"],
          description: manifest.summary["zh-CN"],
          version: manifest.version,
          category: manifest.category,
          installed: this.errors.has(manifest.id),
          enabled: false,
          lifecycle: this.errors.has(manifest.id)
            ? ("failed" as const)
            : ("stopped" as const),
          configuration: {},
          state: {},
          dependencies: [],
          lastError: this.errors.get(manifest.id),
        })),
    ];
  }
}
