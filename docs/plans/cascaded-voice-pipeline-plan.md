# 低成本级联语音方案（Cascaded Voice Pipeline）实施计划

制定日期：2026-11-30（Asia/Shanghai）。

关联调研：[端侧门控与级联调研](../cascaded-voice-pipeline-research.md)。
参考实现：[`ccch1mneyyy/dsh-Go`](https://github.com/ccch1mneyyy/dsh-Go/tree/1b0da96a8a0163a45160c7fc55faf8d8e578c01f)（固定提交 `1b0da96a8a0163a45160c7fc55faf8d8e578c01f`）。

## 1. 已拍板的 7 项核心决策

本计划旨在让用户无需额外购买昂贵的 Realtime API（实时语音接口）额度，直接使用手机端侧语音引擎与已有的文本 LLM（大语言模型）订阅/密钥即可进行低延迟语音对话。所有产品能力均由手机 App 自身承载并直连目标云服务，不引入开发机中转或外部桥接进程。

| 序号 | 决策维度 | 最终拍板方案 |
| --- | --- | --- |
| 1 | **产品入口形态** | 作为与 `doubao`、`moss`、`openai` 并列的第 4 个语音模式（`cascaded`）。切入后开箱自动选定默认链路，设置面板下方展开「识别 / 对话模型 / 发声」3 个轻量覆盖槽位。 |
| 2 | **ASR（自动语音识别）路线** | 对齐 `dsh-Go` 双轨方案：<br>1）端侧离线主精识：`SenseVoiceSmall INT8`（约 241 MB，ModelScope 魔搭镜像按需下载 + 90 s 闲置卸载）；<br>2）云端识别槽位：支持 OpenAI 兼容 `/v1/audio/transcriptions` 端点；<br>3）可选端侧流式旁路：`sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20`（4 个裸文件约 198 MB 免解压，解码队列上限 50 帧／1 s 溢出丢新帧防拖延），专职实时字幕上屏与播音中 ≥4 字快断，最终提交 LLM 仍以精识结果为准。 |
| 3 | **TTS（语音合成）路线** | 优先复用已有模型凭据的低价云端 TTS：<br>1）**小米 MiMo**：`mimo-v2.5-tts`（`POST /v1/chat/completions` + `audio: { format: "wav", voice }`，返回 base64 WAV，同时适配普通按量与 Token Plan）；<br>2）**OpenAI**：`gpt-4o-mini-tts`（`POST /v1/audio/speech` + `response_format: "pcm"` 原生直出 24 kHz mono PCM16LE）；<br>3）**自定义兼容端点**：OpenAI 兼容 `/audio/speech`；<br>4）**零成本兜底**：未配置任何付费 TTS 时自动回退系统原生 TTS（iOS `AVSpeechSynthesizer` / Android `TextToSpeech`）；v1 不引入端侧神经 TTS；`speak({ verbatim: true })` 逐字播报直接送 TTS 绕过 LLM。 |
| 4 | **端侧门控、打断与原生引擎** | v1 同步升级双端 `sherpa-onnx` 与 ORT（ONNX Runtime 推理引擎），脱离当前 iOS `v1.12.26` 绑定的 `onnxruntime 1.17.1`（不支持 ONNX IR10）并避开 ORT `1.23.2` 在骁龙 8 Elite + Android 16 的 `SIGILL` 闪退。<br>内置 `Silero VAD v6.2` + `Smart-Turn v3.2 int8`（最近 8 s Whisper Mel 梅尔频谱特征语义判停）+ 300 ms Pre-roll（前置环形缓冲）+ 400 ms AEC（回声消除）收敛窗 `SETTLE_MS` + 三档停顿（快 `0.2 s` / 适中 `0.6 s` / 耐心 `1.2 s`，封顶 `3 / 3.5 / 5 s`）+ `NativeTrial` 首次推理崩溃熔断降级纯能量门；实现两段式打断（−12 dB Ducking 压低音量 + 1.6 s 超时或流式 ≥4 字快断 + 附和/停机词表 + 精确回写已听截断位置）。 |
| 5 | **前台对话 LLM 协同** | 默认复用 [models.ts](../../apps/nsh/runtime/agent/models.ts)（`LlmModelManager`）当前激活的模型与凭据，前台语音调用时关闭或压低思考（reasoning）档位以降低 TTFT（首字响应延迟）；同时允许在级联设置里覆盖指定一个独立快模型（如 Flash 模型）。复杂长任务仍通过 `run_agent_task` 委托后台主 Agent。 |
| 6 | **双模型下载与首启引导** | 端侧 SenseVoice（~241 MB）与流式 Zipformer（~198 MB）作为两张独立卡片按需下载；有可用云端 ASR Key 时未下模型可直接开聊，无云端 ASR Key 时引导下载 SenseVoice；流式字幕始终为可选增强，不阻塞通话启动。 |
| 7 | **推进节奏与双端顺序** | 先执行 Step 0 构建与外部接口前置核查，随后按 **iOS 优先横屏真机闭环 → Android 原生与真机对齐** 顺序分步实施。 |

### 已锁定的端侧模型与校验资产清单

| 模型用途 | 文件清单与字节数 | 固定 SHA-256 校验值 | 来源说明 |
| --- | --- | --- | --- |
| **随包内置门控**：<br>开口检测 VAD | `silero_vad.onnx` | `1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3` | `snakers4/silero-vad` v6.2（提交 `be95df91`），随原生构建缓存内置 |
| **随包内置门控**：<br>语义判停 | `smart-turn-v3.2-cpu.onnx` | `2bb026316b14a660486a75b1733cd3fbab8c2fd0314dc9af7be49f8cca967e4f` | `pipecat-ai/smart-turn-v3`（提交 `f766f81d`），ONNX IR10 格式 |
| **按需下载精识**：<br>SenseVoiceSmall INT8<br>（合计 ~241 MB） | `model.int8.onnx`（239,233,841 B）<br>`tokens.txt`（315,894 B）<br>`silero_vad.onnx`（1,807,522 B） | `c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51`<br>`f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc`<br>`a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28` | ModelScope `pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue`（`73eca476`）与 `pengzhendong/silero-vad` `v4/`（`370539c7`），支持 Range 续传 |
| **按需下载旁路**：<br>流式 Zipformer<br>（合计 198,270,793 B） | `encoder-epoch-99-avg-1.int8.onnx`（181,895,032 B）<br>`decoder-epoch-99-avg-1.int8.onnx`（13,091,040 B）<br>`joiner-epoch-99-avg-1.int8.onnx`（3,228,404 B）<br>`tokens.txt`（56,317 B） | `8fa764187a261844f859d7143ebaa563af5d10adfece4c18a8f414c88cba2a9b`<br>`1a70c593d71e53f023f5f55b0b4cfff5055abb786ee3992e5f63dc2e273cc4fa`<br>`1ed689c5ed19dbaa725d9d191bb4822b5f4855a39e1ffd28cbc1f340d25b2ee0`<br>`a8e0e4ec53810e433789b54a5c0134a7eaa2ffca595a6334d54c00da858841d3` | `csukuangfj/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20`（`98590b7e`），4 文件按字节校验，可选优先镜像 |

---

## 2. 目标架构与文件级模块划分

### 2.1 系统数据流与接缝（Seam）

```text
VoiceRuntime (apps/nsh/runtime/voice/runtime.ts)
  ├── LiveVoiceSession        [现有 Realtime 通道：doubao / moss / openai]
  └── CascadedVoiceSession    [新增级联通道：cascaded]
        │
        ├── 1. 原生音频与神经门控 (Rust VoiceAudio + ORT/Sherpa 后台线程)
        │     ├── 16 kHz PCM16LE 采集 + 硬件 AEC + 300 ms Pre-roll + 400 ms SETTLE_MS
        │     ├── Silero VAD v6.2 (开口检测) + Smart-Turn v3.2 (8 s Mel 特征语义判停)
        │     ├── NativeTrial 崩溃熔断 → 自动退回自适应能量门 EnergyGate
        │     └── 旁路流式识别 (StreamingAsrRunner, 50 帧/1 s 有界队列) → 实时字幕与 ≥4 字快断
        │
        ├── 2. 精识转写与两段式打断 (CascadedVoiceSession + AsrBackend)
        │     ├── 播音期开口 → 原生侧瞬时 Ducking (−12 dB)，1.6 s 超时或流式 ≥4 字触发快断
        │     ├── 1.6 s 内结束短句 → turn-words.ts 判定 (附和词恢复音量 / 停机词静音 / 正文发下轮)
        │     └── 精识后端：端侧 SenseVoiceRunner (90 s 空闲卸载) 或 OpenAI 兼容云端 ASR
        │
        ├── 3. 插件前置钩子与文本对话大脑 (零抢跑竞态)
        │     ├── 同步串行：evaluateVoiceUserTurn → assembleVoiceTurn
        │     ├── 复用 LlmModelManager + pi-ai 流式输出 (关/降 reasoning) + 上轮截断位置附注
        │     └── 共享 VoiceTools (从 @openai/agents-realtime 解耦的家居/本体/日程/后台任务工具)
        │
        └── 4. 分句合成与单流无缝播放 (SpeechChunker + TtsBackend + VoiceAudioPipeline)
              ├── 1.2 s 未出字播放柔和正弦思考提示音 (E5/B5, −20 dBFS)
              ├── SpeechChunker (首片满 8 字遇逗号/冒号/句末即切；后续 120~300 字；并发预取 ≤2)
              ├── speak(verbatim: true) 跳过 LLM 直接送入 TTS
              └── MiMo / OpenAI / 自定义 HTTP / 系统 TTS → 复用 24 kHz VoiceAudioPipeline & chunkId 账本
```

### 2.2 架构取舍原则与模块边界

- **接缝设在 Session 层而非协议适配层**：不强行将级联伪装成 `RealtimeProtocolAdapter`（[realtime-protocol.ts](../../packages/looi-runtime/src/voice/realtime-protocol.ts)），否则需要构造伪造 WebSocket 帧并经过 `NativeRealtimeTransport` 拆包，毫无收益。由 [runtime.ts](../../apps/nsh/runtime/voice/runtime.ts) 通过统一的 `VoiceSession` 接口调度 `LiveVoiceSession` 或 `CascadedVoiceSession`。
- **单文件复杂度守恒**：所有新增源文件按职责拆细，单文件控制在 500 行以内，不把庞大状态机塞进已有文件（如将级联设置表单单独拆出，不膨胀 [VoiceSpaceView.tsx](../../apps/nsh/ui/VoiceSpaceView.tsx)）。

### 2.3 新增与修改文件清单

| 分层 | 文件路径（相对仓库根） | 状态 | 职责说明 |
| --- | --- | --- | --- |
| **Session 接缝与共享工具** | `apps/nsh/runtime/voice/session.ts` | 新增 | 定义 `VoiceSession` 契约（`open`/`dispose`/`mute`/`interrupt`/`enqueueNotice`/`cancelNotice`/`updateContextNote`/`updatePluginContext`/`updatePluginVoiceTools`/`holdIdleFor`） |
| | `apps/nsh/runtime/voice/tools/definitions.ts` | 新增 | 从 [tools/index.ts](../../apps/nsh/runtime/voice/tools/index.ts) 剥离工具 schema、执行器、`guardVoiceTool`、错误结构化与密钥脱敏；Realtime 与 Cascaded 共用 |
| | [tools/index.ts](../../apps/nsh/runtime/voice/tools/index.ts) | 修改 | 改为调用 `definitions.ts` 并包装成 `@openai/agents-realtime` `tool()` |
| | [runtime.ts](../../apps/nsh/runtime/voice/runtime.ts) | 修改 | 持有 `VoiceSession` 抽象，依据 `providerId === "cascaded"` 创建 `CascadedVoiceSession`，注入 `LlmModelManager` 解析能力与凭据存储 |
| | [credentials.ts](../../apps/nsh/runtime/voice/credentials.ts) | 修改 | 扩展 `cascaded` 模式配置（ASR 模式/云端地址与密钥、LLM 覆盖模型、TTS 来源/音色/自定义端点、停顿档位、流式字幕开关） |
| **原生 Rust 构建与音频引擎** | [prepare-sherpa-kws.mjs](../../apps/nsh/scripts/prepare-sherpa-kws.mjs) | 修改 | 升级双端 `sherpa-onnx` 与 `onnxruntime` 版本；增加 `silero_vad.onnx` 与 `smart-turn-v3.2-cpu.onnx` 拉取与 SHA-256 校验 |
| | [build.rs](../../apps/nsh/build.rs) | 修改 | 绑定升级后的双端库、暴露门控模型路径环境变量，确保 iOS/Android 链接新版 `onnxruntime` 符号不冲突 |
| | `apps/nsh/src/audio/gate.rs` | 新增 | 实现 `TurnGate`、`EnergyGate`（自适应噪声底与迟滞）、`NeuralGate`（`Silero VAD v6.2` + `Smart-Turn v3.2` + `WhisperMel`）、`NativeTrial` 崩溃熔断 |
| | `apps/nsh/src/audio/asr.rs` | 新增 | 封装 `SenseVoiceRunner`（离线推理 + 90 s 闲置释放实例）与 `StreamingAsrRunner`（50 帧/1 s 有界队列溢出丢新帧） |
| | [audio.rs](../../apps/nsh/src/audio.rs)、[ios.rs](../../apps/nsh/src/audio/ios.rs)、[android.rs](../../apps/nsh/src/audio/android.rs) | 修改 | 新增 `CaptureMode::CascadedCall`（门控切割语音段 WAV + 旁路 PCM）、播放节点增益 Ducking（`set_playback_gain`）、原生系统 TTS 播报与停播桥接 |
| **级联运行时** | `apps/nsh/runtime/voice/cascaded/session.ts` | 新增 | `CascadedVoiceSession` 主状态机：全生命周期管理、`turnId` + `AbortController` 取消树、两段式打断、已听位置截断与回写 |
| | `apps/nsh/runtime/voice/cascaded/turn-words.ts` | 新增 | `overWords(text)` 词表判定（`backchannel` / `stop` / `speech`，覆盖中英叠词） |
| | `apps/nsh/runtime/voice/cascaded/chunker.ts` | 新增 | Markdown 口播清洗、`SpeechChunker`（首句 ≥8 字逗号/冒号切分，排除数字内标点；后续 120~300 字）、24 kHz 正弦思考提示音生成 |
| | `apps/nsh/runtime/voice/cascaded/llm-turn.ts` | 新增 | 对接 `LlmModelManager` 与 `@earendil-works/pi-ai` 的流式对话与多轮工具循环（前台禁用/压低 reasoning） |
| | `apps/nsh/runtime/voice/cascaded/asr.ts` | 新增 | 统一 `AsrBackend`：端侧 `SenseVoiceRunner`（含空载自动唤醒）、OpenAI 兼容云端 `/v1/audio/transcriptions`、可选 `StreamingAsrRunner` 字幕订阅 |
| | `apps/nsh/runtime/voice/cascaded/tts.ts` | 新增 | 统一 `TtsBackend`：小米 MiMo（`/v1/chat/completions` base64 WAV 解头与重采样）、OpenAI（`/v1/audio/speech` `pcm`）、自定义兼容端点、原生系统 TTS 兜底；并发预取上限 2 |
| | `apps/nsh/runtime/voice/cascaded/model-manager.ts` | 新增 | 双模型下载、断点续传（`.part` + Range）、30 s 停滞超时、SHA-256 校验、同文件系统 `staging` 原子替换与磁盘空间检查 |
| **UI 与 Store** | [doubao-voices.ts](../../apps/nsh/ui/doubao-voices.ts) | 修改 | `VOICE_PROVIDERS` 增加 `"cascaded"`，补充小米 MiMo / OpenAI TTS 预设音色列表 |
| | `apps/nsh/ui/CascadedVoiceSettings.tsx` | 新增 | 级联三槽位设置（ASR / LLM 覆盖 / TTS）、停顿档位选择器、SenseVoice 与流式 Zipformer 两张独立下载卡片及进度展示 |
| | [VoiceSpaceView.tsx](../../apps/nsh/ui/VoiceSpaceView.tsx)、[store.ts](../../apps/nsh/store.ts) | 修改 | 接入 `cascaded` 模式开关、实时旁路字幕渲染与打断状态反馈 |

---

## 3. 分阶段实施计划（Step 0 → Step 6）

### Step 0：构建与外部接口前置核查（动手改代码前必跑）

在本次前置核查中已发现一个必须先核清的构建事实：`k2-fsa/sherpa-onnx` 最新 `v2.0.3`（2026-11-22 发布）脚本已将双端 `onnxruntime` 升至 `1.28.2`，但其 GitHub Release 资产命名与旧版 `v1.12.26` 的 `ios-no-tts.tar.bz2` 不同（前 3 页未出现旧命名）。因此 Step 0 先完成 3 项核查并锁定版本号：

1. **锁定 `sherpa-onnx` 与 ORT 升级版**：核查 `k2-fsa/sherpa-onnx`（`v1.13.4+` 至 `v2.0.3`）官方 Release 中 iOS 静态 XCFramework（含真机 `arm64` 与模拟器 `arm64/x86_64`）与 Android `jniLibs` 的精确资产 URL、SHA-256、内置 ORT 版本（要求 ≥ `1.27.0` 以同时支持 `smart-turn v3.2` 的 IR10 并修复骁龙 8 Elite SME `SIGILL`），以及 Rust 直接经 `OrtGetApiBase()` 调用已有 `libonnxruntime` 跑 `smart-turn-v3.2-cpu.onnx` 的链接兼容性（确保单 ABI 仅打包一份 ORT）。
2. **用真实凭据实测 MiMo / OpenAI TTS 接口**：验证小米 MiMo 普通 API Key 与 Token Plan Key 调用 `POST /v1/chat/completions`（`model: "mimo-v2.5-tts"`）时实际返回的 WAV 头采样率、字节序与 10 字首句耗时；验证 OpenAI `gpt-4o-mini-tts` 使用 `response_format: "pcm"` 的流式首包延迟。
3. **验证模型国内下载可达性**：确认 ModelScope `pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue` 校验码一致性与 Range 续传响应，以及端侧流式 Zipformer（4 文件）在国内环境的可达源策略。

**完成标志**：形成准确的 `sherpa-onnx` 版本与 SHA-256 锁定表、MiMo WAV 采样率实测参数、ModelScope 下载源实测结论。

---

### Step 1：Session 接缝、工具解耦与配置扩展

- **依赖**：无（纯 TypeScript 重构，不涉及原生代码）。
- **核心改动**：
  1. 新建 `session.ts` 定义 `VoiceSession` 接口，使 [live-session.ts](../../apps/nsh/runtime/voice/live-session.ts) 显式实现该接口。
  2. 将 [tools/index.ts](../../apps/nsh/runtime/voice/tools/index.ts) 的全部内置与插件工具逻辑抽入 `tools/definitions.ts`，与 `@openai/agents-realtime` 彻底解耦。
  3. 扩展 [credentials.ts](../../apps/nsh/runtime/voice/credentials.ts) 与 [runtime.ts](../../apps/nsh/runtime/voice/runtime.ts) 的 `selectProvider("cascaded")` 路由占位（此时尚无真实会话实现，返回清晰未实现阶段错误或进入 Step 4 接入）。
- **完成标准**：`pnpm --filter @super-looi/nsh typecheck` 与现有 `pnpm --filter @super-looi/nsh test:voice-runtime` 全绿，现有豆包 / OpenAI / MOSS 通话零回归。

---

### Step 2：双端 `sherpa-onnx` / ORT 升级与端侧神经门控（iOS 优先）

- **依赖**：Step 0 锁定版本号。
- **核心改动**：
  1. 更新 [prepare-sherpa-kws.mjs](../../apps/nsh/scripts/prepare-sherpa-kws.mjs) 与 [build.rs](../../apps/nsh/build.rs)，将 `sherpa-onnx` 及 ORT 升至 Step 0 锁定版本，纳入 `silero_vad.onnx` 与 `smart-turn-v3.2-cpu.onnx`；重新编译并验证原有 KWS 唤醒功能正常。
  2. 新建 `apps/nsh/src/audio/gate.rs`：
     - 实现 `WhisperMel`（80 维、8 秒窗）与 `OrtSmartTurn`（基于共享 `onnxruntime` C API）；
     - 实现 `NeuralGate`：Silero VAD v6.2（空闲 120 ms / 播音期 200 ms 抬高阈值）、400 ms `SETTLE_MS`、300 ms Pre-roll、停顿 200 ms 后触发 Smart-Turn 判停，并按用户三档停顿（`0.2 / 0.6 / 1.2 s`）和强制封顶（`3 / 3.5 / 5 s`）输出话段；
     - 实现 `NativeTrial` 首次推理崩溃熔断，异常自动切回纯能量门 `EnergyGate`。
  3. 在 [ios.rs](../../apps/nsh/src/audio/ios.rs) 与 [audio.rs](../../apps/nsh/src/audio.rs) 新增 `AVAudioPlayerNode` 动态增益调节 `set_playback_gain`（支持 −12 dB Ducking 与平滑恢复）及 `CaptureMode::CascadedCall` 事件队列向 JS 投递 `speech_start`、`utterance_wav`、`capture_pcm`。
- **完成标准**：Rust 单元测试覆盖 `EnergyGate`、`WhisperMel` 数值对比（对照测试集）、`NativeTrial` 降级及 300 ms Pre-roll 切割；iOS 真机可完成本地门控切句并动态压低/恢复播放增益。

---

### Step 3：端侧双模型下载管理与双轨 ASR（iOS 优先）

- **依赖**：Step 2。
- **核心改动**：
  1. 新建 `apps/nsh/runtime/voice/cascaded/model-manager.ts`：实现 SenseVoice（3 文件）与 Zipformer（4 文件）独立下载、剩余空间预检查（缺失字节 + 100 MB 余量）、Range 断点续传、30 s 停滞超时、SHA-256 校验、同文件系统 `staging` 原子替换、取消与清理。
  2. 新建 `apps/nsh/src/audio/asr.rs`：
     - `SenseVoiceRunner`：在独立 Rust 工作线程加载 `SenseVoiceSmall INT8` 执行话段识别（带标点与 ITN），并在 90 s 无推理请求后主动销毁实例释放内存，下次请求自动懒加载唤醒；
     - `StreamingAsrRunner`：运行 `sherpa-onnx` 流式 Zipformer，在工作线程维护上限 50 帧（1 s）的有界队列，溢出直接丢弃最新音频帧保证字幕不积压延迟。
  3. 新建 `apps/nsh/runtime/voice/cascaded/asr.ts`：封装 `AsrBackend`，串联端侧 `SenseVoiceRunner`、OpenAI 兼容云端 `/v1/audio/transcriptions` 及旁路流式字幕流。
- **完成标准**：`model-manager` 单测覆盖续传、校验失败、原子替换、取消与并发删除安全；iOS 真机完成 ModelScope 下载 SenseVoice 实测、90 s 自动卸载内存回落观察及流式旁路丢帧不拖延测试。

---

### Step 4：级联会话核心、LLM 协同与 TTS 后端（iOS 优先）

- **依赖**：Step 1、Step 2、Step 3。
- **核心改动**：
  1. 新建 `turn-words.ts` 与 `chunker.ts`（含 `SpeechChunker` 首句 ≥8 字逗号/冒号切分、数字标点保护、`speakable` Markdown 清洗、1.2 s E5/B5 正弦思考提示音）。
  2. 新建 `llm-turn.ts`：通过 `LlmModelManager` 解析当前模型或级联覆盖模型，使用 `@earendil-works/pi-ai` 发起流式对话（前置注入精简口语化约束与上轮被打断截断附注，请求层面关闭/压低思考档位），接入 `tools/definitions.ts` 执行前台工具循环。
  3. 新建 `tts.ts`：
     - 小米 MiMo 适配器（`mimo-v2.5-tts`，解析 WAV 块头校验采样率，非 24 kHz 时线性重采样到 24 kHz）；
     - OpenAI 适配器（`gpt-4o-mini-tts`，`response_format: "pcm"` 直出 24 kHz 流）；
     - 自定义兼容 `/audio/speech` 适配器；
     - 系统原生 TTS 兜底（iOS 侧经 Rust/ObjC 桥接 `AVSpeechSynthesizer`：`canDuck = false` 触发开口直接停播，`speechSynthesizer(_:willSpeakRangeOfSpeechString:utterance:)` 上报字级进度供截断与嘴型同步）；
     - 云端 TTS 按句流水线预取并发上限严格为 2，避免打断后白烧后续句费用。
  4. 新建 `session.ts`（`CascadedVoiceSession`）并在 [runtime.ts](../../apps/nsh/runtime/voice/runtime.ts) 激活：
     - 完整串联两段式打断（−12 dB Ducking → 1.6 s 超时 / 流式 ≥4 字快断 / `overWords` 判定）；
     - 通过 `VoiceAudioPipeline` 的 `chunkId` 与 `stopProgress` 精算打断截断字符，只将已听部分写入上下文并附注通知下一轮 LLM；
     - `enqueueNotice({ verbatim: true })` 跳过 LLM 直通 `tts.ts` 播放，复用既有静默时段检查与完成回执。
- **完成标准**：新增 `test:voice-cascaded` 自动化测试全绿（覆盖两段式打断、附和词续播、停机词拦截、流式 ≥4 字快断、`chunkId` 上下文截断、`verbatim` 跳过 LLM、`turnId` 取消隔离与错误归因）。

---

### Step 5：语音 UI 集成与 iOS 真机横屏验收

- **依赖**：Step 4。
- **核心改动**：
  1. 在 [doubao-voices.ts](../../apps/nsh/ui/doubao-voices.ts)、[VoiceSpaceView.tsx](../../apps/nsh/ui/VoiceSpaceView.tsx)、[store.ts](../../apps/nsh/store.ts) 与新建 `CascadedVoiceSettings.tsx` 中完成第 4 语音模式入口、三槽位（识别 / 模型覆盖 / 发声）UI、停顿三档开关及两个端侧模型独立下载进度卡片。
  2. 绑定横屏语音舞台：展示旁路实时字幕、按播放字节同步推进的回复字幕、思考/听音状态反馈及打断标示。
- **完成标准**：使用 `pnpm dev:ios` 构建并部署 iOS 真机（仅横屏验收），完整通过下文第 5 节 iOS 验收矩阵并记录实测耗时与内存水位。

---

### Step 6：Android 原生对齐与真机横屏验收

- **依赖**：Step 5。
- **核心改动**：
  1. 在 [android.rs](../../apps/nsh/src/audio/android.rs) 实现 `AAudio` 输出增益动态 Ducking（−12 dB）与回恢复；验证 16 kHz `VOICE_COMMUNICATION` / `AcousticEchoCanceler` 与 `gate.rs` 协同。
  2. 在 Android 侧接入系统 `android.speech.tts.TextToSpeech` 作为无付费 TTS Key 时的兜底后端（同样设置 `canDuck = false` 并通过 `UtteranceProgressListener.onRangeStart` 上报进度）。
  3. 验证升级后的 `libsherpa-onnx-c-api.so` 与 `libonnxruntime.so` 满足 Android 16 KB `PT_LOAD` ELF 对齐检查及骁龙 8 Elite 机型无 `SIGILL` 闪退。
- **完成标准**：Android 自动化与真机横屏端到端验收全部通过，双端能力对齐。

---

## 4. 错误归因契约与关键技术坑点

### 4.1 失败阶段显式透传契约

级联链路拆成四段后，所有异常必须沿调用链保留失败阶段（`stage`）、底层错误码（`code`/`statusCode`）与脱敏后原因，严禁统一改写为“超时”或“未知错误”：

- `gate.init` / `gate.infer`：原生门控或 `onnxruntime` 加载/推理错误（触发 `NativeTrial` 降级时额外记入诊断）；
- `model.disk_space` / `model.download` / `model.verify`：剩余空间不足、网络 HTTP 状态、停滞中断或 SHA-256 校验不匹配；
- `asr.local` / `asr.cloud`：端侧 SenseVoice 推理异常、工作线程超时或云端 `/audio/transcriptions` 鉴权/HTTP 状态码；
- `llm.stream`：文本模型流式连接、上下文超限或网关拒识原样错误；
- `tts.mimo` / `tts.openai` / `tts.custom` / `tts.system`：各 TTS 渠道 HTTP 错误码、音频解码失败或系统合成引擎不可用（**仅当用户未配置任何付费 TTS 时才静默使用系统兜底；用户显式选定的付费 TTS 失败必须如实报错，不得静默切换成另一渠道扣费或隐瞒失败**）；
- `audio.duck` / `audio.capture`：原生增益控制或采集权限/焦点中断错误。

### 4.2 已识别的关键技术坑点

1. **双端 `onnxruntime` 版本锁与单份去重**：`Smart-Turn v3.2` 需要 IR10，且旧 ORT 在新骁龙 Android 16 上有 SME 指令闪退风险；升级时须确保 Android APK 内每 ABI 仅存在唯一一份 `libonnxruntime.so`，iOS 静态库不存在符号冲突。
2. **小米 MiMo WAV 头与采样率处理**：`mimo-v2.5-tts` 返回 `data` 为 base64 编码的完整 WAV 文件，不能当作裸 PCM 直接喂给播放流；须剥离 RIFF/WAV 头、校验位深（PCM16LE）与声道，若实际采样率非 24 kHz 须就地重采样后送入 `VoiceAudioPipeline`。
3. **系统 TTS 与原生单流的协调**：系统 TTS（`AVSpeechSynthesizer` / `TextToSpeech`）不吐出 PCM 字节流，无法共用 `AudioBuffers` 的音量电平计算和 −12 dB Ducking。因此必须：
   - 标记 `canDuck = false`：AI 使用系统 TTS 期间一旦检测到用户开口（经过 `SETTLE_MS`），直接停播进入确认/监听，不做压低等待；
   - 通过原生进度回调驱动字幕推进，同时避免与思考提示音或就绪提示音并发抢占音频会话。
4. **国内镜像防回源与原子替换**：`hf-mirror.com` 对部分模型会 308 跳转回源导致在国内网络卡死；所有模型落盘必须经过 `.part` + `staging` 同文件系统原子 `rename` 替换，并严格校验大小与 SHA-256。
5. **移动端推理禁用默认 CoreML**：iOS 端运行 `SenseVoiceSmall` 与 `Smart-Turn` 默认使用 ONNX Runtime CPU（XNNPACK），避免 CoreML 首启编译卡顿、动态长度回退 CPU 与额外内存缓存开销。

---

## 5. 验证与验收清单

### 5.1 自动化测试（每个开发阶段结束后执行）

- **Rust 原生单测**：`apps/nsh/src/audio/` 下单测覆盖 `EnergyGate` 噪声底收敛、300 ms Pre-roll 切割、`WhisperMel` 输出精度、`NativeTrial` 崩溃回退标记、`StreamingAsrRunner` 50 帧满队列丢新帧策略。
- **Node/TS 回归与新增用例**：
  - `pnpm --filter @super-looi/nsh typecheck` 与 `pnpm --filter @super-looi/nsh test:voice-runtime`（确保现有 Realtime 3 家零回归）；
  - 新增 `test:voice-cascaded` 覆盖：`CascadedVoiceSession` 状态机流转、两段式打断（<350 ms 忽略、附和词恢复、停机词静默停播、≥1.6 s & 流式 ≥4 字快断）、`SpeechChunker` 数字防误切（`1,000` / `3:30`）、`chunkId` 截断位置回写、`verbatim` 直通跳过 LLM、各段失败透传 `stage` 与 `code`、`model-manager` 断点续传与校验失败回滚。

### 5.2 真机横屏端到端验收矩阵（iOS 优先，Android 对齐）

产品仅支持横屏，所有真机 UI 与语音验收仅在**横屏**下完成：

| 验收场景 | 通过标准 | 阶段 |
| --- | --- | --- |
| 模型下载与断点续传 | SenseVoice（~241 MB）与流式 Zipformer（~198 MB）独立卡片展示进度；中途断网/杀进程后可断点续传；SHA-256 校验通过后生效 | Step 3 / 5 |
| 冷加载与 90 s 内存释放 | 记录 SenseVoice 冷加载耗时与通话峰值内存；停止对话 90 s 后实例自动卸载且内存回落，次轮开口可无错重新唤醒加载 | Step 3 / 5 |
| 门控与语义判停 | 静音不触发识别或 LLM 请求；思考短停顿（如 0.8 s）不被 Smart-Turn 抢断；说完后稳定提交识别并记录端到端 TTFA（首字音频延迟） | Step 2 / 5 / 6 |
| 外放回声与两段式打断 | 手机外放中 AI 说话时，自声回声不误触发打断；用户说「嗯嗯/好的」音量先降 −12 dB 后恢复续播；说「停」静默停播；插话超过 1.6 s 或流式 ≥4 字立即切走并向 LLM 回传已听位置 | Step 4 / 5 / 6 |
| 多 TTS 后端与兜底 | 小米 MiMo、OpenAI `gpt-4o-mini-tts` 正常切句无缝发声；无任何付费 TTS Key 时自动切系统 TTS 完成对话；`speak({ verbatim: true })` 零 LLM 请求完成播报 | Step 4 / 5 / 6 |
| 流式实时字幕旁路 | 开启可选流式字幕后边说边出字；刻意模拟阻塞时仅丢弃溢出帧，字幕不越拖越晚；最终发言文本以精识结果为准 | Step 3 / 5 / 6 |
