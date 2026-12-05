# GitHub 可选插件设计方案

## 1. 背景与目标

对标现有 [GitLab 连接器插件](../../apps/nsh/plugins/gitlab/manifest.ts)，在 `apps/nsh/plugins/github/` 新增可选插件 `github`。该插件遵循可独立发版的可选插件边界，打包为签名后的 `.nshpkg`（通过 `plugin-github-v<version>` tag 发布），其运行代码、UI、配置与 CLI（Command-Line Interface，命令行工具）全部在设备本地与 Debian 13.8 ARM64 Linux guest（访客环境）内闭环运行。

核心目标：
1. **双模式账号认证**：同时支持 **PAT（Personal Access Token，个人访问令牌）** 与 **GitHub OAuth Device Flow（设备授权流程）**，并兼容 `github.com` 与自托管 **GHES（GitHub Enterprise Server，GitHub 企业版服务器）**。
2. **设备内 `gh` CLI 自动交付与 SKILL（技能文档）注册**：在设备内 Linux guest 下载校验官方 `gh` Linux ARM64 二进制（当前固定稳定版 `v2.106.1`），通过 `GH_CONFIG_DIR=/root/.looi-github` 写入隔离认证配置，并向主 Agent（智能体）提供协作指南。
3. **Webhook 入站监听与主动触发**：通过宿主 `network.lan_room` 暴露 HTTP 入站端点，完成 `X-Hub-Signature-256`（基于 HMAC-SHA256 的请求体消息认证码）验签、`X-GitHub-Delivery` 幂等去重、防自触发循环与规则匹配，驱动后台任务执行与语音提醒。
4. **与宿主内置 `github_pr_status` 的边界隔离**：宿主现有 [github-pr-status.ts](../../apps/nsh/runtime/tools/github-pr-status.ts) 继续负责主 Agent 的核心只读巡检，读取宿主主 Vault（密钥库）的 `"github"` 槽位；GitHub 插件凭据统一存放在插件隔离的 `ctx.secrets`（`storage.secrets` 能力），互不侵占、也不要求同步发布新版 App。

---

## 2. 模块边界、关键取舍与新增实体评估

### 2.1 设计取舍
1. **保持插件内聚，不抽跨插件公共基类**：打包脚本 [package-plugin.ts](../../apps/nsh/scripts/package-plugin.ts) 对每个可选插件独立构建并签名。GitLab 与 GitHub 在实例 URL 规范（`subfolder` 子路径 vs GHES `/api/v3`）、Webhook 验签方式（明文 Token 头 vs 请求体 HMAC-SHA256）、载荷模型（MR/Note/Pipeline vs PR/Review/IssueComment/WorkflowRun）及 Device Flow OAuth 上存在明显差异。强行抽取抽象层会制造无实际收益的中间耦合，仅复用宿主提供的底层原语：[cli-archive.ts](../../apps/nsh/runtime/plugins/cli-archive.ts)、[errors.ts](../../apps/nsh/runtime/plugins/errors.ts)、[contracts.ts](../../apps/nsh/runtime/plugins/contracts.ts)、[QrCodeCanvas.tsx](../../apps/nsh/ui/QrCodeCanvas.tsx) 与 [Controls.tsx](../../apps/nsh/ui/Controls.tsx)。
2. **OAuth 采用 Device Flow（RFC 8628）而非 Authorization Code**：标准 Authorization Code 流程需要服务端 `client_secret` 才能交换访问令牌，不适合纯端侧公开分发的移动客户端；Device Flow 专为 CLI 与移动端设计，只需公开的 `client_id`，既无需暴露密钥也不依赖本机回环回调端口，且支持手机端二维码与授权码一键跳转授权。

### 2.2 新增实体与复杂度成本评估

