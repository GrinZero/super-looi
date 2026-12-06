import { PluginKernelError } from "./errors.js";
import { compareSemVer } from "./semver.js";
import type { PluginManifest } from "./contracts.js";

export const PLUGIN_CATALOG_TAG = "plugins-catalog";
export const PLUGIN_CATALOG_ASSET_NAME = "catalog.json";
export const PLUGIN_CATALOG_URL =
  `https://github.com/GrinZero/super-looi/releases/download/${PLUGIN_CATALOG_TAG}/${PLUGIN_CATALOG_ASSET_NAME}`;
export const PLUGIN_CATALOG_RELEASE_HTML_URL =
  `https://github.com/GrinZero/super-looi/releases/tag/${PLUGIN_CATALOG_TAG}`;
export const PLUGIN_CATALOG_SCHEMA_VERSION = 1 as const;

export type PluginCatalogSourceTrust = "official" | "community" | "third_party";

export interface PluginCatalogSourceMetadata {
  readonly id: string;
  readonly name: string;
  readonly homepage?: string;
  readonly maintainer?: string;
  readonly trust?: PluginCatalogSourceTrust;
  readonly publicKey?: string;
}

export const OFFICIAL_PLUGIN_CATALOG_SOURCE: PluginCatalogSourceMetadata = {
  id: "official",
  name: "Super LOOI Official Plugins",
  homepage: "https://github.com/GrinZero/super-looi",
  maintainer: "Super LOOI",
  trust: "official",
};

export interface PluginCatalogAuxiliaryAsset {
  readonly name: string;
  readonly url: string;
  readonly sha256: string;
  readonly size: number;
}

export interface PluginCatalogReleaseRecord {
  readonly version: string;
  readonly manifest: PluginManifest;
  readonly packageAsset: string;
  readonly packageUrl: string;
  readonly sha256: string;
  readonly size: number;
  readonly publishedAt: string;
  readonly releaseNotes?: string;
  readonly htmlUrl?: string;
  readonly auxiliaryAssets?: readonly PluginCatalogAuxiliaryAsset[];
}

export interface PluginCatalogHistoryEntry {
  readonly pluginId: string;
  readonly pluginName?: string;
  readonly version: string;
  readonly previousVersion?: string;
  readonly publishedAt: string;
  readonly releaseNotes: string;
  readonly commitSha?: string;
  readonly htmlUrl?: string;
}

export interface PluginCatalogDocument {
  readonly schemaVersion: 1;
  readonly updatedAt: string;
  readonly source?: PluginCatalogSourceMetadata;
  readonly plugins: Readonly<Record<string, readonly PluginCatalogReleaseRecord[]>>;
  readonly history?: readonly PluginCatalogHistoryEntry[];
}

