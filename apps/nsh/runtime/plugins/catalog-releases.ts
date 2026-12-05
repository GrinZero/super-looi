import { visionPersonTrackerManifest } from "../../plugins/vision-person-tracker/manifest.js";
import { validateNshPkgManifest } from "./package-loader.js";
import type { PluginManifest } from "./contracts.js";
import { PluginKernelError, extractPluginFailure } from "./errors.js";
import { compareSemVer } from "./semver.js";
import {
  HOST_PLUGIN_API_VERSION,
  type PluginUpdateInfo,
} from "./shared-types.js";
import {
  PLUGIN_RELEASE_TAG_RE,
  fetchGitHubReleases,
  summarizeReleaseNotes,
} from "../updates/github-releases.js";
import type { GitHubReleaseRecord } from "../updates/types.js";

export interface CatalogEntry {
  manifest: PluginManifest;
  url: string;
  manifestAsset: number;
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
  if (!response.ok) {
    throw new PluginKernelError({
      stage: "plugin.download",
      code: response.status,
      reason: url + " " + response.statusText,
    });
  }
  return response;
}

function isRetryablePackageFailure(error: unknown): boolean {
  if (!(error instanceof PluginKernelError)) return true;
  if (typeof error.code === "number") return RETRYABLE_PACKAGE_HTTP.has(error.code);
  return error.code === "ERR_PLUGIN_FETCH";
}

export async function fetchPackageBytesWithRetry(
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

/** Fetches and validates the latest compatible & host-blocked releases per plugin ID. */
export async function publishedCatalog(
  cached: CatalogEntry[],
  preloadedReleases?: readonly GitHubReleaseRecord[],
) {
  const rows = preloadedReleases ?? (await fetchGitHubReleases());
  const releasesByVersion: {
    id: string;
    version: string;
    manifestAsset: GitHubReleaseRecord["assets"][number];
    url: string;
    releaseNotes: string;
    publishedAt?: string;
    htmlUrl?: string;
  }[] = [];

  for (const release of rows) {
    if (release.draft || release.prerelease) continue;
    const tag = PLUGIN_RELEASE_TAG_RE.exec(release.tag_name);
    if (!tag || tag[1] === visionPersonTrackerManifest.id) continue;
    const id = tag[1]!;
    const manifestAsset = release.assets.find(
      (asset) => asset.name === "manifest.json",
    );
    const archive = release.assets.find(
      (asset) => asset.name === `${id}.nshpkg`,
    );
    if (manifestAsset && archive) {
      releasesByVersion.push({
        id,
        version: tag[2]!,
        manifestAsset,
        url: archive.browser_download_url,
        releaseNotes: summarizeReleaseNotes(release.body),
        ...(release.published_at ? { publishedAt: release.published_at } : {}),
        ...(release.html_url ? { htmlUrl: release.html_url } : {}),
      });
    }
  }

  const latest = new Map<string, CatalogEntry>();
  const blocked = new Map<string, BlockedReleaseEntry>();
  const errors: string[] = [];
  releasesByVersion.sort((a, b) => compareSemVer(b.version, a.version));

  for (const {
    id,
    version,
    manifestAsset,
    url,
    releaseNotes,
    publishedAt,
    htmlUrl,
  } of releasesByVersion) {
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
      if (
        typeof raw?.minHostApiVersion === "number" &&
        raw.minHostApiVersion > HOST_PLUGIN_API_VERSION
      ) {
        if (!blocked.has(id)) {
          blocked.set(id, {
            id,
            version,
            minHostApiVersion: raw.minHostApiVersion,
            ...(releaseNotes ? { releaseNotes } : {}),
            ...(publishedAt ? { publishedAt } : {}),
            ...(htmlUrl ? { htmlUrl } : {}),
          });
        }
        continue;
      }
      const manifest = validateNshPkgManifest(raw, HOST_PLUGIN_API_VERSION);
      if (
        manifest.id !== id ||
        manifest.version !== version ||
        manifest.builtinCore
      ) {
        throw new Error("Manifest identity differs from release");
      }
      latest.set(id, {
        manifest,
        url,
        manifestAsset: manifestAsset.id,
        ...(releaseNotes ? { releaseNotes } : {}),
        ...(publishedAt ? { publishedAt } : {}),
        ...(htmlUrl ? { htmlUrl } : {}),
      });
    } catch (error) {
      const failure = extractPluginFailure(error, "plugin.catalog");
      errors.push(
        `${id}@${version} [${failure.stage} ${failure.code ?? ""}] ${failure.reason}`,
      );
    }
  }

  return {
    entries: [...latest.values()],
    blocked: [...blocked.values()],
    errors,
  };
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
