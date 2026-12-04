# 邮件连接器插件（Mail Connector Plugin）设计方案

## 1. 背景与目标

围绕 GitHub 里程碑「Mail 插件：先用 Gmail 跑通邮件工作流」，在本期合并完成 **Issue #20**（`feat(mail): 新增 Mail 插件类型与邮件读取接口`）与 **Issue #19**（`feat(gmail): 接入 Gmail 并验证真实账号`），并在统一契约与适配层预留 **Issue #21**（增量游标 `historyId` / `uidValidity` / `lastUid`）接口，避免后续二次破坏性重构。

核心能力目标：
1. **统一 Mail 读取接口（`mail.reader`）**：清晰区分单封邮件（`MailMessageSummary` / `MailMessageDetail`）与邮件线程（`MailThreadSummary` / `MailThreadDetail`），提供按发件人、时间范围、未读状态、邮箱文件夹与关键词的查询能力，以及每封邮件与线程的原邮件定位信息（`MailLocator`，包含 `webUrl` 与 `rfcMessageId`）。
2. **多账号并存与双引擎接入**：
   - **Google Gmail（OAuth 2.0 + PKCE）**：同时支持构建期可选注入的**默认 OAuth Client** 与**用户自定义 Google Cloud OAuth Client**（含自定义 `Client ID` / `Client Secret`、Google Workspace 自定义域名 `hd`、`login_hint`、自定义 Redirect URI / OAuth 端点 / API 基址，以及只读 `gmail.readonly` 或读写 `gmail.modify` 作用域）；支持自动/手动刷新 `refresh_token`、`401` 单飞（single-flight）重试、`invalid_grant` 准确暴露 `reauth_required` 重新登录入口；连接器直连 Gmail REST API 实现检索、MIME/Base64Url/HTML 正文解码、线程聚合与 `mail.google.com` 原邮件定位。
   - **通用自定义邮箱（IMAP / SMTP）**：内置 Gmail 应用专用密码、QQ 邮箱、163 邮箱与自定义服务器预设（支持 TLS / STARTTLS、`imap.id.auto`、Gmail `[Gmail]/...` 文件夹别名与自定义 Webmail 定位模板），通过设备 Linux Guest 中预装的 `himalaya v3.0.0` 执行查询、正文读取与基于 RFC 5322 `In-Reply-To` / `References` 的线程还原。
3. **App 内一次授权，Linux Guest 共用 CLI 与 SKILL**：保持 `HOST_PLUGIN_API_VERSION = 4` 不变，在可选插件 `apps/nsh/plugins/mail/` 中复用 `feishu` / `gitlab` 的设备端隔离模式，启用时按固定版本与 SHA-256 自动下载 `himalaya v3.0.0`（ARM64），生成 `/root/.looi-mail/config.toml` 与自动刷新令牌脚本 `/root/.looi-mail/gmail-token.sh`（`chmod 600/700`），并向 Pi Agent 注册 `SKILL.md` 与 5 个只读双环工具。

---

## 2. 模块边界与复杂度权衡

### 2.1 架构分层

```text
apps/nsh/runtime/plugins/mail-contracts.ts   # 宿主共享纯类型契约（mail.reader）
apps/nsh/plugins/mail/
├── manifest.ts                              # 清单：id="mail", category="connectors", minHostApiVersion=4
├── contracts.ts                             # UI 快照 MailPluginState、命令 MailPluginCommand、导出服务重导出
├── runtime/
│   ├── presets.ts                           # 邮箱预设、账号 slug 归一化、URL 校验、查询语句构造（Gmail & pimdir SEARCH）
│   ├── gmail-oauth.ts                       # PKCE + state、回调解析、token 交换/刷新/吊销、回调 HTML 渲染
│   ├── gmail-client.ts                      # Gmail REST API 客户端、MIME/HTML 解码、线程摘要与原邮件定位
│   ├── guest-cli.ts                         # himalaya v3.0.0 安装、TOML 与 gmail-token.sh 生成、SKILL 与 JSON 执行器
│   ├── imap-client.ts                       # 基于 himalaya --json 的 IMAP 读取、account check、RFC 5322 线程分组
│   ├── account-store.ts                     # SQLite 元数据存储 + CredentialVault (plugin.mail) 密钥读写隔离
│   ├── tools.ts                             # 5 个只读双环工具（voiceTools + taskTools）
│   └── index.ts                             # MailPlugin 主编排：OAuth 回路、单飞刷新、CLI 同步、mail.reader 服务提供
└── ui/
    ├── index.ts                             # mailUiModule 导出
    ├── logo.png                             # 144x144 RGBA 插件图标
    ├── AccountPanel.tsx                     # 左栏：已连接账号列表、Gmail OAuth / 自定义邮箱配置、CLI 状态
    ├── MailExplorerPanel.tsx                # 右栏：邮件/线程检索器、正文阅读与「在原邮箱打开 / 复制原邮件链接」
    └── SettingsView.tsx                     # 横屏双栏独立 Scroll 设置页
```

