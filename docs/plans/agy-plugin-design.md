# agy（Antigravity CLI）可选插件设计方案

## 1. 背景与目标

对标现有 [Codex 插件](../../apps/nsh/plugins/codex/manifest.ts)，在 `apps/nsh/plugins/agy/` 新增按需激活的可选插件 `agy`（`activation: "on_demand"`，`category: "productivity"`）。该插件把 Google Antigravity CLI（`agy`）的本地代理执行与云端 **Remote Agents（远程代理，`--remote-agent`）** 接入 Super-LOOI，并按独立签名 `.nshpkg` 形态分发（通过 `plugin-agy-v<version>` tag 发布）。

运行边界：
1. **设备端自主运行（AGENTS.md 规则 17）**：`agy` 二进制、配置、账号凭据与子进程执行全部运行在 App 自带的 Debian 13.8 ARM64 Linux guest（Android PRoot / iOS iSH）中，直接连接 Google Antigravity / Gemini 服务；不复用开发机 Mac 上的 CLI 或登录态。
2. **双认证模式**：同时支持 **Google OAuth**（个人 Google 账号，解锁订阅额度与 `--remote-agent` 云端代理）与 **Gemini API Key**（静态密钥直连 Gemini API，用于无 OAuth 登录场景的本地代理执行）。
3. **纯可选插件边界**：宿主在 [WorkItemsSpaceView.tsx](../../apps/nsh/ui/WorkItemsSpaceView.tsx) 等处已预留 `"agy_cloud"` 会话类型。本期仅交付独立可选插件与测试，不改动宿主核心代码。

---

## 2. 设计取舍与新增实体评估

1. **原生 `stream-json` 单一协议**：`agy` 原生通过 `agy -p --output-format stream-json` 统一本地与 `--remote-agent` 的 NDJSON（逐行 JSON）流式输出、`--conversation` 续聊及 `agy usage --json` 查询，不引入额外 Go 中转或 Keyring 辅助服务。
2. **会话级 `--settings` 隔离双认证模式**：在 Gemini API Key 模式下仅向当前子进程传入 `--settings '{"modelProvider":"gemini"}'` 与环境变量 `GEMINI_API_KEY`（及可选 `GOOGLE_GEMINI_BASE_URL`），不改写磁盘上的 `~/.gemini/antigravity-cli/settings.json`，从而保持与 Google OAuth 模式互相隔离、可随时切换。
3. **保留 CLI 原生自更新能力**：插件保留 `cli-update.ts` 对 `/root/.looi-agy/current` 的安装与升级能力，同时**不注入** `AGY_CLI_DISABLE_AUTO_UPDATE`，允许 `agy` 保持自身更新行为。

| 文件路径 | 职责边界 |
| :--- | :--- |
| `apps/nsh/plugins/agy/manifest.ts` | 插件清单：`id: "agy"`、`activation: "on_demand"`、`minHostApiVersion: 4`、权限 `["ai.tools", "ai.intercept", "linux.exec", "network.https", "storage.secrets"]` |
| `apps/nsh/plugins/agy/contracts.ts` | `AgyAuthMode`、`AgyEffortLevel`、`AgyPluginState`、`AgyPluginCommand` 类型定义 |
| `apps/nsh/plugins/agy/runtime/cli-update.ts` | 拉取官方 `linux_arm64.json` Manifest、Semver 比较、SHA-512 下载校验、`/root/.looi-agy/current` 原子软链安装 |
| `apps/nsh/plugins/agy/runtime/process.ts` | `AgyCliRunner`：`nsh` guest 平台约束、交互式 `stdin`（OAuth 授权码回贴）、API Key 日志脱敏、Telemetry Sub-span 与 `stop_unconfirmed` 传播 |
| `apps/nsh/plugins/agy/runtime/stream-exec.ts` | `agy_exec` / `agy_remote` 参数构造与隔离、`createAgyStreamTracker`（解析 `init` / `step_update` / `result`）及 `AGY_SKILL` |
| `apps/nsh/plugins/agy/runtime/auth.ts` | `AgyAuthManager`：串行认证队列、Google OAuth（`agy acp --login` + `agy usage --json`）与 Gemini API Key 验证/清除 |
| `apps/nsh/plugins/agy/runtime/tools.ts` | 注册 `agy_exec`、`agy_remote`、`agy_usage` 三个工具 |
| `apps/nsh/plugins/agy/runtime/commands.ts` & `runtime/index.ts` | 设置命令执行、CLI 探针/升级编排、`AgyPlugin` 生命周期与 `ai.interceptToolCall` |
| `apps/nsh/plugins/agy/ui/*` | `SettingsView.tsx`、`AccountSection.tsx`、`DefaultsAndCliPanel.tsx`、`index.ts`、`logo.png` |
| `apps/nsh/i18n/plugins-catalog.ts`、`package.json`、`tests/agy-plugin.node.ts` | 中英双语文案、`test:agy` 脚本与单元测试 |

