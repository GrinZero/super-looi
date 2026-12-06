import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  OFFICIAL_PLUGIN_CATALOG_SOURCE,
  PLUGIN_CATALOG_RELEASE_HTML_URL,
  PLUGIN_CATALOG_TAG,
  createEmptyPluginCatalog,
  mergePluginCatalog,
  parsePluginCatalogDocument,
  type PluginCatalogAuxiliaryAsset,
  type PluginCatalogDocument,
  type PluginCatalogHistoryEntry,
  type PluginCatalogReleaseRecord,
} from "../runtime/plugins/catalog-releases.js";
import {
  parsePluginChangelog,
  readPluginReleaseNotes,
  renderCatalogReleaseNotes,
} from "./plugin-changelog.js";
import {
  PLUGIN_ID_RE,
  validateNshPkgManifest,
} from "../runtime/plugins/package-loader.js";
import { compareSemVer } from "../runtime/plugins/semver.js";
import type { PluginManifest } from "../runtime/plugins/shared-types.js";

const STABLE_SEMVER_RE = /^\d+\.\d+\.\d+$/;
const REPO_HTML_BASE = "https://github.com/GrinZero/super-looi";

export interface PluginReleasePlanItem {
  readonly id: string;
  readonly version: string;
  readonly previousVersion?: string;
  readonly reason: "initial" | "version_bump" | "forced_rebuild" | "dry_run";
}

export interface PluginReleasePlan {
  readonly items: readonly PluginReleasePlanItem[];
  readonly pluginIds: readonly string[];
  readonly needsGo: boolean;
}

export function packageAssetName(id: string, version: string): string {
  return `${id}-${version}.nshpkg`;
}

export function catalogAssetUrl(assetName: string): string {
  return `${REPO_HTML_BASE}/releases/download/${PLUGIN_CATALOG_TAG}/${assetName}`;
}