| 新增或修改文件 | 具体用途 | 复杂度成本与边界 |
| :--- | :--- | :--- |
| `apps/nsh/plugins/github/manifest.ts` | 插件清单：`id: "github"`, `version: "1.0.0"`, `minHostApiVersion: 4`, `category: "connectors"`, `icon: "code"`, `activation: "startup"`, `provides: ["connector.github"]`，权限 `["storage.secrets", "network.https", "network.lan_room", "linux.exec", "ai.tools", "ai.proactive"]` | 静态声明，零运行时开销 |
| `apps/nsh/plugins/github/contracts.ts` | 定义 `GitHubPluginState`、`GitHubPluginCommand`、`GitHubTriggerRule`、`GitHubTriggerLogEntry`、`GitHubOAuthPendingView` 与 `GitHubConnectorService` | 纯 TypeScript 类型与常量约束 |
| `apps/nsh/plugins/github/runtime/index.ts` | `GitHubPlugin` 生命周期管理、LAN 监听器保活、Service 与语音工具注册、命令串口调度 | 复用生命周期队列模式，与 GitLab 插件同构 |
| `apps/nsh/plugins/github/runtime/client.ts` | `GitHubClient`：实例 URL 解析与 `GET /user` 认证校验 | 仅封装用户身份与连通性验证，常规操作由 `gh` CLI 承担 |
| `apps/nsh/plugins/github/runtime/oauth-device.ts` | Device Flow 状态机（发起 `/login/device/code`、轮询 `/login/oauth/access_token`、`slow_down`/过期/拒绝/取消处理） | 纯状态机加 `AbortController`，无持久后台驻留线程 |
| `apps/nsh/plugins/github/runtime/guest-cli.ts` | `gh` v2.106.1 下载校验、`/usr/local/bin/gh` wrapper、`GH_CONFIG_DIR` 隔离写入与 `github-connector` SKILL 生成 | 复用 `provisionHostStagedGuestCli`，不新增下载协议 |
| `apps/nsh/plugins/github/runtime/commands.ts` | 连接配置保存、凭据清理、连通性测试、Webhook Secret 重置及 OAuth 起止命令处理 | 按命令拆分处理函数，保持单文件内聚可读 |
| `apps/nsh/plugins/github/runtime/webhook.ts` | `X-Hub-Signature-256` 常时间验签、`ping` 与 5 类事件归一化 | 纯函数模块，零副作用，便于独立单测 |
| `apps/nsh/plugins/github/runtime/webhook-handler.ts` | LAN HTTP 路由、验签、去重、自循环过滤、规则匹配及后台 Agent 派发/语音播报 | 单一入站处理器，错误透传真实 `stage/code/reason` |
| `apps/nsh/plugins/github/runtime/matcher.ts` | 仓库/分支通配符匹配、`@mention` 与指令前缀匹配、防循环检测与 Prompt 组装 | 纯匹配与模板构造逻辑 |
| `apps/nsh/plugins/github/runtime/trigger-store.ts` | 规则配置、去重表（上限 500 条、24 小时 TTL）与触发日志（上限 40 条）持久化 | 复用插件 `PluginStorage`，不新建数据库表 |
| `apps/nsh/plugins/github/runtime/state-helpers.ts` | 初始状态读取、端口/公网地址校验及语音工具 `github_recent_triggers` | 收敛校验和默认状态构造 |
| `apps/nsh/plugins/github/ui/` | `SettingsView.tsx`、`ConnectionPanel.tsx`、`OAuthDeviceCard.tsx`、`RulesAndLogsPanel.tsx`、`index.ts`、`logo.png` | 复用 NSH `Controls.tsx` 与 `QrCodeCanvas.tsx` |
| `apps/nsh/scripts/package-plugin.ts`、`i18n/plugins-catalog.ts`、`package.json`、`tests/github-*.node.ts` | 构建期注入 `LOOI_GITHUB_OAUTH_CLIENT_ID`（同 `mail` 插件模式）、注册中英文词条与 `test:github` 专项测试 | 仅增量接入注册点，不修改核心宿主逻辑 |

---

## 3. 认证与账号同步设计（PAT + Device Flow OAuth）

