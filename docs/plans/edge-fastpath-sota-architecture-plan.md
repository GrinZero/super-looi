# Super-LOOI 旗舰端侧语音 Fast-Path 架构调研与训练方案（Phase 2 SOTA Design）

> **SLFP v2 架构演进注记（当前生产实现）**：经真音频端到端消融验证，旧版 `.slfp` v1 从零训练的 485 KB 裸 Mel 声学网络存在严重声学域鸿沟（纯音频未见集 Hit Rate 仅 13.1% / 噪声 9.8%、纯音频 `SetChoice` 为 0%）。现已结构性重构为 **三层神经-符号音素快脑架构（`.slfp` v2，181.0 KB INT8，0 额外安装包增量）**：
> 1. **声学感知底座（复用已内置预训练模型，0 extra MB）**：复用 `Silero VAD v6.2`（[gate_mobile.rs](../../apps/nsh/src/audio/gate_mobile.rs)）做 32ms 神经起止检测（96ms pre-roll 避开 `chunk-16` 双语静音漂移，640ms 无声快退，超长 Fail-Closed）+ 复用 [kws.rs](../../apps/nsh/src/audio/kws.rs) 已打包的 `sherpa-onnx-kws-zipformer-zh-en-3M` (`chunk-16`, `RTF ≈ 0.016`) 在 [frontend.rs](../../apps/nsh/src/audio/fastpath/frontend.rs) 中流式产出 **263 维带调中文声韵母 + 英文 ARPAbet 音素流**；
> 2. **纯 Rust 因果音素快脑（[model.rs](../../apps/nsh/src/audio/fastpath/model.rs), 181.0 KB INT8, < 1ms CPU）**：`Embedding(263->96) + LayerNorm + 3×Causal DS-Conv(d=[1,2,4]) + 2×UniGRU(96)` + 3 路轻量头（`action[10]`、`bio[7]+early_exit[1]`、`reject[1]+guard_cat[10]`），彻底移除容易漂移的 64-d 文本原型双塔；
> 3. **纯 Rust 符号验证与安全核**：同源 263-token 静态全量 CJK 字表（[pinyin_table.rs](../../apps/nsh/src/audio/fastpath/pinyin_table.rs)，覆盖 20,892 / 20,902 汉字，$O(1)$ 查询）、半全局局部音素对齐与动作-控制能力筛选（[vocab.rs](../../apps/nsh/src/audio/fastpath/vocab.rs)、[matcher.rs](../../apps/nsh/src/audio/fastpath/matcher.rs)）、纯音频 `SetChoice`/`SetRange` 选项与声调敏感 `sh í / s ì` Fail-Closed 校验（[numbers.rs](../../apps/nsh/src/audio/fastpath/numbers.rs)）、以及音素+文本双空间 10 类护栏与急停白名单前置校验（[guards.rs](../../apps/nsh/src/audio/fastpath/guards.rs)、[mod.rs](../../apps/nsh/src/audio/fastpath/mod.rs)）。
> - **端到端真音频实测（纯音频零文本提示，3M Zipformer → 纯 Rust `FastPathEngine`）**：未见豆包干净集 Hit Rate **81.43%**（房屋内有效无歧义目标 **95.0%**，Hit+Enrich **97.14%**，动作匹配 **95.71%**）、急停 **87.5%**（防 `"听/亭子/别动它/停不下来"` 误触 100%）、未见新插件零重训直出 **100.0%**（带噪 **83.33%**）、纯音频 `SetChoice` **75.0%**、`SetRange` **91.67%**、混响噪声 Hit Rate **52.86%**（Hit+Enrich **78.57%**）、安全非直出 **100.0%**、负样本误触发（干净 / 噪声 / 7 条真实人类普通话录音）全线 **0.0%**，Rust 推理均值 **0.77 ms**（P95 **1.32 ms**）。
>
> **阶段前置**：本方案基于 Phase 1（全能力家居控制元语、本地语义索引 `HomeSemanticIndex`、批量 `getStates` 与按设备隔离队列）的验证基线制定，作为 Phase 2 模型训练、纯 Rust 推理引擎及跨领域 `IntentRouter` 落地的唯一技术蓝图。  
> **运行边界**：App 运行时端侧 Fast-Path 推理 100% 采用纯 Rust / 移动端原生自承载实现，零 Python、零开发机 CLI 或外部中转进程依赖；离线训练与多说话人 TTS 数据合成仅在训练工作站离线阶段运行。

