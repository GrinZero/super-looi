# 飞书连接器插件（Feishu Connector Plugin）与插件内核 v2.1 方案

## 1. 背景与目标

在 Super LOOI 中以一等内置插件形态引入飞书连接器（`feishu`），由 App 直接连接飞书云服务（不依赖开发机进程或公网 Webhook 中转服务器），实现以下目标：

1. **通过飞书驱动 BOT（多模态 + 多轮会话 + 全局审批跟随）**：
   - 私聊消息直接驱动 BOT；群聊仅当 `@机器人` 时驱动 BOT，普通群消息仅存入收件箱供工具查询与提醒评估。
   - 支持文本、富文本（`post`）、图片、文件、音频、视频及交互卡片解析与附件下载；图片直传多模态 LLM 上下文，文件/音视频落盘提供本地路径。
   - 按飞书 `chat_id` 持久化维护多轮会话上下文，支持 `/new` 重置对话。
   - 写操作权限始终跟随 App「设置 -> 任务审批模式」的全局配置：处于 `ask` 时拒绝并向飞书回复原因与设置提示，处于 `local_auto` / `yolo` 时按对应策略执行；执行记录自动进入 App「任务」页。
2. **飞书消息双向收发（语音 + 文字双环统一工具）**：
   - 借鉴官方 `lark-cli` 的工具语义，在后台任务环（`taskTools`）与实时语音环（`voiceTools`）注入 `feishu_list_chats`、`feishu_list_messages`、`feishu_send_message`、`feishu_download_resource`，支持文本、Markdown 卡片、图片与文件自动上传发送以及附件按需下载。
3. **可自定义提示词的智能语音提醒**：
   - 用户可在配置页开关飞书语音提醒，并编辑判断提示词（内置默认规则）。
   - 收到飞书消息时（避开全局免打扰时段），复用当前激活的 LLM 进行单轮 JSON 判定，命中时通过 `VoiceRuntime.speak` 在机器人端主动播报简短口语摘要，并在插件配置页展示最近一次判定结论与原因。

---

## 2. 核心设计取舍与插件微内核 v2.1 扩展

### 2.1 不引入妥协性构造后门：补齐插件微内核 6 项通用能力

不在 `PluginController` 与内置飞书插件之间私传 `vault`、`websocket.connect` 或模型流句柄，而是将缺失的 6 项基础能力沉淀到插件微内核 v2.1 中，使所有连接器与 AI 插件都运行在统一、受权限与 `EffectScope` 约束的标准契约上：

| 扩展能力 | 权限 / 分类 | 设计与生命周期边界 |
| --- | --- | --- |
| `ctx.secrets` | `storage.secrets` | Rust `CredentialVault` 放行受严格字符集约束的 `plugin.<plugin_id>` 命名空间槽位；每个插件仅可读写自身槽位，写入密文自动注册到 `LangfuseTracer` 与 `MobileRuntime.redactSecrets` 全链路脱敏。 |
| `ctx.network.connectWebSocket` | `network.websocket` | 桥接 NSH 原生 `websocket.connect`（支持二进制 `Uint8Array` 帧）；连接自动绑定至 `EffectScope`，插件停用或 App 关闭时自动断开，杜绝僵尸长连接。 |
| `ctx.ai.complete` | `ai.llm` | 面向单轮判断/摘要任务的轻量 LLM 推理接口（支持 `systemPrompt` + `images` + `maxTokens` + `signal`），复用宿主当前激活的模型配置并统一记录观测与脱敏。 |
| `ctx.ai.runBackgroundTask` 增强 + `isQuietHoursNow` | `ai.proactive` | 底层 `AgentRunOptions` 与 `PiTaskRunner` 补齐原生 `images` 多模态输入；`runBackgroundTask` 支持 `sessionId` 会话复用、缺省跟随全局 `approvalMode`、`defaultLanguage` 与 `blockedApprovals` 拦截回执；`speak` 补齐 `respectQuietHours` 透传，`isQuietHoursNow()` 允许插件提前跳过免打扰时段判定。 |
| `ctx.paths` | 无 | 宿主统一注入插件专属 `dataDir`（存放 `SKILL.md` 等）与 `cacheDir`（存放下载媒体附件）。 |
| 连接器分类与服务导出 | `category: "connectors"`<br>`provides: ["connector.feishu"]` | 在 `PLUGIN_CATEGORIES` 增加「消息与连接器」分类；飞书插件通过 DAG 服务注册表导出 `connector.feishu`，供其他插件跨插件复用来发消息与查会话。 |

