# GitLab 连接器插件（GitLab Connector Plugin）与 `glab` CLI / SKILL 自动安装方案

## 1. 背景与设计原则

实现 [Issue #47](https://github.com/GrinZero/super-looi/issues/47) 并扩展在插件安装/启用时自动交付官方 `glab` CLI 与 Agent SKILL：

- **Trigger-first 职责分工**：GitLab 连接器插件负责外部事件接收（本地 HTTP Webhook）、Token 验签、去重、防自触发循环过滤、规则匹配、事件标准化与确定性 Session 路由；决策与任务调度直接复用宿主 [`DualLoopAiBus.runBackgroundTask`](../../apps/nsh/runtime/plugins/ai-bus.ts)；GitLab 读/写操作由 Agent 通过设备 Linux Guest 中预装的 `glab` CLI 完成，不重复封装整套 GitLab REST API。
- **设备自包含**：支持 `https://gitlab.com` 与自托管 GitLab 实例。用户在 App 插件页保存一次实例地址与 Personal Access Token（个人访问令牌）后，连接器 API 调用与 `glab` CLI 共用同一授权身份。

---

## 2. 宿主两项最小调整

保持 `HOST_PLUGIN_API_VERSION = 4` 不变，仅完善两处现有基础能力：

1. **放宽 `LanRoomHost` 请求体上限（[`apps/nsh/src/lan_room.rs`](../../apps/nsh/src/lan_room.rs)）**：
   - 将 `MAX_BODY_BYTES` 从 `16 KiB` 提升至 `20 MiB`（`20 * 1024 * 1024`），`BODY_READ_TIMEOUT` 调整为 `30s`，使大型 MR / Push / Pipeline Webhook JSON 可直接经由 `network.lan_room` 本地 HTTP 端口入站。
2. **后台插件泳道跨插件串行排队（[`apps/nsh/runtime/agent/runtime.ts`](../../apps/nsh/runtime/agent/runtime.ts)）**：
   - 将 `AgentRuntime.runPluginBackgroundTask` 的并发报错（`ERR_PLUGIN_BACKGROUND_TASK_BUSY`）改为基于 FIFO Promise 链的跨插件串行排队，并支持等待阶段通过 `AbortSignal` 提前取消及单任务失败后隔离恢复。

---

## 3. `glab` CLI 与 SKILL 默认交付方案

在 [`apps/nsh/plugins/gitlab/runtime/guest-cli.ts`](../../apps/nsh/plugins/gitlab/runtime/guest-cli.ts) 中沿用 `feishu` 插件的设备端 Linux Guest 隔离交付模式：

- **固定版本与 SHA-256 校验**：拉取 GitLab 官方 `v1.135.0` `glab_1.135.0_linux_arm64.tar.gz`（校验和 `00420e2354523f5e587e45ee3b396a545d4cca3ab9f1c04b35b2ef5117c271e9`），提取归档内的 `bin/glab` 至 `/root/.looi-gitlab-tools/glab-1.135.0`。
- **隔离配置目录与 600 权限**：`/usr/local/bin/glab` 封装脚本注入 `GLAB_CONFIG_DIR=/root/.looi-gitlab` 与 `GLAB_CHECK_UPDATE=false`；同步生成的 `config.yml` 强制设为 `chmod 600`，支持自定义端口与子路径部署。
- **双路径 SKILL 自动安装**：
  1. 执行 `glab skills install --global --force`，将官方核心 `glab` SKILL 写入 Linux Guest `~/.agents/skills/glab/SKILL.md`；
  2. 执行 `glab skills get glab` 读取官方 `SKILL.md` 原文，由宿主写入 `ctx.paths.dataDir/skills/glab/SKILL.md`；
  3. 同时写入 Super LOOI GitLab 触发器协作规则到 `ctx.paths.dataDir/skills/gitlab-connector/SKILL.md`，并将两者经 `ctx.ai.useContribution({ skillPaths })` 注册至 Pi Agent。
- **清理机制**：停用（非 `app_shutdown`）或卸载时删除 `/usr/local/bin/glab`、`/root/.looi-gitlab`、`/root/.looi-gitlab-tools`、`/root/.agents/skills/glab` 及宿主 `skills` 目录；仅清除凭据时保留二进制与 SKILL，移除 `config.yml`。

---

## 4. 插件模块架构（`apps/nsh/plugins/gitlab/`）

```text
apps/nsh/plugins/gitlab/
├── manifest.ts                  # 清单：id="gitlab", category="connectors", minHostApiVersion=4
├── contracts.ts                 # UI 快照 GitLabPluginState、指令 GitLabPluginCommand、DAG 服务 GitLabConnectorService
├── runtime/
│   ├── guest-cli.ts             # glab v1.135.0 ARM64 安装、config.yml 生成与双路径 SKILL 提取注册
│   ├── client.ts                # 轻量 REST 客户端（GET /api/v4/user 身份校验与自触发用户识别）
│   ├── webhook.ts               # X-Gitlab-Token 常量时间验签、5 类事件解析、规则匹配、防自触发循环与 Prompt 构建
│   ├── trigger-store.ts         # 基于 PluginStorage 的 500 条/24h 去重缓存、最近 40 条触发日志与规则管理
│   └── index.ts                 # GitLabPlugin 编排：LanRoom Webhook 监听、CLI/SKILL 安装、后台触发、语音播报、1 只读语音工具
└── ui/
    ├── index.ts                 # UI 模块导出（gitlabUiModule）
    ├── logo.png                 # 144x144 RGBA 插件图标
    ├── ConnectionPanel.tsx      # 左栏：CLI/SKILL 状态、实例与 PAT 凭据、Webhook 端点与 3 步配置指南
    ├── RulesAndLogsPanel.tsx    # 右栏：触发规则开关/编辑器与最近触发日志
    └── SettingsView.tsx         # 横屏双栏独立 Scroll 设置页
```

---

## 5. 验证策略

1. **宿主 Rust 与 Agent 队列单测**：`cargo test --manifest-path apps/nsh/Cargo.toml lan_room`、`pnpm --filter @super-looi/nsh test:agent-runtime`
2. **GitLab 插件全链路离线单测**：`pnpm --filter @super-looi/nsh test:gitlab`
3. **回归检查、类型与构建**：`pnpm --filter @super-looi/nsh test:plugin-host`、`pnpm --filter @super-looi/nsh test:feishu`、`pnpm --filter @super-looi/nsh typecheck`、`pnpm --filter @super-looi/nsh build`
4. **插件打包与验签**：通过 `apps/nsh/scripts/package-plugin.ts` 编译并校验 `gitlab.nshpkg` 与 `manifest.json`。
