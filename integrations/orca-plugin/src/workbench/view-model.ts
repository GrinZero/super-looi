import type {
  MacAuditEntry,
  MobileOverviewSnapshot,
  MobileTaskSummary,
  MobileWorkspaceEntry,
} from "../generated/protocol.js";
import type { ActivePairingInfo } from "../panel-contract.js";

export type TaskFilterId = "all" | "active" | "succeeded" | "failed";
export type AuditFilterId = "all" | "L1" | "L2" | "DENIED";
export type FileLanguage = "json" | "markdown" | "ts" | "yaml" | "shell" | "text";
export type CodeTokenKind = "plain" | "key" | "string" | "number" | "keyword" | "comment" | "punct";

export interface CodeToken {
  readonly kind: CodeTokenKind;
  readonly text: string;
}

export const PREVIEW_BYTES_LIMIT = 256 * 1024;
export const SIDEBAR_PREVIEW_BYTES_LIMIT = 128 * 1024;
export const PREVIEW_CHUNK_BYTES = 256 * 1024;
export const DOWNLOAD_BYTES_LIMIT = 64 * 1024 * 1024;
export const PLAIN_TEXT_HIGHLIGHT_CHAR_THRESHOLD = 100 * 1024;
export const PLAIN_TEXT_HIGHLIGHT_LINE_THRESHOLD = 2_000;
export const MAX_HIGHLIGHT_LINE_LENGTH = 2_000;

export function shouldDegradeCodeHighlight(text: string, lineCount?: number): boolean {
  if (text.length > PLAIN_TEXT_HIGHLIGHT_CHAR_THRESHOLD) return true;
  if (lineCount !== undefined) return lineCount > PLAIN_TEXT_HIGHLIGHT_LINE_THRESHOLD;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      lines++;
      if (lines > PLAIN_TEXT_HIGHLIGHT_LINE_THRESHOLD) return true;
    }
  }
  return false;
}

export function trimIncompleteUtf8Bytes(bytes: Uint8Array): Uint8Array {
  const len = bytes.length;
  if (len === 0) return bytes;
  let i = len - 1;
  while (i >= 0 && len - 1 - i < 3 && (bytes[i]! & 0xc0) === 0x80) {
    i--;
  }
  if (i < 0) return bytes;
  const lead = bytes[i]!;
  let expectedLen = 1;
  if ((lead & 0x80) === 0x00) expectedLen = 1;
  else if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
  else return bytes;
  return len - i < expectedLen ? bytes.subarray(0, i) : bytes;
}

const ACTIVE_TASK_STATES = new Set(["queued", "running", "waiting_interaction", "waiting_approval"]);
const FAILED_TASK_STATES = new Set(["failed", "cancelled", "timeout"]);

export function isPairingActive(pairing: ActivePairingInfo | undefined, now = Date.now()): boolean {
  return Boolean(pairing && Number.isFinite(pairing.expiresAt) && pairing.expiresAt > now);
}

export function formatCountdown(expiresAt: number, now = Date.now()): { text: string; expired: boolean } {
  const remainSec = Math.floor((expiresAt - now) / 1000);
  if (!Number.isFinite(remainSec) || remainSec <= 0) {
    return { text: "已过期", expired: true };
  }
  const mins = Math.floor(remainSec / 60);
  const secs = remainSec % 60;
  return {
    text: `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`,
    expired: false,
  };
}

export function formatSafeRelativeTime(timestampMs?: number | null, now = Date.now()): string {
  if (!timestampMs || !Number.isFinite(timestampMs) || timestampMs <= 0) return "—";
  const diffSec = Math.max(0, Math.floor((now - timestampMs) / 1000));
  if (diffSec < 10) return "刚刚";
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  return new Date(timestampMs).toLocaleDateString();
}

export function formatApprovalMode(
  mode: MobileOverviewSnapshot["approvalMode"],
): { label: string; tag: string; tone: "neutral" | "accent" | "warning" } {
  switch (mode) {
    case "ask":
      return { label: "询问确认", tag: "ask", tone: "accent" };
    case "local_auto":
      return { label: "本地自动", tag: "local_auto", tone: "neutral" };
    case "yolo":
      return { label: "全自动执行", tag: "yolo", tone: "warning" };
  }
}