const VALID_TRUST_LEVELS = new Set<PluginCatalogSourceTrust>([
  "official",
  "community",
  "third_party",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function schemaError(reason: string): PluginKernelError {
  return new PluginKernelError({
    stage: "plugin.catalog.parse",
    code: "ERR_PLUGIN_CATALOG_SCHEMA",
    reason,
  });
}

function validateSourceMetadata(raw: unknown): PluginCatalogSourceMetadata {
  if (!isPlainObject(raw)) {
    throw schemaError("Plugin catalog source must be an object");
  }
  if (typeof raw.id !== "string" || raw.id.trim().length === 0) {
    throw schemaError("Plugin catalog source.id must be a non-empty string");
  }
  if (typeof raw.name !== "string" || raw.name.trim().length === 0) {
    throw schemaError("Plugin catalog source.name must be a non-empty string");
  }
  for (const field of ["homepage", "maintainer", "publicKey"] as const) {
    if (raw[field] !== undefined && typeof raw[field] !== "string") {
      throw schemaError(`Plugin catalog source.${field} must be a string`);
    }
  }
  if (
    raw.trust !== undefined &&
    (typeof raw.trust !== "string" ||
      !VALID_TRUST_LEVELS.has(raw.trust as PluginCatalogSourceTrust))
  ) {
    throw schemaError(`Unsupported plugin catalog source.trust: ${String(raw.trust)}`);
  }
  return structuredClone(raw as unknown as PluginCatalogSourceMetadata);
}

const STABLE_SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

function validateHistoryEntries(raw: unknown): PluginCatalogHistoryEntry[] {
  if (!Array.isArray(raw)) {
    throw schemaError("Plugin catalog history must be an array");
  }
  const out: PluginCatalogHistoryEntry[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!isPlainObject(item)) {
      throw schemaError(`Plugin catalog history[${i}] must be an object`);
    }
    for (const field of ["pluginId", "version", "publishedAt", "releaseNotes"] as const) {
      if (typeof item[field] !== "string") {
        throw schemaError(`Plugin catalog history[${i}].${field} must be a string`);
      }
    }
    if (!STABLE_SEMVER_RE.test(item.version as string)) {
      throw schemaError(`Plugin catalog history[${i}].version must be x.y.z`);
    }
    for (const optField of ["pluginName", "previousVersion", "commitSha", "htmlUrl"] as const) {
      if (item[optField] !== undefined && typeof item[optField] !== "string") {
        throw schemaError(`Plugin catalog history[${i}].${optField} must be a string`);
      }
    }
    out.push(structuredClone(item as unknown as PluginCatalogHistoryEntry));
  }
  return out;
}

export function createEmptyPluginCatalog(
  updatedAt = "",
  source?: PluginCatalogSourceMetadata,
): PluginCatalogDocument {
  return {
    schemaVersion: PLUGIN_CATALOG_SCHEMA_VERSION,
    updatedAt,
    ...(source ? { source: structuredClone(source) } : {}),
    plugins: {},
  };
}

export function parsePluginCatalogDocument(raw: unknown): PluginCatalogDocument {
  if (!isPlainObject(raw)) {
    throw schemaError("Plugin catalog root must be a JSON object");
  }
  if (raw.schemaVersion !== PLUGIN_CATALOG_SCHEMA_VERSION) {
    throw schemaError(`Unsupported plugin catalog schemaVersion: ${String(raw.schemaVersion)}`);
  }
  if (!isPlainObject(raw.plugins)) {
    throw schemaError("Plugin catalog plugins field must be an object");
  }
  for (const [id, records] of Object.entries(raw.plugins)) {
    if (!Array.isArray(records)) {
      throw schemaError(`Plugin catalog entry for "${id}" must be an array`);
    }
  }
  const source = raw.source !== undefined ? validateSourceMetadata(raw.source) : undefined;
  const history = raw.history !== undefined ? validateHistoryEntries(raw.history) : undefined;
  return {
    schemaVersion: PLUGIN_CATALOG_SCHEMA_VERSION,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
    ...(source ? { source } : {}),
    plugins: raw.plugins as Readonly<Record<string, readonly PluginCatalogReleaseRecord[]>>,
    ...(history ? { history } : {}),
  };
}

function extractCommitSha(htmlUrl?: string): string | undefined {
  if (!htmlUrl) return undefined;
  const match = htmlUrl.match(/\/commit\/([0-9a-f]{7,40})$/i);
  return match?.[1];
}

function findPreviousVersion(
  records: readonly PluginCatalogReleaseRecord[],
  version: string,
): string | undefined {
  const sorted = records
    .slice()
    .sort((a, b) => compareSemVer(b.version, a.version));
  return sorted.find((record) => compareSemVer(record.version, version) < 0)?.version;
}

function compareIsoDesc(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
    return tb - ta;
  }
  return b.localeCompare(a);
}

function compareHistoryOrder(a: PluginCatalogHistoryEntry, b: PluginCatalogHistoryEntry): number {
  const timeCmp = compareIsoDesc(a.publishedAt, b.publishedAt);
  if (timeCmp !== 0) return timeCmp;
  const idCmp = a.pluginId.localeCompare(b.pluginId);
  if (idCmp !== 0) return idCmp;
  return compareSemVer(b.version, a.version);
}

