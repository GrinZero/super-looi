import fs from "node:fs";
import path from "node:path";

const maxBytes = 150 * 1024;
const maxLines = 200;
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?\r?\n)?---(?:\r?\n|$)/;
const INDEX_DATE_PREFIX_RE = /^(?:-\s+)?\d{4}-\d{2}-\d{2}(?:\s+|$)/;
const INDEX_GUIDE_PREFIX = "每行一条事实或索引，最新在前。";

export function formatLocalDate(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function isMemoryIndexPath(relative: string): boolean {
  return relative.trim().toLowerCase() === "memory.md";
}

export function memoryIndexHeader(directory: string, updated: string): string {
  return [
    "---",
    `updated: ${updated}`,
    "---",
    `${INDEX_GUIDE_PREFIX}详细笔记保存在 ${directory}/<分类>/<主题>.md（通过 memory 工具传入相对路径）。`,
  ].join("\n");
}

function parseYamlFields(block: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const line of block.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key && value) fields[key] = value;
  }
  return fields;
}

export function stripLeadingFrontmatter(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n");
  const match = FRONTMATTER_RE.exec(normalized);
  return match ? normalized.slice(match[0].length) : normalized;
}

export function parseMemoryIndex(raw: string): { updated?: string; body: string } {
  const normalized = raw.replace(/\r\n/g, "\n");
  const match = FRONTMATTER_RE.exec(normalized);
  if (!match) {
    return { body: normalized.trim() };
  }
  const fields = parseYamlFields(match[1] ?? "");
  let rest = normalized.slice(match[0].length);
  const firstNewline = rest.indexOf("\n");
  const firstLine = firstNewline >= 0 ? rest.slice(0, firstNewline) : rest;
  if (firstLine.startsWith(INDEX_GUIDE_PREFIX)) {
    rest = firstNewline >= 0 ? rest.slice(firstNewline + 1) : "";
  }
  return {
    ...(fields.updated ? { updated: fields.updated } : {}),
    body: rest.replace(/^\n+/, "").replace(/\n+$/, ""),
  };
}

export function formatMemoryIndex(directory: string, updated: string, body: string): string {
  const header = memoryIndexHeader(directory, updated);
  const trimmedBody = body.replace(/^\n+/, "").replace(/\n+$/, "");
  return trimmedBody ? `${header}\n\n${trimmedBody}\n` : `${header}\n`;
}

export function stampIndexLine(line: string, today: string): string {
  const trimmed = line.trim();
  if (!trimmed) return "";
  const cleaned = trimmed.replace(INDEX_DATE_PREFIX_RE, "").trim();
  return cleaned ? `${today} ${cleaned}` : "";
}

export function parseTopicDocument(raw: string): {
  created?: string;
  updated?: string;
  body: string;
} {
  const normalized = raw.replace(/\r\n/g, "\n");
  const match = FRONTMATTER_RE.exec(normalized);
  if (!match) {
    return { body: normalized };
  }
  const fields = parseYamlFields(match[1] ?? "");
  return {
    ...(fields.created ? { created: fields.created } : {}),
    ...(fields.updated ? { updated: fields.updated } : {}),
    body: normalized.slice(match[0].length),
  };
}

export function formatTopicDocument(
  dates: { created: string; updated: string },
  body: string,
): string {
  const normalizedBody = body.replace(/\r\n/g, "\n").replace(/^\n+/, "");
  const header = [
    "---",
    `created: ${dates.created}`,
    `updated: ${dates.updated}`,
    "---",
  ].join("\n");
  if (!normalizedBody) return `${header}\n`;
  return normalizedBody.endsWith("\n") ? `${header}\n${normalizedBody}` : `${header}\n${normalizedBody}\n`;
}

export function memoryPath(root: string, relative: string) {
  if (relative !== relative.trim()) {
    throw Object.assign(new Error(`记忆路径不能包含首尾空白：${relative}`), { code: "EINVAL" });
  }
  const normalized = isMemoryIndexPath(relative) ? "memory.md" : relative;
  const parts = normalized === "." ? [] : normalized.split("/");
  if (parts.some(part => !part || part === ".." || part === "." || part.includes("\\"))) {
    throw Object.assign(new Error(`需要记忆目录下的相对路径：${relative}`), { code: "EINVAL" });
  }
  let current = root;
  for (const part of ["", ...parts]) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) {
        throw Object.assign(new Error(`记忆路径包含符号链接：${current}`), { code: "ELOOP" });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return current;
}

export function ensureMemoryIndexFile(
  directory: string,
  now: () => Date = () => new Date(),
): string {
  const index = memoryPath(directory, "memory.md");
  fs.mkdirSync(directory, { recursive: true });
  let needsInit = false;
  try {
    needsInit = fs.statSync(index).size === 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    needsInit = true;
  }
  if (needsInit) {
    fs.writeFileSync(index, formatMemoryIndex(directory, formatLocalDate(now()), ""), "utf8");
  }
  return index;
}

// Adapted from Claude Code's auto-memory workflow (2.1.299).
// https://code.claude.com/docs/en/memory#how-it-works
export function personalMemoryContext(
  stateDirectory: string,
  options?: { now?: () => Date },
): string {
  const directory = path.join(stateDirectory, "memory");
  let index: string;
  let content: string;
  try {
    index = ensureMemoryIndexFile(directory, options?.now);
    const fd = fs.openSync(index, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const bytes = new Uint8Array(Math.min(size, maxBytes));
      let offset = 0;
      while (offset < bytes.length) {
        const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
        if (!count) break;
        offset += count;
      }
      const prefix = new TextDecoder().decode(bytes.subarray(0, offset), { stream: offset < size });
      content = prefix.split("\n", maxLines).join("\n").trimEnd();
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    throw Object.assign(error as Error, { stage: "agent.memory.readIndex" });
  }

  return [
    `个人长期记忆目录为 ${directory}，主索引为 ${index}。通过 memory 工具操作，path 使用相对于记忆目录的路径。`,
    "用户要求记住的事情、稳定偏好，以及会影响以后行动的纠正或决定，适合保存。跳过临时进度和可从当前资料直接查到的信息。",
    "时间头与行首日期由 memory 工具自动写入和维护，调用时不要手写 YAML frontmatter 或重复手写日期前缀。",
    "简短事实可直接用 insert(insert_line: 0) 写入 memory.md 最前；需要详述背景、适用场景与原因的主题，先在分类子目录 <分类>/<主题>.md 创建单主题笔记，保存成功后再在 memory.md 顶部插入一条相对链接索引：[主题](分类/文件.md) — 何时需要查阅。",
    "本轮最多载入 memory.md 的前 200 行或 150 KiB。维护时先用 view 读取磁盘原文，合并重复条目；用户要求遗忘时清除对应内容与索引行。",
    "用户问起以前的事或索引有相关条目时，将相对链接交给 memory 的 view 命令读取正文。当前对话中用户给出的纠正优先。",
    "当前记忆索引（memory.md 原文）：",
    content || "（空）",
  ].join("\n");
}
