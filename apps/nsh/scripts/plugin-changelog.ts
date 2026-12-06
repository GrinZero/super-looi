import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  PLUGIN_CATALOG_URL,
  type PluginCatalogDocument,
  type PluginCatalogHistoryEntry,
  type PluginCatalogReleaseRecord,
} from "../runtime/plugins/catalog-releases.js";
import { compareSemVer } from "../runtime/plugins/semver.js";

export interface PluginChangelogEntry {
  readonly version: string;
  readonly date?: string;
  readonly notes: string;
}

const LEVEL2_HEADING_RE = /^##\s+(.+?)\s*$/;
const UNRELEASED_HEADING_RE = /^\[?unreleased\]?(?:\s+.*)?$/i;
const VERSION_HEADING_RE =
  /^\[?v?(\d+\.\d+\.\d+)\]?(?:\s*[-—–:]\s*(\d{4}-\d{2}-\d{2}))?(?:\s+.*)?$/;
const LINK_REF_DEF_RE = /^\[[^\]]+\]:\s+\S+/;

function trimBlankLines(lines: readonly string[]): string {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]!.trim() === "") start += 1;
  while (end > start && lines[end - 1]!.trim() === "") end -= 1;
  return lines.slice(start, end).join("\n");
}

/** Parses Keep-a-Changelog style `## [x.y.z] - YYYY-MM-DD` sections from a plugin CHANGELOG.md. */
export function parsePluginChangelog(
  markdown: string,
  filePath: string,
): ReadonlyMap<string, PluginChangelogEntry> {
  const lines = markdown.split(/\r?\n/);
  const sections: Array<{ version: string; date?: string; bodyLines: string[] }> = [];
  let current: { version: string; date?: string; bodyLines: string[] } | null = null;
  let inCodeFence = false;

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inCodeFence = !inCodeFence;
      current?.bodyLines.push(line);
      continue;
    }
    const headingMatch = !inCodeFence ? line.match(LEVEL2_HEADING_RE) : null;
    if (!headingMatch) {
      if (!inCodeFence && current && LINK_REF_DEF_RE.test(line.trim())) {
        continue;
      }
      current?.bodyLines.push(line);
      continue;
    }

    const heading = headingMatch[1]!.trim();
    if (UNRELEASED_HEADING_RE.test(heading)) {
      current = null;
      continue;
    }

    const versionMatch = heading.match(VERSION_HEADING_RE);
    if (!versionMatch) {
      throw new Error(
        `Invalid CHANGELOG version heading "## ${heading}" in ${filePath}; expected "## [x.y.z] - YYYY-MM-DD"`,
      );
    }

    const version = versionMatch[1]!;
    const date = versionMatch[2];
    if (sections.some((section) => section.version === version)) {
      throw new Error(`Duplicate CHANGELOG entry for version ${version} in ${filePath}`);
    }
    current = { version, ...(date ? { date } : {}), bodyLines: [] };
    sections.push(current);
  }

  const entries = new Map<string, PluginChangelogEntry>();
  for (const section of sections) {
    entries.set(section.version, {
      version: section.version,
      ...(section.date ? { date: section.date } : {}),
      notes: trimBlankLines(section.bodyLines),
    });
  }
  return entries;
}

/** Reads and validates handcrafted release notes for a specific plugin version. */
export function readPluginReleaseNotes(
  pluginsDir: string,
  pluginId: string,
  version: string,
): PluginChangelogEntry {
  const changelogPath = join(pluginsDir, pluginId, "CHANGELOG.md");
  if (!existsSync(changelogPath)) {
    throw new Error(
      `Plugin "${pluginId}" is missing ${changelogPath}; write a "## [${version}]" section before releasing`,
    );
  }
  const entries = parsePluginChangelog(readFileSync(changelogPath, "utf8"), changelogPath);
  const entry = entries.get(version);
  if (!entry || entry.notes.trim().length === 0) {
    throw new Error(
      `Plugin "${pluginId}" CHANGELOG (${changelogPath}) is missing non-empty notes for version ${version}`,
    );
  }
  return entry;
}

function escapeTableCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function summarizeNotesForTable(notes?: string): string {
  if (!notes) return "—";
  const cleaned = notes
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^[-*•]\s+/, ""))
    .filter(Boolean)
    .join("；");
  return cleaned ? escapeTableCell(cleaned) : "—";
}

