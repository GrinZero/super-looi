import path from "node:path";
import { Buffer } from "node:buffer";
import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import {
  downloadStagedArchive,
  type CliDownloadProgress,
} from "../../../runtime/plugins/cli-archive.js";

const registry = "https://registry.npmjs.org/@openai%2fcodex";
const codexVersionPattern = /^(\d+)\.(\d+)\.(\d+)(?:-alpha\.(\d+))?$/;
export const NATIVE_CLOUD_MIN_VERSION = "0.176.0-alpha.1";

export const installedBin = "/root/.looi-codex/v172/current";
export const cloudHelper = "/root/.looi-codex/cloud/" + process.env.LOOI_CODEX_HELPER_SHA256;
export const missingCli = "codex-cli not installed";
export const missingCloudHelper = "looi-cloud not installed";

export interface ParsedCodexVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly alpha?: number;
}

export function parseCodexVersion(version: string): ParsedCodexVersion | undefined {
  const match = codexVersionPattern.exec(version.trim());
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    ...(match[4] !== undefined ? { alpha: Number(match[4]) } : {}),
  };
}

/** Compares two Codex CLI versions (stable > alpha for identical X.Y.Z). */
export function compareCodexVersions(a: string, b: string): number | undefined {
  const left = parseCodexVersion(a);
  const right = parseCodexVersion(b);
  if (!left || !right) return undefined;
  for (const part of ["major", "minor", "patch"] as const) {
    const difference = left[part] - right[part];
    if (difference !== 0) return difference;
  }
  if (left.alpha === undefined && right.alpha === undefined) return 0;
  if (left.alpha === undefined) return 1;
  if (right.alpha === undefined) return -1;
  return left.alpha - right.alpha;
}

export function versionIsNewer(candidate: string, installed: string): boolean {
  const difference = compareCodexVersions(candidate, installed);
  return difference !== undefined && difference > 0;
}

export function supportsNativeCloudExec(version?: string): boolean {
  if (!version) return false;
  const difference = compareCodexVersions(version, NATIVE_CLOUD_MIN_VERSION);
  return difference !== undefined && difference >= 0;
}

async function npmManifest(tag: string, signal?: AbortSignal) {
  const stage = "codex.update.registry";
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) controller.abort(signal.reason);
  else signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException("Registry request timed out", "TimeoutError")), 15_000);
  try {
    const response = await fetch(`${registry}/${tag}`, { signal: controller.signal });
    if (!response.ok) {
      throw new PluginKernelError({ stage, code: response.status, reason: await response.text() || response.statusText });
    }
    return response.json();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function latestCliVersion(signal?: AbortSignal): Promise<string> {
  const { version } = await npmManifest("latest", signal);
  if (typeof version !== "string" || !parseCodexVersion(version)) {
    throw new PluginKernelError({ stage: "codex.update.registry", code: "ERR_CODEX_VERSION", reason: "npm latest did not return a valid Codex version" });
  }
  if (supportsNativeCloudExec(version)) {
    return version;
  }
  try {
    const alphaManifest = await npmManifest("alpha", signal);
    const alphaVersion = alphaManifest?.version;
    if (
      typeof alphaVersion === "string" &&
      supportsNativeCloudExec(alphaVersion) &&
      versionIsNewer(alphaVersion, version)
    ) {
      return alphaVersion;
    }
  } catch (error) {
    if (error instanceof PluginKernelError && error.code === 404) {
      return version;
    }
    throw error;
  }
  return version;
}

export async function cliArchive(version: string, signal?: AbortSignal): Promise<{ url: string; sha512: string }> {
  if (!parseCodexVersion(version)) {
    throw new PluginKernelError({ stage: "codex.update.registry", code: "ERR_CODEX_VERSION", reason: `Invalid Codex version: ${version}` });
  }
  const { dist } = await npmManifest(`${version}-linux-arm64`, signal);
  const url = `https://registry.npmjs.org/@openai/codex/-/codex-${version}-linux-arm64.tgz`;
  const integrity = typeof dist?.integrity === "string" && /^sha512-([A-Za-z0-9+/]{86}==)$/.exec(dist.integrity);
  if (dist?.tarball !== url || !integrity) {
    throw new PluginKernelError({ stage: "codex.update.registry", code: "ERR_CODEX_ARCHIVE", reason: "npm metadata did not identify the official Linux ARM64 archive and SHA-512 digest" });
  }
  return { url, sha512: Buffer.from(integrity[1]!, "base64").toString("hex") };
}

export async function downloadCliArchive(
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
    stage: "codex.update.download",
    pluginId: "codex",
    expectedSha512: options?.expectedSha512,
    redirect: "error",
    signal,
    maxAttempts: options?.maxAttempts ?? 3,
    retryDelayMs: options?.retryDelayMs ?? 1_000,
    onProgress: options?.onProgress,
  });
}