### 3.1 实例地址规范解析（`parseGitHubInstance`）
- 仅接受 `https://` 或 `http://` 协议且不含内嵌凭据、query 或 hash 的实例地址。
- **GitHub.com**：输入为空或 `https://github.com` 时，规范化为 `webBaseUrl: "https://github.com"`、`apiBaseUrl: "https://api.github.com"`、`host: "github.com"`。
- **GHES（自托管企业版）**：如 `https://github.company.com`，规范化为 `webBaseUrl: "https://github.company.com"`、`apiBaseUrl: "https://github.company.com/api/v3"`、`host: "github.company.com"`。

### 3.2 PAT 模式
- 支持 Fine-grained PAT（`github_pat_...`）与 Classic PAT（`ghp_...`）。
- 验证时向 `<apiBaseUrl>/user` 发送 `GET` 请求（携带 `Authorization: Bearer <token>`、`Accept: application/vnd.github+json`、`X-GitHub-Api-Version: 2022-11-28`）。
- 校验通过后提取 `{ id, login, name }`，凭据以 `token` 为键存入 `ctx.secrets`，状态记 `authMethod: "pat"`，并触发 `provisionCliAndSkills` 同步 `gh` CLI。

### 3.3 Device Flow OAuth 模式
- **Client ID 模式（与 [gmail-oauth.ts](../../apps/nsh/plugins/mail/runtime/gmail-oauth.ts) 同构）**：
  - 支持 `clientMode: "default" | "custom"`。
  - `"default"` 模式读取构建期注入的 `process.env.LOOI_GITHUB_OAUTH_CLIENT_ID`（在 `package-plugin.ts` 中通过 esbuild `define` 注入）；若当前构建未预置默认 Client ID，UI 自动默认切换为 `"custom"` 并展示 GitHub OAuth App 配置引导（提示开启 **Enable Device Flow**）。
- **权限预设（Scope）**：
  - `readonly`：`read:user read:org`（只读身份、组织与公开仓库检索）。
  - `repo`（默认）：`repo read:org read:user workflow`（完整仓库读写、PR/Issue 评论与 Actions 工作流操作）。

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> requesting_code: "begin_oauth_device"
  requesting_code --> polling: "获得 device_code / user_code / verification_uri"
  requesting_code --> error: "HTTP/JSON 失败"
  polling --> polling: "authorization_pending / slow_down (+5s)"
  polling --> verified: "换得 access_token 并校验 GET /user"
  polling --> expired: "expired_token 或超时"
  polling --> denied: "access_denied"
  polling --> cancelled: "cancel_oauth / stop() / 重起登录"
  verified --> [*]: "写入 ctx.secrets 并同步 gh CLI"
```

- 所有异常均包装为 `PluginKernelError`（阶段前缀 `github.oauth.*`），完整透传底层阶段、错误码和原因；轮询会话绑定插件生命周期 `AbortController`，停用或重新发起时立即中断。

---

## 4. `gh` CLI 交付与 Agent SKILL 设计

- **版本与校验信息**：
  - `GH_VERSION = "2.106.1"`
  - `GH_DOWNLOAD_URL = "https://github.com/cli/cli/releases/download/v2.106.1/gh_2.106.1_linux_arm64.tar.gz"`
  - `GH_DOWNLOAD_SHA256 = "b661012cb007e5bb27ddc95946c1a4280d266f93af0c99cae7623b7480b72024"`
- **Guest 部署布局**：
  - 复用 `provisionHostStagedGuestCli` 在宿主下载并校验 SHA-256 后，在 Linux guest 解压 `gh_2.106.1_linux_arm64/bin/gh` 至 `/root/.looi-github-tools/gh-2.106.1`。
  - 生成 `/usr/local/bin/gh` 包装脚本，固定导出环境变量：
    - `GH_CONFIG_DIR=/root/.looi-github`
    - `GH_PROMPT_DISABLED=1`
    - `GH_NO_UPDATE_NOTIFIER=1`
  - 当存在有效 Token 时，按 `700` 目录权限与 `600` 文件权限写入 `/root/.looi-github/config.yml`（`git_protocol: https`、`prompt: disabled`、`version: "1"`）与 `/root/.looi-github/hosts.yml`（以 `instance.host` 为键写入 `oauth_token`、`user`、`git_protocol: https`）。
  - 执行 `clear` 命令仅清理 `/root/.looi-github` 凭据目录；插件 `stop`/`uninstall` 时执行 `disable` 清除 `/usr/local/bin/gh`、工具目录与配置目录。
- **Agent SKILL（`skills/github-connector/SKILL.md`）**：
  - 插件生成并注册 `github-connector` SKILL，告知 Agent：`gh` 已在设备内 Linux guest 预配置认证（含 GHES 实例）；跨仓库查询或写入时使用 `--repo <owner/repo>`（GHES 传完整 URL 或 `<host>/<owner>/<repo>`）；遵循全局审批模式；向 GitHub 回复任何 Issue/PR 评论或 Review 时**包含 `<!-- looi-agent -->`** 标记以防自循环。

---

## 5. Webhook 入站监听、验签与事件规则

### 5.1 端点与签名校验
- 默认本地首选端口 `18766`（避开 GitLab 插件的 `18765`），默认路径 `/webhook/github`，随机 Secret 前缀 `ghwh_`（32 字符 hex，存放于 `ctx.secrets`）。
- 验签读取请求头 `X-Hub-Signature-256`：校验格式为 `sha256=<64位十六进制>`，对原始请求体字节使用 `createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")` 计算摘要，随后执行定长逐字节 XOR 比对（兼容无 `crypto.timingSafeEqual` 的 JS 引擎）。验签失败返回 HTTP `401` 并写入 `rejected_auth` 日志。

