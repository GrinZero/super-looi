# 五大核心链路性能优化与评估集方案

## 背景与目标

围绕页面切换、MOSS 语音商冷启、OpenAI 实时语音冷启、ASR 级联延迟，以及「用户意图 → 工具调用 → 实际行为」五条核心链路，在不破坏现有功能、零计费预热契约、插件隔离边界与错误透明性（保留真实 `stage` / `code` / `reason`）的前提下，建立可复现的前后对比评估集（Eval Suites），并对热路径与等待链路做数量级优化。

所有语音、音频与意图评估均使用纯软件模拟端口（Mock `VoiceAudioPort` / `VoiceSocket` / Mock 宿主），全程不访问或修改开发机麦克风与扬声器硬件状态。

---

## 核心优化架构与深模块设计

### 1. 页面切换性能（Page Switching, Retained Shell & i18n）

- **O(1) 字典直查与快速插值**：[apps/nsh/i18n/index.ts](../../apps/nsh/i18n/index.ts) 在模块初始化时预展平 `zh-CN` / `en-US` 字典至扁平查找表，无参数 `t(key)` 与常规 `{{var}}` 插值直接 O(1) 命中，跳过 `i18next` 调度与 `@formatjs/intl-pluralrules` 复数规则解析；涉及 `count` 复数、`$t(` 嵌套或复杂格式化时透明回退 `engine.t()`。`pluginTranslator()` 采用同构快速路径，同时缓存 `Intl.DateTimeFormat` / `Intl.NumberFormat` 实例。
- **零阻塞保留页与上下文槽位**：[apps/nsh/ui/RetainedPage.tsx](../../apps/nsh/ui/RetainedPage.tsx) 移除每次切页触发的 160ms 动画及 `motion.reset()` / `motion.play()` 状态抖动，保留首次访问惰性挂载与 `display: flex | none` 滚动/草稿保留。[apps/nsh/ui/ManagementShell.tsx](../../apps/nsh/ui/ManagementShell.tsx) 引入内部 `RetainedContextSlot`，替换 `renderContextPillBar()` 中 7 处破坏性 `<If>` 挂载，并将所有导航徽标与型号汇总扫描提升为单次遍历的 `computed(...)` 信号。
- **视图模型记忆化与切页延迟刷新**：[apps/nsh/App.tsx](../../apps/nsh/App.tsx) 记忆化 `selectableTierModels`；[apps/nsh/store.ts](../../apps/nsh/store.ts) 将 `openSpace(space)` 的同步切换与后台自动刷新解耦（微任务合并 + 3s SWR 冷却，保留显式手动刷新立即触发），并在 `activeSpace` 语音副作用中消除冗余 `stopStandby()` 与跨页误杀预热连接的开销。

### 2. MOSS & OpenAI 实时语音冷启与热路径

- **零计费自动保活预热器**：[apps/nsh/runtime/voice/socket-prewarmer.ts](../../apps/nsh/runtime/voice/socket-prewarmer.ts) 与 [apps/nsh/runtime/voice/runtime.ts](../../apps/nsh/runtime/voice/runtime.ts) 引入可选 `keepWarm` 续热（在 TTL 到期前自动重连裸 WebSocket，失败指数退避，绝不发送 `session.create` / `session.update` 或音频帧，保持零云端计费），并在 `selectProvider()`、`enterStandby()`、`endSession()` 与 `preview()` 中全面接入；同时缓存 MOSS 试听预录 PCM 并与建连并行加载。
- **握手流水线化与无阻塞就绪**：[apps/nsh/runtime/voice/sdk-transport.ts](../../apps/nsh/runtime/voice/sdk-transport.ts) 将 MOSS `session_attached` 后的 `media.configure`、`change_voice`、`session.update` 改为 `Promise.all` 并发写入；[apps/nsh/runtime/voice/live-events.ts](../../apps/nsh/runtime/voice/live-events.ts) 异步发送 MOSS `mic_state` 而不阻塞 `listening` 发布；[apps/nsh/runtime/voice/live-session.ts](../../apps/nsh/runtime/voice/live-session.ts) 与 [apps/nsh/runtime/voice/live-tick.ts](../../apps/nsh/runtime/voice/live-tick.ts) 消除重复 `renderInstructions()`、为手动开麦开启预采集缓冲，并在帧发送路径避免冗余 `ArrayBuffer` 拷贝。
- **音频编解码与管道热路径**：[packages/looi-runtime/src/voice/realtime-protocol.ts](../../packages/looi-runtime/src/voice/realtime-protocol.ts) 为 MOSS 二进制下行音频采用 Prototype Lazy Getter 延迟计算 `pcmBase64`（热路径跳过 Base64 编码），并将 OpenAI 16k→24k 与 48k→24k 重采样替换为比特级精确的定点 `Int16Array` 算法；[apps/nsh/runtime/voice/audio-pipeline.ts](../../apps/nsh/runtime/voice/audio-pipeline.ts) 采用 4 倍展开 `Int16Array` RMS 计算与 O(1) 头指针队列。

### 3. ASR 级联延迟优化