---

## 1. 设计目标与参考基线对比

### 1.1 Super-LOOI 生产约束 vs 参考工程基线

参考材料中的 `65 KB 音素神经网络` 架构展示了纯 Rust、零堆分配与「宁漏勿误（Precision Over Recall）」护栏的有效性，同时其复盘也明确指出了两道物理天花板：
1. **离散音素流 310 ms 前瞻延迟底噪**：依赖下游 Zipformer2 chunk-8 离散音素输出导致首音素存在固有前瞻延迟；
2. **封闭 57 类分类头无法支持动态设备与插件扩展**：固定设备枚举头难以直接适配 Super-LOOI 真实环境中的 **45+ 台动态异构设备（190 个可控元语、同义词与域错配、跨房同名）** 以及未来可选插件的 **免重发 App 热注册**。

因此，Super-LOOI 不机械照搬固定 65 KB 尺寸限制、3 层网络或单一封闭分类头，而是围绕 **豆包 Duplex V3 Realtime 主力模式 + Cascaded 级联模式** 的生产闭环重构如下：

| 维度 | 参考基线（v1 65KB 音素快脑） | Super-LOOI Phase 2 旗舰方案（SOTA） | 核心收益 |
| :--- | :--- | :--- | :--- |
| **声学输入特征** | 依赖 ASR 解码后的 263 维离散音素序列（~310ms 前瞻底噪） | 直接复用 [mel.rs](../../apps/nsh/src/audio/mel.rs) 同源 **80-bin log-Mel（10ms 因果帧流）**，辅以可选 Zipformer 音素线索 | 消除 310ms 离散音素前瞻延迟，直接捕获连续声学/韵律与反悔停顿 |
| **参数体量与算力** | 固定 65.0 KiB（33,248 FP16 参数） | **400 KB – 1.5 MB（INT8/FP16 纯 Rust 权重）**，ARM64 NEON + 标量回退 | 仍保持单帧 < 1ms、整句 < 5ms 延迟与常驻 < 5% 单核占用，表征容量提升 10×+ |
| **词表与扩展性** | 57+1 固定封闭类别，增删设备或新领域需重训 | **通用动作/槽位神经骨干 + 热编译动态实体/音素索引解耦** | 设备增删、用户改名、新插件安装 **零重训热更新** |
| **云端协同模式** | 通用 Realtime 通道 | 深度对齐 **豆包 Duplex V3 Realtime**（`VoiceSocketPrewarmer` 裸连接延迟 `session.create` + `SharedWakeRing` 回溯突发）与 **Cascaded 级联模式** | 命中时零云端计费与零首包等待；未命中时零吞字无损交棒 |
| **插件路由契约** | 单一智能家居域 | `DualLoopAiBus` 之外的通用 **Fail-Open `IntentRouter`** + `PluginAiCapability` 下 **`FastPathDomainPack`** | 可选插件免重发 App 热接入快路径与 `enrich` Top-K 注入 |

---

## 2. 端侧旗舰神经网络与纯 Rust 推理引擎设计

### 2.1 流式因果声学前端（复用 `mel.rs`）

现有 [apps/nsh/src/audio/mel.rs](../../apps/nsh/src/audio/mel.rs) 已实现纯 Rust SIMD 友好的 `WhisperMel`（16 kHz 单声道、`N_FFT = 400`、`HOP_LENGTH = 160` 即 10ms 步长、80 维 Slaney log-Mel 滤波器组），但当前 `compute_into()` 采用面向 8 秒整窗的非因果全局 `max_val` 归一化。Phase 2 新增严格因果的增量式 `StreamingMelExtractor`：
- 复用 `WhisperMel` 预计算的 Hann 窗、400 点 FFT 旋转因子（twiddle factors）与稀疏 CSR Mel 滤波器权重；
- 维护 `400` 采样点滚动帧缓存，每进入 `160` 采样点（10ms 帧）以 $O(1)$ 复杂度输出 1 帧 80 维对数梅尔特征：
  - **因果对数钳位**（不使用 8s 全局峰值）：$m_t[k] = \ln(\max(E_{\text{mel}}(t, k), 10^{-6}))$；
  - **因果指数滑动归一化（EMA CMVN）**：$\mu_t = (1 - \alpha)\mu_{t-1} + \alpha m_t$，$v_t = (1 - \alpha)v_{t-1} + \alpha (m_t - \mu_t)^2$（$\alpha = 0.01$，前 10 帧预热钳位），输出 $\hat{m}_t[k] = (m_t[k] - \mu_t[k]) / \sqrt{\max(v_t[k], 10^{-4})}$；
  - PyTorch 训练管线与 Rust `StreamingMelExtractor` 共用同一份确定性黄金浮点测试向量（`max_abs_err < 1e-5`）；
