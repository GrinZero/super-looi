# OpenTelemetry JS v3 全链路追踪改造计划

日期：2026-12-05
目标范围：`packages/looi-runtime`、`packages/nsh-node-compat`、`apps/nsh`（TS 运行时、插件宿主、Linux Guest 容器、Go `looi-cloud`、Rust `VoiceAudio`）

## 1. 背景与目标

早期 `packages/looi-runtime/src/telemetry/langfuse.ts` 采用手写 UUID、手写 OTLP JSON 编码及队列刷盘定时器对接 Langfuse v4，并与 `@openai/agents-realtime`、`@opentelemetry/api`（历史 override 1.9.0）、级联语音、插件体系及下层原生组件（Linux Guest / Go `looi-cloud` / Rust 宿主）存在割裂。

本次改造目标：
1. **引入官方 OpenTelemetry JS v3 SDK**（`@opentelemetry/api@1.10.0`、`@opentelemetry/sdk-trace@3.1.2`、`@opentelemetry/exporter-trace-otlp-http@0.302.0`、`@opentelemetry/otlp-exporter-base@0.302.0`、`@opentelemetry/otlp-transformer@0.302.0`、`@opentelemetry/resources@3.1.2`、`@opentelemetry/core@3.1.2`），彻底替换手搓的 ID 生成、OTLP 序列化、批量队列和定时器刷盘。
2. **双 SpanProcessor 统一汇聚架构**：
   - `LocalObservationSpanProcessor`：同步脱敏并将 Span 开始/结束快照写入本地 SQLite `runtime_observations`，保留结构化 JS 对象以供 App 内 `TaskTraceView` 读取；
   - `BatchSpanProcessor` + `LangfuseNormalizingSpanExporter`（包装官方 `OTLPTraceExporter` / `OTLPExporterBase`）：异步批量导出至 Langfuse v4，遵循其 OTLP `stringValue` 和 `completion_start_time` 编码约定。
   - 在 `MobileRuntime` 启动时注册全局 `TracerProvider` 与 `W3CTraceContextPropagator`，让宿主和第三方库/插件通过标准 `@opentelemetry/api` 创建的 Span 自动进入同一套本地存储与远端上报管线。
3. **打通插件可观测性**：
   - 在 `PluginContext` 上提供 `ctx.telemetry`（`PluginTelemetryCapability`），并在 `.nshpkg` 加载器（`runtimeModules`）与构建脚本（`package-plugin.ts` external）中暴露 `@opentelemetry/api`。
4. **打通 TS 断链与跨边界链路（Linux / Go / Rust）**：
   - **TS 层**：补齐级联语音（`voice.session` -> `cascaded.user_turn` -> `cascaded.asr` -> `cascaded.llm` -> `realtime.tool_call` / `cascaded.tts`，及 `voice.model_download`）、插件 `ai_decide` / `ai_complete` / `backgroundTask`、定时任务 `schedule.precheck`；
   - **Linux 容器**：`ShellRequest` 自动注入 W3C `TRACEPARENT`/`TRACESTATE`，Rust `LinuxShell` 返回分阶段耗时（`engine`、`installMs`、`bootMs`、`execMs`、`cleanupMs`），TS 侧映射为标准 OTel 子 Span；
   - **Go 侧（`looi-cloud`）**：零新增 Go 依赖，透传 `TRACEPARENT`/`TRACESTATE` 到 gRPC outgoing metadata，并在返回结果/错误里附带各步 RPC（`cloud.connect`、`cloud.prewarm`、`cloud.admission`、`cloud.history.turns`、`cloud.history.items`）精确时间戳，由外层插件写入 OTel 子 Span；
   - **Rust 侧（`VoiceAudio`）**：围绕端侧慢操作（SenseVoice 模型加载与解码 `take_local_asr_metrics`、模型下载与 SHA-256 校验耗时 `download_ms`/`verify_ms`）采集阶段计时并由 TS 侧记录为标准 OTel 子 Span，严禁对高频音频帧/IMU/图像帧打 Span。

## 2. 关键架构取舍

| 决策点 | 选型 | 理由与复杂度成本 |
| :--- | :--- | :--- |
| **OTel SDK 形态** | 引入 `@opentelemetry/sdk-trace` + `exporter-trace-otlp-http`（不引 `@opentelemetry/sdk-node`） | 实测打包体积约 66 KB，可在 NSH QuickJS 沙盒（`platform: "browser"`）与 Node 24 双端运行；`@opentelemetry/sdk-node` 强依赖 `async_hooks`/gRPC/Prometheus，与 QuickJS 冲突。 |
| **QuickJS 时间基准修复** | 在 `nsh-node-compat` 的 `polyfills.ts` / `perf_hooks.ts` 补齐 `performance.timeOrigin` 与相对 `performance.now()` | OTel v3 `Span._getTime` 用 `Date.now() - (performance.now() + performance.timeOrigin)` 计算相对时间；原 polyfill 缺 `timeOrigin` 会导致传入历史时间戳时出现 `NaN`。 |
| **Linux / Go / Rust 上报出口** | 单出口汇聚到 JS OTel Provider（原生层只回传阶段时间戳/结构化度量，不另起原生导出器） | 避免多份导出队列、多套密钥脱敏逻辑、容器内网络暴露，并保证所有跨层子 Span 都能在本地 SQLite `TaskTraceView` 中统一展示。 |
| **插件上报接口** | `ctx.telemetry` + 全局 `@opentelemetry/api` 双模式 | 既有与新插件可用简洁且带自动脱敏/错误归因的 `ctx.telemetry`，偏好标准 OTel 生态的插件可直接用 `@opentelemetry/api` 无缝接入。 |
