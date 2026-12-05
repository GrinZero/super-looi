import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import {
  ensureMemoryIndexFile,
  formatLocalDate,
  formatMemoryIndex,
  formatTopicDocument,
  isMemoryIndexPath,
  memoryPath,
  parseMemoryIndex,
  parseTopicDocument,
  stampIndexLine,
  stripLeadingFrontmatter,
} from "./memory.js";

const parameters = obj({
  command: oneOf(["view", "create", "insert", "str_replace", "delete"]),
  path: str({ description: "相对于记忆目录的 Markdown 路径；传 . 列出顶层目录。" }),
  file_text: opt(str({ description: "create 的文件正文（无需手写 YAML 时间头）。" })),
  insert_line: opt(int({ minimum: 0, description: "insert 在正文第几行之后插入；0 表示插在正文最前。" })),
  insert_text: opt(str({ description: "insert 的文本（memory.md 会自动附加当天日期）。" })),
  old_str: opt(str({ description: "str_replace 的原文，须在正文区恰好匹配一次。" })),
  new_str: opt(str({ description: "str_replace 的替换文本，省略或留空则移除原文。" })),
});

function invalid(reason: string): never {
  throw Object.assign(new Error(reason), { code: "EINVAL" });
}

function writeAtomic(target: string, content: string): void {
  const tmp = path.join(path.dirname(target), `.memory-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, content, "utf8");
    fs.renameSync(tmp, target);
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}

function insertBodyLines(body: string, insertLine: number | undefined, insertText: string | undefined): string[] {
  const lines = body ? body.replace(/\r\n/g, "\n").split("\n") : [];
  if (lines.at(-1) === "") lines.pop();
  if (
    insertLine === undefined ||
    !Number.isInteger(insertLine) ||
    insertLine < 0 ||
    insertLine > lines.length ||
    insertText === undefined
  ) {
    invalid(`insert 需要 insert_text 和 0 至 ${lines.length} 的非负整数 insert_line`);
  }
  const inserted = insertText.replace(/\r\n/g, "\n").split("\n");
  lines.splice(insertLine, 0, ...inserted);
  return lines;
}

function replaceUniqueInBody(body: string, oldRaw: string | undefined): { start: number; old: string } {
  const old = oldRaw?.replace(/\r\n/g, "\n");
  if (!old) invalid("str_replace 需要非空 old_str");
  const start = body.indexOf(old);
  if (start < 0) invalid("未找到 old_str，请重新查看原文");
  if (body.lastIndexOf(old) !== start) invalid("old_str 匹配多处，请补充相邻原文");
  return { start, old };
}

function updateMemoryIndexWithReplace(
  body: string,
  old: string,
  start: number,
  rawNewStr: string | undefined,
  today: string,
): string {
  const newStr = (rawNewStr ?? "").replace(/\r\n/g, "\n");
  const replaced = body.slice(0, start) + newStr + body.slice(start + old.length);

  // Trim shared leading/trailing newlines so line-boundary anchors do not spill onto untouched neighbor lines.
  let effOld = old;
  let effNew = newStr;
  let effStart = start;
  while (effOld.startsWith("\n") && effNew.startsWith("\n")) {
    effOld = effOld.slice(1);
    effNew = effNew.slice(1);
    effStart += 1;
  }
  while (effOld.endsWith("\n") && effNew.endsWith("\n")) {
    effOld = effOld.slice(0, -1);
    effNew = effNew.slice(0, -1);
  }

  const startLine = body.slice(0, effStart).split("\n").length - 1;

  if (effNew.length === 0) {
    const lines = replaced.split("\n");
    if (effOld === "\n") {
      if (lines[startLine]?.trim()) {
        lines[startLine] = stampIndexLine(lines[startLine]!, today);
      }
      return lines.filter((line) => line.trim().length > 0).join("\n");
    }
    const contentStart = effOld.startsWith("\n") ? effStart + 1 : effStart;
    const rawEnd = effStart + effOld.length;
    const contentEnd = effOld.endsWith("\n") ? rawEnd - 1 : rawEnd;
    const lineStart = body.lastIndexOf("\n", contentStart - 1) + 1;
    const lineEndIdx = body.indexOf("\n", contentEnd);
    const lineEnd = lineEndIdx < 0 ? body.length : lineEndIdx;
    const beforeSlice = body.slice(lineStart, contentStart);
    const afterSlice = body.slice(contentEnd, lineEnd);
    const clearedWholeAffectedLines = !beforeSlice.trim() && !afterSlice.trim();
    const affectedStartLine = body.slice(0, contentStart).split("\n").length - 1;
    if (!clearedWholeAffectedLines && lines[affectedStartLine]?.trim()) {
      lines[affectedStartLine] = stampIndexLine(lines[affectedStartLine]!, today);
    }
    return lines.filter((line) => line.trim().length > 0).join("\n");
  }

  const lines = replaced.split("\n");
  const endLine = startLine + effNew.split("\n").length - 1;
  for (let i = startLine; i <= endLine && i < lines.length; i++) {
    if (lines[i]!.trim()) {
      lines[i] = stampIndexLine(lines[i]!, today);
    }
  }
  return lines.filter((line) => line.trim().length > 0).join("\n");
}

export function createMemoryTool(
  stateDirectory: string,
  options?: { now?: () => Date },
): AgentTool<typeof parameters> {
  const root = path.join(stateDirectory, "memory");
  const now = options?.now ?? (() => new Date());

  return {
    name: "memory",
    label: "个人记忆",
    description:
      "查阅或维护个人 Markdown 记忆（时间头与行首日期由工具自动维护，无需手写）。" +
      "view 查看目录或文件；create 新建主题；insert 插入条目；str_replace 更新唯一原文；delete 删除单个主题文件。",
    parameters,
    executionMode: "sequential",
    execute: async (_id, input) => {
      const { command } = input;
      try {
        const target = memoryPath(root, input.path);
        const today = formatLocalDate(now());
        let text = `${command} ${input.path} 完成`;

        if (command === "view" && input.path === "." && !fs.existsSync(target)) {
          text = "（空目录）";
        } else if (command === "view" && fs.statSync(target).isDirectory()) {
          text =
            fs
              .readdirSync(target, { withFileTypes: true })
              .filter((entry) => entry.isDirectory() || (entry.isFile() && entry.name.endsWith(".md")))
              .map((entry) => entry.name + (entry.isDirectory() ? "/" : ""))
              .sort()
              .join("\n") || "（空目录）";
        } else {
          if (!target.endsWith(".md")) invalid("记忆文件须使用 .md 扩展名");
          const isIndex = isMemoryIndexPath(input.path);

          if (command === "view") {
            if (isIndex) ensureMemoryIndexFile(root, now);
            text = fs.readFileSync(target, "utf8");
          } else if (command === "create") {
            if (isIndex) invalid("memory.md 由系统自动维护，请使用 view、insert 或 str_replace");
            if (input.file_text === undefined) invalid("create 需要 file_text");
            const cleanBody = stripLeadingFrontmatter(input.file_text);
            const content = formatTopicDocument({ created: today, updated: today }, cleanBody);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            const fd = fs.openSync(target, "wx");
            try {
              fs.writeFileSync(fd, content, "utf8");
            } catch (error) {
              fs.unlinkSync(target);
              throw error;
            } finally {
              fs.closeSync(fd);
            }
          } else if (command === "delete") {
            if (isIndex) invalid("请编辑总索引中的对应条目");
            if (!fs.statSync(target).isFile()) invalid("delete 只处理单个 Markdown 文件");
            fs.unlinkSync(target);
          } else {
            if (isIndex) ensureMemoryIndexFile(root, now);
            const original = fs.readFileSync(target, "utf8");
            let updated: string;

            if (isIndex) {
              const { body } = parseMemoryIndex(original);
              if (command === "insert") {
                if (input.insert_text !== undefined && !input.insert_text.trim()) {
                  invalid("memory.md 的 insert_text 不能为空");
                }
                const lines = insertBodyLines(body, input.insert_line, input.insert_text);
                const insertedLines = input.insert_text!.replace(/\r\n/g, "\n").split("\n").length;
                const stamped = lines.map((line, idx) => {
                  const inInsertedRange =
                    idx >= input.insert_line! && idx < input.insert_line! + insertedLines;
                  return inInsertedRange ? stampIndexLine(line, today) : line;
                });
                updated = formatMemoryIndex(
                  root,
                  today,
                  stamped.filter((line) => line.trim().length > 0).join("\n"),
                );
              } else {
                const { start, old } = replaceUniqueInBody(body, input.old_str);
                const nextBody = updateMemoryIndexWithReplace(body, old, start, input.new_str, today);
                updated = formatMemoryIndex(root, today, nextBody);
              }
            } else {
              const parsed = parseTopicDocument(original);
              const created = parsed.created ?? today;
              if (command === "insert") {
                const lines = insertBodyLines(parsed.body, input.insert_line, input.insert_text);
                updated = formatTopicDocument({ created, updated: today }, lines.join("\n"));
              } else {
                const { start, old } = replaceUniqueInBody(parsed.body, input.old_str);
                const newStr = (input.new_str ?? "").replace(/\r\n/g, "\n");
                const nextBody =
                  parsed.body.slice(0, start) + newStr + parsed.body.slice(start + old.length);
                updated = formatTopicDocument({ created, updated: today }, nextBody);
              }
            }

            writeAtomic(target, updated);
          }
        }
        return { content: [{ type: "text", text }], details: { command, path: input.path } };
      } catch (error) {
        const { code, message } = error as NodeJS.ErrnoException;
        const failure = { stage: `agent.memory.${command}`, code, reason: `${input.path}: ${message}` };
        return { isError: true, content: [{ type: "text", text: JSON.stringify(failure) }], details: { failure } };
      }
    },
  };
}