/** Upserts new releases into the catalog while keeping 1 latest per Host-API bucket + bounded history. */
export function mergePluginCatalog(
  existing: PluginCatalogDocument,
  incoming: readonly PluginCatalogReleaseRecord[],
  options?: {
    readonly nowIso?: string;
    readonly keepLatestPerPlugin?: number;
    readonly source?: PluginCatalogSourceMetadata;
    readonly maxHistoryEntries?: number;
  },
): { readonly document: PluginCatalogDocument; readonly prunedAssets: string[] } {
  const keepLatestPerPlugin = Math.max(1, options?.keepLatestPerPlugin ?? 1);
  const maxHistoryEntries = Math.max(1, options?.maxHistoryEntries ?? 30);
  const nowIso = options?.nowIso ?? new Date().toISOString();
  const byPlugin = new Map<string, PluginCatalogReleaseRecord[]>();

  for (const [id, records] of Object.entries(existing.plugins)) {
    byPlugin.set(id, records.map((record) => structuredClone(record)));
  }

  const historyByKey = new Map<string, PluginCatalogHistoryEntry>();
  for (const item of existing.history ?? []) {
    historyByKey.set(`${item.pluginId}@${item.version}`, structuredClone(item));
  }

  for (const record of incoming) {
    const id = record.manifest.id;
    const list = byPlugin.get(id) ?? [];
    const idx = list.findIndex((item) => item.version === record.version);
    const cloned = structuredClone(record);
    if (idx >= 0) {
      list[idx] = cloned;
    } else {
      list.push(cloned);
    }
    byPlugin.set(id, list);
  }

  for (const record of incoming) {
    const id = record.manifest.id;
    const list = byPlugin.get(id) ?? [];
    const existingHistory = historyByKey.get(`${id}@${record.version}`);
    const previousVersion =
      existingHistory?.previousVersion ?? findPreviousVersion(list, record.version);
    const commitSha = extractCommitSha(record.htmlUrl);
    const pluginName = record.manifest.name["zh-CN"] || record.manifest.name["en-US"];
    historyByKey.set(`${id}@${record.version}`, {
      pluginId: id,
      ...(pluginName ? { pluginName } : {}),
      version: record.version,
      ...(previousVersion ? { previousVersion } : {}),
      publishedAt: record.publishedAt,
      releaseNotes: record.releaseNotes ?? "",
      ...(commitSha ? { commitSha } : {}),
      ...(record.htmlUrl ? { htmlUrl: record.htmlUrl } : {}),
    });
  }

  const nextPlugins: Record<string, PluginCatalogReleaseRecord[]> = {};
  const retainedAssets = new Set<string>();
  const droppedAssets = new Set<string>();

  for (const id of [...byPlugin.keys()].sort()) {
    const sorted = byPlugin
      .get(id)!
      .slice()
      .sort((a, b) => compareSemVer(b.version, a.version));
    const seenBuckets = new Set<number>();
    const kept: PluginCatalogReleaseRecord[] = [];

    for (let index = 0; index < sorted.length; index++) {
      const record = sorted[index]!;
      const bucket = record.manifest.minHostApiVersion;
      const isBucketHead = !seenBuckets.has(bucket);
      seenBuckets.add(bucket);
      if (index < keepLatestPerPlugin || isBucketHead) {
        kept.push(record);
        retainedAssets.add(record.packageAsset);
        for (const aux of record.auxiliaryAssets ?? []) {
          retainedAssets.add(aux.name);
        }
      } else {
        droppedAssets.add(record.packageAsset);
        for (const aux of record.auxiliaryAssets ?? []) {
          droppedAssets.add(aux.name);
        }
      }
    }

    if (kept.length > 0) {
      nextPlugins[id] = kept;
    }
  }

  const prunedAssets = [...droppedAssets]
    .filter((asset) => !retainedAssets.has(asset))
    .sort();
  const mergedHistory = [...historyByKey.values()]
    .sort(compareHistoryOrder)
    .slice(0, maxHistoryEntries);
  const resolvedSource = options?.source ?? existing.source;

  return {
    document: {
      schemaVersion: PLUGIN_CATALOG_SCHEMA_VERSION,
      updatedAt: nowIso,
      ...(resolvedSource ? { source: structuredClone(resolvedSource) } : {}),
      plugins: nextPlugins,
      ...(mergedHistory.length > 0 ? { history: mergedHistory } : {}),
    },
    prunedAssets,
  };
}