### 2.2 关键设计取舍与删除测试

| 设计决策 | 选型依据与删除测试 |
| --- | --- |
| 将 `mail.reader` 契约沉淀到 `apps/nsh/runtime/plugins/mail-contracts.ts` | 让后续定时摘要（#21）及其他插件无需耦合具体邮件后端即可通过 `ctx.services.get("mail.reader")` 消费统一邮件/线程能力；保持零运行时依赖，不升级 `HOST_PLUGIN_API_VERSION`。 |
| Gmail OAuth 走「`LanRoomHost` 本地回环 + 剪贴板/手动回调粘贴」双通道 | `LanRoomHost` 在 App 退后台会立即关闭本地端口（守护宿主既有安全不变量）；保留 PKCE `code_verifier` 与 `state` 状态机直到取消或过期，确保真机跳系统 Safari/Chrome 授权切回 App 后，既能自动捕获回环回调，也能在后台断开端口时通过复制回调链接或授权码一键完成换票，绝不出现死胡同。 |
| Gmail OAuth 读取直连 Gmail REST API，同时同步令牌脚本给 `himalaya v3.0.0` | 连接器直接调 Gmail REST API 免去每次语音/UI 检索拉起 Guest 进程的延迟且支持原生 `threadId`、`labelIds` 与精准 `mail.google.com` 定位；同时通过 `/root/.looi-mail/gmail-token.sh` 让 Agent 在 Linux bash 中执行 `himalaya` 时自动续期同一份 OAuth 身份。 |
| IMAP 线程聚合置于 `imap-client.ts` 纯函数 `groupEnvelopesIntoThreads` | 部分自建/传统 IMAP 服务器（含国内常见邮局）未开启 RFC 5256 `THREAD` 扩展；使用 `References` / `In-Reply-To` 并查集结合标准化主题回退分组，可在不增加新依赖的情况下让自定义 IMAP 邮箱具备一致的线程视图。 |

---

## 3. UI 布局与动效清单（遵循 NSH Design Guides）

- **布局结构**：
  - 横屏（`width >= 600`）采用左右双栏独立 `<Scroll>`：左栏 `AccountPanel` 负责账号连接与 CLI 状态，右栏 `MailExplorerPanel` 负责邮件/线程检索、正文预览与原邮件定位。
  - 窄屏回退为单栏垂直 `<Scroll>`。
- **视觉与触控规范**：
  - 全部颜色使用 `theme.json` 语义令牌（`bg-card`、`bg-muted`、`border-border`、`text-foreground`、`text-muted-foreground`、`bg-verified`、`bg-warning`、`bg-destructive`），不硬编码裸色值；
  - 复用 `ActionButton`、`TextField`、`SelectField`、`SwitchRow`、`LoadingIndicator`、`QrCodeCanvas` 与 `Accordion`；所有按钮/行触控高度 `min-h-11`（>= 44pt）。
- **动效清单（Motion Inventory）**：
  - 仅在异步状态切换时展示 `<LoadingIndicator />`（OAuth 换票、测试连接、搜索加载、CLI 安装），按钮与卡片使用 150ms 颜色与透明度按压反馈；所有折叠指南使用 `nsh/base` 原生 `<Accordion>`，遵循系统减少动态效果偏好。

---

## 4. 安全与错误不变量

1. **零敏感信息入快照与 SQLite**：`clientSecret`、`accessToken`、`refreshToken`、`imapPassword`、`smtpPassword`、`codeVerifier` 均不进入 `ctx.storage` 或 `MailPluginState`；密文统一存入 `ctx.secrets`（Rust `CredentialVault` `plugin.mail` 槽位）。
2. **显式失败阶段与底层原因**：OAuth 拒绝、State 校验失败、`invalid_grant`、`401` 刷新失败、`himalaya` 非零退出（含 `account check` 退出码 `3` 的后端明细）均保留原始 `{ stage, code, reason }` 并暴露至状态快照与 UI 诊断框。

---

## 5. 验证策略

1. **邮件插件全链路离线单测**：`pnpm --filter @super-looi/nsh test:mail`
2. **宿主与现有连接器回归**：`pnpm --filter @super-looi/nsh test:plugin-host`、`pnpm --filter @super-looi/nsh test:feishu`
3. **全仓类型检查与构建**：`pnpm --filter @super-looi/nsh typecheck`、`pnpm --filter @super-looi/nsh build`
4. **独立 `.nshpkg` 打包与验签**：通过 `apps/nsh/scripts/package-plugin.ts` 打包 `mail.nshpkg` 与 `manifest.json` 并通过 `nsh verify` 签名校验。
