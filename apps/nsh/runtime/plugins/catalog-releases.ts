import { visionPersonTrackerManifest } from "../../plugins/vision-person-tracker/manifest.js";
import { PLUGIN_ID_RE, validateNshPkgManifest } from "./package-loader.js";
import type { PluginManifest } from "./contracts.js";
import { PluginKernelError, extractPluginFailure } from "./errors.js";
import { compareSemVer } from "./semver.js";
import {
  HOST_PLUGIN_API_VERSION,
  type PluginUpdateInfo,
} from "./shared-types.js";
import {
  PLUGIN_CATALOG_URL,
  parsePluginCatalogDocument,
  type PluginCatalogDocument,
  type PluginCatalogReleaseRecord,
} from "./catalog-schema.js";

export {
  OFFICIAL_PLUGIN_CATALOG_SOURCE,
  PLUGIN_CATALOG_ASSET_NAME,
  PLUGIN_CATALOG_RELEASE_HTML_URL,
  PLUGIN_CATALOG_SCHEMA_VERSION,
  PLUGIN_CATALOG_TAG,
  PLUGIN_CATALOG_URL,
  createEmptyPluginCatalog,
  mergePluginCatalog,
  parsePluginCatalogDocument,
} from "./catalog-schema.js";
export type {
  PluginCatalogAuxiliaryAsset,
  PluginCatalogDocument,
  PluginCatalogHistoryEntry,
  PluginCatalogReleaseRecord,
  PluginCatalogSourceMetadata,
  PluginCatalogSourceTrust,
} from "./catalog-schema.js";

export interface CatalogEntry {
  manifest: PluginManifest;
  url: string;
  sha256?: string;
  releaseNotes?: string;
  publishedAt?: string;
  htmlUrl?: string;
}

export interface BlockedReleaseEntry {
  id: string;
  version: string;
  minHostApiVersion: number;
  releaseNotes?: string;
  publishedAt?: string;
  htmlUrl?: string;
}

export interface PersistedCatalogPayload {
  entries: CatalogEntry[];
  blocked?: BlockedReleaseEntry[];
  checkedAt?: string;
}

const RETRYABLE_PACKAGE_HTTP = new Set([408, 429, 500, 502, 503, 504]);
const STABLE_SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parsePersistedCatalog(rawJson: string): PersistedCatalogPayload {
  try {
    const parsed = JSON.parse(rawJson) as PersistedCatalogPayload | CatalogEntry[];
    if (Array.isArray(parsed)) {
      return { entries: parsed, blocked: [] };
    }
    return {
      entries: Array.isArray(parsed.entries) ? parsed.entries : [],
      blocked: Array.isArray(parsed.blocked) ? parsed.blocked : [],
      checkedAt: typeof parsed.checkedAt === "string" ? parsed.checkedAt : undefined,
    };
  } catch {
    return { entries: [], blocked: [] };
  }
}

function toNetworkError(
  error: unknown,
  url: string,
  stage: string,
  fallbackCode: string,
): PluginKernelError {
  if (error instanceof PluginKernelError) return error;
  const isTimeout =
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "TimeoutError";
  const failure = extractPluginFailure(error, stage, fallbackCode);
  const code = isTimeout
    ? "ERR_TIMEOUT"
    : typeof failure.code === "number" && failure.code < 100
      ? fallbackCode
      : (failure.code ?? fallbackCode);
  return new PluginKernelError({
    stage: failure.stage,
    code,
    reason: `${url}: ${failure.reason}`,
    cause: error,
  });
}

async function fetchChecked(
  url: string,
  stage: string,
  fallbackCode: string,
  timeoutMs: number,
  accept?: string,
): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { "User-Agent": "Super-LOOI", ...(accept ? { Accept: accept } : {}) },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw toNetworkError(error, url, stage, fallbackCode);
  }
  if (!response.ok) {
    throw new PluginKernelError({
      stage,
      code: response.status,
      reason: `${url} ${response.statusText || `HTTP ${response.status}`}`,
    });
  }
  return response;
}

function isRetryablePackageFailure(error: unknown): boolean {
  if (!(error instanceof PluginKernelError)) return true;
  if (typeof error.code === "number") return RETRYABLE_PACKAGE_HTTP.has(error.code);
  return error.code === "ERR_PLUGIN_FETCH" || error.code === "ERR_TIMEOUT";
}

