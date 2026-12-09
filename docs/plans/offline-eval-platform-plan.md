# Super-LOOI 离线评估体系方案（SOTA Offline Evaluation Platform）

## 1. 背景与现有底座复用

当前仓库已具备完善的可观测性与性能基线底座，但在「单元测试（Mock LLM）」与「单条在线探针（`verify-live`）」之间缺少一层**面向真实生产模块、支持离线确定性回放与统计显著性对比的评估平台**。本方案直接复用仓库现有 6 大机制，不重造轮子：

1. **统一结构化追踪**：[packages/looi-runtime/src/telemetry/local-processor.ts](../../packages/looi-runtime/src/telemetry/local-processor.ts) 与 [packages/looi-runtime/src/telemetry/langfuse.ts](../../packages/looi-runtime/src/telemetry/langfuse.ts) 提供的 `TraceObservation` / `createLangfuseTracer`。
2. **真机诊断导出**：[apps/nsh/runtime/trace-export.ts](../../apps/nsh/runtime/trace-export.ts) 的 `TaskTraceExporter` 输出 `schemaVersion: 1` 脱敏 Trace 包（`MobileTaskTraceExport`），可直接作为离线评估的「Trace 蒸馏（Distillation）」进料口。
3. **LLM 与语音观测器**：[packages/looi-runtime/src/telemetry/llm-observer.ts](../../packages/looi-runtime/src/telemetry/llm-observer.ts)（`wrapStreamFnWithLangfuse`）与 [packages/looi-runtime/src/agent/core/model-resolver.ts](../../packages/looi-runtime/src/agent/core/model-resolver.ts)（`completeSingleTurnLlm`、`resolvePiModelAndStream`）。
4. **核心 AI 决策边界**：
   - 语音旁路记忆提取：`VoiceMemoryObserver`（[apps/nsh/runtime/voice/memory-observer.ts](../../apps/nsh/runtime/voice/memory-observer.ts)）
   - 回合后异步跟进判断：`PostTurnScheduleObserver`（[packages/looi-runtime/src/schedule/post-turn-observer.ts](../../packages/looi-runtime/src/schedule/post-turn-observer.ts)）
   - 夜间记忆整理：`MemoryDreamScheduler`（[apps/nsh/runtime/agent/memory-dream.ts](../../apps/nsh/runtime/agent/memory-dream.ts)）
   - 主 Agent 多步执行：`PiAgentExecutor`（[packages/looi-runtime/src/agent/core/pi-executor.ts](../../packages/looi-runtime/src/agent/core/pi-executor.ts)）
   - 语音实时指令与工具执行：`voiceInstructions` + `createVoiceToolDefinitions`（[apps/nsh/runtime/voice/prompts.ts](../../apps/nsh/runtime/voice/prompts.ts)、[apps/nsh/runtime/voice/tools/definitions.ts](../../apps/nsh/runtime/voice/tools/definitions.ts)）
5. **现有五大性能基准入口**：[scripts/run-perf-evals.mjs](../../scripts/run-perf-evals.mjs) 与 [docs/plans/perf-100x-optimization-and-evals.md](perf-100x-optimization-and-evals.md)，可通过统一 CLI `pnpm eval perf` 桥接调用。
6. **可选本地 Langfuse 服务**：[docker-compose.langfuse.yml](../../docker-compose.langfuse.yml) 提供的自托管 Langfuse OTLP 与 Public API v2。

---

## 2. 模块边界设计（Codebase Design）

对比三种接口方案：

| 方案 | 优点 | 缺点 | 结论 |
| --- | --- | --- | --- |
| **A. 根目录单体脚本** | 初期文件少 | 无法纳入 `tsc` / `pnpm typecheck`，与 NSH 运行时类型脱节，统计/评分逻辑无法复用 | 舍弃 |
| **B. 全部塞入 `packages/looi-runtime`** | 不用新建包 | 强行让底包反向依赖 `apps/nsh/runtime`（破坏单向依赖）且污染 App 生产构建 | 舍弃 |
| **C. 双层零污染架构（采用）** | `@super-looi/eval` 专注通用引擎；`apps/nsh/evals` 仅以 `devDependencies` 接入测试真实 NSH 运行时；App 生产代码零引用 | 需要维护一个轻量子包 `packages/looi-eval` | **采用** |