- **流式端点抢跑 LLM（Speculative Turn）**：将 [apps/nsh/runtime/voice/cascaded/preemptive.ts](../../apps/nsh/runtime/voice/cascaded/preemptive.ts) 正式接入 [apps/nsh/runtime/voice/cascaded/session.ts](../../apps/nsh/runtime/voice/cascaded/session.ts) 与 [apps/nsh/runtime/voice/cascaded/turn-runner.ts](../../apps/nsh/runtime/voice/cascaded/turn-runner.ts)。当 `streaming_partial` 达到 `isEndpoint: true` 时在后台抢跑 LLM，且将副作用（工具调用、UI 字幕与 TTS 音频发射）全部门控在终稿校验与插件 Guard / Context 校验之后；命中则毫秒级接管已缓存的流式增量与实时回调，未命中或 Barge-in 时立刻安全中止。
- **零 Tick 等待首帧音频输出**：`onChunkPcm` 直接触发 `flushAudioOutput` 立即向音频端口入队，并在说话/等待 ASR 期间启用 4ms 活跃事件排空节奏，彻底消除首包音频最多 20ms 的定时器空等。
- **分词清洗与配置解析缓存**：[apps/nsh/runtime/voice/cascaded/chunker.ts](../../apps/nsh/runtime/voice/cascaded/chunker.ts) 为纯文本提供 O(N) 无正则快速通道并降低流式边界扫描复杂度；[apps/nsh/runtime/voice/cascaded/asr.ts](../../apps/nsh/runtime/voice/cascaded/asr.ts)、[apps/nsh/runtime/voice/cascaded/tts.ts](../../apps/nsh/runtime/voice/cascaded/tts.ts) 与 [apps/nsh/runtime/voice/cascaded/llm-turn.ts](../../apps/nsh/runtime/voice/cascaded/llm-turn.ts) 去除重复 WAV 缓冲区拷贝，按凭据与配置指纹缓存目标解析与模型适配查找（保留 OAuth 凭证动态刷新），并在会话开启时预热 `pi-ai` 适配器。

### 4. 用户意图 → 工具调用与实际行为

- **确定性双语意图快速路由器**：新增深模块 [packages/looi-runtime/src/agent/core/tool-router.ts](../../packages/looi-runtime/src/agent/core/tool-router.ts)，集成于 [packages/looi-runtime/src/agent/core/tiered-runner-support.ts](../../packages/looi-runtime/src/agent/core/tiered-runner-support.ts) 与 [packages/looi-runtime/src/agent/core/tool-selector.ts](../../packages/looi-runtime/src/agent/core/tool-selector.ts)。针对家居、底座、表情、日程/勿扰、飞书/邮件/日历、GitHub/GitLab、Codex/代码/Shell/文件、网页搜索、记忆/待办、狼人杀及纯闲聊等高频明确意图，直接给出高置信度工具子集（含带界 LRU 缓存与 `alwaysIncludeTools` / `tool_search` 安全兜底），跳过串行小模型网络调用；歧义意图无缝回退至小模型筛选，保持已有 `selectToolsWithSmallModel` 契约完全兼容。
- **任务启动并行化与懒加载**：[packages/looi-runtime/src/agent/core/pi-task-runner.ts](../../packages/looi-runtime/src/agent/core/pi-task-runner.ts) 将子任务工具集构建改为惰性按需创建（仅在真正调用 `delegate_subtask` 时实例化），并将工具选择与 `assembleTurnContext` 改为 `Promise.all` 并发执行，同时缓存工作区目录创建检查。
- **语音任务微任务派发与 Schema 缓存**：[apps/nsh/runtime/voice/task-coordinator.ts](../../apps/nsh/runtime/voice/task-coordinator.ts) 将后台任务启动由 `setTimeout(..., 0)` 改为带取消保护的 `queueMicrotask`；[apps/nsh/runtime/voice/tools/definitions.ts](../../apps/nsh/runtime/voice/tools/definitions.ts) 及各内置工具模块记忆化标准化 Schema 与脱敏器，精简提示词表达以提升首次调用准确率并保留完整错误链。

---

## 评估集清单与一键运行

可通过统一入口一次性运行全部 5 个独立评估集并输出汇总成绩单：

```bash
node scripts/run-perf-evals.mjs
```

| 评估域 | 评估集文件 | 核心覆盖内容 |
| --- | --- | --- |
| 页面切换与 i18n | [perf-navigation.eval.node.ts](../../apps/nsh/tests/perf-navigation.eval.node.ts) | 10k 次 `t()` / `translateMessage` / `pluginTranslator`、`Intl` 缓存、100 轮全空间高频切换、SWR 冷却与手动刷新即时性、复数回退正确性 |
| MOSS & OpenAI 冷启 | [perf-voice-coldstart.eval.node.ts](../../apps/nsh/tests/perf-voice-coldstart.eval.node.ts) | 20s 闲置与 `endSession` 后暖启耗时（模拟 350ms 建连 + 40ms RTT）、100 次本地 `open()`、MOSS 试听重叠加载与缓存复用、5k 帧二进制解析/重采样/RMS 吞吐 |
| ASR 级联延迟 | [perf-asr-cascaded.eval.node.ts](../../apps/nsh/tests/perf-asr-cascaded.eval.node.ts) | 抢跑命中 vs 未命中 Post-ASR 延迟拆解、不匹配/Guard 拦截零工具泄露安全性、1k 句 `SpeechChunker`、10k 次文本清洗、目标解析与 WAV 构帧吞吐 |
| 智能体意图与工具路由 | [eval-intent-tools.test.ts](../../packages/looi-runtime/test/eval-intent-tools.test.ts) | 48 条中英双语意图评估（Recall / Precision / F1 / 纯闲聊误触 / 技能 `read`+`bash` 纳入）、冷热路由延迟对比、`PiTaskRunner` 并发装配耗时 |
| 语音意图到端到端行为 | [eval-voice-intent-behavior.node.ts](../../apps/nsh/tests/eval-voice-intent-behavior.node.ts) | 26 个中英语音端到端业务场景（家居选灯二次引用、底座运动、表情控制、日程/勿扰、任务委派/转向/取消、真实 `stage`/`code` 透明报错与审批拒绝防假成功）+ `queueMicrotask` 派发耗时 |