export function formatTaskState(
  state: string,
): { label: string; tone: "accent" | "success" | "danger" | "warning" | "neutral"; active: boolean } {
  switch (state) {
    case "running":
      return { label: "运行中", tone: "accent", active: true };
    case "queued":
      return { label: "排队中", tone: "accent", active: true };
    case "waiting_approval":
      return { label: "待审批", tone: "warning", active: true };
    case "waiting_interaction":
      return { label: "待交互", tone: "warning", active: true };
    case "succeeded":
      return { label: "已完成", tone: "success", active: false };
    case "failed":
      return { label: "失败", tone: "danger", active: false };
    case "cancelled":
      return { label: "已取消", tone: "warning", active: false };
    default:
      return { label: state || "未知", tone: "neutral", active: false };
  }
}

export function formatLaneLabel(lane?: string, kind?: string): string {
  if (lane === "foreground") return "前台";
  if (lane === "plugin") return "插件后台";
  if (lane === "schedule") return "自动化";
  if (kind === "voice_tool") return "语音工具";
  if (lane) return lane;
  return "前台";
}

export function shortenId(id: string, head = 10, tail = 6): string {
  if (id.length <= head + tail + 2) return id;
  return `${id.slice(0, head)}…${id.slice(-tail)}`;
}

export function formatTaskTitle(item: MobileTaskSummary): string {
  const collapsed = item.prompt.replace(/\s+/g, " ").trim();
  if (collapsed) return collapsed;
  if (item.kind === "voice_tool") {
    return item.voiceToolName ? `语音工具 · ${item.voiceToolName}` : `语音工具 · ${shortenId(item.id, 10, 4)}`;
  }
  return shortenId(item.id, 16, 6);
}

export function filterTasks(
  items: readonly MobileTaskSummary[],
  filter: TaskFilterId,
  query = "",
): readonly MobileTaskSummary[] {
  const q = query.trim().toLowerCase();
  return items.filter((item) => {
    if (filter === "active" && !ACTIVE_TASK_STATES.has(item.state)) return false;
    if (filter === "succeeded" && item.state !== "succeeded") return false;
    if (filter === "failed" && !FAILED_TASK_STATES.has(item.state)) return false;
    if (!q) return true;
    const hay = `${item.id} ${item.prompt} ${item.voiceToolName ?? ""} ${item.lane ?? ""}`.toLowerCase();
    return hay.includes(q);
  });
}

export function filterAuditLogs(logs: readonly MacAuditEntry[], filter: AuditFilterId): readonly MacAuditEntry[] {
  if (filter === "all") return logs;
  return logs.filter((entry) => entry.risk === filter);
}

export function splitBreadcrumbs(path: string): readonly string[] {
  return path.split("/").filter(Boolean);
}

export function inferFileLanguage(filePath: string): FileLanguage {
  const name = filePath.split("/").pop()?.toLowerCase() ?? "";
  if (name.endsWith(".md") || name.endsWith(".mdx")) return "markdown";
  if (name.endsWith(".json") || name.endsWith(".jsonl")) return "json";
  if (name.endsWith(".ts") || name.endsWith(".tsx") || name.endsWith(".js") || name.endsWith(".mjs")) return "ts";
  if (name.endsWith(".yml") || name.endsWith(".yaml")) return "yaml";
  if (name.endsWith(".sh") || name.endsWith(".zsh") || name.endsWith(".bash")) return "shell";
  return "text";
}

const ARCHIVE_EXTS = new Set(["tgz", "tar", "gz", "zip", "bz2", "xz", "7z", "rar"]);
const BINARY_EXTS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "ico", "pdf", "wasm", "bin", "dat", "db", "sqlite", "exe", "dmg", "pkg", "node", "so", "dylib",
]);

