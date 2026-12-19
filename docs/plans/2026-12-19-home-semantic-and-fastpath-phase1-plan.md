# 智能家居语义索引与语音控制 Phase 1 架构设计文档

> **状态**：Phase 1 已实施并同步架构与运行时声明  
> **适用范围**：智能家居全能力控制原语收敛、多设备语义编译器、MIoT/HA 批处理与低延迟调度、以及面向 Phase 2 端侧 Fast-Path（端侧快速通路）的底层接缝

---

## 1. 背景与核心瓶颈

在真实 45 台智能设备（435 条原始实体、245 项 `ApplianceControlPrimitive` 控制元语，其中 190 项可控、55 项只读指标）的脱敏基线分析中，现有控制链路暴露出四类结构性瓶颈：

1. **感知盲区与能力割裂**：
   - `context-brief.ts` 的 `MAX_HOME_DEVICES = 18` 盲目截断设备概览，导致超过一半真实设备在唤醒首轮不可见；
   - 语音工具与 Pi Agent 工具仅暴露 `turn_on` / `turn_off` 与 `brightness` / `color_temp_kelvin`，所有 `range`（温度/百分比）、`choice`（模式/风速档位）、`action`（清扫/回充/出粮）及多路开关通道均无法触达。
2. **结构性命名与域错位噪声**：
   - 大量灯具、空调主电源、冰箱、路由器插座、电脑与水阀落在泛化的 `switch` 域；
   - 房间归属与设备名称存在跨区错位（如位于 `杂物间` 的 `卧室灯`、位于 `大厅` 的 `天台开关`），且存在跨房间同名碰撞（`台灯`、`冰箱`、`摄像头`）。
3. **高风险控制与误批控隐患**：
   - `roomPowerEntities` 曾将所有 `lighting_power`（含 `冰箱`、`路由插座`、`电脑`、`水阀` 等插排/开关）纳入房间一键关灯/断电范围，存在严重误断电风险；
   - 语音侧缺少对越界数值、只读指标及高风险动作的 Fail-Closed（失败即拦截）校验。
4. **首屏/恢复延迟与全局排队阻塞**：
   - `listHomeDevices()` 存在 N+1 `fetchState` 风暴；MIoT 设备发现串行解析 Spec；多源连接串行执行；
   - `HomeRuntime` 使用单条全局 `commandQueue` 串行阻塞不同设备，且 256 上限的 `actions` 集合在高频房间批控后永久拒收新指令；
   - 切后台后 `HomeRuntime` 连接过期未在切回前台时自动热恢复（`warmUp`）。

---

## 2. 深模块边界与核心接口设计（Codebase Design）

遵循 `.agents/skills/codebase-design/SKILL.md` 的深模块（Deep Module）与局部性（Locality）原则，将领域转换、语义编译、传输批处理与运行时调度收敛在各自边界内，避免在 UI、Voice 与 Pi 工具之间重复拼装逻辑。

### 2.1 无状态原语命令转换器：`primitiveToHomeCommand`

- **模块位置**：`packages/home-devices/src/control-converter.ts`
- **接口契约**：

```ts
export type ValueValidationMode = "strict" | "clamp";

export function primitiveToHomeCommand(
  primitive: ApplianceControlPrimitive,
  targetValue?: unknown,
  options?: { readonly mode?: ValueValidationMode },
): ConvertedHomeCommand;
```

- **设计要点与不变量**：
  - **单一权威转换源**：Voice 工具、Pi 工具、UI 控制器（`apps/nsh/ui/home/home-actions.ts`）共用同一转换函数，彻底消除 UI 手写拼装与运行时工具的参数语义分叉；
  - **双校验模式分离（Strict vs Clamp）**：语音与 Pi Agent 默认使用 `"strict"` 模式，遇到非有限值、越界数值（`ERR_VALUE_OUT_OF_RANGE`）、非法选项（`ERR_UNKNOWN_OPTION`）、只读指标（`ERR_READONLY_METRIC`）或不可控项（`ERR_UNCONTROLLABLE`）时直接抛出 `HomeControlValidationError`（`stage = "home.command_conversion"`），做到 Fail-Closed（严禁静默截断）；UI 滑块拖拽显式传入 `{ mode: "clamp" }`，保证交互平滑性；
  - **量化步长对齐**：`quantizeRangeValue()` 使用 `.toFixed(8)` 与 `packages/home-assistant/src/miot/miot-entity-mapper.ts` 的 `quantizeMiot()` 对齐，避免浮点数精度漂移（如 `26.5` 变成 `26.500000000000004`）导致网关回读比对失败；
  - **灯光换算兼容**：当 `domain === "light"` 时自动将 `brightness_pct`（1..100）映射为网关字节亮度（1..255）并返回百分比作为 `actualTargetValue`。

