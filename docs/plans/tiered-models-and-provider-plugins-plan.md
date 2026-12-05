# Issue #53 技术方案：三层文本 Agent 模型路由与可插拔 Provider 插件体系

## 1. 目标与边界

本方案实现 [GrinZero/super-looi#53](https://github.com/GrinZero/super-looi/issues/53)（含补充评论 `#issuecomment-7433819256`），将文本 Agent 的模型体系拆分为两层正交架构：

1. **横向能力域隔离（沿用 #41）**：`Voice`（语音实时/级联）、`Decisions`（专用结构化决策接口 `noul / choice / score`）、`Chat`（文本 Agent 运行时）和 `Senses`（视觉感知）各自独立配置与演进，小模型槽位仅承接文本 Agent 内部轻量通用文本调用，不替代 `DecisionModels`。
2. **纵向文本 Agent 解耦（#53 核心）**：
   - **供给池插件化**：将静态硬编码在核心里的 5 家厂商适配器（`openai`、`kimi`、`minimax`、`xiaomi`、`zai`）拆出为可选 `.nshpkg` Provider 插件；核心仅保留通用 `custom`（OpenAI / Anthropic 兼容端点）与动态插件注册表。
   - **运行时三层角色槽位**：将单一全局 `active` 模型拆为 **主模型（`main`）**、**子模型（`subagent`）**、**小模型（`small`）** 三个角色槽位，统一由核心的显式回退（Fallback）解析器、上下文隔离与运行观测（Trace / OTel）承接。

## 2. 新增实体与复杂度成本评估

遵循奥卡姆剃刀与深模块设计原则，仅引入解决职责分离必需的实体：

| 实体 / 模块 | 具体用途 | 复杂度与收益评估 |
| --- | --- | --- |
| `packages/looi-runtime/src/agent/tiered-models.ts` | 定义 `AgentModelTier`、`TierModelBinding`、`TierFallbackPolicy`、严格同凭据类型（禁止跨计费静默切换）的解析器 `resolveTierExecutionPlan` 与用量汇总 `aggregateTaskModelUsage` | 将散落在各处的“找模型 -> 试备选 -> 报错”收口为单处可单测逻辑，消除静默切换计费通道的风险 |
| `packages/looi-runtime/src/agent/core/tool-selector.ts` | 在会话前（`small` 槽位）从全量工具池中按当前用户输入筛选相关工具名集合 | 减少无关工具 Schema 占用的上下文长度与首轮推理成本，单函数可读性强，失败时直接暴露原因或保留主工具集合而不做猜测性降级 |
| `packages/looi-runtime/src/agent/tools/delegate-subtask.ts` | 暴露给主模型的 `delegate_subtask` 工具，在独立内存会话 `SessionManager.inMemory()` 中运行 `subagent` 槽位且禁止递归委派 | 确保子任务仅接收显式传入的必要目标与上下文碎片，不污染主会话历史，也不耗尽主模型配额 |
| `apps/nsh/runtime/plugins/model-provider-contracts.ts` & `model-provider-registry.ts` & `model-provider-helpers.ts` | 定义 Host API v7 的 `ai.model_provider` 权限、`model_providers` 分类、`ModelProviderRegistration` 契约与随插件生命周期自动清理的 `HostModelProviderBroker` | 把厂商认证（API Key / OAuth）、模型列表拉取和 Wire API（`openai-completions` / `openai-responses` / `anthropic-messages`）留在插件内，核心无需维护厂商清单 |
| `apps/nsh/plugins/provider-{openai,kimi,minimax,xiaomi,zai}` | 5 个独立可打包、可验签、可按需安装/卸载的 `.nshpkg` 模型供给插件 | 复用现有 `.nshpkg` 构建、签名与管理后台链路；新用户安装列表只出现真正已安装且兼容的 Provider |
| `apps/nsh/runtime/agent/model-tiers.ts` & `apps/nsh/store-models.ts` | 拆出 `LlmModelManager` 与 `store.ts` 中的三层配置、迁移提示和受影响槽位计算逻辑 | 避免膨胀 `models.ts`（已 800 行）和 `store.ts`（已 3969 行） |
| UI 组件组（`ModelTiersPanel.tsx`、`ModelProviderConnectionPanel.tsx`、`TaskModelUsageCard.tsx`、`ModelProviderPluginSettingsView.tsx`） | 分别承接三层绑定面板、厂商连接面板、任务三级用量汇总与插件内独立设置页 | 遵循单一职责与 <500 行文件上限，让 `ModelsSpaceView` 与 `TasksSpaceView` 保持简洁 |

不引入额外数据库表或中间代理进程；持久化继续复用 Vault JSON（升级到 `v3`）与现有任务 SQLite 记录字段扩展。

## 3. 深模块边界与核心契约

### 3.1 Vault `v3` 无损迁移与兼容

`ModelVaultEnvelope` 升级为 `version: 3`：

```ts
export type AgentModelTier = "main" | "subagent" | "small";

export interface TierModelBinding {
  providerId: string;
  modelId: string;
  authType?: CredentialType;
}

export interface TierFallbackPolicy {
  candidates: TierModelBinding[];
  escalateToMain?: boolean;
}

export interface StoredProviderMetadata {
  providerId: string;
  brandId: string;
  brandLabel?: string;
  channelLabel?: string;
  pluginId?: string;
}
```

- 读取 `v1` / `v2` 时，`parseModelVaultEnvelope` 自动将其 `active`（若存在）回填到 `tiers.main`（必要时可缺省回退），并保留原有顶层 `baseUrl`、`model`、`active`、`conversationId`、`deviceId`、`credentials`、`custom`、`customModelsByProvider` 字段。
- 同时写入 `providerMetadata`，记录历史上绑定过的厂商对应哪一个 `pluginId`（内置仅作迁移索引的 `KNOWN_PROVIDER_PLUGIN_HINTS`）。当该厂商插件尚未安装时，核心能精准识别“已配置但缺插件”，在列表与设置页展示引导安装卡片，并在卸载/禁用插件前精确算出受影响的 `main / subagent / small` 槽位。
- 严格保留原有 `custom` 轻量 OpenAI / Anthropic 兼容通道作为免插件兜底；`provider-*` 插件必须通过宿主注入的 `context.modelProviders.registerProvider(...)` 动态注册进 `ModelProviderCatalogRegistry`。

### 3.2 三层路由、手动覆盖与显式回退契约

1. **角色分配**：
   - `main`：主对话 `AgentRuntime.run` 默认使用（`modelTier: "main"`）。
   - `subagent`：`delegate_subtask` 工具调用创建独立 `SessionManager.inMemory()`，通过 `modelTier: "subagent"` 执行；工具集显式排除 `delegate_subtask` 本身以防递归。
   - `small`：
     - 首轮工具选择 `selectToolsWithSmallModel`（`tool-selector.ts`）；
     - `pi-task-runner.ts` 中注册的 `session_before_compact` 上下文压缩挂钩；
     - `PostTurnScheduleObserver`（`packages/looi-runtime/src/schedule/post-turn-observer.ts`）日程预检；
     - `MemoryDreamScheduler`（`apps/nsh/runtime/agent/memory-dream.ts`）后台记忆整理；
     - `AgentRuntime.completePluginLlm` 默认路由层。
2. **单轮手动覆盖**：用户可在对话输入栏通过 `<Menu>` 指定本轮 `modelOverride`，覆盖自动路由并在 Trace 记录 `routingSource: "manual-override"`。
3. **显式回退与计费隔离**：
   - `resolveTierExecutionPlan` 对 `binding` 检查对应 Provider 是否已注册、认证凭据是否存在，以及若 `binding.authType` 已指明时**严格校验 `credential.type === binding.authType`**，不允许 OAuth 订阅凭据失败后悄然切到按量计费 API Key，也不允许跨厂商静默替换。
   - 仅当用户在该层显式配置了 `TierFallbackPolicy.candidates`（或针对 `subagent`/`small` 显式勾选 `escalateToMain: true`）时才生成备选执行链路。
   - 无可用回退时抛出包含真实 `stage`、`code` 和脱敏 `reason` 的错误（例如“插件未安装”、“凭据类型不匹配”、“上游 HTTP 状态码/错误码”），不吞掉底层错误码。

### 3.3 运行观测与 Token 统计

- `llm-observer.ts` 的 `wrapStreamFnWithLangfuse` 与 `pi-task-runner.ts` 在每次模型请求完成时触发 `onCallRecorded`，记录：
  `{ tier, providerId, modelId, routingSource, usageReported, usage: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens } }`。
- `usageReported` 严格反映 Provider 是否实际返回用量数据；无返回时不编造估算值。
- `AgentTask` 与 `AgentRunResult` 携带 `modelUsage?: TaskModelUsageSummary`（按 `main / subagent / small` 分组汇总及各次调用列表），持久化进 `TaskHistoryStore`，并在任务详情、Overview 卡片及 Trace 面板展示。

### 3.4 Voice TTS 独立性保护（#41）

`apps/nsh/runtime/voice/cascaded/tts.ts` 原先直接调用 `llm-providers.ts` 的 `resolveProviderBaseUrl`。当所有厂商插件均未安装或被卸载时，`Chat` 注册表中不再有静态厂商清单；因此在 `tts.ts` 保留语音侧独立的端点查找映射，避免影响语音模态运行。

### 3.5 OAuth 与 Plugin Bundle 边界

- 卸载厂商代码出核心：`packages/looi-runtime/src/agent/llm-providers.ts` 移除所有 `@earendil-works/pi-ai/providers/*` 导入和 `registerBunOAuthFlows()`。
- 插件打包约束：`apps/nsh/scripts/package-plugin.ts` 使用 esbuild 编译插件 `runtime/index.ts` 且不带 `node_modules` 全量运行时注入。因此 5 个 `provider-*` 插件只使用宿主允许的标准模块（如 `node:crypto`）与全局 `fetch` 实现 OAuth PKCE / Device Code，并与 `apps/nsh/runtime/plugins/model-provider-helpers.ts` 组合；`apps/nsh/runtime/agent/oauth.ts` 去除硬编码的 `providerId === "openai"` 校验，改为委托对应插件提供的 `validateManualCallback`。

## 4. 横屏 UI 信息架构与 Motion Inventory

### 4.1 信息架构（横屏优先）

1. **模型设置页 (`ModelsSpaceView`)**：
   - 仅当存在历史遗留配置但对应插件未安装时，顶部弹出清晰的迁移引导条（带一键安装动作）。
   - 三层角色槽位区（`ModelTiersPanel`）：主模型（Main）、子模型（Subagent）、小模型（Small）各自独立卡片，显示绑定 Provider / 模型 / 认证标签，可跨 Provider 选择或复用同一模型，并支持展开编辑该层的显式回退策略（备选链 + “升级到主模型”开关）。
   - 供给池 Rail & 详情区：左侧仅显示已安装且兼容的 Provider（默认仅 `自定义端点` + 已安装插件）+ 底部 `+ 安装提供商插件` 入口；右侧 `ModelProviderConnectionPanel` 展示当前选中 Provider 的 API Key / OAuth 连接状态、模型拉取与插件卸载受影响提示。
2. **插件管理页 (`PluginsSpaceView` / `PluginsContextBar`)**：
   - 新增“模型供给”分类（`model_providers`）；禁用或卸载模型 Provider 插件前，弹出明确列出受影响槽位（例如“当前被 主模型 / 小模型 使用”）的确认框。
3. **主舞台单轮覆盖 (`MorphableStage` / `App`)**：
   - 输入操作条中提供轻量的单轮模型 `<Menu>`，默认“自动按角色路由”，可显式选定某个已连接模型作单轮覆盖。
4. **任务运行观测 (`TasksSpaceView` / `TaskModelUsageCard` / `TaskTraceView` / `TaskTraceDetails`)**：
   - 任务概览顶部展示三层分组卡片（主 / 子 / 小各自调用次数、主力模型、汇总 Token，均使用 `tabular-nums`）；
   - Trace 时间轴与节点详情明确标注 `tier` 胶囊、Provider、Model 与实测 Token，未返回 Token 时标注“未上报”。

### 4.2 Motion Inventory（动效清单，同步写入 `apps/nsh/DESIGN.md`）

| 触发场景 | 视觉变换与物理规则 | `reducedMotion` 降级 |
| --- | --- | --- |
| 模型/槽位卡片切换高亮 | 采用高对比边框描边与背景色阶渐变（不用左侧竖条），`theme.json` 标准交互过渡 | 立即切换背景与边框，无缩放或位移 |
| 回退策略折叠区展开 | 垂直高度与透明度平滑展开（遵循 `nsh-design-guides` 微交互节奏） | 立即显隐 |
| 迁移提示与受影响槽位告警框 | 标配 `AlertDialog` / 提示条淡入 | 立即呈现 |

## 5. 测试与验收计划

1. **Core 单元与集成测试 (`packages/looi-runtime`)**：
   - `test/llm-providers.test.ts`：Vault `v1`/`v2` -> `v3` 无损迁移、动态插件注册表注册/注销、`custom` 兜底保留。
   - `test/tiered-models.test.ts`：三层绑定解析、单轮手动覆盖、严格认证类型校验（阻止 OAuth 失败静默切到 API Key）、显式回退链路与 `escalateToMain`、无回退时真实 `stage/code/reason` 错误保留、`delegate_subtask` 隔离上下文与防递归、小模型工具筛选与压缩摘要触发、OTel / `modelUsage` 三层分组统计。
2. **NSH Runtime & 插件测试 (`apps/nsh`)**：
   - `tests/agent-runtime.node.ts` & `tests/provider-plugins.node.ts`：插件安装/禁用/卸载计算受影响槽位、迁移引导解析、`OAuth` 委托回调校验、`Voice TTS` 在无聊天插件下正常工作、`package:plugin` + `nsh verify` 验证全部 5 个 `.nshpkg` 插件包签名通过。
3. **横屏 UI 无头测试与双主题真屏截图 (`apps/nsh`)**：
   - `ModelsTieredProbe.tsx` + `ModelsTieredSpace.test.tsx`：横屏 `844x390` 覆盖 Light / Dark 与 `reducedMotion: true` 交互测试。
   - 在原生 NSH 宿主捕获 `models-tiers-{light,dark}.png`、`models-providers-{light,dark}.png`、`models-migration-{light,dark}.png`、`task-usage-trace-{light,dark}.png` 并人工逐张审阅视觉效果。
4. **工程检查与独立审查**：
   - `pnpm lint`、`pnpm typecheck`、全部相关 Node/Vitest 与 Rust UI 测试通过；
   - 派独立只读 `research` 子代理审查 `git diff origin/main...HEAD` 并修复发现的所有问题。
