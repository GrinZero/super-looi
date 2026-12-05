# 个人记忆自动时间戳与每晚 03:00 定时整理（做梦机制）

## 目标

1. **个人记忆工具自动维护时间（本地时区 `YYYY-MM-DD`）**：
   - 主文档 `/home/agent/memory/memory.md` 顶部仅保留 `updated: YYYY-MM-DD` 与真实存储目录说明（`/home/agent/memory/<分类>/<主题>.md`），条目保持「每行一条事实或索引、最新在前、行首带更新日期」。
   - 主题文件 `/home/agent/memory/<分类>/<主题>.md` 顶部由工具自动写入并刷新 `created` 与 `updated` 两行 YAML frontmatter。
   - `personalMemoryContext()` 注入上下文保持纯净，原样读取磁盘 `memory.md`（前 200 行或 150 KiB），不动态拼接今天日期或主题更新时间。
2. **每晚 03:00 定时做梦整理（Dreaming）**：
   - 范围：仅整理 `/home/agent/memory/`（去重精简 `memory.md`、拆分/合并同主题笔记、清理明确过期内容与断链/孤儿文件）。
   - 触发：默认每天本地时间 `03:00` 执行，默认开启，在设置页提供开关（持久化在 SQLite `memory_dream_settings` 表）；错过触发窗口不补跑。
   - 隔离与门控：复用当前聊天主模型，通过单次任务隔离工具集仅暴露 `memory` 工具，以 `yolo` 模式静默执行（不弹审批、不发推送），任务记录可在「任务」页查看；若无记忆内容或自上次做梦后内容 SHA-256 指纹未变则 0 Token 跳过；前台对话开启时取消并发做梦，避免读写冲突。

## 模块边界

- `apps/nsh/runtime/agent/memory.ts`：本地日期格式化、主索引与主题文件头解析/拼装、`memory.md` 行首日期规范化、主索引初始化与上下文读取。
- `apps/nsh/runtime/agent/memory-tool.ts`：`createMemoryTool` 在 `create`/`insert`/`str_replace` 中自动维护文件头与行首日期，限制所有编辑只在正文区匹配，保护头部结构不被破坏。
- `packages/looi-runtime/src/agent/`（`executor.ts`、`pi-task-runner.ts`、`pi-session.ts`）：在 `AgentRunOptions` 增加 `customTools` 与 `systemPrompt`，支持单次任务严格隔离工具集，不加载工作区默认工具、插件工具或扩展（`codemode`/`tool_search`/`mcp`）。
- `apps/nsh/runtime/agent/memory-dream.ts`：`MemoryDreamScheduler` 负责 SQLite 配置持久化、内容指纹计算、03:00 定时器排程（无补跑）、互斥控制与调用 `PiAgentExecutor` 静默整理。
- `apps/nsh/runtime/agent/runtime.ts`、`apps/nsh/scripts/build-runtime.ts`、`apps/nsh/store.ts`、`apps/nsh/ui/SettingsSpaceView.tsx`、`apps/nsh/i18n/catalog.ts`：暴露 `memoryDreamSettings()` / `setMemoryDreamEnabled()` 接口与设置页「长期记忆」开关卡片。

## 验收标准

1. `memory` 工具对主题文件与 `memory.md` 的创建/插入/局部替换能正确写入并刷新本地日期，不破坏文件头、不双写日期、不误刷未修改条目。
2. `personalMemoryContext` 不向模型输出额外动态日期拼接。
3. `@super-looi/runtime` 单测证明 `AgentRunOptions.customTools` 严格隔离工具列表且不影响同 executor 上的普通任务。
4. `MemoryDreamScheduler` 单测覆盖持久化开关、03:00 定时、错过窗口不补跑、空记忆/无变更 0 Token 跳过、严格仅传 `memory` 工具、前台冲突避让与错误详情保留。
5. 横屏设置页在浅色与深色模式下正常渲染「长期记忆」开关卡片，无文字截断或布局重叠，点击开关状态正确持久化。