function formatPluginDisplayName(record: PluginCatalogReleaseRecord): string {
  const zh = record.manifest.name["zh-CN"]?.trim() ?? "";
  const en = record.manifest.name["en-US"]?.trim() ?? "";
  if (zh && en && zh !== en) return escapeTableCell(`${zh} (${en})`);
  return escapeTableCell(zh || en || record.manifest.id);
}

function formatDateDay(iso: string): string {
  const match = iso.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1]! : iso || "—";
}

function buildFallbackHistory(doc: PluginCatalogDocument): PluginCatalogHistoryEntry[] {
  const items: PluginCatalogHistoryEntry[] = [];
  for (const [pluginId, records] of Object.entries(doc.plugins)) {
    const sorted = records.slice().sort((a, b) => compareSemVer(b.version, a.version));
    const latest = sorted[0];
    if (!latest) continue;
    const prev = sorted[1];
    const pluginName = latest.manifest.name["zh-CN"] || latest.manifest.name["en-US"];
    const commitMatch = latest.htmlUrl?.match(/\/commit\/([0-9a-f]{7,40})$/i);
    items.push({
      pluginId,
      ...(pluginName ? { pluginName } : {}),
      version: latest.version,
      ...(prev ? { previousVersion: prev.version } : {}),
      publishedAt: latest.publishedAt,
      releaseNotes: latest.releaseNotes ?? "",
      ...(commitMatch ? { commitSha: commitMatch[1]! } : {}),
      ...(latest.htmlUrl ? { htmlUrl: latest.htmlUrl } : {}),
    });
  }
  return items.sort((a, b) => {
    const ta = Date.parse(a.publishedAt);
    const tb = Date.parse(b.publishedAt);
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta;
    return b.publishedAt.localeCompare(a.publishedAt);
  });
}

/** Renders the Markdown body for the rolling GitHub `plugins-catalog` Release page. */
export function renderCatalogReleaseNotes(
  doc: PluginCatalogDocument,
  options?: { readonly maxHistory?: number },
): string {
  const maxHistory = Math.max(1, options?.maxHistory ?? 25);
  const title = doc.source?.name ?? "Super LOOI Plugin Catalog";
  const lines: string[] = [
    `# ${title}`,
    "",
    `静态插件索引：[\`catalog.json\`](${PLUGIN_CATALOG_URL}) · 最近更新时间：\`${doc.updatedAt || "—"}\``,
    "",
    "## 当前插件列表 (Current Plugins)",
    "",
    "| 插件 | ID | 当前版本 | 最低宿主 API | 更新时间 | 当前版本说明 |",
    "| --- | --- | --- | --- | --- | --- |",
  ];

  for (const id of Object.keys(doc.plugins).sort()) {
    const records = (doc.plugins[id] ?? [])
      .slice()
      .sort((a, b) => compareSemVer(b.version, a.version));
    const latest = records[0];
    if (!latest) continue;
    const compatNote =
      records.length > 1
        ? `（另有旧宿主兼容版 ${records
            .slice(1)
            .map((r) => `\`v${r.version}\``)
            .join(", ")}）`
        : "";
    lines.push(
      `| ${formatPluginDisplayName(latest)} | \`${id}\` | \`v${latest.version}\` | \`v${latest.manifest.minHostApiVersion}\` | ${formatDateDay(latest.publishedAt)} | ${summarizeNotesForTable(latest.releaseNotes)}${compatNote} |`,
    );
  }

  const history = (doc.history && doc.history.length > 0
    ? doc.history
    : buildFallbackHistory(doc)
  ).slice(0, maxHistory);

  lines.push("", "## 最近更新记录 (Changelog)", "");
  if (history.length === 0) {
    lines.push("暂无发布记录。");
  } else {
    for (const entry of history) {
      const displayName = entry.pluginName
        ? `${entry.pluginName} (\`${entry.pluginId}\`)`
        : `\`${entry.pluginId}\``;
      const versionTransition = entry.previousVersion
        ? `\`v${entry.previousVersion}\` → \`v${entry.version}\``
        : `初始发布 \`v${entry.version}\``;
      const commitLink = entry.htmlUrl
        ? entry.commitSha
          ? ` ([${entry.commitSha.slice(0, 7)}](${entry.htmlUrl}))`
          : ` ([详情](${entry.htmlUrl}))`
        : "";
      lines.push(
        `### ${formatDateDay(entry.publishedAt)} · ${displayName} ${versionTransition}${commitLink}`,
      );
      lines.push(entry.releaseNotes.trim() || "- 无更新说明。");
      lines.push("");
    }
  }

  return lines.join("\n").trimEnd() + "\n";
}
