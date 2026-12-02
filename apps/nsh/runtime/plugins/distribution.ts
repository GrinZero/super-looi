import type { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import * as buffer from "node:buffer";
import * as childProcess from "node:child_process";
import * as stringDecoder from "node:string_decoder";
import { optionalPlugins } from "../../plugins/registry.js";
import type { PluginDefinition, PluginSnapshot } from "./contracts.js";
import { PluginKernelError, extractPluginFailure } from "./errors.js";
import { compareSemVer } from "./semver.js";
import { HOST_PLUGIN_API_VERSION } from "./shared-types.js";

const directory = "/home/plugin-packages";
const runtimeModules: Record<string, unknown> = {
  "node:fs": fs,
  "node:path": path,
  "node:crypto": crypto,
  "node:buffer": buffer,
  "node:child_process": childProcess,
  "node:string_decoder": stringDecoder,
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
  assets: { name: string; browser_download_url: string }[];
}

async function latestPackage(id: string) {
  const prefix = `plugin-${id}-v`;
  const candidates: { version: string; url: string }[] = [];
  for (let page = 1; ; page++) {
    const rows = (await (
      await request(`${releases}?per_page=100&page=${page}`)
    ).json()) as PublishedRelease[];
    for (const release of rows) {
      if (
        release.draft ||
        release.prerelease ||
        !release.tag_name.startsWith(prefix)
      )
        continue;
      const version = release.tag_name.slice(prefix.length);
      const asset = release.assets.find(
        (asset) => asset.name === `${id}.nshpkg`,
      );
      if (asset && /^\d+\.\d+\.\d+$/.test(version))
        candidates.push({ version, url: asset.browser_download_url });
    }
    if (rows.length < 100) break;
  }
  const latest = candidates.sort((a, b) =>
    compareSemVer(b.version, a.version),
  )[0];
  if (!latest)
    throw new PluginKernelError({
      stage: "plugin.release",
      code: "ERR_PLUGIN_NO_RELEASE",
      reason: id,
    });
  return latest;
}

async function request(url: string) {
  const response = await fetch(url, {
    headers: { "User-Agent": "Super-LOOI" },
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok)
    throw new PluginKernelError({
      stage: "plugin.download",
      code: response.status,
      reason: url + " " + response.statusText,
    });
  return response;
}

export class PluginDistribution {
  private readonly errors = new Map<
    string,
    ReturnType<typeof extractPluginFailure>
  >();
  constructor(
    private readonly db: DatabaseSync,
    private readonly runtimeOptions: object,
    private readonly prepareUi?: PluginUiLoader,
  ) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS plugin_packages (id TEXT PRIMARY KEY, digest TEXT NOT NULL)",
    );
    fs.mkdirSync(directory, { recursive: true });
  }

  async prepare(id: string, digest: string) {
    if (
      !optionalPlugins.some((plugin) => plugin.id === id) ||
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

  async download(id: string) {
    if (!optionalPlugins.some((plugin) => plugin.id === id))
      throw new Error(`Unknown plugin: ${id}`);
    const { version, url } = await latestPackage(id);
    const bytes = new Uint8Array(await (await request(url)).arrayBuffer());
    const digest = crypto.createHash("sha256").update(bytes).digest("hex");
    const file = path.join(directory, digest + ".nshpkg");
    const temporary = file + ".part";
    try {
      fs.writeFileSync(temporary, bytes);
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    return { digest, version };
  }

  save(id: string, digest: string) {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO plugin_packages (id, digest) VALUES (?, ?)",
      )
      .run(id, digest);
    this.errors.delete(id);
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
    for (const name of fs.readdirSync(directory)) {
      if (
        /^[0-9a-f]{64}\.nshpkg(?:\.part)?$/.test(name) &&
        !installed.has(name)
      )
        fs.unlinkSync(path.join(directory, name));
    }
  }

  catalog(installed: PluginSnapshot<any>[]): PluginSnapshot<any>[] {
    return [
      ...installed,
      ...optionalPlugins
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