- 在测试平台（macOS）与移动端（iOS / Android）运行完全一致的纯 Rust 算子，保证离线评测与真机数值比特级对齐。

### 2.2 因果流式骨干网络（20ms 步长 Causal Conv-GRU / Multi-Scale TCN）

为兼顾高准确率、快速连读数字分辨与纯 Rust 零框架极速推理，模型主干采用 **20ms 因果深度可分离卷积金字塔 + 轻量单向 GRU（Causal DS-Conv + UniGRU）**：
1. **声学子采样前端（20ms / 50 Hz）**：仅用 **1 层**步长因果卷积 `Conv1d(k=5, stride=2)` + 1 层 `Conv1d(k=3, stride=1)`，将 10ms 帧率降采样为 **20ms/步（50 Hz）**——相比 40ms（25 Hz）为快语速中文数字（如「二十四」，单音节约 100–120ms = 5–6 帧）留足 CTC 帧分辨率，避免连续数字发生 CTC blank 塌缩。
2. **多尺度因果残差块（4 层 Causal TCN-DSConv, `d_model = 128`）**：膨胀率 `dilation = [1, 2, 4, 8]`，局部感受野覆盖 ~0.9s 上下文，完全因果（Zero Future Lookahead），支持逐 20ms 步增量缓存 Ring 状态执行。
3. **因果序列编码器（2 层 UniGRU, `hidden = 128`）**：聚合长距离跨词依赖（例如识别句尾反悔词「算了别开了」推翻句首「打开客厅灯」）。
4. **参数预算**：INT8 对称逐通道量化（per-channel symmetric INT8）+ FP16 嵌入/归一化层，模型权重体积控制在 **~700 KB – 1.4 MB**（单核 CPU 整句增量计算 < 3 ms，峰值工作内存 < 256 KB 固定栈/静态缓冲）。

### 2.3 四路解耦输出头 + 内嵌文本侧原型编码器（Decoupled Architecture）

在豆包 Duplex V3 主力模式下，云端未启用本地 Zipformer2/SenseVoice，端侧音素与语义表征**完全自承载于本模型**。骨干网络隐藏状态 $h_t \in \mathbb{R}^{128}$ 驱动 4 个解耦输出头，并与 `.slfp` 内嵌的文本/音素原型编码器联合对齐：

1. **声学-音素 CTC 头 & 实体对齐嵌入头**：
   - **CTC 音素词表（约 76 词元）**：`<blk>` + 普通话 21 个声母（显式区分 `sh`, `s`, `zh`, `z`, `ch`, `c`, `n`, `l`, `f`, `h`）+ 38 个无调韵母 + 16 个高频数字/英文音素；
   - **声学槽位嵌入**：由 `[device_span]` / `[room_span]` 池化出 **64 维 L2 归一化向量** $e_{\text{utt}} \in \mathbb{R}^{64}$；
   - **内嵌文本/音素原型编码器（权重直接随 `.slfp` 下发）**：包含共享音素词表嵌入与轻量 1 层双向文本编码器 + `64-d` L2 投影矩阵，由纯 Rust `DynamicEntityIndex` 在设备增删或插件热注册时对新实体别名直接前向算出 $e_{\text{entity}} \in \mathbb{R}^{64}$（**真正做到未见新设备零重训向量召回**）。
2. **通用动作意图与控制类型头（Universal Action & Primitive Kind Head）**：
   - 输出 10 类通用控制原语动作（`turn_on`, `turn_off`, `set_range`, `step_up`, `step_down`, `set_choice`, `trigger_action`, `room_batch`, `estop`, `non_control_escalate`）及方向极性（绝对值 / 微调幅度档位：小/中/大）。
3. **因果槽位边界与流式早退头（BIO Span & Early-Exit Head）**：
   - 帧级 BIO 边界头标出 `[room_span]`、`[device_span]`、`[value_span]`，精准分离房间限定词、设备主体词与数值词；
   - 流式早退分支输出 `p_escalate(t)`：当连续 2 个 20ms 步（或 40ms）满足 `p_escalate > 0.90`（如闲聊「明天北京天气怎么样」）时，不等尾静音结束即提前交棒云端。
