import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { memoryPath } from "./memory.js";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";

const parameters = obj({
  command: oneOf(["view", "create", "insert", "str_replace", "delete"]),
  path: str({ description: "相对于记忆目录的 Markdown 路径；传 . 列出顶层目录。" }),
  file_text: opt(str({ description: "create 的文件正文。" })),
  insert_line: opt(int({ minimum: 0, description: "insert 在第几行之后插入；0 表示开头。" })),
  insert_text: opt(str({ description: "insert 的文本。" })),
  old_str: opt(str({ description: "str_replace 的原文，必须恰好匹配一次。" })),
  new_str: opt(str({ description: "str_replace 的替换文本，省略则移除原文。" })),
});

function invalid(reason: string): never {
  throw Object.assign(new Error(reason), { code: "EINVAL" });
}

export function createMemoryTool(stateDirectory: string): AgentTool<typeof parameters> {
  const root = path.join(stateDirectory, "memory");
  return {
    name: "memory",
    label: "个人记忆",
    description: "查阅或维护个人 Markdown 记忆。view 查看目录或文件；create 新建主题；insert 添加索引行；str_replace 更新唯一原文；delete 删除单个文件。保存或遗忘主题时同步编辑 memory.md。",
    parameters,
    executionMode: "sequential",
    execute: async (_id, input) => {
      const { command } = input;
      try {
        const target = memoryPath(root, input.path);
        let text = `${command} ${input.path} 完成`;
        if (command === "view" && fs.statSync(target).isDirectory()) {
          text = fs.readdirSync(target, { withFileTypes: true })
            .filter(entry => entry.isDirectory() || (entry.isFile() && entry.name.endsWith(".md")))
            .map(entry => entry.name + (entry.isDirectory() ? "/" : "")).sort().join("\n") || "（空目录）";
        } else {
          if (!target.endsWith(".md")) invalid("记忆文件须使用 .md 扩展名");
          if (command === "view") {
            text = fs.readFileSync(target, "utf8");
          } else if (command === "create") {
            if (input.file_text === undefined) invalid("create 需要 file_text");
            fs.mkdirSync(path.dirname(target), { recursive: true });
            const fd = fs.openSync(target, "wx");
            try {
              fs.writeFileSync(fd, input.file_text);
            } catch (error) {
              fs.unlinkSync(target);
              throw error;
            } finally {
              fs.closeSync(fd);
            }
          } else if (command === "delete") {
            if (input.path.toLowerCase() === "memory.md") invalid("请编辑总索引中的对应条目");
            if (!fs.statSync(target).isFile()) invalid("delete 只处理单个 Markdown 文件");
            fs.unlinkSync(target);
          } else {
            const original = fs.readFileSync(target, "utf8");
            let updated: string;
            if (command === "insert") {
              const lines = original ? original.split("\n") : [];
              if (lines.at(-1) === "") lines.pop();
              const line = input.insert_line;
              if (line === undefined || line > lines.length || input.insert_text === undefined) {
                invalid(`insert 需要 insert_text 和 0 至 ${lines.length} 的 insert_line`);
              }
              lines.splice(line, 0, input.insert_text);
              updated = lines.join("\n") + (original.endsWith("\n") ? "\n" : "");
            } else {
              const old = input.old_str;
              if (!old) invalid("str_replace 需要非空 old_str");
              const start = original.indexOf(old);
              if (start < 0) invalid("未找到 old_str，请重新查看原文");
              if (original.lastIndexOf(old) !== start) invalid("old_str 匹配多处，请补充相邻原文");
              updated = original.slice(0, start) + (input.new_str ?? "") + original.slice(start + old.length);
            }
            const tmp = path.join(path.dirname(target), `.memory-${randomUUID()}.tmp`);
            try {
              fs.writeFileSync(tmp, updated);
              fs.renameSync(tmp, target);
            } finally {
              if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
            }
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