export function classifyWorkspaceFile(entry: Pick<MobileWorkspaceEntry, "path" | "name" | "kind" | "sizeBytes" | "protectedSystemDir">): {
  kind: "dir" | "protected-dir" | "markdown" | "code" | "archive" | "binary" | "text";
  lang: FileLanguage;
  oversizedPreview: boolean;
  exceedsDownloadLimit: boolean;
} {
  if (entry.kind === "dir") {
    const isProtected = Boolean(entry.protectedSystemDir || entry.path === "schedules" || entry.path.startsWith("schedules/"));
    return { kind: isProtected ? "protected-dir" : "dir", lang: "text", oversizedPreview: false, exceedsDownloadLimit: false };
  }
  const ext = entry.name.includes(".") ? entry.name.split(".").pop()!.toLowerCase() : "";
  const size = entry.sizeBytes ?? 0;
  const oversizedPreview = size > PREVIEW_BYTES_LIMIT;
  const exceedsDownloadLimit = size > DOWNLOAD_BYTES_LIMIT;
  const lang = inferFileLanguage(entry.path);
  if (ARCHIVE_EXTS.has(ext)) return { kind: "archive", lang: "text", oversizedPreview, exceedsDownloadLimit };
  if (BINARY_EXTS.has(ext)) return { kind: "binary", lang: "text", oversizedPreview, exceedsDownloadLimit };
  if (lang === "markdown") return { kind: "markdown", lang, oversizedPreview, exceedsDownloadLimit };
  if (lang === "json" || lang === "ts" || lang === "yaml" || lang === "shell") {
    return { kind: "code", lang, oversizedPreview, exceedsDownloadLimit };
  }
  return { kind: "text", lang: "text", oversizedPreview, exceedsDownloadLimit };
}

const TS_KEYWORDS = new Set([
  "import", "from", "export", "const", "let", "var", "function", "return", "if", "else", "for", "while",
  "switch", "case", "break", "type", "interface", "class", "extends", "async", "await", "true", "false", "null", "undefined",
]);
const JSON_KEYWORDS = new Set(["true", "false", "null"]);

export function tokenizeCodeLine(line: string, lang: FileLanguage): readonly CodeToken[] {
  if (lang === "text" || lang === "markdown" || !line) {
    return line ? [{ kind: "plain", text: line }] : [];
  }
  if (line.length > MAX_HIGHLIGHT_LINE_LENGTH) {
    return [{ kind: "plain", text: line }];
  }
  if ((lang === "ts" && /^\s*\/\//.test(line)) || ((lang === "shell" || lang === "yaml") && /^\s*#/.test(line))) {
    return [{ kind: "comment", text: line }];
  }
  const tokens: CodeToken[] = [];
  const pattern =
    lang === "json"
      ? /("(?:\\.|[^"\\])*"\s*:)|("(?:\\.|[^"\\])*")|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b|([{}\[\],:])/g
      : /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\/\/.*$|#.*$)|(-?\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_][A-Za-z0-9_-]*\b(?=\s*:))|(\b[A-Za-z_][A-Za-z0-9_]*\b)|([{}()[\].,:;=?+\-*/<>!&|]+)/g;

  let lastIdx = 0;
  for (const m of line.matchAll(pattern)) {
    const idx = m.index ?? 0;
    if (idx > lastIdx) tokens.push({ kind: "plain", text: line.slice(lastIdx, idx) });
    const full = m[0]!;
    if (lang === "json") {
      if (m[1]) {
        const colonIdx = full.lastIndexOf(":");
        tokens.push({ kind: "key", text: full.slice(0, colonIdx) });
        tokens.push({ kind: "punct", text: full.slice(colonIdx) });
      } else if (m[2]) tokens.push({ kind: "string", text: full });
      else if (m[3]) tokens.push({ kind: "number", text: full });
      else if (m[4] && JSON_KEYWORDS.has(m[4])) tokens.push({ kind: "keyword", text: full });
      else if (m[5]) tokens.push({ kind: "punct", text: full });
      else tokens.push({ kind: "plain", text: full });
    } else {
      if (m[1]) tokens.push({ kind: "string", text: full });
      else if (m[2]) tokens.push({ kind: "comment", text: full });
      else if (m[3]) tokens.push({ kind: "number", text: full });
      else if (m[4]) tokens.push({ kind: "key", text: full });
      else if (m[5]) {
        const isKw = lang === "ts" ? TS_KEYWORDS.has(full) : JSON_KEYWORDS.has(full);
        tokens.push({ kind: isKw ? "keyword" : "plain", text: full });
      } else if (m[6]) tokens.push({ kind: "punct", text: full });
      else tokens.push({ kind: "plain", text: full });
    }
    lastIdx = idx + full.length;
  }
  if (lastIdx < line.length) tokens.push({ kind: "plain", text: line.slice(lastIdx) });
  return tokens;
}