4. **10 类对抗抗误触护栏头（Guardrail & Uncertainty Head）**：
   - 显式预测 `p_reject` 与 10 类拒收诱因概率（否定、疑问、条件复合、闲聊跨应用、软件媒体控制、体感描述、模糊估算等），与确定性规则护栏构成双重保险。

### 2.4 纯 Rust `.slfp` 权重格式与构建期嵌入策略

在新增模块 `apps/nsh/src/audio/fastpath/` 中实现纯 Rust 推理引擎（零 ONNX Runtime、零 Python、零动态内存分配热路径）：
- **`.slfp`（Super-LOOI FastPath）二进制封装**：32 字节固定头（Magic `"SLFP"` + Format Version + Quant Mode + Input/Hidden Dim + Audio/Text-Encoder Section Offsets + **IEEE CRC32**），同时打包声学骨干与文本原型编码器权重；加载时严格校验 CRC32，校验失败或模型缺失时立即 Fail-Open 退回云端；
- **构建期与测试隔离（[build.rs](../../apps/nsh/build.rs)）**：在 `build.rs` 宿主早退分支之前生成 `OUT_DIR/fastpath-model-bundle.rs`，提供 `bundled_fastpath_model() -> Option<&'static [u8]>`（模型文件存在时内嵌，训练前缺省返回 `None`），并支持运行期 `setFastpathModel({ bytesBase64 })` 热加载，确保 macOS `cargo test` 与 iOS/Android 在模型训练落盘前后均可独立编译测试；
- **SIMD 加速**：在 `aarch64` 下启用 NEON `vdotq_s32` / `vfmaq_f32` INT8×INT8 与 FP32 FMA 内核；在非 NEON 平台自动走 4 路循环展开纯 Rust 标量实现。

---

## 3. 开放词表零重训热更新与确定性安全底座

### 3.1 解耦式开放词表热编译管线

神经网络只理解「声学音素、通用动作意图、槽位边界与拒收语义」，**完全不记忆具体设备名称与插件清单**。实体识别由纯 Rust 热编译索引器 `DynamicEntityIndex` 完成：
1. **输入来源**：
   - Phase 1 的 `HomeSemanticIndex`（含 L1/L2/L3 分层、剥离品牌型号后的 `coreName` 与 `aliases`、房间同义词、内嵌房间纠偏 `inferredRoom`、`riskTier`、`[min, max, step]` 范围）；
   - Phase 2 可选插件通过 `FastPathDomainPack` 注入的领域实体与动作规则。
2. **纯 Rust 离线/端侧 G2P 与双向匹配**：
   - 内置轻量中文常用汉字读音表（覆盖多音字规则与连读变调）+ 基础英文词汇音素规则，将每个实体的 `aliases` 与 `roomAliases` 编译为：
     - 多音素序列 Trie / 编辑距离倒排索引（支持声母/韵母模糊混淆类：`z/zh`, `c/ch`, `s/sh`, `n/l`, `f/h`, `in/ing`, `en/eng`, `an/ang`）；
     - 轻量文本/音素子词投影得到的 64 维规范原型向量 $e_{\text{entity}}$。
3. **无锁热切换**：宿主在设备增删、改名或插件安装/卸载后推送新索引快照，Rust 侧通过原子指针/双缓冲交换，**毫秒级热生效、零模型重训、零重启**。

### 3.2 「宁漏勿误」10 类护栏与确定性中文数字解析器

1. **10 类对抗负样本双重拦截（神经护栏 + 确定性规则）**：
   - ① 否定与反悔（「别开灯」「不要关」「算了别开了」）；
   - ② 疑问与状态查询（「空调多少度」「客厅灯开了吗」「为什么不亮」）；
   - ③ 条件与复合指令（「如果太暗就开灯」「关灯顺便放首歌」）；
   - ④ 闲聊与跨应用（「查天气」「定七点闹钟」）；
   - ⑤ 近音非目标设备消歧（跨房同音串控必须满足唯一置信差门限，否则交由 `enrich` 或询问）；
   - ⑥ 影音软件控制域隔离（「屏幕亮度」「系统音量」「息屏」不误触照明亮度或开关）；
   - ⑦ 缺主语模糊指令（「调高一点」「拉大一点」多设备适用时拒绝猜默认设备）；
   - ⑧ 高危开关与体感描述（`冰箱`、`路由插座`、`电脑`、`水阀`、`门锁` 及 `guard_cloud`/`forbidden` 目标 100% 拦截于快路径之外；「屋里有点冷」交云端建议）；
   - ⑨ 模糊估算与越界值（「大概 26 度」「十来分钟」「空调调到 5 度」）；
   - ⑩ 未开放高阶指令与外语混合长句。