export async function fetchPackageBytesWithRetry(
  url: string,
  options?: { readonly maxAttempts?: number; readonly retryDelayMs?: number },
): Promise<Uint8Array> {
  const maxAttempts = Math.max(1, options?.maxAttempts ?? 3);
  const retryDelayMs = Math.max(0, options?.retryDelayMs ?? 600);
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetchChecked(url, "plugin.download", "ERR_PLUGIN_FETCH", 120_000);
      return new Uint8Array(await response.arrayBuffer());
    } catch (rawError) {
      const error = toNetworkError(rawError, url, "plugin.download", "ERR_PLUGIN_FETCH");
      if (attempt >= maxAttempts || !isRetryablePackageFailure(error)) throw error;
      if (retryDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
    }
  }
}

function releaseMetadata(record: PluginCatalogReleaseRecord) {
  return {
    ...(record.releaseNotes ? { releaseNotes: record.releaseNotes } : {}),
    ...(record.publishedAt ? { publishedAt: record.publishedAt } : {}),
    ...(record.htmlUrl ? { htmlUrl: record.htmlUrl } : {}),
  };
}

/** Selects the highest compatible & host-blocked release per plugin ID from a static catalog document. */
export function selectCatalogEntries(
  doc: PluginCatalogDocument,
  hostApiVersion = HOST_PLUGIN_API_VERSION,
): {
  entries: CatalogEntry[];
  blocked: BlockedReleaseEntry[];
  errors: string[];
} {
  const latest = new Map<string, CatalogEntry>();
  const blocked = new Map<string, BlockedReleaseEntry>();
  const errors: string[] = [];

  for (const [id, rawRecords] of Object.entries(doc.plugins)) {
    if (id === visionPersonTrackerManifest.id) continue;
    if (!PLUGIN_ID_RE.test(id)) {
      errors.push(`${id}@invalid [plugin.catalog.parse ERR_PLUGIN_CATALOG_SCHEMA] Invalid plugin id "${id}"`);
      continue;
    }

    const validRecords: PluginCatalogReleaseRecord[] = [];
    for (const record of rawRecords) {
      if (!isPlainObject(record) || typeof record.version !== "string" || !STABLE_SEMVER_RE.test(record.version)) {
        const versionLabel = isPlainObject(record) && typeof record.version === "string" ? record.version : "unknown";
        errors.push(`${id}@${versionLabel} [plugin.catalog.parse ERR_PLUGIN_CATALOG_SCHEMA] Invalid release version "${versionLabel}"`);
        continue;
      }
      validRecords.push(record as unknown as PluginCatalogReleaseRecord);
    }

    validRecords.sort((a, b) => compareSemVer(b.version, a.version));

    for (const record of validRecords) {
      if (latest.has(id)) break;
      try {
        const rawManifest = record.manifest as unknown as Record<string, unknown> | undefined;
        if (
          rawManifest &&
          typeof rawManifest.minHostApiVersion === "number" &&
          rawManifest.minHostApiVersion > hostApiVersion
        ) {
          if (!blocked.has(id)) {
            blocked.set(id, { id, version: record.version, minHostApiVersion: rawManifest.minHostApiVersion, ...releaseMetadata(record) });
          }
          continue;
        }
        if (typeof record.sha256 !== "string" || !SHA256_HEX_RE.test(record.sha256)) {
          throw new PluginKernelError({ stage: "plugin.catalog.parse", code: "ERR_PLUGIN_CATALOG_SCHEMA", pluginId: id, reason: `Invalid sha256 digest for ${id}@${record.version}` });
        }
        if (typeof record.packageUrl !== "string" || !/^https?:\/\//.test(record.packageUrl)) {
          throw new PluginKernelError({ stage: "plugin.catalog.parse", code: "ERR_PLUGIN_CATALOG_SCHEMA", pluginId: id, reason: `Invalid packageUrl for ${id}@${record.version}` });
        }
        const manifest = validateNshPkgManifest(record.manifest, hostApiVersion);
        if (manifest.id !== id || manifest.version !== record.version || manifest.builtinCore) {
          throw new PluginKernelError({ stage: "plugin.catalog.parse", code: "ERR_PLUGIN_CATALOG_IDENTITY", pluginId: id, reason: "Manifest identity differs from catalog record" });
        }
        latest.set(id, { manifest, url: record.packageUrl, sha256: record.sha256, ...releaseMetadata(record) });
      } catch (error) {
        const failure = extractPluginFailure(error, "plugin.catalog");
        errors.push(
          `${id}@${record.version} [${failure.stage} ${failure.code ?? ""}] ${failure.reason}`,
        );
      }
    }
  }

  return {
    entries: [...latest.values()],
    blocked: [...blocked.values()],
    errors,
  };
}

