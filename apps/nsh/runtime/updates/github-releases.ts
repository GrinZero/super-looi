import { PluginKernelError, extractPluginFailure } from "../plugins/errors.js";
import { compareSemVer } from "../plugins/semver.js";
import type { AppReleaseInfo, GitHubReleaseRecord } from "./types.js";

export const RELEASES_API_URL =
  "https://api.github.com/repos/GrinZero/super-looi/releases";
export const RELEASES_WEB_URL =
  "https://github.com/GrinZero/super-looi/releases";

export const APP_RELEASE_TAG_RE =
  /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;

export const ANDROID_APK_ASSET_NAME = "Super-LOOI-android-arm64.apk";
export const IOS_IPA_ASSET_NAME = "Super-LOOI-ios-unsigned.ipa";

/** Strips GitHub auto-generated boilerplates and condenses release notes into a concise UI summary. */
export function summarizeReleaseNotes(
  body: string | null | undefined,
  maxLength = 280,
): string {
  if (typeof body !== "string" || !body.trim()) return "";
  const cleaned = body
    .replace(/<!--[\s\S]*?-->/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false;
      if (/^#{1,6}\s*What'?s Changed$/i.test(line)) return false;
      if (/^\*\*Full Changelog\*\*:?/i.test(line)) return false;
      return true;
    })
    .map((line) =>
      line
        .replace(/^#{1,6}\s+/, "")
        .replace(/^[-*+]\s+/, "• ")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/\s+by\s+@[\w-]+\s+in\s+https?:\/\/\S+$/i, "")
        .trim(),
    )
    .filter(Boolean);

  if (cleaned.length === 0) return "";
  const joined = cleaned.join("\n");
  if (joined.length <= maxLength) return joined;
  return `${joined.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

/** Checks whether a release contains the required installable asset for the given platform. */
export function matchesPlatformRelease(
  release: Pick<AppReleaseInfo, "androidApkUrl" | "iosIpaUrl">,
  platform?: string,
): boolean {
  const normalized = platform?.trim().toLowerCase();
  if (normalized === "android") return Boolean(release.androidApkUrl);
  if (normalized === "ios") return Boolean(release.iosIpaUrl);
  return true;
}

/**
 * Selects the newest stable App release from GitHub Releases, strictly excluding
 * drafts, prereleases, `plugin-*` release tags, and releases missing the current
 * mobile platform's installable asset.
 */
export function selectLatestAppRelease(
  releases: readonly GitHubReleaseRecord[],
  platform?: string,
): AppReleaseInfo | undefined {
  const candidates: AppReleaseInfo[] = [];

  for (const release of releases) {
    if (release.draft || release.prerelease) continue;
    const match = APP_RELEASE_TAG_RE.exec(release.tag_name?.trim() ?? "");
    if (!match) continue;
    const version = match[1]!;
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const apk = assets.find((asset) => asset.name === ANDROID_APK_ASSET_NAME);
    const ipa = assets.find((asset) => asset.name === IOS_IPA_ASSET_NAME);

    const candidate: AppReleaseInfo = {
      tagName: release.tag_name,
      version,
      releaseNotes: summarizeReleaseNotes(release.body),
      ...(release.published_at ? { publishedAt: release.published_at } : {}),
      htmlUrl:
        typeof release.html_url === "string" && release.html_url.trim()
          ? release.html_url.trim()
          : `${RELEASES_WEB_URL}/tag/${release.tag_name}`,
      ...(apk
        ? {
            androidApkUrl: apk.browser_download_url,
            ...(typeof apk.size === "number" && apk.size > 0
              ? { androidApkSize: apk.size }
              : {}),
          }
        : {}),
      ...(ipa ? { iosIpaUrl: ipa.browser_download_url } : {}),
    };
    if (!matchesPlatformRelease(candidate, platform)) continue;
    candidates.push(candidate);
  }

  candidates.sort((a, b) => compareSemVer(b.version, a.version));
  return candidates[0];
}

/** Fetches paginated GitHub Releases directly from GitHub without development host dependencies. */
export async function fetchGitHubReleases(options?: {
  readonly apiUrl?: string;
  readonly fetcher?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly maxPages?: number;
  readonly timeoutMs?: number;
}): Promise<GitHubReleaseRecord[]> {
  const apiUrl = options?.apiUrl ?? RELEASES_API_URL;
  const fetcher = options?.fetcher ?? globalThis.fetch;
  const maxPages = Math.max(1, options?.maxPages ?? 10);
  const timeoutMs = options?.timeoutMs ?? 20_000;
  const all: GitHubReleaseRecord[] = [];

  for (let page = 1; page <= maxPages; page++) {
    const separator = apiUrl.includes("?") ? "&" : "?";
    const url = `${apiUrl}${separator}per_page=100&page=${page}`;
    const timeoutController = new AbortController();
    const onExternalAbort = () => timeoutController.abort(options?.signal?.reason);
    if (options?.signal) {
      if (options.signal.aborted) {
        timeoutController.abort(options.signal.reason);
      } else {
        options.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
    const timer = setTimeout(() => {
      timeoutController.abort(new DOMException("GitHub Releases request timed out", "TimeoutError"));
    }, timeoutMs);

    let response: Response;
    try {
      response = await fetcher(url, {
        headers: {
          "User-Agent": "Super-LOOI",
          Accept: "application/vnd.github+json",
        },
        signal: timeoutController.signal,
      });
    } catch (error) {
      if (options?.signal?.aborted) {
        throw new PluginKernelError({
          stage: "update.releases.fetch",
          code: "ERR_ABORTED",
          reason: "Release check aborted",
          cause: error,
        });
      }
      const failure = extractPluginFailure(
        error,
        "update.releases.fetch",
        "ERR_RELEASES_FETCH",
      );
      throw new PluginKernelError({
        stage: failure.stage,
        code: failure.code ?? "ERR_RELEASES_FETCH",
        reason: `${url}: ${failure.reason}`,
        cause: error,
      });
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onExternalAbort);
    }

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new PluginKernelError({
        stage: "update.releases.fetch",
        code: response.status,
        reason: `${url} ${text.trim() || response.statusText || `HTTP ${response.status}`}`,
      });
    }

    const rows = (await response.json()) as GitHubReleaseRecord[];
    if (!Array.isArray(rows)) {
      throw new PluginKernelError({
        stage: "update.releases.parse",
        code: "ERR_RELEASES_PAYLOAD",
        reason: "GitHub Releases response must be a JSON array",
      });
    }
    all.push(...rows);
    if (rows.length < 100) break;
  }

  return all;
}
