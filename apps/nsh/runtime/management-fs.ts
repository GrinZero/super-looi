import fs from "node:fs";
import path from "node:path";
import type {
  MobileMemoryEntry,
  MobileMemoryListResult,
  MobileMemoryReadResult,
  MobileMemorySearchHit,
  MobileMemorySearchResult,
  MobileWorkspaceChunkResult,
  MobileWorkspaceEntry,
  MobileWorkspaceListResult,
  MobileWorkspaceReadResult,
} from "@super-looi/orca-bridge-protocol";
import {
  MAX_WORKSPACE_CHUNK_BYTES,
  MAX_WORKSPACE_DOWNLOAD_BYTES,
  MAX_WORKSPACE_PREVIEW_BYTES,
} from "@super-looi/orca-bridge-protocol";
import { memoryPath } from "./agent/memory.js";
import { PluginKernelError } from "./plugins/errors.js";

export const MEMORY_SCOPE_NOTE = "当前仅作用于非语音前台任务";
export const PROTECTED_SCHEDULES_LABEL = "系统托管自动化声明目录";
const MAX_MEMORY_READ_BYTES = 4 * 1024 * 1024;

export function normalizeRelative(raw: string, stage: string, allowDot = true): string {
  const trimmed = raw.trim().replace(/\/+$/g, "") || ".";
  if (trimmed === ".") {
    if (!allowDot) {
      throw new PluginKernelError({ stage, code: "ERR_INVALID_PATH", reason: "File path cannot be '.'" });
    }
    return ".";
  }
  const clean = trimmed.replace(/^\.\//, "");
  const parts = clean.split("/");
  if (clean.startsWith("/") || parts.some((p) => !p || p === "." || p === ".." || p.includes("\\") || p.includes("\0"))) {
    throw new PluginKernelError({
      stage,
      code: "ERR_PATH_TRAVERSAL_DENIED",
      reason: `Path escapes sandbox root: ${raw}`,
    });
  }
  return parts.join("/");
}

export function resolveSandboxPath(root: string, relative: string, stage: string): { abs: string; rel: string } {
  const rel = normalizeRelative(relative, stage, true);
  const parts = rel === "." ? [] : rel.split("/");
  let current = root;
  for (const part of ["", ...parts]) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) {
        throw new PluginKernelError({
          stage,
          code: "ERR_SYMLINK_DENIED",
          reason: `Symbolic link is forbidden inside sandbox: ${rel}`,
        });
      }
    } catch (error) {
      if (error instanceof PluginKernelError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new PluginKernelError({
          stage,
          code: String((error as NodeJS.ErrnoException).code ?? "ERR_STAT_FAILED"),
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  return { abs: current, rel };
}

export function isProtectedWorkspaceRel(rel: string): boolean {
  return rel === "schedules" || rel.startsWith("schedules/");
}

export function listMemoryDir(memoryRoot: string, dir: string): MobileMemoryListResult {
  const rel = normalizeRelative(dir, "management.memory.list", true);
  let abs: string;
  try {
    abs = memoryPath(memoryRoot, rel);
  } catch (error) {
    throw new PluginKernelError({
      stage: "management.memory.list",
      code: String((error as NodeJS.ErrnoException).code ?? "ERR_MEMORY_PATH"),
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  if (!fs.existsSync(abs)) {
    return { dir: rel, entries: [], scopeNote: MEMORY_SCOPE_NOTE };
  }
  const entries: MobileMemoryEntry[] = [];
  for (const dirent of fs.readdirSync(abs, { withFileTypes: true })) {
    if (dirent.isSymbolicLink() || dirent.name.startsWith(".")) continue;
    if (dirent.isDirectory() || (dirent.isFile() && dirent.name.endsWith(".md"))) {
      const entryRel = rel === "." ? dirent.name : `${rel}/${dirent.name}`;
      const st = fs.statSync(path.join(abs, dirent.name));
      entries.push({
        path: entryRel,
        name: dirent.name,
        kind: dirent.isDirectory() ? "dir" : "file",
        ...(dirent.isFile() ? { sizeBytes: st.size } : {}),
        updatedAtMs: Math.floor(st.mtimeMs),
      });
    }
  }
  entries.sort((a, b) => (a.kind !== b.kind ? (a.kind === "dir" ? -1 : 1) : a.name.localeCompare(b.name)));
  return { dir: rel, entries, scopeNote: MEMORY_SCOPE_NOTE };
}

export function readMemoryDoc(
  memoryRoot: string,
  relativePath: string,
  redactSecrets: (text: string) => string,
): MobileMemoryReadResult {
  const rel = normalizeRelative(relativePath, "management.memory.read", false);
  if (!rel.endsWith(".md")) {
    throw new PluginKernelError({ stage: "management.memory.read", code: "ERR_INVALID_MEMORY_FILE", reason: "Memory files must use .md extension" });
  }
  let abs: string;
  try {
    abs = memoryPath(memoryRoot, rel);
  } catch (error) {
    throw new PluginKernelError({
      stage: "management.memory.read",
      code: String((error as NodeJS.ErrnoException).code ?? "ERR_MEMORY_PATH"),
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    throw new PluginKernelError({ stage: "management.memory.read", code: "ENOENT", reason: `Memory file not found: ${rel}` });
  }
  const st = fs.statSync(abs);
  const raw = fs.readFileSync(abs);
  const truncated = raw.byteLength > MAX_MEMORY_READ_BYTES;
  const text = new TextDecoder().decode(truncated ? raw.subarray(0, MAX_MEMORY_READ_BYTES) : raw);
  return {
    path: rel,
    content: redactSecrets(text),
    truncated,
    sizeBytes: st.size,
    updatedAtMs: Math.floor(st.mtimeMs),
    scopeNote: MEMORY_SCOPE_NOTE,
  };
}

export function searchMemoryDocs(
  memoryRoot: string,
  query: string,
  limit: number,
  redactSecrets: (text: string) => string,
): MobileMemorySearchResult {
  const q = query.trim().toLowerCase();
  if (!q) {
    throw new PluginKernelError({ stage: "management.memory.search", code: "ERR_INVALID_QUERY", reason: "Search query cannot be empty" });
  }
  const maxHits = Math.max(1, Math.min(50, Math.floor(limit) || 20));
  const hits: MobileMemorySearchHit[] = [];
  if (!fs.existsSync(memoryRoot)) {
    return { query, hits, scopeNote: MEMORY_SCOPE_NOTE };
  }
  let visitedFiles = 0;
  const walk = (dirAbs: string, dirRel: string) => {
    if (hits.length >= maxHits || visitedFiles >= 200) return;
    for (const dirent of fs.readdirSync(dirAbs, { withFileTypes: true })) {
      if (hits.length >= maxHits || visitedFiles >= 200) break;
      if (dirent.isSymbolicLink() || dirent.name.startsWith(".")) continue;
      const childRel = dirRel === "." ? dirent.name : `${dirRel}/${dirent.name}`;
      const childAbs = path.join(dirAbs, dirent.name);
      if (dirent.isDirectory()) {
        walk(childAbs, childRel);
      } else if (dirent.isFile() && dirent.name.endsWith(".md")) {
        visitedFiles++;
        if (fs.statSync(childAbs).size > MAX_MEMORY_READ_BYTES) continue;
        const lines = fs.readFileSync(childAbs, "utf8").split("\n");
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!;
          if (line.toLowerCase().includes(q)) {
            hits.push({ path: childRel, line: i + 1, snippet: redactSecrets(line.trim()).slice(0, 180) });
            if (hits.length >= maxHits) break;
          }
        }
      }
    }
  };
  walk(memoryRoot, ".");
  return { query, hits, scopeNote: MEMORY_SCOPE_NOTE };
}

export function listWorkspaceDir(workspaceRoot: string, dir: string, maxEntries: number): MobileWorkspaceListResult {
  const { abs, rel } = resolveSandboxPath(workspaceRoot, dir, "management.workspace.list");
  const protectionNotice = `/workspace/schedules/ 为${PROTECTED_SCHEDULES_LABEL}`;
  if (!fs.existsSync(abs)) {
    return { dir: rel, entries: [], truncated: false, protectionNotice };
  }
  const cap = Math.max(1, Math.min(1000, Math.floor(maxEntries) || 500));
  const entries: MobileWorkspaceEntry[] = [];
  for (const dirent of fs.readdirSync(abs, { withFileTypes: true })) {
    if (dirent.isSymbolicLink()) continue;
    const entryRel = rel === "." ? dirent.name : `${rel}/${dirent.name}`;
    const isDir = dirent.isDirectory();
    const isFile = dirent.isFile();
    if (!isDir && !isFile) continue;
    const st = fs.statSync(path.join(abs, dirent.name));
    const protectedSystemDir = isProtectedWorkspaceRel(entryRel);
    entries.push({
      path: entryRel,
      name: dirent.name,
      kind: isDir ? "dir" : "file",
      ...(isFile ? { sizeBytes: st.size } : {}),
      updatedAtMs: Math.floor(st.mtimeMs),
      ...(protectedSystemDir ? { protectedSystemDir: true, protectionLabel: PROTECTED_SCHEDULES_LABEL } : {}),
    });
  }
  entries.sort((a, b) => (a.kind !== b.kind ? (a.kind === "dir" ? -1 : 1) : a.name.localeCompare(b.name)));
  const truncated = entries.length > cap;
  return { dir: rel, entries: truncated ? entries.slice(0, cap) : entries, truncated, protectionNotice };
}

/**
 * Trims 1..3 trailing bytes of an incomplete multi-byte UTF-8 sequence when a file
 * is sliced at an arbitrary byte ceiling so decoding never emits replacement glyphs
 * and subsequent `readChunk` offsets align cleanly on character boundaries.
 */
export function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
  const len = buf.length;
  if (len === 0) return buf;
  let i = len - 1;
  // Walk back over up to 3 UTF-8 continuation bytes (10xxxxxx).
  while (i >= 0 && len - 1 - i < 3 && (buf[i]! & 0xc0) === 0x80) {
    i--;
  }
  if (i < 0) return buf;
  const lead = buf[i]!;
  let expectedLen = 1;
  if ((lead & 0x80) === 0x00) expectedLen = 1;
  else if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
  else return buf;

  const actualLen = len - i;
  return actualLen < expectedLen ? buf.subarray(0, i) : buf;
}

export function readWorkspaceDoc(
  workspaceRoot: string,
  relativePath: string,
  redactSecrets: (text: string) => string,
  maxBytes = MAX_WORKSPACE_PREVIEW_BYTES,
): MobileWorkspaceReadResult {
  const rel = normalizeRelative(relativePath, "management.workspace.read", false);
  const { abs } = resolveSandboxPath(workspaceRoot, rel, "management.workspace.read");
  if (!fs.existsSync(abs)) {
    throw new PluginKernelError({ stage: "management.workspace.read", code: "ENOENT", reason: `File not found: ${rel}` });
  }
  const st = fs.statSync(abs);
  if (!st.isFile()) {
    throw new PluginKernelError({ stage: "management.workspace.read", code: "EISDIR", reason: `Path is not a file: ${rel}` });
  }
  const boundedMax = Math.max(1, Math.min(MAX_WORKSPACE_PREVIEW_BYTES, Math.floor(maxBytes) || MAX_WORKSPACE_PREVIEW_BYTES));
  const readBytes = Math.min(st.size, boundedMax);
  const buf = Buffer.allocUnsafe(readBytes);
  const fd = fs.openSync(abs, "r");
  let actualBytes = 0;
  try {
    while (actualBytes < readBytes) {
      const n = fs.readSync(fd, buf, actualBytes, readBytes - actualBytes, actualBytes);
      if (n <= 0) break;
      actualBytes += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  const rawSlice = actualBytes === readBytes ? buf : buf.subarray(0, actualBytes);
  if (rawSlice.subarray(0, Math.min(rawSlice.length, 8192)).includes(0)) {
    throw new PluginKernelError({
      stage: "management.workspace.read",
      code: "ERR_WORKSPACE_BINARY_FILE",
      reason: `Binary file preview is not supported: ${rel}`,
    });
  }
  const slice = st.size > rawSlice.byteLength ? trimIncompleteUtf8Tail(rawSlice) : rawSlice;
  const protectedSystemDir = isProtectedWorkspaceRel(rel);
  return {
    path: rel,
    content: redactSecrets(slice.toString("utf8")),
    sizeBytes: st.size,
    previewBytes: slice.byteLength,
    truncated: st.size > slice.byteLength,
    protectedSystemDir,
    ...(protectedSystemDir ? { protectionLabel: PROTECTED_SCHEDULES_LABEL } : {}),
  };
}

export function readWorkspaceChunkDoc(
  workspaceRoot: string,
  relativePath: string,
  offset = 0,
  length = 1_048_576,
  options?: {
    readonly mode?: "raw" | "preview";
    readonly redactSecrets?: (text: string) => string;
  },
): MobileWorkspaceChunkResult {
  const rel = normalizeRelative(relativePath, "management.workspace.readChunk", false);
  const { abs } = resolveSandboxPath(workspaceRoot, rel, "management.workspace.readChunk");
  if (!fs.existsSync(abs)) {
    throw new PluginKernelError({ stage: "management.workspace.readChunk", code: "ENOENT", reason: `File not found: ${rel}` });
  }
  const st = fs.statSync(abs);
  if (!st.isFile()) {
    throw new PluginKernelError({ stage: "management.workspace.readChunk", code: "EISDIR", reason: `Path is not a file: ${rel}` });
  }
  if (st.size > MAX_WORKSPACE_DOWNLOAD_BYTES) {
    throw new PluginKernelError({
      stage: "management.workspace.readChunk",
      code: "ERR_WORKSPACE_FILE_TOO_LARGE",
      reason: `File ${rel} (${st.size} bytes) exceeds 64 MiB download limit`,
    });
  }
  const isPreview = options?.mode === "preview";
  const safeOffset = Math.max(0, Math.min(st.size, Math.floor(offset)));
  const maxAllowedChunk = isPreview ? MAX_WORKSPACE_PREVIEW_BYTES : MAX_WORKSPACE_CHUNK_BYTES;
  const maxChunk = Math.max(1, Math.min(maxAllowedChunk, Math.floor(length) || (isPreview ? MAX_WORKSPACE_PREVIEW_BYTES : 1_048_576)));
  const targetBytes = Math.max(0, Math.min(maxChunk, st.size - safeOffset));
  const buf = Buffer.allocUnsafe(targetBytes);
  const fd = fs.openSync(abs, "r");
  let actualBytes = 0;
  try {
    while (actualBytes < targetBytes) {
      const n = fs.readSync(fd, buf, actualBytes, targetBytes - actualBytes, safeOffset + actualBytes);
      if (n <= 0) break;
      actualBytes += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  const rawSlice = actualBytes === targetBytes ? buf : buf.subarray(0, actualBytes);
  const protectedSystemDir = isProtectedWorkspaceRel(rel);
  if (isPreview) {
    const reachedEnd = safeOffset + rawSlice.byteLength >= st.size;
    const safeSlice = reachedEnd ? rawSlice : trimIncompleteUtf8Tail(rawSlice);
    const decoded = safeSlice.toString("utf8");
    const redactedText = options?.redactSecrets ? options.redactSecrets(decoded) : decoded;
    return {
      path: rel,
      offset: safeOffset,
      length: safeSlice.byteLength,
      totalBytes: st.size,
      eof: safeOffset + safeSlice.byteLength >= st.size,
      base64: Buffer.from(redactedText, "utf8").toString("base64"),
      redacted: true,
      protectedSystemDir,
      ...(protectedSystemDir ? { protectionLabel: PROTECTED_SCHEDULES_LABEL } : {}),
    };
  }
  return {
    path: rel,
    offset: safeOffset,
    length: rawSlice.length,
    totalBytes: st.size,
    eof: safeOffset + rawSlice.length >= st.size,
    base64: rawSlice.toString("base64"),
    protectedSystemDir,
    ...(protectedSystemDir ? { protectionLabel: PROTECTED_SCHEDULES_LABEL } : {}),
  };
}