### 5.2 事件归一化与会话映射（`GitHubEventKind`）

| `X-GitHub-Event` 请求头 | 归一化类型 | 关键字段提取 | 后台会话 ID（`sessionId`） |
| :--- | :--- | :--- | :--- |
| `ping` | 连通探测（不进规则） | `zen`、`hook_id` | 直接返回 HTTP `200` `{ ok: true, status: "pong" }` |
| `pull_request` | `pull_request` | `action`、PR `#number`、title/body、head/base 分支 | `github_<repoHash>_pr_<number>` |
| `issues` | `issue` | `action`、Issue `#number`、title/body | `github_<repoHash>_issue_<number>` |
| `issue_comment`、`pull_request_review`、`pull_request_review_comment` | `comment` | 评论/评审正文、关联 PR 或 Issue 编号、Review `state` | 归属 PR 时复用 `pr_<number>`，归属 Issue 时复用 `issue_<number>` |
| `push` | `push` | `ref` 剥离前缀后的分支名、最多前 8 条提交摘要 | `github_<repoHash>_push_<branch>` |
| `workflow_run` | `workflow_run` | `action`、`status`、`conclusion`、`head_branch`、关联 PR | 若关联 PR 则复用 `pr_<number>`，否则 `workflow_<runId>` |

### 5.3 防循环、规则匹配与错误规范
- **去重**：以 `X-GitHub-Delivery` 为唯一投递 ID（缺失时退化为请求体 SHA-256 摘要），在 24 小时 TTL 内忽略重复投递。
- **防自循环**：命中 `<!-- looi-agent -->` 标记直接忽略；开启 `ignoreSelfActor` 时比对事件 `sender.id` 与 `sender.login`（不区分大小写）。
- **规则扩展字段**：除 `repositoryPattern`、`branchPattern`、`actions`、`requireMentionOrCommand`（默认前缀 `/looi`、`/review`）、`voiceNotify` 外，增加 `workflowConclusions`（如 `failure`）用于过滤 Actions 流水线结论。
- **默认预设规则（3 条）**：
  1. `@Mention or Command (/looi, /review)`（默认开启）：监听 `comment`、`pull_request`、`issue`，要求 `@用户` 或指令前缀触发。
  2. `Auto-review Opened PRs`（默认关闭）：监听 `pull_request`，`actions: ["opened", "reopened"]`，开启语音通知。
  3. `Analyze Failed Workflows`（默认关闭）：监听 `workflow_run`，`actions: ["completed"]`、`workflowConclusions: ["failure"]`，开启语音通知。
