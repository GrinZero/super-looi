import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import {
  downloadStagedArchive,
  type CliDownloadProgress,
} from "../../../runtime/plugins/cli-archive.js";
import { AGY_PLUGIN_ID } from "../manifest.js";
import { formatNetworkFailureReason } from "./stream-exec.js";

export const AGY_MANIFEST_URL =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_arm64.json";

export const installedBin = "/root/.looi-agy/current";
export const missingCli = "agy-cli not installed";

const agyVersionPattern = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const sha512HexPattern = /^[a-f0-9]{128}$/i;

export interface AgyReleaseManifest {
  readonly version: string;
  readonly url: string;
  readonly sha512: string;
}

export interface ParsedAgyVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease?: string;
}

export function parseAgyVersion(raw: string): ParsedAgyVersion | undefined {
  const match = agyVersionPattern.exec(raw.trim());
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    ...(match[4] ? { prerelease: match[4] } : {}),
  };
}

export function extractInstalledAgyVersion(output: string): string | undefined {
  const match = output.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/);
  return match?.[1];
}

export function compareAgyVersions(a: string, b: string): number | undefined {
  const left = parseAgyVersion(a);
  const right = parseAgyVersion(b);
  if (!left || !right) return undefined;
  for (const part of ["major", "minor", "patch"] as const) {
    const diff = left[part] - right[part];
    if (diff !== 0) return diff;
  }
  if (!left.prerelease && !right.prerelease) return 0;
  if (!left.prerelease) return 1;
  if (!right.prerelease) return -1;
  return left.prerelease.localeCompare(right.prerelease, undefined, { numeric: true });
}

export function versionIsNewer(candidate: string, installed: string): boolean {
  const diff = compareAgyVersions(candidate, installed);
  return diff !== undefined && diff > 0;
}

export async function fetchAgyManifest(
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<AgyReleaseManifest> {
  const stage = "agy.update.registry";
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) controller.abort(signal.reason);
  else signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new DOMException("Manifest request timed out", "TimeoutError")),
    15_000,
  );

  try {
    const response = await fetcher(AGY_MANIFEST_URL, { signal: controller.signal });
    if (!response.ok) {
      let bodyText = "";
      try {
        bodyText = await response.text();
      } catch {
        // Preserve HTTP status fallback when error body read fails.
      }
      throw new PluginKernelError({
        stage,
        code: response.status,
        pluginId: AGY_PLUGIN_ID,
        reason: bodyText.trim() || response.statusText || `HTTP ${response.status}`,
      });
    }
    const data = (await response.json()) as {
      version?: unknown;
      url?: unknown;
      sha512?: unknown;
    };
    const version = typeof data?.version === "string" ? data.version.trim() : "";
    const url = typeof data?.url === "string" ? data.url.trim() : "";
    const sha512 = typeof data?.sha512 === "string" ? data.sha512.trim().toLowerCase() : "";

    if (!parseAgyVersion(version)) {
      throw new PluginKernelError({
        stage,
        code: "ERR_AGY_VERSION",
        pluginId: AGY_PLUGIN_ID,
        reason: "Manifest did not return a valid agy version",
      });
    }
    if (!url.startsWith("https://") || !sha512HexPattern.test(sha512)) {
      throw new PluginKernelError({
        stage,
        code: "ERR_AGY_ARCHIVE",
        pluginId: AGY_PLUGIN_ID,
        reason: "Manifest did not include an HTTPS Linux ARM64 archive URL and SHA-512 digest",
      });
    }
    return { version, url, sha512 };
  } catch (error) {
    if (error instanceof PluginKernelError) throw error;
    const detail = formatNetworkFailureReason(error, "Manifest request failed");
    throw new PluginKernelError({
      stage,
      code: detail.code ?? "ERR_AGY_MANIFEST",
      pluginId: AGY_PLUGIN_ID,
      reason: detail.reason,
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function downloadAgyArchive(
  url: string,
  destination: string,
  signal: AbortSignal,
  options?: {
    readonly expectedSha512?: string;
    readonly onProgress?: (progress: CliDownloadProgress) => void;
    readonly maxAttempts?: number;
    readonly retryDelayMs?: number;
  },
): Promise<void> {
  await downloadStagedArchive({
    url,
    destination,
    stage: "agy.update.download",
    pluginId: AGY_PLUGIN_ID,
    expectedSha512: options?.expectedSha512,
    redirect: "follow",
    signal,
    maxAttempts: options?.maxAttempts ?? 3,
    retryDelayMs: options?.retryDelayMs ?? 1_000,
    onProgress: options?.onProgress,
  });
}

const linkCliCommand = String.raw`mkdir -p /usr/local/bin
link=/usr/local/bin/agy
if [ ! -e "$link" ] && [ ! -L "$link" ]; then
  ln -sfn "$current/agy" "$link"
fi`;

export const probeCliScript = String.raw`
set -eu
current=${installedBin}
if [ ! -x "$current/agy" ]; then
  echo "${missingCli}"
  exit 0
fi
${linkCliCommand}
exec "$current/agy" --version
`;

// Atomic guest installation into /root/.looi-agy/current after SHA-512 verification.
export const installCliScript = String.raw`
set -eu
stage=prepare
base=/root/.looi-agy
mkdir -p "$base"
current=$base/current
old=$(readlink "$current" || :)
for directory in "$base"/install.*; do
  if [ -d "$directory" ] && [ "$directory/bin" != "$old" ]; then rm -rf "$directory"; fi
done
staging=$(mktemp -d "$base/install.XXXXXX")
cleanup() {
  status=$?
  if [ "$(readlink "$current" || :)" != "$staging/bin" ]; then rm -rf "$staging"; fi
  if [ "$status" -ne 0 ]; then printf '[stage=agy.update.%s code=%s] Command failed\n' "$stage" "$status" >&2; fi
}
trap cleanup EXIT
trap 'exit 143' TERM
stage=digest
printf '%s  %s\n' "$2" "$1" | sha512sum -c
stage=extract
mkdir -p "$staging/extract" "$staging/bin"
tar -xzf "$1" -C "$staging/extract"
bin_src=$(find "$staging/extract" -maxdepth 4 -type f \( -name agy -o -name antigravity \) | head -n 1 || :)
if [ -z "$bin_src" ]; then
  printf 'Antigravity CLI binary not found in archive\n' >&2
  exit 1
fi
cp "$bin_src" "$staging/bin/agy"
chmod 755 "$staging/bin/agy"
rm -rf "$staging/extract"
stage=version
actual=$("$staging/bin/agy" --version)
if ! printf '%s\n' "$actual" | tr -cs '0-9A-Za-z.-' '\n' | sed 's/^v//' | grep -Fxq -- "$3"; then
  printf 'Expected agy %s, received %s\n' "$3" "$actual" >&2
  exit 1
fi
stage=activate
ln -sfn "$staging/bin/agy" /usr/local/bin/agy
ln -s "$staging/bin" "$staging/next"
mv -Tf "$staging/next" "$current"
case "$old" in "$base"/install.*/bin) rm -rf "${"$"}{old%/bin}" ;; esac
printf '%s\n' "$actual"
`;
