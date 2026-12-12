import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SEMVER_CORE_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const APP_TAG_RE = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;

export interface AppManifestConfig {
  version?: unknown;
  build?: unknown;
  [key: string]: unknown;
}

export interface ResolvedAppBuildMetadata {
  readonly version: string;
  readonly build: number;
}

function parsePositiveBuildNumber(raw: unknown, sourceLabel: string): number {
  const num = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isInteger(num) || num < 1 || num > 2_147_483_647) {
    throw new Error(`Invalid app build number from ${sourceLabel}: "${String(raw)}"`);
  }
  return num;
}

function normalizeVersion(raw: string, sourceLabel: string): string {
  const stripped = raw.trim().replace(/^v/, "");
  if (!SEMVER_CORE_RE.test(stripped)) {
    throw new Error(`Invalid app SemVer from ${sourceLabel}: "${raw}"`);
  }
  return stripped;
}

/**
 * Resolves the authoritative App version & build number for packaging and runtime bundling.
 * Precedence:
 * 1. Explicit `LOOI_APP_VERSION` / `LOOI_APP_BUILD` environment overrides.
 * 2. Release tag (`GITHUB_REF_TYPE === "tag"` & `GITHUB_REF_NAME` matching `vX.Y.Z`) + `GITHUB_RUN_NUMBER`.
 * 3. Manifest `nsh.json` version + CI `GITHUB_RUN_NUMBER` (if positive integer) or manifest `build`.
 */
export function resolveAppBuildMetadata(
  env: Record<string, string | undefined>,
  manifestConfig: AppManifestConfig = {},
): ResolvedAppBuildMetadata {
  const manifestVersion =
    typeof manifestConfig.version === "string" && manifestConfig.version.trim()
      ? normalizeVersion(manifestConfig.version, "nsh.json")
      : "0.2.10";
  const manifestBuild =
    manifestConfig.build !== undefined
      ? parsePositiveBuildNumber(manifestConfig.build, "nsh.json")
      : 1;

  let version = manifestVersion;
  let build = manifestBuild;

  const ciRunNumber = env.GITHUB_RUN_NUMBER?.trim();
  if (ciRunNumber) {
    build = parsePositiveBuildNumber(ciRunNumber, "GITHUB_RUN_NUMBER");
  }

  if (env.GITHUB_REF_TYPE === "tag" && env.GITHUB_REF_NAME?.trim()) {
    const tagMatch = APP_TAG_RE.exec(env.GITHUB_REF_NAME.trim());
    if (tagMatch) {
      version = tagMatch[1]!;
    }
  }

  if (env.LOOI_APP_VERSION?.trim()) {
    version = normalizeVersion(env.LOOI_APP_VERSION, "LOOI_APP_VERSION");
  }
  if (env.LOOI_APP_BUILD?.trim()) {
    build = parsePositiveBuildNumber(env.LOOI_APP_BUILD, "LOOI_APP_BUILD");
  }

  return { version, build };
}

/** Synchronizes `nsh.json` in place when resolved version or build differs from disk. */
export function syncAppManifestVersion(
  manifestPath = resolve(import.meta.dirname, "../nsh.json"),
  env: Record<string, string | undefined> = process.env,
): ResolvedAppBuildMetadata & { readonly changed: boolean } {
  const rawText = readFileSync(manifestPath, "utf8");
  const parsed = JSON.parse(rawText) as AppManifestConfig;
  const resolved = resolveAppBuildMetadata(env, parsed);
  const changed = parsed.version !== resolved.version || parsed.build !== resolved.build;
  if (changed) {
    const updated: AppManifestConfig = {
      ...parsed,
      version: resolved.version,
      build: resolved.build,
    };
    writeFileSync(manifestPath, JSON.stringify(updated, null, 2) + "\n", "utf8");
  }
  return { ...resolved, changed };
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isEntrypoint) {
  const write = process.argv.includes("--write");
  const manifestPath = resolve(import.meta.dirname, "../nsh.json");
  if (write) {
    const result = syncAppManifestVersion(manifestPath, process.env);
    console.log(
      `[app-version] synced nsh.json -> version=${result.version} build=${result.build} (changed=${result.changed})`,
    );
  } else {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as AppManifestConfig;
    const resolved = resolveAppBuildMetadata(process.env, parsed);
    console.log(JSON.stringify(resolved));
  }
}