/** Fetches and validates the published static plugin catalog directly without GitHub API rate limits. */
export async function fetchPublishedCatalog(options?: {
  readonly catalogUrl?: string;
  readonly hostApiVersion?: number;
  readonly timeoutMs?: number;
}): Promise<{ entries: CatalogEntry[]; blocked: BlockedReleaseEntry[]; errors: string[] }> {
  const url = options?.catalogUrl ?? PLUGIN_CATALOG_URL;
  const response = await fetchChecked(
    url,
    "plugin.catalog.fetch",
    "ERR_PLUGIN_CATALOG_FETCH",
    options?.timeoutMs ?? 30_000,
    "application/json",
  );
  let raw: unknown;
  try {
    raw = await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new PluginKernelError({
        stage: "plugin.catalog.parse",
        code: "ERR_PLUGIN_CATALOG_JSON",
        reason: error.message,
        cause: error,
      });
    }
    throw toNetworkError(error, url, "plugin.catalog.fetch", "ERR_PLUGIN_CATALOG_FETCH");
  }
  return selectCatalogEntries(parsePluginCatalogDocument(raw), options?.hostApiVersion);
}

export function computePluginUpdateInfo(options: {
  readonly id: string;
  readonly installedVersion: string;
  readonly compatible?: CatalogEntry;
  readonly blocked?: BlockedReleaseEntry;
  readonly checkedAt?: string;
}): PluginUpdateInfo {
  const { installedVersion, compatible, blocked, checkedAt } = options;
  const hasCompatibleUpdate =
    compatible !== undefined &&
    Boolean(installedVersion) &&
    compareSemVer(compatible.manifest.version, installedVersion) > 0;

  const hasBlockedHigherThanCurrent =
    blocked !== undefined &&
    Boolean(installedVersion) &&
    compareSemVer(blocked.version, installedVersion) > 0 &&
    (!compatible || compareSemVer(blocked.version, compatible.manifest.version) > 0);

  if (hasCompatibleUpdate) {
    return {
      status: "update_available",
      currentVersion: installedVersion,
      latestVersion: compatible.manifest.version,
      ...(compatible.releaseNotes ? { releaseNotes: compatible.releaseNotes } : {}),
      ...(compatible.publishedAt ? { publishedAt: compatible.publishedAt } : {}),
      ...(compatible.htmlUrl ? { htmlUrl: compatible.htmlUrl } : {}),
      ...(hasBlockedHigherThanCurrent
        ? {
            requiredHostApiVersion: blocked.minHostApiVersion,
            hostUpgradeTargetVersion: blocked.version,
            ...(blocked.releaseNotes ? { hostUpgradeReleaseNotes: blocked.releaseNotes } : {}),
          }
        : {}),
    };
  }

  if (hasBlockedHigherThanCurrent) {
    return {
      status: "host_upgrade_required",
      currentVersion: installedVersion,
      latestVersion: blocked.version,
      requiredHostApiVersion: blocked.minHostApiVersion,
      hostUpgradeTargetVersion: blocked.version,
      ...(blocked.releaseNotes
        ? {
            releaseNotes: blocked.releaseNotes,
            hostUpgradeReleaseNotes: blocked.releaseNotes,
          }
        : {}),
      ...(blocked.publishedAt ? { publishedAt: blocked.publishedAt } : {}),
      ...(blocked.htmlUrl ? { htmlUrl: blocked.htmlUrl } : {}),
    };
  }

  if (!checkedAt && !compatible) {
    return { status: "unknown", currentVersion: installedVersion };
  }

  return {
    status: "up_to_date",
    currentVersion: installedVersion,
    ...(compatible ? { latestVersion: compatible.manifest.version } : {}),
  };
}