- **可定位错误（规则 16）**：全部网络、验签、解析与 guest CLI 故障保留真实 `stage`（如 `github.api.user`、`github.oauth.poll`、`github.webhook.auth`、`github.cli.enable`）、底层 `code`（HTTP 状态码或 `ERR_GITHUB_*`）与可读原因。

---

## 6. UI 信息架构与 Motion Inventory（动态效果清单）

### 6.1 横屏主从双栏设计（`>= 600pt`，对标 `GitLabSettingsView`）
- **左栏（`ConnectionPanel` + `OAuthDeviceCard`）**：
  1. **状态头**：连接状态圆点、当前登录账号与认证模式标签（`OAuth` / `PAT`）、`gh` CLI 状态与下载进度条（复用 `formatCliDownloadProgress`），以及「测试连接」「重装 CLI」「刷新地址」按钮。
  2. **实例与认证卡片**：实例地址输入框（默认 `https://github.com`）；切换 **GitHub OAuth 登录** 或 **PAT 令牌**：
     - **OAuth 模式**：Client 模式切换（默认内置 / 自定义 OAuth Client ID）、Scope 选择（`repo` / `readonly`）；授权中态展示 `QrCodeCanvas` 二维码、`user_code` 大号等宽显示，以及「打开 GitHub 授权」「复制授权码」「取消」按钮。
     - **PAT 模式**：Token 掩码输入框、保存并同步、清除令牌。
  3. **Webhook 入站配置卡片**：首选端口（默认 `18766`）、公网反代地址（可选）、防自循环开关、Webhook URL 与 Secret 复制/显隐/重置，以及 3 步 GitHub Repository → Settings → Webhooks 配置引导。
- **右栏（`RulesAndLogsPanel`）**：
  - 触发规则列表、开关与行内编辑表单（支持 `Workflow Run` 事件与结论过滤输入）；
  - 最近触发日志时间线（展示事件来源、仓库、对象标签、匹配规则、执行结果、`blockedApprovals` 与报错诊断）。

### 6.2 Motion Inventory（动态效果清单）

| 状态变化 | 动效实现与时长 | `reduceMotion`（减少动态效果）处理 |
| :--- | :--- | :--- |
| 认证模式 / Client 模式切换 | 控件背景与文字色阶 `transition-colors duration-150` | `motion-reduce:duration-0`，即时切换 |
| 主/次操作按钮按压反馈 | `transition-transform duration-150 active:scale-[0.97]` | `motion-reduce:active:scale-100`，仅保留背景透明度反馈 |
| 二维码授权卡 / 高级配置 / 规则表单展开 | 条件区块与手风琴切换（`base` 节奏） | 直接显隐，不做滑动过渡 |
| URL / Secret / 授权码复制回执 | 按钮文案即时切换为「已复制」并保持 `1.8s` | 静态文案与色值切换 |
| `gh` CLI 下载与 OAuth 轮询状态 | 内联 `LoadingIndicator` 搭配阶段文案与字节进度 | 降级为纯文本阶段与进度数字刷新 |

---

## 7. 验收标准

1. **单元测试全部通过（`pnpm --filter @super-looi/nsh test:github`）**：
   - 覆盖 `X-Hub-Signature-256` 合法签名、密钥篡改、前缀缺失和错误长度的验签分支；
   - 覆盖 `ping`、`pull_request`、`issues`、`issue_comment`、`pull_request_review`、`push`、`workflow_run` 归一化与 `sessionId` 聚合；
   - 覆盖 Device Flow OAuth 完整轮询周期（含 `authorization_pending`、`slow_down` 退避、`expired_token`、`access_denied`、取消中止）；
   - 覆盖 PAT 登录、GHES URL 解析（`/api/v3`）、`hosts.yml` 生成、`clear`/`disable` 清理、规则通配与防自循环过滤。
2. **独立打包与验签通过**：
   - 运行 `pnpm --filter @super-looi/nsh package:plugin github ...` 成功生成并验签 `github.nshpkg` 与 `manifest.json`。
3. **横屏 UI 与独立审查**：
   - 在横屏浅色与深色主题下截取设置页运行态截图验证布局与对比度；
   - 由独立子 agent 完成代码与架构边界审查后交付。