### 2.2 协议选型：零依赖 `pbbp2` + OpenAPI 直连

- 不打包体积庞大且依赖 Node API 的 `@larksuiteoapi/node-sdk` 或外部 `lark-cli` 二进制；
- 使用约 150 行零依赖纯 TypeScript 实现飞书长连接 Protobuf 帧（`pbbp2.Frame` / `Header`，`SeqID` 与 `LogID` 使用 `bigint` 保真 64 位整数）、分片重组与心跳/ACK；
- 借鉴 `lark-cli` 的“一体化发送 + 自动上传/下载资源 + `SKILL.md`”交互抽象，使用 NSH 原生 `fetch` 与手动构建的 `Uint8Array` `multipart/form-data` 请求体直接对接飞书 OpenAPI（适配移动端 QuickJS 运行时）。

---

## 3. 模块架构与文件布局

```text
apps/nsh/plugins/feishu/
├── manifest.ts                  # 清单：id="feishu", category="connectors", activation="startup"
├── contracts.ts                 # UI 快照 FeishuPluginState、指令 FeishuPluginCommand、DAG 服务 FeishuConnectorService
├── runtime/
│   ├── pbbp2.ts                 # 零依赖 Protobuf wire 编解码、Ping/ACK 构造、分片重组器
│   ├── client.ts                # 飞书 OpenAPI 客户端（token 缓存/续期、ws/endpoint、bot/info、IM 收发、multipart 上传下载）
│   ├── ws-connection.ts         # 长连接状态机（心跳、3 秒内 ACK、500 条去重、指数退避重连、前台唤醒）
│   ├── message-codec.ts         # 多模态入站解析、群 @ 判定、附件落盘、图片转模型入参、Markdown 卡片/图文发送构建
│   ├── voice-alert.ts           # 可自定义提示词的语音提醒 LLM 判定器与默认提示词
│   └── index.ts                 # FeishuPlugin 主编排：路由、串行队列、/new 会话重置、4 个双环工具、SKILL.md
└── ui/
    ├── index.ts                 # UI 模块导出
    └── SettingsView.tsx         # 横屏双栏配置页（连接凭据 / 语音提醒提示词 / 最近消息与测试发信）
```

---

## 4. 飞书开放平台配置清单（真机联调前置）

在飞书开放平台（`open.feishu.cn`）或 Lark（`open.larksuite.com`）创建企业自建应用并发布版本：
1. **应用能力**：添加「机器人」。
2. **权限管理（应用身份）**：
   - `im:message`、`im:message:send_as_bot`（发送与回复消息）
   - `im:message.p2p_msg:readonly`（接收单聊消息）
   - `im:message.group_at_msg:readonly`（接收群聊 `@机器人` 消息；若需对普通群消息做语音提醒与历史读取，额外开通 `im:message.group_msg`）
   - `im:chat:readonly`（获取群列表）
   - `im:resource`（上传/下载图片与文件资源）
3. **事件与回调**：订阅方式选择「使用长连接接收事件」，添加事件 `im.message.receive_v1`。

---

## 5. 验证策略

1. **Rust 密钥槽测试**：`cargo test --manifest-path apps/nsh/Cargo.toml credentials`
2. **内核 v2.1 与 Agent 运行时回归**：`pnpm --filter @super-looi/nsh test:plugin-host`、`pnpm --filter @super-looi/nsh test:agent-runtime`
3. **飞书插件全链路离线单测**：`pnpm --filter @super-looi/nsh test:feishu`（覆盖 `pbbp2`、分片、OpenAPI/multipart、长连接心跳/ACK/去重/重连、多模态编解码、语音提醒判定与插件端到端集成）
4. **全仓类型检查、构建与 UI 测试**：`pnpm --filter @super-looi/nsh typecheck`、`pnpm --filter @super-looi/nsh build`、`pnpm --filter @super-looi/nsh test`
5. **真机横屏联调清单**：写入 `todo.md` 跟踪真机飞书收发、多模态看图、全局审批跟随与语音提醒验证。