2. **确定性中文数字与 `shí / sì` 状态机（绝不让神经网络猜数字）**：
   - 仅截取 `[value_span]` 对应的 20ms 音素 CTC 帧片段送入纯 Rust 确定性解析状态机；
   - 在数字音节起始帧提取 CTC 对数概率边际 $\Delta_{\text{sh/s}} = \log P(\text{"sh"}) - \log P(\text{"s"})$，严格区分平翘舌 `shí (10)` 与 `sì (4)`；当声学置信边际处于模糊区（$|\Delta_{\text{sh/s}}| < 1.2$）时直接 **Fail-Closed** 转 `FastPathEnrich`/云端确认，绝不猜「十四」还是「四十」；
   - 原生支持小数（「二十六度半」→ `26.5`）、百分比（「亮度调到三十」→ `30`）与档位映射（「二档」→ `choice` 匹配）；
   - 解析出的数值立即经权威设备 `[min, max, step]` 边界校验：**越界一律 Fail-Closed 拒收退云，绝不静默硬夹（clamp）**。

### 3.3 音频级 0ms 急停与世代号作废

扩展 [apps/nsh/src/audio/buffers.rs](../../apps/nsh/src/audio/buffers.rs) 现有 `AudioBuffers.generation` 机制：
- 触发紧急急停（「停」「停下」「别动，停！」且通过防误停锚点复核——拦截「客厅」「先别停」「把暂停键按一下」，放行「别动，停！」）时：
  1. Rust 侧立即执行 `clear_playback()`（0ms 清空待播队列）并原子递增 `AudioBuffers.generation`；
  2. 原生音频桥向 TS 运行时发射高优 `EmergencyStop { generation, reason }` 事件（同批次 `drainFastpathEvents()` 中始终最先处理 `emergency_stop` 再校验其余事件世代号，消除竞态）；
  3. TS 运行时同步中止当前 `LiveVoiceSession` / `CascadedVoiceSession` 轮次（`applyInterrupt("manual")`）、调用 `BodyRuntime.stop("user_stop")` 停止含插件舵机在内的全部底座运动，并将当前会话的 `HomeRuntime` `canDispatch()` 世代锁置为失效，阻止排队中尚未发网的控制指令继续执行。

---

## 4. 高质量离线训练数据管线与 SOTA 训练策略

> **离线训练边界**：训练管线（PyTorch + 离线合成/增强脚本）仅运行于研发工作站，App 二进制内零 Python 依赖。

### 4.1 语料合成与多场景声学增强管线

1. **模板驱动与大模型改写文本生成**：
   - 基于 Phase 1 脱敏 **45 台设备 / 190 个可控元语** 构造全覆盖指令语料（`toggle` / `range` / `choice` / `action` / 房间批量 / 品牌长名 / 房间同义词 / 跨房同名 / 拼音混淆）；
   - 同步构造 10 类全量对抗负样本（与正样本呈强前缀/后缀共享，如「把客厅灯打开」vs「**别**把客厅灯打开」「把客厅灯打开**了吗**」「打开客厅灯**……算了别开了**」）。
2. **多说话人离线 TTS 合成**：
   - 优先使用本地可用多音色离线工具（如 macOS `say` 11+ 中文/粤语/台湾口音音色）与离线工作站配置的高拟真 TTS API（如 `.env` 中配置的 MiniMax / Doubao 音色接口，仅离线合成批处理使用），生成覆盖男女老少、快慢语速的多样化干净语音。
3. **SOTA 物理声学增强（On-the-Fly Augmentation）**：
   - **远场混响**：随机卷积真实/合成房间脉冲响应（RIR，`RT60 ∈ [0.2s, 0.8s]`）；
   - **强噪声对抗**：叠加 `-7 dB ~ +15 dB` 信噪比（SNR）的电视人声、厨房抽油烟机、风扇、敲击与白噪声（直接复用家居场景背景声）；
   - **口音与频响扰动**：微调共振峰、语速拉伸（`0.85× ~ 1.20×`）、随机高通/低通模拟手机与底座不同麦克风频响，强化「换麦不漂移」与 `z/zh`、`n/l`、`shí/sì` 鲁棒性。