const linkCliCommands = String.raw`mkdir -p /usr/local/bin
for name in codex codex-code-mode-host; do
  link=/usr/local/bin/$name
  if [ ! -e "$link" ] && [ ! -L "$link" ]; then
    ln -sfn "$current/$name" "$link"
  fi
done`;

const helperUrl = process.env.LOOI_CODEX_HELPER_URL;
const helperSha = process.env.LOOI_CODEX_HELPER_SHA256;
const developmentHelper = helperUrl?.startsWith("file:/workspace/") ? helperUrl.slice(5) : undefined;
const stagedHostHelper =
  helperSha && helperUrl?.startsWith("https://")
    ? `/workspace/.looi-plugin-tools/${helperSha}`
    : undefined;
const stagedHelperPath = developmentHelper ?? stagedHostHelper;
export const removeStagedHelper = stagedHelperPath ? `rm -f '${stagedHelperPath}'` : "";

export async function ensureStagedCloudHelper(
  archiveDirectory: string,
  signal?: AbortSignal,
  options?: { maxAttempts?: number; retryDelayMs?: number; onProgress?: (progress: CliDownloadProgress) => void },
): Promise<boolean> {
  if (!helperUrl || !helperSha || !helperUrl.startsWith("https://")) {
    return false;
  }
  const destination = path.join(archiveDirectory, ".looi-plugin-tools", helperSha);
  await downloadStagedArchive({
    url: helperUrl,
    destination,
    stage: "codex.helper.download",
    pluginId: "codex",
    expectedSha256: helperSha,
    redirect: "follow",
    signal,
    maxAttempts: options?.maxAttempts ?? 3,
    retryDelayMs: options?.retryDelayMs ?? 1_000,
    onProgress: options?.onProgress,
  });
  return true;
}

const prepareHelper = stagedHelperPath
  ? `if [ ! -f '${stagedHelperPath}' ]; then
    echo "${missingCloudHelper}"
    exit 0
  fi
  cp '${stagedHelperPath}' "$stage/looi-cloud"
  printf '%s  %s\\n' '${helperSha}' "$stage/looi-cloud" | sha256sum -c - >&2`
  : `printf 'looi-cloud helper source is not configured\\n' >&2
  exit 1`;

export const probeCliScript = String.raw`
set -eu
if [ ! -x "${cloudHelper}" ]; then
  mkdir -p /root/.looi-codex/cloud
  stage=$(mktemp -d /root/.looi-codex/cloud/install.XXXXXX)
  trap 'rm -rf "$stage"' EXIT
  ${prepareHelper}
  chmod 755 "$stage/looi-cloud"
  mv "$stage/looi-cloud" "${cloudHelper}"
fi
${removeStagedHelper}
current=${installedBin}
if [ ! -e "$current" ] && [ ! -L "$current" ]; then
  echo "${missingCli}"
  exit 0
fi
${linkCliCommands}
exec "$current/codex" --version
`;

// The guest extracts the archive staged through the App's workspace mount.
// Both executables switch together only after the staged CLI runs in the guest.
export const installCliScript = String.raw`
set -eu
stage=prepare
trap 'status=$?; if [ "$status" -ne 0 ]; then printf "[stage=codex.update.%s code=%s] Command failed\n" "$stage" "$status" >&2; fi' EXIT
base=/root/.looi-codex/v172
mkdir -p "$base"
current=$base/current
old=$(readlink "$current" || :)
for directory in "$base"/install.*; do
  if [ -d "$directory" ] && [ "$directory/bin" != "$old" ]; then rm -rf "$directory"; fi
done
staging=$(mktemp -d "$base/install.XXXXXX")
cleanup() {
  status=$?
  if [ "$(readlink "$current")" != "$staging/bin" ]; then rm -rf "$staging"; fi
  if [ "$status" -ne 0 ]; then printf '[stage=codex.update.%s code=%s] Command failed\n' "$stage" "$status" >&2; fi
}
trap cleanup EXIT
trap 'exit 143' TERM
stage=digest
printf '%s  %s\n' "$2" "$1" | sha512sum -c
stage=extract
vendor=package/vendor/aarch64-unknown-linux-musl/bin
mkdir "$staging/bin"
tar -xzf "$1" -C "$staging/bin" --strip-components=4 "$vendor/codex" "$vendor/codex-code-mode-host"
chmod 755 "$staging/bin/codex" "$staging/bin/codex-code-mode-host"
stage=version
actual=$("$staging/bin/codex" --version)
if [ "$actual" != "codex-cli $3" ]; then
  printf 'Expected codex-cli %s, received %s\n' "$3" "$actual" >&2
  exit 1
fi
stage=activate
${linkCliCommands}
ln -s "$staging/bin" "$staging/next"
mv -Tf "$staging/next" "$current"
case "$old" in "$base"/install.*/bin) rm -rf "${"$"}{old%/bin}" ;; esac
printf '%s\n' "$actual"
`;
