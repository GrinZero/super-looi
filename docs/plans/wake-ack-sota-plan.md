# SOTA 唤醒应答（Wake Ack）架构设计与实施计划

## 1. 目标与 SOTA 体验标准

解决“说出唤醒词（`Hey LOOI` / `嘿露伊` / `你好露伊`）后无听觉反馈”的问题，达到以下 SOTA 交互标准：

1. **同音色拟人应答**：唤醒后用**与当前选定对话音色完全一致**的声音，随机、轻快地应一声短语（如中文 `「我在」「嗯？」「在呢」`，英文 `「I'm here.」「Yeah?」「Listening.」`），绝不出现“系统机械音应答 + 大模型音色对话”的割裂感。
2. **零网络延迟**：热路径直接从内存/本地缓存播放 `24 kHz mono PCM16LE`，不等待云端 `session_ready` 或实时 TTS 首包，即使弱网/重连也能稳定响应。
3. **无损兼容“零等待连说”**：
   - 用户说「Hey LOOI」后停顿 → **~180ms 连说检测窗口**后立刻应声「我在」；
   - 用户一口气说「Hey LOOI，帮我把客厅灯打开」→ 窗口内检测到持续人声能量（RMS，均方根音量）→ **静默跳过应答**，3 秒预采集 FIFO（`LiveVoiceSession`）或级联流式收音（`CascadedVoiceSession`）零吃字接管；
   - 应答刚开口一半时用户突然插话 → **瞬时打断**（`clearPlayback()` / `stopSystemTts()`），不抢话。
4. **冷缓存优雅兜底**：首次安装或刚切换新音色且尚未完成后台预合成时，瞬间播一段极柔和、**不清空麦克风采集缓冲**的短耳标音（soft earcon），同时在后台静默合成该音色缓存，下一次唤醒即切回同音色人声应答。
5. **四条语音链路全覆盖 & 零上下文污染**：覆盖 Doubao Duplex V3、OpenAI Realtime、MOSS Live 与 Cascaded（MiMo / MiniMax / OpenAI / Custom / System TTS），单次唤醒零额外云端计费，不污染对话历史。

---

## 2. 模块边界与接口设计（Codebase Design）

遵循深模块（deep module）原则，把“文案池、PCM 静音裁切、本地磁盘/内存缓存、四链路同音色后台预合成、连说检测与瞬时打断”全部收敛到一个独立子系统 `apps/nsh/runtime/voice/wake-ack/`，对外只暴露窄接口给 `VoiceRuntime` 调度，避免逻辑散落到 `LiveVoiceSession`、`CascadedVoiceSession` 和 UI 层。

### 2.1 目录与文件规划（单文件均 < 350 行）

```text
apps/nsh/runtime/voice/wake-ack/
├── catalog.ts      # 应答文案池、WakeAckVoiceKey 规范化、纯同步 PCM 首尾静音裁切与淡入淡出
├── store.ts        # /home/voice-wake-ack/<hash>/ 原子落盘、LRU(12音色) 淘汰、热路径内存预载、防重复轮播
├── synthesizer.ts  # 跨 Doubao / OpenAI / MOSS / Cascaded(TtsBackend) 的后台单并发预合成器
├── controller.ts   # 唤醒应答状态机：连说检测窗口、本地直播、冷缓存耳标兜底、瞬时打断
└── index.ts        # 聚合导出
```

### 2.2 核心接口

```ts
export type WakeAckMode = "voice" | "chime" | "off";

export interface WakeAckVoiceKey {
  readonly providerId: string;   // "doubao" | "openai" | "moss" | "cascaded"
  readonly channel: string;      // realtime 同 providerId；cascaded 为 "mimo"|"minimax"|"openai"|"custom"|"system"
  readonly model: string;
  readonly voiceId: string;
  readonly language: "zh-CN" | "en-US";
}

export interface WakeAckController {
  /** 同步配置与当前音色：内存预载已有缓存，缺失时在空闲态后台静默预合成。 */
  syncProfile(profile: WakeAckProfile): void;
  /** 唤醒命中后调用：启动连说检测窗口，决定播报本地人声 / 系统 TTS / 柔耳标或静默跳过。 */
  arm(context: {
    readonly mode: WakeAckMode;
    readonly quietHours: boolean;
    readonly muted: boolean;
    readonly isCascaded: boolean;
  }): void;
  /** 由预采集泵或级联 mic_level/speech_start 喂入实时语音能量，用于连说避让与播报中瞬时打断。 */
  observeUserAudio(signal: { readonly rms: number; readonly speechDetected?: boolean }): void;
  /** 会话关闭、手动打断、静音或进入后台时立刻取消窗口/截断播放。 */
  cancel(reason: string): void;
  /** 释放后台合成任务与定时器。 */
  dispose(): void;
}
```