### 4.2 联合多任务与抗误触损失函数

$$\mathcal{L} = \mathcal{L}_{\text{intent}} + \lambda_{\text{bio}} \mathcal{L}_{\text{BIO}} + \lambda_{\text{ctc}} \mathcal{L}_{\text{phoneme}} + \lambda_{\text{contrast}} \mathcal{L}_{\text{InfoNCE}}(e_{\text{utt}}, e_{\text{entity}}) + \lambda_{\text{exit}} \mathcal{L}_{\text{early\_exit}} + \alpha_{\text{FP}} \mathcal{L}_{\text{neg\_guard}}$$

- **35× 非对称假阳性惩罚（Asymmetric FP Penalty, $\alpha_{\text{FP}}$）**：对抗负样本误判为控制指令施加重罚，将纯模型误触压至近零；
- **对比学习声学-语义对齐（InfoNCE）**：拉近说话人语音片段嵌入 $e_{\text{utt}}$ 与对应标准化实体描述原型 $e_{\text{entity}}$ 的距离，推开同房/跨房近音干扰项（Hard Negatives），保证新增未见设备名零重训可召回；
- **流式早退一致性蒸馏**：用整句教师模型输出指导前 60%–80% 帧的早退头预测，在保证闲聊不误杀短控制指令的前提下最大化提前交棒收益。

---

## 5. 豆包 Duplex V3 Realtime 主力 & Cascaded 无损交棒闭环

### 5.1 扩展 `SharedWakeRing` 为双视图 16s 共享环形缓冲

现有 [apps/nsh/src/audio/wake_ring.rs](../../apps/nsh/src/audio/wake_ring.rs) 仅在有双麦 DoA 的 `KwsStandby` 下保存 2.0s 立体声 DoA 窗（单麦或 iOS 模拟器下不写入）。Phase 2 将其升级为双视图架构：
- **DoA 视图（保留）**：2.0s 高采样率立体声环形窗，供 `GccPhat2MicLocalizer` 唤醒瞬时测向；
- **16s 单声道交棒回溯视图（新增）**：**16s / 512 KiB @ 16 kHz 单声道**单写多读环形缓冲，直接在 `AudioBuffers::captured()` 入口写入（覆盖 `KwsStandby`、`RealtimeCapture`、`CascadedCall`、单麦与 iOS 模拟器全场景），并在 `AudioBuffers::switch_mode()` 从 `KwsStandby` 切入唤醒评估/通话态时 **不清空该 16s 环缓、不触发 2400 采样点（150ms）`suppress_until_sample` 静音吞字门**（仅在显式耳标提示音或切回待机时抑制）。支持从 `kws_end_sample_16k - 300ms`（4800 采样点）起按 20ms 包精确回溯。

### 5.2 两条对话形态的音频闸门（Audio Gating）与延迟零税

1. **形态 A：唤醒起聊首轮（`fromWakeWord: true`）**：
   - 待机进入即确保 [socket-prewarmer.ts](../../apps/nsh/runtime/voice/socket-prewarmer.ts) 保持 **零计费裸 WebSocket 预热**（仅 DNS+TLS 1.3+WS Upgrade，**绝不提前发送 `session.create`**）；
   - `VoiceRuntime.pollStandby()` 命中唤醒词后不直接 `LiveVoiceSession.open()`，而是进入 **唤醒后快速评估窗口（`wake_eval`）**，由后台 `FastPathWorker` 从 `kws_end_sample_16k` 回溯读取连说指令：
     - **若命中 `FastPathHit`**：本地 1 跳执行家居工具、立即 `wakeAck.cancel("fastpath_hit")` 取消「我在/在呢」防撞话，**仅使用零 WebSocket 本地音频**（`speakSystemTts` / 本地缓存 `WakeAckStore` 提示音，严禁走会触发豆包建连的 `muted_broadcast`）播报确认并直接切回 `standby`。全程 **零 `session.create`、零音频上云、零云端计费**；
     - **若判定 `FastPathMiss` / `FastPathEnrich`（含流式早退）**：立即创建并打开 `LiveVoiceSession` 取用预热裸 WS 发送豆包 `session.create` 握手，并在 [live-tick.ts](../../apps/nsh/runtime/voice/live-tick.ts) 中受控突发（每 20ms tick 最多发送 `<= 4` 帧 `input_audio_buffer.append` 且受 `pendingWrites < 6` 约束，严守 [sdk-transport.ts](../../apps/nsh/runtime/voice/sdk-transport.ts) `writes < 8` 上限），从 `SharedWakeRing` 回溯 `kws_end - 300ms` 至当前帧追平实时流，做到 **0ms 建连等待、0 首字丢失**。
