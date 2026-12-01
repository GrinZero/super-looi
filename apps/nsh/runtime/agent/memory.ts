import fs from "node:fs";
import path from "node:path";

const maxBytes = 150 * 1024;
const maxLines = 200;

export function memoryPath(root: string, relative: string) {
  const parts = relative === "." ? [] : relative.split("/");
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

// Adapted from Claude Code's auto-memory workflow (2.1.299).
// https://code.claude.com/docs/en/memory#how-it-works
export function personalMemoryContext(stateDirectory: string): string {
  const directory = path.join(stateDirectory, "memory");
  let index: string;
  let content: string;
  try {
    index = memoryPath(directory, "memory.md");
    let fd: number;
    try {
      fd = fs.openSync(index, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      fs.mkdirSync(directory, { recursive: true });
      fs.closeSync(fs.openSync(index, "a"));
      fd = fs.openSync(index, "r");
    }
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
    `个人长期记忆目录为 ${directory}，索引为 ${index}。通过 memory 工具操作，path 使用相对于记忆目录的路径。`,
    "用户要求记住的事情、稳定偏好，以及会影响以后行动的纠正或决定，适合保存。跳过临时进度和可从当前资料直接查到的信息。",
    "先查看是否已有同主题笔记。有则更新，否则在分类子目录中创建 Markdown 文件，一份只写一个主题。简述事实、适用场景，以及用户给出的原因。",
    "主题文件保存成功后再更新索引。索引使用普通 Markdown，每条一行：- [主题](分类/文件.md) — 何时需要查阅。索引只放相对链接和提示。",
    "本轮最多载入索引的前 200 行或 150 KiB。维护时读取磁盘原文，合并重复条目。用户要求遗忘时清除对应内容和失效链接。",
    "用户问起以前的事或索引有相关条目时，将相对链接交给 memory 的 view 命令读取正文。当前对话中用户给出的纠正优先。",
    "当前记忆索引：",
    content || "（空）",
  ].join("\n");
}