### 2.2 设备语义编译器与零依赖拼音词典：`HomeSemanticIndex` & `pinyin-lexicon`

- **模块位置**：`packages/home-devices/src/semantic-index.ts`、`packages/home-devices/src/pinyin-lexicon.ts`
- **典型调用方**：`HomeRuntime`（构造水合与 `dashboard` 刷新重建）、`listAppliances` / `controlPrimitive`、`createVoiceHomeTools`、`createHomeTools`
- **核心设计**：
  1. **能力分级（`SemanticTier`）与风险分级（`RiskTier`）**：
     - `L1`（核心控制）：主电源开关、调光亮度/色温、温控目标温度、工作模式/风速档位、主启停动作；
     - `L2`（次级偏好）：童锁、指示灯、蜂鸣提示音、水洗/烘干细分参数、滤芯校准等；
     - `L3`（只读遥测）：全部 `kind === "metric"` 传感器指标；
     - `RiskTier` 划分为 `safe_fast`（允许快捷执行）、`guard_cloud`（冰箱、路由插座、电脑、水阀、监控关机、电热毯开启、加热类启动等，须用户二次确认 `confirm_high_risk: true`）与 `forbidden`（`lock`、`alarm_control_panel`、`gas`、`water_heater`、`garage_door`、`valve`、`siren` 等高危域与门锁型号，严格禁止旁路执行）。
  2. **共享房间批控安全守卫**：导出纯函数 `isSafeForRoomBatchPower(appliance)`，同时在 `packages/home-devices/src/device-aggregator.ts` 与 `apps/nsh/runtime/home-power-state.ts` 强制调用，确保 `guard_cloud` 与 `forbidden` 设备绝不进入 `roomPowerEntities.turnOnIds` / `turnOffIds`。
  3. **房间同义词与嵌入房间纠正**：维护双向房间等价类（`{大厅, 客厅, 起居室}`、`{天台, 阳台, 露台}`、`{卧室, 主卧, 次卧, 房间}` 等）；`extractInferredRoom()` 自动识别名称中携带的真实房间前缀/后缀（如 `杂物间` 中的 `卧室灯` 推断为 `inferredRoom: "卧室"`），检索时同时匹配 `assignedRoom` 与 `inferredRoom`。
  4. **零外部依赖拼音/模糊音素索引**：`pinyin-lexicon.ts` 内置纯 TypeScript 汉字拼音表与声韵母模糊归一（`zh/z`、`ch/c`、`sh/s`、`l/n`、`h/f` 及 `ing/in`、`eng/en`、`ang/an`），全程纯端侧内存计算，无任何第三方词库或外部进程依赖。
  5. **消歧与 Fail-Closed**：跨房间同名设备（如两台 `台灯` 或两台 `冰箱`）在缺乏房间限定词时返回 `status: "ambiguous"` 及候选列表，严禁猜测；越界数值在索引解析阶段即返回 `status: "out_of_range"`。

### 2.3 传输层与网关批处理优化：`packages/home-assistant`

- **模块位置**：`packages/home-assistant/src/types.ts`、`packages/home-assistant/src/transports/direct-miot-transport.ts`、`packages/home-assistant/src/core/gateway.ts`、`packages/home-assistant/src/core/voice-tools.ts`
- **关键改动**：
  - **消除 N+1 读取风暴**：在 `HaTransportAdapter` 新增可选接口 `fetchStates?(entityIds)`；`DirectMiotTransportAdapter` 将指定实体的属性合并为单次 `miotspec/prop/get` 批量请求；`HomeAssistantGateway.getStates(entityIds?)` 与 `listHomeDevices()` 全面切换为批量查询，并将 `snapshot.attributes.miot_read_errors` 显式映射为结构化 `read_error`（`code: "miot_property_read_failed"`），确保局部属性失败不被吞掉。
  - **并发 MIoT Spec 解析**：`DirectMiotTransportAdapter.discover()` 先对设备 URN 去重，再通过 `MAX_SPEC_CONCURRENCY = 8` 的有界并发池解析，冷启动发现耗时从串行 35+ RTT 降至批内并发，同时保留单设备 `discoveryFailures` 隔离。
  - **精简读写 RTT 的正交扩展点**：新增 `ExecuteCommandOptions`（`skipPreRead?: boolean`、`pollIntervalsMs?: readonly number[]`）挂载在 `gateway.executeCommand(command, options?)` 上，而不是污染 `@super-looi/contracts` 的 `HomeControlCommand`。仅当已知 `has_status_criterion === false` 的无状态动作（如 `button.press`）时才允许跳过 pre-read；默认轮询保持 `[0, 200]` ms 以兼容内存极速测试，真实网络传输由 `HomeRuntime` 传入 `[100, 180, 300, 450]` ms。

