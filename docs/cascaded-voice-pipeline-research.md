# 端侧门控与低成本级联语音方案调研

调研日期：2026-11-29（Asia/Shanghai）。

参考社区实现：[`ccch1mneyyy/dsh-Go`](https://github.com/ccch1mneyyy/dsh-Go/tree/1b0da96a8a0163a45160c7fc55faf8d8e578c01f)（固定源码快照提交 `1b0da96a8a0163a45160c7fc55faf8d8e578c01f`）。本文把本仓库源码事实、DSH-Go 一手源码与测试记录、外部模型数据分开记录，供后续技术方案设计与真机基准测试使用。

## 1. 结论与产品定位

Super-LOOI 当前语音主通道直接对接 Realtime API（实时语音接口，支持豆包、OpenAI 与 MOSS），要求用户额外购买或配置高单价的实时多模态额度。引入 **Cascaded Pipeline（级联语音管线：VAD → ASR → LLM → TTS）** 作为与 Realtime 档位并存的低成本模式，可以同时解决三个工程痛点：

1. **直接复用现有文本 LLM（大语言模型）订阅与凭据**：[llm-providers.ts](../packages/looi-runtime/src/agent/llm-providers.ts) 与 [models.ts](../apps/nsh/runtime/agent/models.ts) 已接通 OpenAI/ChatGPT OAuth（开放授权）、Kimi、MiniMax、小米 MiMo、智谱及自定义兼容端点，用户无需另购 Realtime 额度即可开口对话。
2. **逐字主动播报绕过 LLM**：目前在 Realtime 通道下，`speak({ verbatim: true })` 需要借助 `[Verbatim Announcement]` 提示词让大模型“原样复读”，并在历史记录里剔除这类消息（[realtime-protocol.ts](../packages/looi-runtime/src/voice/realtime-protocol.ts#L213-L240)、[live-session.ts](../apps/nsh/runtime/voice/live-session.ts#L1573-L1582)）。级联通道下逐字播报直接送入 TTS（语音合成），零 LLM Token 消耗且不会发生改词。
3. **消除插件钩子与自动回复间的时序竞态**：Realtime 通道依赖服务端 VAD（语音活动检测）自动触发回复，插件层 `evaluateVoiceUserTurn` 拦截和 `assembleVoiceTurn` 上下文装配必须借助 `pendingAutoResponseCancel` 竞态撤回服务端抢跑回复（[live-session.ts](../apps/nsh/runtime/voice/live-session.ts#L1435-L1482)）。级联链路天然呈同步顺序：`ASR 出字 → 插件拦截／装配 → 按需调用 LLM`，竞态从源头消失。

综合评估移动端资源账与工程性价比后，确定采用 **`dsh-Go` 式的务实端云分层路线**：

- **端侧常驻／按需承担**：硬件 AEC（回声消除）与 16 kHz 采集、神经 VAD 与语义判停（`Silero VAD` / `TEN VAD` + `Smart-Turn`）、两段式打断控制、按需下载并空闲卸载的离线主精识 ASR（自动语音识别：`SenseVoiceSmall INT8`）。
- **云端／已有凭据承担**：复用 `LlmModelManager` 已有文本 LLM 流式对话与工具调用；TTS 优先选用低价单点接口或复用已有文本品牌凭据（如小米 MiMo、OpenAI、DeepSeek），未配置付费 TTS 时回退系统原生 TTS（不把 350~450 MB 的端侧神经 TTS 作为第一版唯一必选）。
- **App 独立直连原则**：所有识别、推理与合成均由手机 App 自身承载并直连目标服务，不依赖开发机上的中转进程或登录态。

## 2. Super-LOOI 现有底座盘点

Super-LOOI 已经在二进制和运行时里建成了级联语音所需的大部分底层基础设施：

| 模块 | 现存能力（源码依据） | 与级联方案的关系 |
| --- | --- | --- |
| 原生音频桥 | [audio.rs](../apps/nsh/src/audio.rs)、[ios.rs](../apps/nsh/src/audio/ios.rs)、[android.rs](../apps/nsh/src/audio/android.rs) 固定 16 kHz 单声道 PCM16LE 采集、24 kHz 单流输出；iOS 开启 `setVoiceProcessingEnabled`、Android 开启 `AcousticEchoCanceler`；`KwsWorker` 跑在独立线程 | 16 kHz 采集直接匹配端侧 VAD/ASR；24 kHz 播放零重采样匹配主流流式 PCM TTS；待机 KWS（关键词唤醒）线程可复用架构跑 VAD |
| ONNX 推理底座 | [prepare-sherpa-kws.mjs](../apps/nsh/scripts/prepare-sherpa-kws.mjs)、[build.rs](../apps/nsh/build.rs)、[kws.rs](../apps/nsh/src/audio/kws.rs) 已链接 `sherpa-onnx v1.12.26` 与 `onnxruntime` | **双端差异**：Android 链接完整版 `sherpa-onnx-v1.12.26-android.tar.bz2`（含 VAD/ASR/TTS）；iOS 链接 `sherpa-onnx-v1.12.26-ios-no-tts.tar.bz2`（含 VAD/ASR，不含 TTS，且绑定 `onnxruntime 1.17.1`） |
| 播放账本与音量 | [audio-pipeline.ts](../apps/nsh/runtime/voice/audio-pipeline.ts) 维护 24 kHz 队列、`pcm16Rms` 驱动嘴型／表情电平，以及基于 `chunkId` 的 `completedChunks` / `stopProgress` 播放进度追踪 | 级联按句送入 `chunkId` 即可直接复用播放账本，精确算出用户打断时实际听到的位置 |
| 会话与协议层 | [runtime.ts](../apps/nsh/runtime/voice/runtime.ts) 管麦克风权限、KWS 待机、会话唯一性与主动播报；[live-session.ts](../apps/nsh/runtime/voice/live-session.ts) 与 [sdk-transport.ts](../apps/nsh/runtime/voice/sdk-transport.ts) 面向单个全双工 WebSocket | 级联不应强行适配进 `RealtimeProtocolAdapter`，接缝应开在 `VoiceRuntime` 下方的会话接口层 |
| 前台语音工具 | [tools/index.ts](../apps/nsh/runtime/voice/tools/index.ts) 提供家居、本体、日程、`run_agent_task`、`manage_agent_task` 及插件贡献工具 | 当前耦合了 `@openai/agents-realtime` 的 `tool()` 包装；把 `{ schema, execute }`、守卫和脱敏抽离即可双通道共用 |
| LLM 模型与凭据 | [llm-providers.ts](../packages/looi-runtime/src/agent/llm-providers.ts)、[models.ts](../apps/nsh/runtime/agent/models.ts) 管理各家通道与密钥 | 级联可直接调用 `LlmModelManager` / `@earendil-works/pi-ai` 发起流式对话与 Function Calling（函数调用） |

## 3. `ccch1mneyyy/dsh-Go` 实现拆解

`ccch1mneyyy/dsh-Go`（提交 `1b0da96a8a0163a45160c7fc55faf8d8e578c01f`）未接任何 Realtime API，而是用一套分层架构在手机端实现全双工体感的级联语音通话，其核心设计全部建立在真实安卓与桌面测试之上。

### 3.1 采集与端侧神经门控

在 [`CallCapture.kt`](https://github.com/ccch1mneyyy/dsh-Go/blob/1b0da96a8a0163a45160c7fc55faf8d8e578c01f/app/android/app/src/main/kotlin/io/github/ccch1mneyyy/dsh_app/speech/CallCapture.kt)、[`SpeechGates.kt`](https://github.com/ccch1mneyyy/dsh-Go/blob/1b0da96a8a0163a45160c7fc55faf8d8e578c01f/app/android/app/src/main/kotlin/io/github/ccch1mneyyy/dsh_app/nativemedia/SpeechGates.kt) 与 [`OrtSpeechModels.kt`](https://github.com/ccch1mneyyy/dsh-Go/blob/1b0da96a8a0163a45160c7fc55faf8d8e578c01f/app/android/app/src/main/kotlin/io/github/ccch1mneyyy/dsh_app/nativemedia/OrtSpeechModels.kt) 中，采集与端点切分由端侧独立完成：

- **硬件前置与起音防吞**：以 16 kHz `VOICE_COMMUNICATION` 开启硬件 AEC 与降噪（Noise Suppressor），保留 15 帧共 **300 ms Pre-roll（前置环形缓冲）**，保证触发开口时不错过首音节。
- **双阶段神经门控（随包约 11 MB）**：
  - **判开口**：`Silero VAD v6.2`（`silero_vad.onnx`），平时连续 **120 ms** 超过概率阈值判为开口；AI 播放期间阈值抬高且需连续 **200 ms** 才触发。
  - **防起步自打断**：AI 开始播音的前 **400 ms（`SETTLE_MS`）** 直接屏蔽触发，给硬件 AEC 留出收敛窗口。
  - **语义判说完**：停顿 200 ms 后由 `Smart-Turn v3.2 int8`（`smart-turn-v3.2-cpu.onnx`）对最近 8 秒音频计算 Whisper Mel（梅尔频谱）特征，判断语义和语调是否结束；叠加用户可选的三档停顿（快 `0.2 s` / 适中 `0.6 s` 默认 / 耐心 `1.2 s`），并设强制封顶（`3 s` / `3.5 s` / `5 s`）。
- **NativeTrial 异常熔断**：首次初始化 ONNX Runtime 前写入状态标记，成功完成一次 Silero VAD 与 Smart-Turn 空推理后才消除标记。若遇特定机型指令集异常闪退，下次自动降级回纯能量门 [`SpeechGate.kt`](https://github.com/ccch1mneyyy/dsh-Go/blob/1b0da96a8a0163a45160c7fc55faf8d8e578c01f/app/android/app/src/main/kotlin/io/github/ccch1mneyyy/dsh_app/nativemedia/SpeechGate.kt)（自适应噪声底与迟滞阈值）。

### 3.2 双轨 ASR 与国内分发治理

在 [`docs/design/voice-input.md`](https://github.com/ccch1mneyyy/dsh-Go/blob/1b0da96a8a0163a45160c7fc55faf8d8e578c01f/docs/design/voice-input.md) 与 [`docs/design/streaming-asr.md`](https://github.com/ccch1mneyyy/dsh-Go/blob/1b0da96a8a0163a45160c7fc55faf8d8e578c01f/docs/design/streaming-asr.md) 中，dsh-Go 对端侧和云端识别做了明确分工：

- **放弃安卓系统 `SpeechRecognizer` 作为主力**：dsh-Go 实测国内主流 ROM（只读存储器系统定制版）均无法稳定授权第三方调用（vivo OriginOS 报 `ERROR_CLIENT`、华为 `FakeRecognitionService` 抛 `SecurityException`、小米报权限码 9、OPPO 查不到默认服务）。
- **端侧离线主精识（`SenseVoiceSmall INT8`）**：整套文件共约 **241 MB**（`model.int8.onnx`、`tokens.txt`、`silero_vad.onnx`），非自回归推理，自带中英混说、标点与 ITN（逆文本正则）。为了避免约 360~400 MB 工作进程长期占满手机内存，dsh-Go 将其空闲卸载超时从默认 300 s 压缩为 **`idleTimeoutMs = 90 s`**。
- **国内镜像与原子升级（[`voice_model_assets.dart`](https://github.com/ccch1mneyyy/dsh-Go/blob/1b0da96a8a0163a45160c7fc55faf8d8e578c01f/app/lib/voice/voice_model_assets.dart)）**：上海移动实测 `hf-mirror.com` 对相关权重文件会 308 跳回 `huggingface.co` 并在约 5.6 MB 处超时失败。dsh-Go 改为按 SHA-256 精确映射 ModelScope（魔搭）字节一致副本，支持 Range 断点续传、30 s 停滞检测，下载完先放同文件系统 `staging` 目录核验 SHA-256，全部就绪后再逐文件原子 `rename` 替换。
- **可选端侧流式旁路（[`streaming_asr.dart`](https://github.com/ccch1mneyyy/dsh-Go/blob/1b0da96a8a0163a45160c7fc55faf8d8e578c01f/app/lib/voice/streaming_asr.dart)）**：选用 `sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20`（4 个裸文件约 **198 MB**，免解压）。因小流式模型准确率逊于精识模型，仅承担“边说边出实时字幕”和“插话满 4 字快断”；待解码队列上限 50 帧（1 秒），溢出直接丢新帧防字幕拖延，最终发给 LLM 仍以精识结果为准。
- **低价云端整段识别**：接入 DeepSeek 开放平台 `POST /v1/tools/asr`（官方限时价 0.39 元/小时，整段 16 kHz WAV 上传，不支持流式）及硅基流动 SenseVoice 等 OpenAI 兼容端点。

### 3.3 两段式打断（Two-Stage Barge-in）与进度回写

[`voice_call.dart`](https://github.com/ccch1mneyyy/dsh-Go/blob/1b0da96a8a0163a45160c7fc55faf8d8e578c01f/app/lib/speech/call/voice_call.dart) 与 [`turn_words.dart`](https://github.com/ccch1mneyyy/dsh-Go/blob/1b0da96a8a0163a45160c7fc55faf8d8e578c01f/app/lib/speech/call/turn_words.dart) 没有采用“一开口立刻掐断”的粗暴做法，而是参考火山 RTC、Vapi 与 LiveKit 实现两段式过滤：

1. **第一段（先压低音量 Ducking）**：AI 播音时 VAD 检出人声，原生侧瞬间把播音音量压低约 **−12 dB**，但保持续播（不支持平滑降音量的系统原生 TTS 则直接停播）。
2. **第二段（分类决策）**：
   - **快断条件**：持续说话超过 **1.6 s**（另叠加用户选择的停顿余量），或端侧流式旁路已识别出 **≥4 个字且非附和词**，立即停播并取消本轮 LLM 生成；
   - **1.6 s 内结束短句的词表判定**：时长 `< 350 ms`（咳嗽/敲桌）或仅由附和词组成（`嗯 / 嗯哼 / 对 / 好的 / 行 / ok / yeah` 及其叠词）→ **恢复音量接着说完**；命中停机词（`停 / 等一下 / 别说了 / 打住 / stop / wait`）→ **停播但不发消息**；其余正常语句 → **停播并作为下一轮提问发出**。
3. **打断位置精确回写**：[`speech_out.dart`](https://github.com/ccch1mneyyy/dsh-Go/blob/1b0da96a8a0163a45160c7fc55faf8d8e578c01f/app/lib/speech/speech_out.dart) 依据原生流每 40 ms 上报的已播放字节数，反推每段文字中用户实际听到的字符下标；对尚在合成中的片段，用慢速朗读速率（汉字约 `0.3 s/字`、其他字符约 `0.09 s/字`）做上界估算，防止播放追上合成时误判已全部听完。

### 3.4 TTS 务实选型与延迟掩蔽

[`docs/design/voice-speech.md`](https://github.com/ccch1mneyyy/dsh-Go/blob/1b0da96a8a0163a45160c7fc55faf8d8e578c01f/docs/design/voice-speech.md) 与 [`companion_voice_source.dart`](https://github.com/ccch1mneyyy/dsh-Go/blob/1b0da96a8a0163a45160c7fc55faf8d8e578c01f/app/lib/companion/companion_voice_source.dart) 放弃在手机端常驻重型神经 TTS，改用多路轻量云端与系统兜底：

- **发音后端梯度**：DeepSeek `POST /v1/tools/tts`（限时 1.5 元/万字，直接吐出 24 kHz 单声道裸 PCM，支持 `filter_markdown`）→ 预设低价/可复用服务（小米 MiMo `mimo-v2.5-tts` 含语音克隆、OpenAI `gpt-4o-mini-tts`、阿里云百炼）→ 自定义 HTTP → 系统原生 TTS（零费用兜底）。
- **降低感知延迟的四个设计**：
  1. **首句早开口（`SpeechChunker`）**：Markdown 清洗后，第一片只要满 **8 个字且遇到逗号/顿号/冒号/句末**（正则排除 `1,000`、`3:30` 等数字内符号）立刻发去合成；后续按目标 120 字、上限 300 字切句，最多提前预取 2 片。
  2. **24 kHz 单流无缝续播**：所有片段的 PCM 顺序喂入同一条原生播放流，句间无停顿爆音。
  3. **音画同步字幕**：回复字幕不随 LLM token 到达立即铺满屏幕，而是按已播放字节数同步显现。
  4. **1.2 s 思考提示音（[`thinking_cue.dart`](https://github.com/ccch1mneyyy/dsh-Go/blob/1b0da96a8a0163a45160c7fc55faf8d8e578c01f/app/lib/speech/call/thinking_cue.dart)）**：用户停顿说完后 **1.2 s** 仍未收到首个回复字符时，在播放流轻放两声正弦提示音（E5 → B5，约 −20 dBFS），每轮最多一次，缓解级联整链路延迟（非流式识别下约 2.5~3 s）带来的“掉线感”。

### 3.5 DSH-Go 的关键真机踩坑

- **ONNX Runtime 版本与指令集兼容性（重要）**：`docs/design/streaming-asr.md` 明确指出，`smart-turn v3.2` 导出的模型使用 **ONNX IR10**，无法在 `onnxruntime 1.17.1` 上运行；而 ORT `1.23.2` 在骁龙 8 Elite（SM8850/8845）+ Android 16 上会误用 CPU 不支持的 SME 指令导致进通话直接 `SIGILL` 闪退，必须同步升级至 ORT `1.27.0`（对应 `sherpa-onnx 1.13.4+`）。对照本仓库 [build.rs](../apps/nsh/build.rs#L143)，目前锁定的 `sherpa-onnx v1.12.26` 在 iOS 静态库里自带的正是 `onnxruntime 1.17.1`。
- **与引擎的通信绕路问题**：DSH-Go 的对话历史保存在外部 DSH Node 引擎内且无法改写历史条目，只能把“你说到哪里被打断”包装进 `<dsh-note>` 标签拼进下条用户消息；Super-LOOI 语音与会话状态全由 App 自身控制，无需这种标签绕路。

## 4. 端侧模型选型与资源预算对比

下表汇总端侧语音各段（均可在 `sherpa-onnx` 或 `onnxruntime` C API 中运行）的体积、内存、速度与许可差异：

| 阶段 | 备选方案 | 磁盘占用 | 峰值内存估算 | 延迟 / 速度特性 | 取舍结论 |
| --- | --- | --- | --- | --- | --- |
| **VAD + 判停** | `TEN VAD`（或 `Silero VAD v5/v6`） | 300 KB ~ 2 MB | < 30 MB | 16~32 ms 帧步长，端侧极速运行 | **必选内置**：静音零计费与端侧打断的基础 |
| **语义判停** | `Smart-Turn v3.2 int8` | ~9–10 MB | ~50 MB | 停顿 200 ms 后推理近 8 s 音频 | **高收益可选**：需同步将 `onnxruntime` 从 1.17.1 升至支持 IR10 的版本 |
| **主识别 ASR** | `SenseVoiceSmall INT8`（分段离线） | ~241 MB（需下载） | ~360–400 MB（90 s 闲置卸载） | 非自回归，10 s 音频约 0.3~1.5 s；自带中英混说、标点、ITN 与情绪标签 | **端侧主力首选**：比流式小模型更准，自带标点极利于工具与日程解析 |
| **流式字幕 ASR** | `Streaming Zipformer zh-en int8` | ~198 MB（4 文件免解压） | ~250–320 MB | 边说边出字，Look-ahead 延迟 < 200 ms，无标点 | **v2 可选旁路**：仅在需要实时滚动字幕或更激进快断时叠加 |
| **TTS（务实路线）** | 低价云端（DeepSeek / 小米 MiMo / OpenAI 等）+ 系统原生 TTS 兜底 | 0 MB | ~0 MB | 首片 8 字逗号切分，24 kHz 流式无缝播放 | **v1 推荐**：零内存抢占、声音自然度高、可直接复用已有 Key |
| **TTS（全端侧备选）** | `kokoro-int8-multi-lang-v1_1` | ~146 MB | ~350–450 MB | 24 kHz 原生对齐；现代手机 CPU RTF ≈ 0.1~0.3 | 音色自然，但与 SenseVoice 并存峰值内存逼近 800 MB，且需 iOS 放弃 `ios-no-tts` |
| **TTS（轻量端侧）** | `matcha-icefall-zh-en` + `vocos` | ~180 MB | ~150–250 MB | 16 kHz（需升频至 24 kHz），RTF < 0.15 | 省内存、稳定，但音色单一、韵律较平 |
| **TTS（克隆备选）** | `zipvoice-distill-int8-zh-en` | ~156 MB | 中等 | 手机 CPU RTF ≈ 1.0，老机型卡顿 | 可结合 [参考音色](../assets/voice/looi-warm-mechanical-reference.wav) 克隆，暂不适合 v1 默认 |

### 关于端侧 LLM 与硬件加速器的边界

- **v1 不将对话 LLM 放端侧**：4B 量化模型仅权重就需 2.5~3 GB 运行内存，叠加端侧 ASR 与界面后极易在 6 GB 内存设备上触发 iOS Jetsam 强杀；且小参数模型在家居引用、日程格式与后台任务多工具调用场景下准确率明显不足。
- **移动端推理 Provider 选择**：在 iOS 上运行 `sherpa-onnx` 的 SenseVoice / Kokoro 时，应默认使用 **CPU（XNNPACK）** 而非默认启用 CoreML。CoreML 首次图编译延迟明显、动态序列长易触发回退 CPU 并增加额外缓存内存开销，反而降低了稳定性和启动速度。

## 5. Super-LOOI 目标架构边界与演进路线

### 5.1 核心模块接缝（Seam）

```text
VoiceRuntime (apps/nsh/runtime/voice/runtime.ts)
  ├── RealtimeVoiceSession (现有 LiveVoiceSession：豆包 / OpenAI / MOSS)
  └── CascadedVoiceSession (新增端云级联会话)
        ├── 端侧前端 (Rust VoiceAudio)：16 kHz 采集 + Silero/TEN VAD + Pre-roll + Ducking 增益控制
        ├── AsrBackend 接口：SenseVoiceSmall 端侧离线引擎（90 s 闲置卸载） / 预留云端或流式旁路
        ├── 文本对话脑：复用 LlmModelManager + 独立 VoiceTools (从 @openai/agents-realtime 解耦)
        └── TtsBackend 接口：SpeechChunker + 复用/低价云端流式 PCM / 系统 TTS（含 verbatim 直通）
              └─▶ 复用 VoiceAudioPipeline (24 kHz 单流、电平驱动、chunkId 播放进度追踪)
```

- **接缝位置定在 Session 层而非协议层**：`RealtimeProtocolAdapter` 假设底层是一条全双工 WebSocket 帧通道，把本地 VAD、分段 ASR、文本流式 LLM 与多段 TTS 塞进去再解包属于无意义包装。应在 [runtime.ts](../apps/nsh/runtime/voice/runtime.ts) 下抽象薄的 `VoiceSession` 接口（涵盖 `open`、`dispose`、`mute`、`interrupt`、`enqueueNotice`、`cancelNotice`、`updateContextNote`、`updatePluginContext`、`updatePluginVoiceTools`、`holdIdleFor`），让 `VoiceRuntime`、KWS 待机切换与插件 AI Bus 对上层无感。
- **解耦共享语音工具**：把 [tools/index.ts](../apps/nsh/runtime/voice/tools/index.ts) 中的工具 schema、执行器、`evaluateToolCall` 守卫和密钥脱敏抽离出 `@openai/agents-realtime` 的 `tool()` 封装，使 Realtime 和 Cascaded 共用同一套工具契约。
- **内部留好端云混搭接缝**：`CascadedVoiceSession` 内部把 `AsrBackend` 与 `TtsBackend` 定义为薄接口，后续若需把 TTS 切换为端侧 Kokoro/Matcha，或给特定用户加上流式字幕旁路，都无需改动主状态机。

### 5.2 新增概念与复杂度成本审视

| 新增单元 | 解决的具体问题 | 引入的复杂度与运行时成本 | 取舍建议 |
| --- | --- | --- | --- |
| `VoiceSession` 接口与 `CascadedVoiceSession` | 避免硬套全双工协议适配器导致的假帧编解码，打通低成本通道 | 需抽离工具封装并维护一条半双工流式取消（`turnId` + `AbortController`）状态机 | **值得引入**：接缝深度高，调用方 `VoiceRuntime` 零改动 |
| 端侧 VAD（`Silero` / `TEN`）+ Pre-roll | 静音零请求、不吞首字、播音期回声门控 | Rust `AudioBuffers` 线程增加几十行状态输出；引入 ~2 MB 模型资源 | **值得引入**：利用已有 `sherpa-onnx` C API，几乎无新依赖 |
| `Smart-Turn v3.2` 语义判停 | 区分“思考停顿”与“已说完”，减少抢话 | 需同步升级 `sherpa-onnx` 与 `onnxruntime`（摆脱 iOS 1.17.1 限制）、实现 Whisper Mel 特征提取及 `NativeTrial` 降级保护 | **延后到 Phase 2**：先用可调尾静音 + 两段式打断跑通闭环 |
| 端侧 `SenseVoiceSmall INT8` | 零 ASR API 费用，绕开国产 Android 系统识别不可靠问题 | ~241 MB 国内镜像下载、SHA-256 校验、断点续传、~380 MB 内存峰值与 90 s 闲置卸载生命周期 | **值得引入**：端侧零费语音输入的核心基石 |
| 原生 Ducking（−12 dB）+ 两段式打断词表 | 避免咳嗽或“嗯/好的”误打断 AI 说话 | 原生播放节点需支持动态增益调节；JS 状态机维护 `ducked` 暂挂与附和/停机词表 | **值得引入**：把对讲机体验拉近 Realtime 的关键低成本工程 |
| `SpeechChunker` + 1.2 s 思考提示音 | 首字 8 字早开口 + 遮蔽级联 1~2.5 s 首响等待 | ~150 行纯 TS 文本切片与正弦 PCM 合成，可单测验证 | **值得引入**：成本极低，感知提升显著 |
| 多后端 TTS 适配器 + `verbatim` 直通 | 复用小米 MiMo/OpenAI/DeepSeek 便宜发声，系统 TTS 零费兜底，播报零 LLM 费 | 需要各家流式/分片接口适配与统一 24 kHz 喂流 | **值得引入**：避开端侧 400 MB 神经 TTS 内存挤压，兼顾音质与零配置 |

### 5.3 演进路线与动手前待真机验证项

- **Phase 1（最小可交付闭环）**：
  1. 抽出 `VoiceSession` 接缝并解耦 [tools/index.ts](../apps/nsh/runtime/voice/tools/index.ts)；
  2. 在 Rust `VoiceAudio` 接入 `sherpa-onnx` VAD（Silero 或 TEN）+ 300 ms Pre-roll + 播放增益 Ducking；
  3. 接入端侧 `SenseVoiceSmall INT8`（ModelScope 镜像下载 + SHA-256 + 90 s 闲置卸载）；
  4. 落地 `CascadedVoiceSession`：两段式打断、复用 `LlmModelManager` 流式对话、`SpeechChunker`、思考提示音、打断进度回写（复用 `VoiceAudioPipeline` `chunkId`），TTS 支持小米 MiMo / OpenAI / DeepSeek 与系统原生兜底，`speak({ verbatim: true })` 直通 TTS。
- **Phase 2（按需增强）**：
  1. 若真机验证现网库需要，升级双端 `sherpa-onnx` 与 `onnxruntime`（匹配 IR10 与骁龙 8 Elite 兼容），再叠加 `Smart-Turn v3.2`；
  2. 视用户对实时字幕与完全离线 TTS 的强需求，再决定是否增加 198 MB 流式 Zipformer 旁路或把 iOS 切到全量 `sherpa-onnx` 接入端侧 `Kokoro` / `Matcha`。

**动手改代码前，建议先在目标真机上核对 3 项基准数据**：

1. **端侧 `SenseVoiceSmall INT8` 真机资源与延迟**：在目标 iOS/Android 真机上实测模型冷加载耗时、10 s 口语指令（含中英混说、家居设备名、时间数字）推理耗时及叠加 App 本体后的真实内存水位，确认 `90 s` 闲置卸载对次轮唤醒的影响。
2. **播音期 Ducking 与硬件 AEC 协同效果**：实测 iOS `AVAudioPlayerNode` 与 Android `AAudio` 在外放音量调至常规/偏大时，压低 −12 dB 后本地 VAD 的回声误触发率与 `SETTLE_MS` 最佳窗口。
3. **复用凭据的云端 TTS 首片延迟与稳定性**：对项目已集成的 **小米 MiMo**（`mimo-v2.5-tts`）和 **OpenAI**（`gpt-4o-mini-tts`）实测 8~15 字首句合成的首包到达耗时（TTFB），确认是否能把端到端 TTFA（首字音频延迟）稳定压在 2 s 内。