### 2.3 代表性调用方（`VoiceRuntime`）

```ts
// 1) 待机/切音色/切语言/试听完成时：静默预载或后台合成（不阻塞 UI，不弹窗报错）
this.wakeAck.syncProfile(this.resolveWakeAckProfile());

// 2) pollStandby 命中唤醒词进入 start({ fromWakeWord: true }) 后：
this.wakeAck.arm({
  mode: this.credentials.wakeAckMode,
  quietHours: this.options.isQuietHoursNow?.() === true,
  muted: broadcastHold,
  isCascaded,
});

// 3) LiveVoiceSession 预采集帧 / user_speech_started，或 CascadedVoiceSession mic_level / speech_start：
this.wakeAck.observeUserAudio({ rms, speechDetected });
```

### 2.4 关键设计取舍与防坑点

| 设计点 | 选定方案 | 放弃的方案与原因 |
| :--- | :--- | :--- |
| **连说判定窗口** | 唤醒切模式后观察 **180ms**（连续 ≥ 2 帧 RMS 高于人声门限或收到 `speech_start` 即跳过应答） | 无窗口直接播会导致「Hey LOOI 帮我开灯」双讲撞话；窗口 > 350ms 会让停顿等应答的用户觉得迟钝 |
| **PCM 首尾静音裁切** | 落盘前纯同步裁掉首尾低于 `-42 dBFS` 的静音段，保留 15ms 淡入 + 25ms 淡出，限制有效时长 `120ms ~ 1200ms` | 直接播原始云端音频常带 200~400ms 前导静音，拖慢体感响应；且能兜底拦截 MOSS/OpenAI 偶发自由发挥的长音频 |
| **原生播放通道** | 在 `apps/nsh/src/audio/bridge.rs` 复用 `enqueue_cue` 主 24kHz 输出流（自带硬件/Sonora AEC 参考），**不清空 `capture` 队列、不设 `suppress_until_sample`**；新增 `play_wake_soft_cue()` 替代会吃字的 `play_ready_cue()` | 旧 `play_ready_cue()` 会 `capture.clear()` 并静默抑制 200ms 麦克风，直接吃掉用户连说首字 |
| **Cascaded 回声保护** | 在 Rust `AudioBuffers` 区分纯耳标与人声唤醒应答，播放人声应答期间让 `workers.rs` 的 `ai_speaking` 对 `NeuralGate` 生效（启用外放防回声高门限，同时保留真人打断能力） | 若 `ai_speaking = false`，手机外放音量大时「我在」的 AEC 残余可能被 `NeuralGate` 误判为用户说话 |
| **后台合成节流与隔离** | 仅在 `idle` / `standby` 空闲态、单并发后台合成；失败保留真实 `stage / code / reason` 写日志并指数退避，不触发主会话错误态 | 在通话中抢占连接或直接复用主 `RealtimeSession` 会干扰通话、污染对话历史 |
| **MOSS 合成兼容** | 优先用 `session.commentary.append`（若服务端返回超长或空音频则做严格时长校验丢弃，自动回退柔耳标，绝不存脏音频） | 不加校验会把自由发挥的句子存成唤醒应答 |

---

## 3. 分阶段实施步骤