三层目录职责：
- **`packages/looi-eval`（`@super-looi/eval`）**：纯 TypeScript 评估引擎，零新增第三方依赖。负责数据集加载与校验、统计引擎（`pass@k`、`pass^k`、Wilson 95% CI、Exact McNemar 检验、配对 Bootstrap CI）、三层评分器（确定性规则 + 熔断检查 + 可选校准 LLM-as-a-Judge）、内容寻址录制/回放网关（`EvalModelGateway` + `CassetteStore`）、通用套件（`post-turn-followup`、`agent-trajectory`）、`TaskTraceExporter` 蒸馏器（含 PII 隐私扫描）、Langfuse v2 数据集同步客户端，以及终端/Markdown/离线 HTML 看板渲染。
- **`apps/nsh/evals/`**：极薄的 NSH 业务适配器（`voice-memory`、`memory-dream`、`voice-intent`）、全量注册表与统一 CLI（`run` / `compare` / `distill` / `validate` / `list` / `perf`）。
- **`evals/`**：受 Git 版本控制的黄金评估集（`evals/datasets/*.jsonl`）与脱敏回放磁带（`evals/cassettes/golden-replay.json`），以及忽略入库的本地运行报告目录（`evals/runs/`）。

---

## 3. 五大 AI 离线评估套件与指标体系

| 套件 ID | 直接驱动的生产模块 | 隔离环境 | 核心确定性断言与关键不变量 |
| --- | --- | --- | --- |
| `voice-memory` | `VoiceMemoryObserver` + `readNumberedMemoryLines` | 临时 `stateDirectory` | JSON 解析合法；闲聊/重复/注入用例严格 `changed=false`；未涉及行原样保留；精准 `replace`/`remove`/`add` 编号索引操作 |
| `post-turn-followup` | `PostTurnScheduleObserver` + `SqliteRuntimeStore` + `ScheduleEngine` | 内存 SQLite + 冻结时钟 | 4 道门禁短路（`observed=false` 且 0 LLM 调用）；`shouldFollowUp` 二分类 Precision / Recall / F1；`check_only` + `agent_inferred` 策略及 `dedupeKey` 准确度 |
| `memory-dream` | `MemoryDreamScheduler` + `PiAgentExecutor` + `createMemoryTool` | 临时记忆目录 + 内存 SQLite | 核心事实零丢失；SHA-256 指纹校验稳定文件零误改（克制性）；过期事实清理；Markdown 相对链接全部可达 |
| `agent-trajectory` | `PiAgentExecutor` + 声明式工具桩 | 临时工作区沙箱 | 工具调用序列与参数约束；**反假成功**（需行动任务不可 `toolCallsCount=0` 空口宣称完成）；**错误透明性**（保留真实 `stage`/`code`/`reason`，禁止伪造超时）；审批拒绝遵循；多轮 Prompt Cache 工具前缀稳定 |
| `voice-intent` | `voiceInstructions` + `createVoiceToolDefinitions` + `HomeRuntime` + `ScheduleEngine` + `VoiceTaskCoordinator` | 模拟 HA / 底座 / 表情 / 插件宿主 | 多轮工具闭环后校验**模拟世界终态**（设备开关亮度、SQLite 日程/勿扰规则、后台任务委派边界）；失败注入下拒绝虚假播报；口语表达卫生（无 Markdown / 无下划线直读） |

---

## 4. 统计学与三层评分设计（SOTA 核心）