### 2.4 `HomeRuntime` 并发队列、安全撤单与热恢复

- **模块位置**：`apps/nsh/runtime/home.ts`、`apps/nsh/runtime/worker/server.ts`
- **调度与生命周期机制**：
  - **按设备分区队列（Per-Device Queues）**：将单一 `commandQueue` 替换为 `deviceQueues = new Map<string, Promise<unknown>>()`，以 `device_id`（回退 `entity_id`）作为锁粒度。不同设备彻底并行（房间批控不再互相阻塞），同一设备内的写操作严格串行保序，队列尾节点在 `.finally()` 自动清理防止内存泄漏。
  - **有界 FIFO 去重窗口**：`actions` 从 `256` 硬上限报错改造为 `MAX_DEDUP_ACTIONS = 2048` 的有界 FIFO 淘汰集合，避免全屋批量控制耗尽配额。
  - **`canDispatch()` 单次撤单 vs 传统 `action.signal`**：保留 `action.signal` 触发 `invalidate()` 的既有行为以兼容 Pi 任务取消测试契约；新增 `HomeAction.canDispatch?: () => boolean`，在命令出队真正发往网络前做前置检查，返回 `false` 时仅中止该次动作（抛出 `stage: "home.dispatch", code: "home_action_cancelled"`），绝不销毁共享的 `HomeRuntime` 连接。
  - **多源并发挂载与分区读取**：`openConnection()` 通过 `Promise.all(activeSources.map(connectSource))` 并发建立多数据源，并按确定性顺序构建 `entityOwnerMap`；`compositeTransport.fetchStates()` 按所属数据源分区并发批量读取。
  - **冷启动水合与前台热恢复（`warmUp()`）**：构造函数同步从 `home_cache`（`dashboard-v1`）在 `<5ms` 内编译首份 `HomeSemanticIndex`；`warmUp()` 通过 `warmingUp` Promise 合并并发调用，不仅处理 `!this.owner` 断连场景，也处理切后台超过 30 秒后 `this.owner` 仍在但 `!isHealthy()` 或快照过期的场景，并在 `WorkerRuntimeServer.syncUiContext()` 切回 `"active"` 时静默触发；离线/瞬态错误收敛进 `lastError` / `connectionError`，不抛出未捕获异常。
  - **回读快照写回与摄像头隐私保护**：`control()` 成功验证（`applied` / `noop`）后同步刷新 `owner.lastKnownSnapshots`；关闭 `direct_miot` 摄像头主电源前自动调用 `stopCamera()` 释放实时预览会话。

### 2.5 工具层与 UI 状态协同

- **Voice & Pi 双环对齐**：`apps/nsh/runtime/voice/tools/home.ts` 与 `apps/nsh/runtime/tools/home-tools.ts` 保留旧版 `service + brightness / color_temp_kelvin` 参数，并新增 `controlId + value`、`confirm_high_risk` 及 `room + category + value` 房间批控模式；`VoiceHome` 采用 `Pick<HomeRuntime, ...> & Partial<Pick<HomeRuntime, ...>>` 保持与历史单测 stub 的零改动兼容；Pi 房间批控在执行前逐台写入 `home_action_evidence` WAL 记录（初始状态 `"unknown"`），完成后回写真实回执或高风险跳过原因。
- **全量情境简报**：`apps/nsh/runtime/voice/context-brief.ts` 移除 `MAX_HOME_DEVICES = 18` 截断，按房间聚合输出所有真实设备（优先过滤 `simulation`），受 `MAX_AMBIENT_CHARS = 4000` 总预算约束。
- **Store 与 UI**：`apps/nsh/ui/home/home-actions.ts` 通过 `primitiveToHomeCommand(..., { mode: "clamp" })` 统一命令拼装；`apps/nsh/store.ts` 收敛连接与刷新链路；`apps/nsh/scripts/build-runtime.ts` 同步导出 `VoiceHome`、`HomeRuntime`、`HomeApplianceSummary`、`HomeControlPrimitiveResult`、`RoomBatchControlResult` 等 TypeScript 声明至 `apps/nsh/generated/*`。