2. **形态 B：已建连豆包 Duplex V3 会话内的连续多轮追问**：
   - 当豆包会话已打开且检测到新一轮用户起声时，启用有界 **`FastPathHold` 音频闸门（上限 `<= 1000ms` / 50 包）**，暂存当前轮局部帧而不立即发送 `input_audio_buffer.append`；
   - **若 Fast-Path 命中并完成执行**：直接丢弃 `FastPathHold` 中本轮指令帧（防止豆包云端同时听到并重复执行同一控制），本地 `speakSystemTts` / 本地音频播报回执；
   - **若未命中、流式早退或达到 `1000ms` 闸门上限**：立即解除闸门，按每 tick `<= 4` 帧控速突发刷入豆包上行流，随后无缝衔接实时语音。
3. **Cascaded 级联模式协同（[turn-runner.ts](../../apps/nsh/runtime/voice/cascaded/turn-runner.ts)）**：
   - 通过 `utteranceId` 与 `generation` 关联 Rust `FastPathAudioEvent` 与 `CascadedVoiceSession`：`handled` 时立即取消 `activeAsrController`、`cancelLocalAsr(utteranceId)` 与 `PreemptiveTurnManager` 抢跑，并标记该 `utteranceId` 已完结防止 ASR 终稿二次触发；
   - `enrich` 时将 Top-K 上下文绑定到对应 `utteranceId`，通过 `AiTurnDraft.contextBlocks` 注入 `turnWaterfallNote` 并作废缺少上下文的抢跑猜测。

---

## 6. 通用 `IntentRouter` 与 `FastPathDomainPack` 插件契约

遵循 [codebase-design](../../.agents/skills/codebase-design/SKILL.md) 深模块原则，将快路径路由收敛为独立于 [ai-bus.ts](../../apps/nsh/runtime/plugins/ai-bus.ts) 之外的窄接口 `IntentRouter`，避免污染 `DualLoopAiBus` 插件洋葱瀑布流：

1. **宿主能力扩展（[contracts.ts](../../apps/nsh/runtime/plugins/contracts.ts)）**：
   - `PluginAiCapability` 新增 `useFastPathDomainPack(pack: FastPathDomainPack, scope?: EffectScope): FastPathDomainPackHandle`；
   - 返回的句柄提供 `updateEntities()` / `invalidateEntities()` 与 `Dispose`，随插件启停/卸载自动完成动态词表与原生音素索引热卸载；
   - 内置家居 `HomeRuntime` 直接作为宿主一等域包（`"home"`）注册至 `IntentRouter`，无需走可选插件清单权限门槛；可选插件仅需具备 `ai.tools` 或 `ai.context` 任一权限即可热注册，**无需重发 App**。
2. **双模路由与写后不重试安全铁律**：
   - **`handled`（全快路径零 LLM 直出）**：仅当意图明确、目标唯一、`riskTier === "safe_fast"`、数值/选项合规且负样本护栏通过时触发；
   - **`enrich`（半快路径上下文增强）**：遇到跨房歧义、`guard_cloud` 高危设备或中等置信度时，将 Top-K 匹配实体（含 `applianceId`、`room`、`controlId`、`range`/`options`、`riskTier`）注入 `AiTurnDraft.contextBlocks`，使豆包 Realtime / Cascaded LLM 无需再花 1 轮调用 `list_home_devices`，单轮直达目标控制或安全确认；
   - **`pass`（Pre-Write Fail-Open）vs Post-Write No-Retry**：
     - 路由计算超时（`budgetMs <= 25ms`）、权重损坏或预测异常时，严格 **Fail-Open** 降级为 `pass` 放行云端；
     - **一旦 `executeFastPath` 已尝试向设备发送写指令并发生 `write` / `readback` 失败或 `unknown` 回执，必须返回 `{ handled: true, receipt, spokenReply }` 透明保留真实 `stage`/`code`/`reason`，严禁 Fail-Open 回退云端触发二次重复写操作**。
