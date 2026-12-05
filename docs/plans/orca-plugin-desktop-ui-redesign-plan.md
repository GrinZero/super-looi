# Super LOOI Orca 插件双形态桌面端 UI 与大文件传输重构方案

## 1. 背景与第一性原理诊断

原有插件存在两类根本问题：
1. **双形态未按桌面端空间分工重构**：中间大屏工作台沿用移动端单列卡片套卡片布局，已连接状态仍被大号二维码、已过期配对码、红色解绑按钮和调试字段占据主视觉；右侧竖屏面板把相同四套大组件硬塞进 360px 窄栏，并被顶部常驻横幅和调试字符遮挡有效内容。
2. **数据与传输存在隐性上限与缺陷**：
   - `BridgeSessionManager.snapshot()` 未清理已过期 `pendingPairing`，导致过期 30 分钟以上的配对码持续停留。
   - `MobileManagementFacade` 对 `updatedAt` 使用 `Number()` 解析 ISO 字符串产生 `NaN -> null`，导致任务时间显示异常；`voice_tool` 空 `prompt` 暴露内部 ID。
   - 文本预览上限过低（面板 14 KB、工作台 256 KiB），二进制与大文件无分片下载路径，WebSocket 帧上限仅 2 MiB。

## 2. 协议与传输能力升级（Unit 1）

- **协议包 (`@super-looi/orca-bridge-protocol`)**：
  - `MAX_WORKSPACE_PREVIEW_BYTES` 提升至 `4 MiB`（`4_194_304`）；新增 `MAX_WORKSPACE_CHUNK_BYTES`（`4 MiB`，默认块 `1 MiB`）与 `MAX_WORKSPACE_DOWNLOAD_BYTES`（`64 MiB`，匹配 Orca `files.saveAs`）。
  - 新增 `mobile.workspace.readChunk` 协议方法及 `MobileWorkspaceChunkResult` 类型，支持按偏移分片加密拉取任意文件。
  - `mobile.tasks.list` 单页上限升至 `50`（默认 `20`），`mobile.workspace.list` 上限升至 `1000`（默认 `500`）。
  - `MobileTaskSummary` 增加可选 `voiceToolName` 用于无 `prompt` 语音工具任务的可读标题。
- **移动端宿主与桌面插件传输**：
  - `management-fs.ts` 对大于 4 MiB 的文本文件截断读取前 4 MiB 并标记 `truncated: true`，不再直接报错拒读；新增 `readWorkspaceChunkDoc` 通过有限字节句柄安全分片读取（保持符号链接与越界拦截）。
  - `management.ts` 新增 `parseTimestampMs` 兼容数字与 ISO 时间字符串，扩展步骤轨迹到最近 50 步。
  - 插件 `ws-server.ts` 单帧上限提升至 `32 MiB`，`worker.ts` 放开面板/编辑器文本上限至 `4 MiB` 并代理 `mobile.workspace.readChunk`。
  - `bridge-session.ts` 在 `snapshot()` 输出前自动清理过期配对码。

## 3. 共享桌面设计系统与双形态 UI 架构（Unit 2–3）

右侧竖屏面板（`src/panel/index.html`）与中间大屏工作台（`src/workbench/index.html`）共用一套基于 `--orca-*` 主题变量的桌面设计系统（`tokens.css`、SVG 图标注册表、纯函数 `view-model.ts`、XSS 安全 Markdown、单行代码语法高亮、分片下载器与状态控制器 `sync.ts`），并按各自视口独立设计信息架构：

- **中间大屏工作台 (`workbench`)**：
  - 212px 精简左导航栏（带快捷键 `⌘1`–`⌘4` 与任务活跃徽标）+ 46px 吸顶顶栏 + 局部切片增量更新，杜绝心跳刷新打断输入与文本选择。
  - **总览**：未连接时居中配对舞台（纯白二维码静区 + 三步指引 + 实时倒计时）；已连接时切换为 4 卡遥测指标 + 三车道实时监视 + 可筛选审计日志表，配对/解绑收敛至按需弹窗与二次确认。
  - **任务**：边到边 Master-Detail（状态筛选 + 搜索 + 安全时间与语音工具标题 + 纵向执行步骤时间线 + 键盘 `↑`/`↓` 切换）。
  - **记忆**：知识库检索（`/` 聚焦）与安全 Markdown 阅读器，完善空态引导与保存/复制能力。
  - **工作区**：文件树 + 面包屑工具栏 + 源码/预览切换 + 语法高亮 + 换行切换 + 二进制/超大文件专属检查卡与带进度条的 64 MiB 分片下载。
- **右侧竖屏面板 (`sidebar`)**：
  - 40px 单行状态顶栏（内置二维码触发与刷新）+ 全宽 4-Tab 分段切换，彻底去除常驻广告横幅与嵌套卡片。
  - **总览**：2×2 紧凑遥测 + 三车道单行监视 + 可复制端点与审计流。
  - **任务 / 记忆 / 工作区**：专为 320–420px 窄屏设计的两级全高下钻架构（列表/目录页点击直入全高详情页，顶栏带返回键与动作按钮）。

## 4. 验收清单（Unit 4–5）

- `node scripts/sync-orca-protocol.mjs --check` 通过。
- `@super-looi/orca-bridge-protocol` 与 `apps/nsh` 管理能力单测全部通过。
- `orca plugin validate`、`orca plugin check`、`orca plugin test` 与 CI 导入围栏脚本全部通过。
- 所有源码单文件行数严格 `<= 500` 行。
- 执行 `orca plugin dev reload` 并在真实暗/亮主题下抓取并人工目检双形态全四页渲染截图，最后由独立子代理完成对抗式复核。