---

## 3. 架构权衡（Trade-offs）

| 设计决策 | 备选方案 | 选择理由与代价 |
| :--- | :--- | :--- |
| `ExecuteCommandOptions` 放在 `gateway.executeCommand()` 参数中 | 直接扩展 `@super-looi/contracts` 的 `HomeControlCommand` | 保持跨包协议纯数据化，避免无关消费端被动感知传输层重试与 pre-read 优化参数。 |
| `canDispatch()` 与 `action.signal` 并存 | 修改 `action.signal` 语义使其不再调用 `invalidate()` | 保留既有 Pi 任务取消契约与测试语义零回退，同时为语音/批控/后续急停提供非破坏性的单次撤单能力。 |
| `primitiveToHomeCommand` 默认 `"strict"`、UI 显式传 `"clamp"` | 全局统一 clamp 或全局严格拒绝 | 避免语音误识别数值被静默截断（违背 Fail-Closed），同时不损伤 UI 滑块拖拽体验。 |
| 单源 `simulation` 保留经典路径 | 强行将单源 simulation 并入全量多源目录 | 保持 `HomeRuntime.list()` 与历史 `demo.total === 1` 测试契约 100% 兼容，仅多源或新接口使用全量目录。 |
| 构造期同步水合 `home_cache` + 前台 `warmUp()` | 每次唤醒阻塞等待云端 `discover()` + `getStates()` | 首屏及语音唤醒 `<5ms` 内即有完整语义索引可用，同时后台合并刷新保障 30s 过期状态自愈。 |

---

## 4. Phase 1 -> Phase 2 演进边界

Phase 1 在不引入新运行时进程与原生依赖的前提下，为 Phase 2 端侧 Fast-Path 奠定了全部契约与索引基础：

1. **语音路由接缝（`IntentRouter` & `FastPathDomainPack`）**：
   - Phase 2 将在 `DualLoopAiBus` 之外引入 Fail-Open（写前推理异常或超时立即降级 `"pass"` 放行至云端 LLM，写后失败严格 `"handled: true"` 绝不重试）的 `IntentRouter`；
   - `HomeRuntime` 将作为首个内置宿主领域包直接注册其 `HomeSemanticIndex` 与执行回调，可选插件通过 `PluginAiCapability` 动态热注册与刷新自身领域包。
2. **纯 Rust 端侧推理与音频无损交接**：
   - `HomeSemanticIndex` 的别名、拼音音素键、`L1/L2/L3` 层次与 `RiskTier` 规则将在 Phase 2 编译为带 CRC32 校验的二进制热索引供 `apps/nsh/src/audio/fastpath/` 原子替换；
   - 升级 `SharedWakeRing` 与 `VoiceSocketPrewarmer` 延迟发送豆包 `session.create`，并利用 Phase 1 新增的 `HomeAction.canDispatch()` 配合音频 `generation` 原子计数器实现 0ms E-Stop（急停）全链路撤单。

---

## 5. 验证与质量门禁

Phase 1 交付需满足以下自动化检查与验证矩阵：

- **仓库守卫与架构同步**：`pnpm check:guards` 与 `pnpm check:arch` 全量通过（无越界本机路径、无断链、架构源码锚点完整）；
- **静态分析与类型检查**：`pnpm lint` 与 `pnpm typecheck`（含 `apps/nsh` generated 声明与 `evals`）零错误通过；
- **单元与契约测试**：覆盖 `@super-looi/home-devices`、`@super-looi/home-assistant`、`test:home-power`、`test:home-control`、`test:home-cache`、`test:voice-runtime` 与性能基准测试；
- **45 设备脱敏离线评测**：基于脱敏 45 设备 / 190 控制基线的语义与语音意图回放评测通过，`guard_cloud` / `forbidden` 拦截率与越界 Fail-Closed 达成 100%。