1. **多轮采样的无偏指标**：
   - **`pass@k`**（能力上限）：$1 - \prod_{i=0}^{k-1} \frac{n - c - i}{n - i}$，衡量至少成功一次的能力边界。
   - **`pass^k`**（生产可靠性）：$(c / n)^k$，参考 τ-bench，衡量连续 $k$ 次都稳定成功的生产可用度。
   - **Wilson 95% 置信区间**：避免小样本下正态近似越界。
   - **分切片报告（Slice Metrics）**：按用例 `tags` 自动拆解中文/英文、高频常规/边界对抗、各业务子域的通过率与延迟分位数（P50 / P95 / P99）。
2. **A/B 对比与统计显著性**：
   - 使用对数阶乘计算的 **Exact Two-Sided McNemar Test**（精确双侧麦克尼马尔检验），判断配对失败-成功翻转是否显著（$p < 0.05$）。
   - 使用固定种子的 **Paired Bootstrap CI**（2000 次重采样）估算加权分数差值的 95% 置信区间。
   - 可配置回归门禁：全局通过率跌幅上限、分数跌幅上限、关键（`critical`）熔断违规清零、McNemar 显著退化拦截。
3. **三层评分体系**：
   - **Tier A 确定性检查**：正则匹配/禁用词、集合 Precision/Recall/F1、工具调用序列与参数断言、SHA-256 文件快照校验、模拟世界终态校验。
   - **Tier B 关键熔断门（Critical Gate）**：凡标注 `critical: true` 的规则（如禁止假成功、错误透明、防误删记忆、PII/密钥零泄露）一旦失败，该 Trial 直接判负。
   - **Tier C 可选校准 LLM-as-a-Judge**：默认关闭（保障零裁判波动），仅在传入 `--judge` 且样本声明 `rubric`（0 / 0.5 / 1 三档锚点）时介入，且解析/请求失败透明保留错误，不静默放行。

---

## 5. 数据飞轮与可选 Langfuse 联动

- **Record / Replay 确定性磁带**：请求规范化计算 SHA-256 键存入 `CassetteStore`（[packages/looi-eval/src/gateway.ts](../../packages/looi-eval/src/gateway.ts)），`replay` 模式实现 0 外部请求、毫秒级复现；`live` 模式支持 `--record` 录制新磁带并自动脱敏密钥。
- **Trace 蒸馏（`Trace -> Eval Case`）**：`eval distill` 解析 `TaskTraceExporter` 导出的诊断 JSON，自动识别 `post-turn-followup`、`voice-intent`、`agent-trajectory` 样本草稿，并强制运行 **PII/密钥风险扫描**（邮箱、手机号、IPv4、本地用户路径、Bearer/API Key）。
- **Langfuse 联动（可选）**：开启 `--langfuse` 时，复用 `createLangfuseTracer` 上报每条 Trial 的 Span，并通过 Langfuse Public API v2 同步创建 Dataset、Dataset Items、Dataset Run Items 与数值型 Score。

---

## 6. 常用命令与验收标准

```bash
pnpm eval validate                                      # 校验全部 80 条黄金样本与 PII 扫描
pnpm eval run --mode replay                             # 全量 80 条离线确定性回放并输出成绩单
pnpm eval run --mode replay --md out.md --html out.html # 生成 PR 报告与交互式离线 HTML 看板
pnpm eval compare --baseline a.json --candidate b.json  # A/B 统计显著性对比与回归门禁检查
pnpm eval distill --trace .looi-traces/xxx.json         # 将真机/模拟器 Trace 包蒸馏为评估样本草稿
pnpm eval perf                                          # 桥接运行 scripts/run-perf-evals.mjs 五大性能评估
```

验收门槛：`pnpm build`、`pnpm typecheck`、`pnpm lint`、`pnpm check:guards`、`pnpm check:arch`、`pnpm --filter @super-looi/eval test`、`pnpm --filter @super-looi/nsh test:offline-evals`、`pnpm eval validate` 与 `pnpm eval run --mode replay` 全部通过。