/** Discovers and validates all non-builtin optional plugin manifests under `pluginsDir`. */
export async function discoverOptionalPluginManifests(
  pluginsDir: string,
): Promise<PluginManifest[]> {
  const entries = readdirSync(pluginsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const manifests: PluginManifest[] = [];

  for (const dirName of entries) {
    const manifestPath = join(pluginsDir, dirName, "manifest.ts");
    if (!existsSync(manifestPath)) continue;
    const loaded = (await import(pathToFileURL(manifestPath).href)) as {
      default?: unknown;
      [key: string]: unknown;
    };
    const raw =
      loaded.default ??
      Object.values(loaded).find(
        (val) =>
          val !== null &&
          typeof val === "object" &&
          "id" in val &&
          "version" in val &&
          "permissions" in val,
      );
    const manifest = validateNshPkgManifest(raw, Infinity);
    if (manifest.builtinCore) continue;
    if (!PLUGIN_ID_RE.test(dirName) || manifest.id !== dirName) {
      throw new Error(`Plugin manifest id "${manifest.id}" does not match directory "${dirName}"`);
    }
    if (!STABLE_SEMVER_RE.test(manifest.version)) {
      throw new Error(`Plugin "${manifest.id}" version "${manifest.version}" must be x.y.z`);
    }
    manifests.push(manifest);
  }
  return manifests;
}

/** Computes the release plan from local manifests, existing catalog, and caller selection. */
export function computePluginReleasePlan(
  localManifests: readonly PluginManifest[],
  catalog: PluginCatalogDocument,
  options: {
    readonly selection: string;
    readonly force: boolean;
    readonly dryRun: boolean;
  },
): PluginReleasePlan {
  const byId = new Map(localManifests.map((manifest) => [manifest.id, manifest]));
  const rawSelection = options.selection.trim() || "changed";

  let candidates: PluginManifest[];
  if (rawSelection === "changed" || rawSelection === "all") {
    candidates = [...localManifests].sort((a, b) => a.id.localeCompare(b.id));
  } else {
    const ids = [...new Set(rawSelection.split(",").map((s) => s.trim()).filter(Boolean))];
    if (ids.length === 0) {
      throw new Error(`Empty plugin selection "${options.selection}"`);
    }
    candidates = ids.map((id) => {
      const found = byId.get(id);
      if (!found) {
        throw new Error(`Unknown or builtin optional plugin "${id}"`);
      }
      return found;
    });
  }

  const items: PluginReleasePlanItem[] = [];
  for (const manifest of candidates) {
    const published = (catalog.plugins[manifest.id] ?? [])
      .slice()
      .sort((a, b) => compareSemVer(b.version, a.version));
    const highestPublished = published[0]?.version;

    if (highestPublished && compareSemVer(manifest.version, highestPublished) < 0) {
      throw new Error(
        `Plugin "${manifest.id}" manifest version ${manifest.version} is lower than published version ${highestPublished}`,
      );
    }

    const alreadyPublished = published.some((record) => record.version === manifest.version);
    if (rawSelection === "changed") {
      if (!highestPublished) {
        items.push({ id: manifest.id, version: manifest.version, reason: "initial" });
      } else if (compareSemVer(manifest.version, highestPublished) > 0) {
        items.push({
          id: manifest.id,
          version: manifest.version,
          previousVersion: highestPublished,
          reason: "version_bump",
        });
      } else if (options.force) {
        items.push({
          id: manifest.id,
          version: manifest.version,
          previousVersion: highestPublished,
          reason: "forced_rebuild",
        });
      }
      continue;
    }

    if (alreadyPublished && !options.force && !options.dryRun) {
      throw new Error(
        `Plugin "${manifest.id}" version ${manifest.version} is already published in ${PLUGIN_CATALOG_TAG}; bump apps/nsh/plugins/${manifest.id}/manifest.ts or pass --force`,
      );
    }
    items.push({
      id: manifest.id,
      version: manifest.version,
      ...(highestPublished ? { previousVersion: highestPublished } : {}),
      reason: options.dryRun
        ? "dry_run"
        : options.force && alreadyPublished
          ? "forced_rebuild"
          : highestPublished
            ? "version_bump"
            : "initial",
    });
  }

  return {
    items,
    pluginIds: items.map((item) => item.id),
    needsGo: items.some((item) => item.id === "codex"),
  };
}

/** Resolves unique test scripts in `apps/nsh/package.json` covering the selected plugins. */
export function resolvePluginTestScripts(
  pluginIds: readonly string[],
  packageScripts: Readonly<Record<string, string>>,
): string[] {
  const scripts: string[] = [];
  const pushIfPresent = (name: string) => {
    if (name in packageScripts && !scripts.includes(name)) {
      scripts.push(name);
    }
  };
  pushIfPresent("test:plugin-host");
  for (const id of pluginIds) {
    pushIfPresent(`test:${id}`);
    if (id.startsWith("provider-")) {
      pushIfPresent("test:provider-plugins");
    }
  }
  return scripts;
}

export async function loadCatalogInput(
  source: string | undefined,
  bootstrapEmpty: boolean,
): Promise<PluginCatalogDocument> {
  if (!source) {
    return createEmptyPluginCatalog();
  }
  if (/^https?:\/\//.test(source)) {
    const response = await fetch(source, {
      headers: { "User-Agent": "Super-LOOI", Accept: "application/json" },
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 404 && bootstrapEmpty) {
      return createEmptyPluginCatalog();
    }
    if (!response.ok) {
      throw new Error(`Failed to fetch catalog ${source}: HTTP ${response.status} ${response.statusText}`);
    }
    return parsePluginCatalogDocument(await response.json());
  }
  return parsePluginCatalogDocument(JSON.parse(readFileSync(resolve(source), "utf8")));
}

function parseFlags(args: readonly string[]) {
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) {
      throw new Error(`Unexpected positional argument "${arg}"`);
    }
    const key = arg.slice(2);
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return flags;
}

function sha256File(filePath: string): { sha256: string; size: number } {
  const bytes = readFileSync(filePath);
  return {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: statSync(filePath).size,
  };
}

/** Reconciles an existing catalog against handcrafted CHANGELOG.md notes and active retention rules. */
export function reconcilePluginCatalog(
  existing: PluginCatalogDocument,
  pluginsDir: string,
  nowIso = existing.updatedAt || new Date().toISOString(),
): {
  readonly document: PluginCatalogDocument;
  readonly prunedAssets: string[];
  readonly releaseNotesMarkdown: string;
} {
  const orderedRecords: PluginCatalogReleaseRecord[] = [];
  for (const id of Object.keys(existing.plugins).sort()) {
    const sorted = (existing.plugins[id] ?? [])
      .slice()
      .sort((a, b) => compareSemVer(a.version, b.version));
    for (const record of sorted) {
      const entry = readPluginReleaseNotes(pluginsDir, id, record.version);
      orderedRecords.push({
        ...structuredClone(record),
        releaseNotes: entry.notes,
      });
    }
  }
  const repairedHistory: PluginCatalogHistoryEntry[] = [];
  for (const item of existing.history ?? []) {
    const changelogPath = join(pluginsDir, item.pluginId, "CHANGELOG.md");
    let notes = item.releaseNotes;
    if (existsSync(changelogPath)) {
      const parsed = parsePluginChangelog(readFileSync(changelogPath, "utf8"), changelogPath);
      notes = parsed.get(item.version)?.notes || notes;
    }
    repairedHistory.push({ ...structuredClone(item), releaseNotes: notes });
  }
  const baseCatalog: PluginCatalogDocument = {
    ...createEmptyPluginCatalog(),
    ...(repairedHistory.length > 0 ? { history: repairedHistory } : {}),
  };
  const merged = mergePluginCatalog(baseCatalog, orderedRecords, {
    nowIso,
    source: OFFICIAL_PLUGIN_CATALOG_SOURCE,
  });
  return {
    document: merged.document,
    prunedAssets: merged.prunedAssets,
    releaseNotesMarkdown: renderCatalogReleaseNotes(merged.document),
  };
}

async function runCli(argv: readonly string[]): Promise<void> {
  const [subcommand, ...rest] = argv;
  if (subcommand !== "plan" && subcommand !== "build" && subcommand !== "reconcile") {
    throw new Error("Usage: release-plugins.ts <plan|build|reconcile> [options]");
  }
  const flags = parseFlags(rest);
  const appDir = resolve(import.meta.dirname, "..");

  if (subcommand === "plan") {
    const catalogSource = typeof flags.catalog === "string" ? flags.catalog : undefined;
    const bootstrapEmpty = flags["bootstrap-empty"] === true || flags["bootstrap-empty"] === "true";
    const selection = typeof flags.plugins === "string" ? flags.plugins : "changed";
    const force = flags.force === true || flags.force === "true";
    const dryRun = flags["dry-run"] === true || flags["dry-run"] === "true";

    const [manifests, catalog] = await Promise.all([
      discoverOptionalPluginManifests(join(appDir, "plugins")),
      loadCatalogInput(catalogSource, bootstrapEmpty),
    ]);
    const pkgJson = JSON.parse(readFileSync(join(appDir, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    const plan = computePluginReleasePlan(manifests, catalog, { selection, force, dryRun });
    for (const item of plan.items) {
      readPluginReleaseNotes(join(appDir, "plugins"), item.id, item.version);
    }
    const testScripts = plan.pluginIds.length > 0
      ? resolvePluginTestScripts(plan.pluginIds, pkgJson.scripts)
      : [];

    if (typeof flags["github-output"] === "string") {
      const outputLines = [
        `has_plugins=${plan.pluginIds.length > 0 ? "true" : "false"}`,
        `plugin_ids=${plan.pluginIds.join(",")}`,
        `needs_go=${plan.needsGo ? "true" : "false"}`,
        `test_scripts=${testScripts.join(" ")}`,
      ].join("\n") + "\n";
      appendFileSync(flags["github-output"], outputLines, "utf8");
    }
    console.log(JSON.stringify({ ...plan, testScripts }, null, 2));
    return;
  }

  if (subcommand === "reconcile") {
    const catalogSource = typeof flags.catalog === "string" ? flags.catalog : undefined;
    const outArg = typeof flags.out === "string" ? flags.out : "";
    if (!catalogSource || !outArg) {
      throw new Error("release-plugins reconcile requires --catalog <path|url> and --out <dir>");
    }
    const existingCatalog = await loadCatalogInput(catalogSource, false);
    const outDir = resolve(outArg);
    const assetsDir = join(outDir, "assets");
    mkdirSync(assetsDir, { recursive: true });
    const reconciled = reconcilePluginCatalog(existingCatalog, join(appDir, "plugins"));
    writeFileSync(join(assetsDir, "catalog.json"), JSON.stringify(reconciled.document, null, 2) + "\n");
    writeFileSync(join(outDir, "pruned-assets.json"), JSON.stringify(reconciled.prunedAssets, null, 2) + "\n");
    writeFileSync(join(outDir, "release-notes.md"), reconciled.releaseNotesMarkdown);
    console.log(
      `Reconciled ${Object.keys(reconciled.document.plugins).length} plugin(s); pruned ${reconciled.prunedAssets.length} asset(s).`,
    );
    return;
  }

  const rawPlugins = typeof flags.plugins === "string" ? flags.plugins : "";
  const ids = [...new Set(rawPlugins.split(",").map((s) => s.trim()).filter(Boolean))];
  if (ids.length === 0) {
    throw new Error("release-plugins build requires non-empty --plugins <id1,id2,...>");
  }
  const outDir = resolve(String(flags.out ?? ""));
  const keyPath = resolve(String(flags.key ?? ""));
  const certPath = resolve(String(flags.cert ?? ""));
  const rootPath = resolve(String(flags.root ?? ""));
  if (!flags.out || !flags.key || !flags.cert || !flags.root) {
    throw new Error("release-plugins build requires --out, --key, --cert, and --root");
  }

  const catalogSource = typeof flags.catalog === "string" ? flags.catalog : undefined;
  const existingCatalog = await loadCatalogInput(catalogSource, false);
  const commitSha = typeof flags["commit-sha"] === "string" ? flags["commit-sha"].trim() : "";

  const assetsDir = join(outDir, "assets");
  mkdirSync(assetsDir, { recursive: true });
  mkdirSync(join(appDir, ".nsh"), { recursive: true });
  const stageRoot = mkdtempSync(join(appDir, ".nsh/release-stage-"));
  const nowIso = new Date().toISOString();
  const records: PluginCatalogReleaseRecord[] = [];

  try {
    for (const id of ids) {
      const pluginWork = join(stageRoot, id);
      mkdirSync(pluginWork, { recursive: true });
      execFileSync(
        process.execPath,
        ["--import", "tsx", join(appDir, "scripts/package-plugin.ts"), id, pluginWork, keyPath, certPath, rootPath],
        { cwd: appDir, stdio: "inherit" },
      );
      const manifest = validateNshPkgManifest(
        JSON.parse(readFileSync(join(pluginWork, "manifest.json"), "utf8")),
        Infinity,
      );
      const changelogEntry = readPluginReleaseNotes(join(appDir, "plugins"), id, manifest.version);
      const pkgFile = packageAssetName(id, manifest.version);
      const stagedPkg = join(assetsDir, pkgFile);
      copyFileSync(join(pluginWork, `${id}.nshpkg`), stagedPkg);
      const pkgDigest = sha256File(stagedPkg);

      const auxiliaryAssets: PluginCatalogAuxiliaryAsset[] = [];
      for (const fileName of readdirSync(pluginWork).sort()) {
        if (fileName === "manifest.json" || fileName === `${id}.nshpkg`) continue;
        const stagedAux = join(assetsDir, fileName);
        copyFileSync(join(pluginWork, fileName), stagedAux);
        const auxDigest = sha256File(stagedAux);
        auxiliaryAssets.push({
          name: fileName,
          url: catalogAssetUrl(fileName),
          sha256: auxDigest.sha256,
          size: auxDigest.size,
        });
      }

      records.push({
        version: manifest.version,
        manifest,
        packageAsset: pkgFile,
        packageUrl: catalogAssetUrl(pkgFile),
        sha256: pkgDigest.sha256,
        size: pkgDigest.size,
        publishedAt: nowIso,
        releaseNotes: changelogEntry.notes,
        htmlUrl: commitSha ? `${REPO_HTML_BASE}/commit/${commitSha}` : PLUGIN_CATALOG_RELEASE_HTML_URL,
        ...(auxiliaryAssets.length > 0 ? { auxiliaryAssets } : {}),
      });
    }
  } finally {
    rmSync(stageRoot, { recursive: true, force: true });
  }

  const merged = mergePluginCatalog(existingCatalog, records, {
    nowIso,
    source: OFFICIAL_PLUGIN_CATALOG_SOURCE,
  });
  writeFileSync(join(assetsDir, "catalog.json"), JSON.stringify(merged.document, null, 2) + "\n");
  writeFileSync(join(outDir, "pruned-assets.json"), JSON.stringify(merged.prunedAssets, null, 2) + "\n");
  writeFileSync(join(outDir, "release-notes.md"), renderCatalogReleaseNotes(merged.document));
  writeFileSync(
    join(outDir, "summary.json"),
    JSON.stringify({ built: records.map((r) => `${r.manifest.id}@${r.version}`), prunedAssets: merged.prunedAssets }, null, 2) + "\n",
  );
  console.log(`Staged ${records.length} plugin(s); pruned ${merged.prunedAssets.length} asset(s).`);
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? "")) {
  runCli(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exit(1);
  });
}