### Phase 1：原生音频层最小精准增强（Rust）
- [apps/nsh/src/audio/cues.rs](file:///Users/bugyaluwang/project/super-looi/apps/nsh/src/audio/cues.rs)：新增柔和的 `wake_soft()` 双音耳标（更短更轻，适合作为冷缓存兜底与「提示音」模式）。
- [apps/nsh/src/audio/buffers.rs](file:///Users/bugyaluwang/project/super-looi/apps/nsh/src/audio/buffers.rs)、[bridge.rs](file:///Users/bugyaluwang/project/super-looi/apps/nsh/src/audio/bridge.rs)、[workers.rs](file:///Users/bugyaluwang/project/super-looi/apps/nsh/src/audio/workers.rs)：
  - 新增 `play_wake_soft_cue()`（不清空 `capture`、不设 `suppress_until_sample`）；
  - 新增 `play_wake_ack_pcm(pcm, sample_rate)`（走主 24kHz AEC 输出流、不计入 `queued_playback_ms` 避免卡住 `listening` 状态、但向 `GateWorker` 暴露 `wake_ack_pending_samples` 防止级联回声误触发）。
- 在 [apps/nsh/src/audio/bridge_tests.rs](file:///Users/bugyaluwang/project/super-looi/apps/nsh/src/audio/bridge_tests.rs) 补充单元测试（验证不丢 capture、正确递减计数、`clear_playback` 立即清零）。

### Phase 2：`wake-ack` 深模块实现（TypeScript）
- 实现 `catalog.ts`：文案池、键规范化与哈希、PCM 首尾静音裁切 + 淡入淡出 + 时长/能量合法性校验。
- 实现 `store.ts`：`/home/voice-wake-ack/` 原子读写、内存热缓存、12 音色 LRU 清理、防连续重复随机抽签。
- 实现 `synthesizer.ts`：
  - Cascaded 云端 TTS（复用 `TtsBackend`）；
  - Realtime（Doubao / OpenAI / MOSS）独立短生命周期合成会话，支持 `AbortSignal` 随时中止（用户突然发起对话时立即让路）。
- 实现 `controller.ts`：180ms 连说检测状态机、命中缓存即时播报、`system` TTS 直播、冷缓存柔耳标兜底、播报中瞬时打断。

### Phase 3：接入 `VoiceRuntime`、双会话链路与配置 UI
- [apps/nsh/runtime/voice/credentials.ts](file:///Users/bugyaluwang/project/super-looi/apps/nsh/runtime/voice/credentials.ts) & [types.ts](file:///Users/bugyaluwang/project/super-looi/apps/nsh/runtime/voice/types.ts)：持久化 `wakeAckMode: "voice" | "chime" | "off"`（默认 `"voice"`），扩展 `VoiceAudioPort` 可选方法。
- [apps/nsh/runtime/voice/runtime.ts](file:///Users/bugyaluwang/project/super-looi/apps/nsh/runtime/voice/runtime.ts)：
  - 集成 `WakeAckController`；
  - 将 `fromWakeWord` 与 `onWakeAudioObserved` 同时接通 `LiveVoiceSession` 与 `CascadedVoiceSession`；
  - 在配置变更、切音色、切语言、待机空闲时自动 `syncProfile()`。
- [apps/nsh/store.ts](file:///Users/bugyaluwang/project/super-looi/apps/nsh/store.ts)、[VoiceSpaceView.tsx](file:///Users/bugyaluwang/project/super-looi/apps/nsh/ui/VoiceSpaceView.tsx)、[SettingsSpaceView.tsx](file:///Users/bugyaluwang/project/super-looi/apps/nsh/ui/SettingsSpaceView.tsx) & i18n：增加简洁的「唤醒应答」切换项（人声应答 / 轻提示音 / 关闭）。

### Phase 4：验证与独立 Review
1. **自动化测试**：
   - 新增 `apps/nsh/tests/voice-wake-ack.node.ts` 覆盖：PCM 静音裁切与边界校验、LRU 缓存与防重复抽签、四条链路（Doubao / OpenAI / MOSS / Cascaded）合成与异常隔离、180ms 连说跳过、停顿播报、播报中瞬时打断、勿扰时段静默、冷缓存柔耳标兜底。
   - 跑 `pnpm lint`、`pnpm typecheck`、Rust `cargo test`（音频桥接单测）及受影响语音定向测试（`voice-wake-cases`、`voice-cascaded-*`、`perf-voice-coldstart`）。
2. **独立只读 Subagent Review**：按项目规范，落地后交由独立只读子 agent 审查接口边界、状态生命周期、回声与并发竞态。
3. **横屏 UI 与真机/模拟器验收**：横屏核对设置项视觉样式与截图，真机实测“停顿等「我在」”、“Hey LOOI 帮我开灯”连说、“半途插话打断”三组场景。