---

## 3. CLI 安装与运行环境

- **官方更新 Manifest**：`https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_arm64.json`，返回 `{ "version", "url", "sha512" }`。
- **安装流程**：
  1. 启动运行 `probe_cli` 检查 `/root/.looi-agy/current/agy` 是否存在并执行 `--version`；缺失时标记 `cliInstallRequired: true` 并后台安装。
  2. 宿主通过 `downloadStagedArchive` 下载归档并核对 `expectedSha512`，同时更新 `cliProgress`。
  3. guest 脚本复核 `sha512sum -c`，解压识别包内 `antigravity` / `agy` 可执行文件至 `$staging/bin/agy`，校对 `--version` 含目标版本号后以 `mv -Tf` 原子切换 `/root/.looi-agy/current` 并更新 `/usr/local/bin/agy`。
- **进程环境变量**：设置 `HOME=/root`、`SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt` 与可选 `LOOI_AGY_PROXY`，按需合并命令传入的 `GEMINI_API_KEY` / `GOOGLE_GEMINI_BASE_URL`；仅对非空密钥做 `[REDACTED]` 脱敏，保持真实失败 `stage`/`code`/`reason`。

---

## 4. 双认证模式与工具策略

### 4.1 认证模式
- **Google OAuth（`google_oauth`）**：`beginLogin()` 启动 `agy acp --login` 并启用 `interactiveStdin`，从输出提取 Google/Antigravity 登录链接触发 `auth_challenge`；当输出出现手动授权码提示时允许通过 `submit_oauth_code` 写入 `stdin`。状态探测执行 `agy usage --json`，成功时置 `signed_in`（解锁 `agy_remote` 与 `agy_usage`）；明确未登录文本置 `signed_out`；进程异常置 `unavailable` 并保留真实 `failure`。
- **Gemini API Key（`gemini_api_key`）**：保存时请求 `GET <baseUrl>/v1beta/models`（Header `x-goog-api-key`）校验有效性与拉取模型列表，验证失败保留 HTTP 状态与报错，不写入 `ctx.secrets`；验证成功后加密保存 Key 至 `ctx.secrets`，`remoteAgentSupported` 设为 `false`。

### 4.2 工具与审批拦截
- **`agy_exec`**：`{ prompt, conversationId?, cwd?, model?, effort? }`，按 `yolo` / `local_auto` / `ask` 映射 CLI 审批参数；在 `gemini_api_key` 模式下附加 `--settings '{"modelProvider":"gemini"}'`。
- **`agy_remote`**：`{ prompt, conversationId?, project?, model?, effort? }`，构造 `--remote-agent` 参数，不传本地目录、`--sandbox` 或 `--settings`；仅 `google_oauth` 模式可用，否则直接返回 `ERR_AGY_REMOTE_REQUIRES_GOOGLE_AUTH`。
- **`agy_usage`**：`{}`，仅 `google_oauth` 模式可用（`check_only` 定时策略下保留该只读工具并放行，写操作工具返回 `deny` `ERR_AGY_CHECK_ONLY_DENIED`；`approvalMode === "ask"` 时返回 `ask`）。

---

## 5. UI 信息架构与 Motion Inventory（动态效果清单）

- **横屏双栏（`>= 600pt`）**：
  - 左栏 `AccountSection`：状态指示点与进度摘要、`Google 账号 OAuth` / `Gemini API Key` 分段切换、OAuth 登录/授权链接/可选授权码提交表单、Gemini Key 与 Base URL 表单、可用能力列表。
  - 右栏 `DefaultsAndCliPanel`：CLI 版本与更新操作、默认模型/思考深度/Remote Project 配置、可折叠最近执行阶段与诊断信息（`[stage=... code=...]`）。
- **Motion Inventory**：
  - 认证模式切换：`transition-colors duration-150 motion-reduce:duration-0`
  - 操作按钮按压：`transition-transform duration-150 active:scale-[0.97] motion-reduce:active:scale-100`
  - 手动授权码与诊断详情面板：条件显隐直接展开，不依赖长动画阻塞交互

---

## 6. 验证状态记录

本分支已在本地 Node 单元测试、插件宿主集成测试、`typecheck`、`.nshpkg` 打包验签与 macOS 横屏渲染截图下完成验证；**Android PRoot / iOS iSH 真机 Linux guest 实机运行探针**（如真实网络环境下 `cli_linux_arm64` 动态库运行、`agy acp --login` 无 D-Bus Keyring 持久化表现与真实 `--remote-agent` 流输出）因本地未连接实体真机，留待真机联调阶段补充实测记录。
