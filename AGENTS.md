# AGENTS.md

## 1. 开发流、验证与所有权

- **验证分级与本地命令**：局部修复或小重构仅跑 `pnpm lint`、`pnpm lint:rust`、`pnpm typecheck` 与受影响定向测试；新增模块或中大型架构改动前，主动应用 `.agents/skills/codebase-design/SKILL.md` 比较接口、状态生命周期与修改痛点后落地，并交由独立只读子 agent 做 review 与集成验证。完整复现 CI（`.github/workflows/mobile-check.yml`）时，先构建 workspace package（工作区包）`pnpm --filter './packages/*' run build`，再按项运行：
  - Lint（静态检查）、防线、架构与分流脚本：`pnpm lint`、`pnpm lint:rust`、`pnpm check:guards`、`pnpm check:arch`、`node --test scripts/issue-triage.test.mjs`
  - 完整 TypeScript 类型检查：`pnpm typecheck`（依次覆盖全部 workspace package 的 `typecheck`，以及 `apps/nsh` 的 `build:probe`、`tsconfig.runtime.json`、`scripts/nsh.ts check`、`tsconfig.json` 与 `evals/tsconfig.json`）
  - Workspace package 测试：纯 Node 包 `pnpm --filter './packages/*' --filter '!@super-looi/nsh-node-compat' run test`（含 `@super-looi/eval`）；原生宿主兼容包 `pnpm --filter @super-looi/nsh-node-compat test` 与 `pnpm --filter @super-looi/nsh-node-compat test:rust`
  - 应用套件测试：全量 `pnpm --filter @super-looi/nsh test`（含 34 个子套件、`test:codex` 中的 Go 测试以及 `scripts/nsh.ts test`），或定向执行 `pnpm --filter @super-looi/nsh run test:<suite>`
- **代码与 UI 归属**：代码与 UI 设计及实现全部由主 agent 直接完成，不委托给 Codex。
- **验收与设备**：产品仅支持横屏，测试只覆盖横屏；真机优先，没有时使用模拟器（除非要求用模拟器，则以 `pnpm dev:ios` 横屏首页加载为准）。仅在新增页面、修改布局或调整视觉样式时提供横屏截图（涉及交互流程变更补充录屏）。

## 2. 架构与产品红线

- **App 自承载边界**：运行能力、客户端、登录与凭据全归 App 自身直接连接目标云服务；严禁复用开发机 CLI、登录态、服务或中转进程作为产品运行依赖。
- **插件化交付**：仅 `vision-person-tracker` 为内置核心插件；飞书、Codex、狼人杀及各模型提供方插件均为按需交付的可选插件，使用现有宿主 API 新增或更新插件无需重发 App，连接器与插件内 CLI 共用一次应用内授权。
- **错误透明保留**：沿调用链保留真实失败 `stage`（阶段）、底层 `code`（错误码）与可定位 `reason`（原因），进入工具回执与执行记录，脱敏仅移除凭据；禁止把发送失败、服务拒绝、读取失败改写为“超时”或“未知错误”，仅真实触发超时才报超时。
- **复杂度克制与反冗余**：新增概念、依赖或抽象须权衡具体收益与复杂度成本；严禁添加用户未要求的假设性警告、免责声明、审批流程、冗余 fallback（回退方案）、防御性校验/测试代码或空洞表述。

## 3. 沟通与文档约定

- **表达风格**：使用简体中文回应，技术术语保留英文并在旁附中文解释，表述以方便计算机专业大学生理解为准。
- **文档落位**：用户如有要求制定计划，则计划放 `docs/plans/`；重大架构更新同步更新 `docs/arch/index.html` 与 `docs/arch/architecture.js`（可用 `pnpm check:arch` 与 `pnpm check:guards` 校验）。
