import type { CliDownloadProgress } from "../../runtime/plugins/shared-types";

export function formatCliDownloadProgress(
  progress: CliDownloadProgress | undefined,
  locale: "zh-CN" | "en-US",
  fallbackLabel?: string,
): string {
  if (!progress) {
    return fallbackLabel ?? (locale === "en-US" ? "Installing..." : "正在安装…");
  }
  const retryTag =
    progress.attempt > 1
      ? locale === "en-US"
        ? ` (attempt ${progress.attempt}/${progress.maxAttempts})`
        : ` (第 ${progress.attempt}/${progress.maxAttempts} 次重试)`
      : "";
  if (progress.phase === "verifying") {
    return locale === "en-US" ? `Verifying package...${retryTag}` : `正在校验安装包…${retryTag}`;
  }
  if (progress.phase === "extracting") {
    return locale === "en-US" ? "Extracting and configuring..." : "正在解压并配置运行环境…";
  }
  const mb = (n: number) => (n / (1024 * 1024)).toFixed(1);
  if (progress.totalBytes && progress.totalBytes > 0) {
    const sizeText = `${mb(progress.downloadedBytes)} / ${mb(progress.totalBytes)} MB`;
    return locale === "en-US"
      ? `Downloading (${sizeText})${retryTag}`
      : `正在下载 (${sizeText})${retryTag}`;
  }
  if (progress.downloadedBytes > 0) {
    const sizeText = `${mb(progress.downloadedBytes)} MB`;
    return locale === "en-US"
      ? `Downloading (${sizeText})${retryTag}`
      : `正在下载 (${sizeText})${retryTag}`;
  }
  return locale === "en-US" ? `Connecting...${retryTag}` : `正在连接下载源…${retryTag}`;
}
