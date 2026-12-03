# 当前待办

## MOSS Live 狼人杀法官播报

- [ ] 修复六人局主动播报截断。iOS 模拟器发牌口令经 `session.commentary.append` 发出，约 2 秒 PCM 后服务端返回 `response.audio.stop / playback_timeout`，音频上下文的 `turn_id` 和 `chunk_id` 均为空。云端接受 `playback=server` 后同样截断。验收覆盖完整开场口令、切座和玩家发言交接，超时后已直接显示字幕并保留手动重播。预录问候实验可完成短句，长句出现添加前缀或整轮确认后仍超时，见[对照记录](docs/artifacts/werewolf-e2e/2026-12-03/moss-announcements.json)。

- [ ] 复查主页长回复中途断连。本次接收到 8731 ms 音频时，WebSocket 读取报 EPROTO（连接重置，未完成关闭握手）。另一次相同问题收到 6000 ms 音频后，服务端以 playback_timeout 中断对话。短问答完整播放。见[模拟器实测](docs/artifacts/werewolf-e2e/2026-12-03/README.md)。

## 插件按需安装与独立发版

- [ ] 配置仓库发行证书并发布首版插件后，在 iOS、Android 横屏真机从正式地址安装、登录、重启和卸载。

## 狼人杀语音与 Android 开发宿主

- [ ] 定位豆包冷启动耗时：在真机分开计量网关连接、会话就绪、首包返回。六次进房到首段 PCM 的中位数分别为 2810 ms（关闭预热）和 2833 ms（开启预热）。
- [ ] 修复 Android 开发宿主重新构建的 Rust E0308：生成的 android/lib.rs 在 nsh::ui_sets! 混用了两个 nsh_core 来源的 Registry，本次真机验证复用了已安装的开发宿主。

## MiniMax 语音

- [ ] 在横屏真机选择 MiniMax 音色，确认试听与对话回复均从扬声器播放所选音色。

## 米家摄像头现场声音

- [ ] 在横屏真机连接米家摄像头，分别通过局域网和中继打开现场声音，确认能听见现场说话，切换全屏后声音连续，关闭或退出预览后立即静音。

## 飞书连接器插件真机横屏验收

依据 [飞书连接器方案](docs/plans/feishu-connector-plugin-plan.md) 与 [飞书一键扫码绑定方案](docs/plans/feishu-one-click-binding-plan.md)。

- [ ] 在物理真机横屏页面验证飞书／Lark 一键扫码绑定（手机飞书扫码确认、同机「在飞书中打开」跳转授权、选错区域跨区自动切换、`App Secret` 仅落入系统密钥库与长连接自动上线），同时复核折叠区手动配置 `App ID` / `App Secret`、切网／前后台切换重连及清除凭据后的连接退出与密钥清理。
- [ ] 实测私聊与群聊 `@机器人` 多模态消息（图片、文件、Markdown 卡片回复及 `/new` 重置会话），核对普通未 `@机器人` 群消息仅入收件箱与评估提醒而不触发自动回复。
- [ ] 在 `ask` / `local_auto` / `yolo` 三种全局任务审批模式下分别通过飞书驱动任务与在实时语音对话中调用 `feishu_send_message`，核对拦截提示及自动放行行为。
- [ ] 开启智能语音提醒并自定义提示词，验证停留在非陪伴／非语音页时命中提醒能完整完成 `muted_broadcast` 播报，以及命中全局勿扰时段时跳过判定与发声。

## NSH 0.7.0 iOS 真机验收

- [ ] 在 iPhone 真机验证横屏首页，以及首次授予麦克风权限后的语音唤醒。ARM64 安装包已完成构建，包内 `NSMicrophoneUsageDescription` 和横屏声明已核对。

## 轻量定时调度与勿扰

依据 [轻量定时调度方案](docs/plans/lightweight-schedule-plan.md)。

- [ ] 在已签名 iOS 与 Android（含 Android 15+）实体真机横屏连接后补充实测：Android 短窗口 `dataSync` 保活服务与 `Service.onTimeout()`、长延迟 `AlarmManager` 闹钟在锁屏/进程被回收后重判勿扰声音与点击补跑，以及 iOS 真机 `UNUserNotificationCenter` 锁屏点击唤起与真实 VoiceOver/TalkBack 辅助朗读顺序（当前已完成全套单测、Rust/插件检查及 `iPhone 16e` iOS 26.3 模拟器横屏端到端交互与双色视觉验证）。

## 大厅米家监控直播

- [ ] 在 iOS／Android 真机上验证大厅 `039a01` 通过蜂窝网络的自动起播、重连和 UDP 控制命令回执。见[公网直播方案](docs/plans/xiaomi-camera-remote-streaming-plan.md)。

## 桌面凭据存储

- [ ] 在运行 Secret Service 且配置默认集合的 Linux 桌面执行 `desktop_system_store_round_trip`（`--ignored`），验证真实存储的重开、覆盖与幂等删除，并核对锁定集合解锁交互。macOS 实际钥匙串回归已通过；当前开发机没有 Linux Secret Service 运行环境。

## Rust Harness 移动端适配

- [ ] 核实 rpi 的 iOS/Android 构建依赖，以及与当前 Pi 1.5.0 会话格式、工具事件的映射；源码调研尚未建立移动端可用性证据。见 [Rust Harness 调研](docs/rust-agent-harness-research-2026-11-16.md)。

## 狼人杀功能审阅与体验优化

依据：[狼人杀功能审阅与优化方案](docs/plans/werewolf-review-and-optimization-2026-11-15.md)。

- [ ] P1：将副屏“狼人白天战术／狼人拍刀自爆”等角色专属内容纳入私密区域，遮牌时不暴露阵营。
- [ ] P1：随现有对局检查点保存并恢复 LAN 端口，验证主机 IP 未变时 App 冷启动后原玩家页面和座位凭据仍可使用。
- [ ] P2：暂停后在 LAN 动作实际执行处阻止阶段推进，并在副屏展示暂停状态、保留选择草稿。
- [ ] P2：将未收齐票时的结算入口改为明确的“提前结束，未投视为弃票”，降低其视觉优先级。
- [ ] 合并已有舞台防遮挡方案，优化大厅规则层级、当前发言焦点、LAN 收票进度与代操作入口。
- [ ] 在 iOS 或 Android 真机横屏核对历史列表与双栏复盘的安全区、换行、滚动位置、系统返回，以及夜晚和票型展开交互。
- [ ] 在 iOS 或 Android 真机横屏复测豆包环视发牌，核对反复查看、遮蔽底牌时语音连接和法官播报。
- [ ] 在真机横屏实听快速前进与回退时旧座号是否立即停播，以及最后停留座位的台词是否完整。
- [ ] 在 iOS 或 Android 真机横屏核对最后一位领牌后的倒计时，以及法官播报静音时说「开始游戏」提前入夜。

## 具身狼人杀 AI 裁判与视觉座位追踪真机底座验收

- [ ] 连接 iOS 或 Android 开发真机并吸合真实 LOOI 蓝牙底座（横屏 `844 × 390`），在木质／玻璃等不同摩擦系数圆桌上实测 `werewolf-judge` 发牌阶段的 `vision-person-tracker` 硬件人脸 `offsetX` 比例对脸闭环、黑夜声学掩护归位（`Decoy Sweep`）实耳听感无方位泄密，以及多人同局域网／手机热点下微信扫码副屏盲操与终局语音外放复盘；当前 iOS 模拟器横屏开发包安装调试、进程内 `LanRoomHost` 真实 TCP 多客户端对局 E2E 与全套状态机／安全不变量回归验证均纳入本轮自动化覆盖。

## 插件系统 v2 与本机前后摄真机横屏验收

- [ ] 连接 iOS 与 Android 开发真机，横屏（`844 × 390`）实测 `DeviceCameraHost` 本机前／后置摄像头授权弹窗、`<DeviceCameraPreview />` 横屏正向预览与前后台自动重绑、`VisionBroker` 多插件共享采样，以及连接真实 LOOI 蓝牙底座时的连续伺服（`acquireServo`）与首屏 `MorphableStage` 五姿态切换；当前桌面无头测试、QuickJS FFI、ObjC／Java 原生编译检查与跨插件生态回归均已通过。

## Realtime 开源会话层

- [ ] 若采用统一 WebRTC 媒体路径，先向豆包 Seeduplex／MOSS 确认直接 WebRTC／SDP 能力；当前公开直接接口只核实 WebSocket，边界见 [GPT-Live 与 SDK](docs/gpt-live-and-realtime-sdk-boundaries-2026-11-14.md)。

- [ ] 连接横屏开发真机，验收 SDK 会话下的 MOSS／豆包／OpenAI 麦克风、扬声器、明确打断、实际播放回执、家居工具与后台任务回播；MOSS／OpenAI 还需真实云端 E2E。SDK 已接入，20 项故障／语义测试、QuickJS 全语音链路和真实豆包约 10 秒云端音频通过，见 [接入记录](docs/openai-agents-sdk-integration-2026-11-14.md)。当前 devicectl 与 ADB 均无连接设备。

## MOSS-Live 真机验收

- [ ] 定位间歇性 TLS 握手断开：系统解析路径曾返回 curl 35，随后相同 IP 与 CDN 地址均成功到达 WebSocket 鉴权阶段；复现时关联 mihomo 路由与连接日志。证据见 [TLS 诊断](docs/moss-live-tls-diagnosis.md)。
- [ ] 连接开发真机，横屏安装 NSH 0.5.0 开发包，验收内置 WebSocket 的 MOSS-Live 实际鉴权、试听与对话。 已有横屏宿主的主页截断修复及 41.44 秒／19.36 秒完整播放通过，见 [主页 E2E](docs/moss-home-realtime-e2e-2026-11-14.md)；外放回录继续由下方 AEC 条目跟踪。

## QuickJS 家居恢复用例

- [ ] 定位 `packages/nsh-node-compat/test/verify-mobile-runtime.ts:355` 的恢复状态不匹配：模拟已提交意图、未落盘回执后，任务实际仍为 `succeeded`，用例要求 `unknown`。同一测试 bundle 在 QuickJS 0.14.1 与 0.14.2 均复现；其余 12 组兼容测试通过，App 原生 SDK 探针也受相同断言影响。

## 底座与智能家居语义分离

- [ ] 开发真机横屏复测：底座断连时仍可通过家居服务控制大厅台灯，“自己的补光灯”操作底座，家居服务错误按实际回执解释。语音／任务提示词与工具描述已分离，运行时回归及 GPT-4o 工具选择评估通过。

## Codex Cloud 插件

- [ ] 在 iOS／Android 真机横屏验证从插件详情页首次下载 CLI、升级、重启后的 CLI 版本和登录态，以及登录后加载账号环境。当前未发现已连接的真机。见 [CLI 升级与云端目录](docs/plans/codex-cli-update-and-cloud-picker.md)。
- [ ] 确认新版环境详情的仓库和分支字段，显示实际分支。环境选择目录返回名称和配置 ID。
- [ ] 在真机用过期的 App 登录令牌核对 CLI 刷新后加载个人和工作区环境。

- [ ] 在 App 内通过 `codex_exec` 委派创建／配置环境，再通过 `codex_cloud` 在该环境启动任务，核对真实受理回执；按实际执行结果处理缺少的能力或访问条件，不将单独实现环境管理 API 作为前置条件。
- [ ] 在真机选择 `video2rig`，核对 Prewarm、首条消息受理、按会话 ID 查询最新状态与最终回复。
- [ ] 处理 Codex EXEC 默认 sandbox 策略：App Linux 的 PR_SET_PDEATHSIG／getppid 修复及四组回归已通过，CLI 在 App Linux 隔离边界内实际执行 pwd 成功；默认 workspace-write 依赖当前 guest 未提供的 bubblewrap。
- [ ] 定位 iSH 中 vendored OpenSSL 的记录解密错误：reqwest 0.12.28／native-tls 0.2.14 返回 `0A000119 decryption failed or bad record mac`，X509VerifyResult=ok；同一进程的 rustls 路径成功。Codex 当前已固定使用验证通过的 rustls 路径。
- [ ] 补齐固定 NSH 版本的 Android 打包 runtime 后完成 APK 编译；本轮命令报告 `/private/tmp/super-looi-nsh-v040/target/android/debug` 不存在，Android 插件打包回归已通过。

## 语音过早接话与重复收音

- [x] 原生 `VoiceAudio` 已接入 Sonora AEC3。Android 默认取增益调整后实际写入扬声器的 PCM 为参考；显式 `system` 模式报告 HAL 创建、启用及读回结果。iOS 自动模式读取 `isVoiceProcessingBypassed` 并报告旁路状态。VoiceProcessingIO 启用失败时恢复默认音频会话模式并切换 Sonora，系统已启用但报告旁路时也使用 Sonora。系统 TTS 回退直接使用系统合成器，其音频绕过软件 AEC 的播放参考。状态包含实际后端、系统启用／旁路、延迟、ERLE 与失败原因。
- [x] 合成声学测试覆盖 40、60、100、180 ms 房间回声、播放清空后的重新收敛和双讲。收敛段抑制 42.7–42.8 dB，单讲结束时 ERLE 为 32.8–33.1 dB。80 ms 启动预填充、连续缺失两次 20 ms 参考回调、播放中途清空后的抑制分别为 43.7、43.1、43.8 dB。双讲时近端投影能量保留 49.6%–62.4%，信干比提升 10.5–13.0 dB。iOS arm64 真机、模拟器、Mac Catalyst 与 Android arm64、armv7、x86_64 的 Rust 目标均通过编译检查。
- [ ] 在 Android 与 iOS 横屏真机用外放播放同一段语音。仅扬声器发声时核对上行残余和误转写；用户同时开口时确认能打断播放，首词完整，记录实际路由和 AEC 状态。
- [ ] 核验用户提供的 `/Users/bugyaluwang/Downloads/aec.model`（100076 字节、SAMI 标识）与独立 SAMICore 运行库的兼容性，确认双路 PCM 推理接口、运行库获取与离线授权；音频处理结果继续交给现有 OpenAI／豆包 Realtime API。
- [ ] 评估通用 Realtime 框架迁移：以 LiveKit 官方 OpenAI 插件＋社区 Seeduplex 插件为主要候选，核对工具结果回传、音频截断和判停控制缺口，比较新增框架进程、手机工具 RPC 与现有本机适配层的成本，再决定是否迁移。
- [x] 实时语音上行按单调时钟的 20 ms 截止时间调度；每轮顺序补发最多三帧真实采集，空队列只发一帧静音。模拟定时器已验证执行耗时补偿、短时积压与超过 200 ms 暂停后的重新定时。
- [ ] 在真机横屏复核句中停顿和外放插话，记录最后一帧人声到服务端判停的间隔，再决定是否调整停顿窗口；三次真实握手已发送 `end_smooth_window_ms=2500` 和 `enable_custom_vad=true`，现有观测不足以判断参数失效。

## NSH 开发包传输


- [ ] 修复普通开发模式大包断线：NSH 0.4.0 开发服务单帧发送约 20.1 MB 字节码，客户端使用 tungstenite 默认 16 MiB 单帧上限；压缩开发构建可缩小包体，但源码保存后采用整包重载，不保留模块热更新状态。

## Android 横屏交互掉帧

- [ ] 为 Android 开发宿主将 NSH 脚本重载与 `android:debuggable` 分开配置。魅族 20 Pro 上仅关闭调试标志时，切页 P95 从 48–57 ms 降至 8 ms，TSX 保存重载在同一宿主进程中通过。[单变量对照](docs/navigation-performance.md#android-开发宿主单变量对照)
- [ ] 在已加载模型目录的同一配置下，分别测量管理页整页透明度动画和模型列表虚拟化对慢帧的影响。0.7.0 开发宿主切页 P95 为 24–32 ms，语音表单为 31–42 ms。[Android 真机复测](docs/navigation-performance.md#nsh-070-真机复测)

## Node 兼容包导出检查

- [ ] 修复 `packages/nsh-node-compat/scripts/check-exports.ts` 在 Node 中直接加载 `dist/shims/crypto.js` 的方式；当前因原生专用导入 `__nsh_native/crypto` 无法解析而失败。

## 任务真实链路

- [ ] 连接开发真机横屏验收任务选择、长上下文展开、搜索动作、失败／取消标记，以及查看任务后返回语音的跨连接播报；方案见 `docs/plans/task-execution-trace-plan.md`。

## Voice Agent 只读工具与自然委派

- [ ] 根据真实请求记录调整历史对话追问中的额外 `web_search` 调用；本地链路已能独立展示历史输入、搜索动作与最终回答。
- [ ] 接入语音直接只读 shell：覆盖文件／日志／环境及设备／任务／App 数据查询，执行接口取舍依据见 `docs/voice-agent-readonly-shell-and-handoff-research.md`。
- [ ] 连接手机开发真机后横屏验证自然委派：接下要求后继续闲聊、说话期间完成后空闲汇报、结束／重连后交付待发结果、语音停止工作及温热窗口内追问；当前 iOS 与 ADB 设备列表均为空。实现依据见 `docs/plans/voice-natural-handoff-plan.md`。

## 实时语音转写重复与文字越界

- [ ] 连接手机真机后复核「说一句话给我听听」的转写与横屏长句；整句事件、完成事件 `text`、下一轮回归以及 Mac 原生横屏渲染均已验证通过。

## 豆包预置音色

- [ ] 连接 iOS 或 Android 真机后核对选择器布局与实际试听；当前设备列表为空。

## 家居英文文案回归

- [ ] `app_ui::language_and_appearance_preferences_survive_reopening` 仍等待旧提示 `Connect your Xiaomi Home account`，当前家居服务页显示 `Sign in to Xiaomi Home`；音色专项与其他三项页面回归通过。

## 语音配置与同页调试

实施依据：[图二语音配置与同页调试计划](docs/plans/voice-debug-workspace-plan.md)。

- [x] 按图二实现服务卡片、对应配置、用户转写／回复与固定会话栏，直接在当前页开始和结束对话。
- [x] 完成豆包音色草稿试听、保存、应用并重连；试听采用不采集麦克风的短会话，结束后恢复原唤醒偏好。
- [ ] 完成 VoiceRuntime 服务切换、每服务音色与默认选择迁移，实测 OpenAI Realtime 的音色和试听后开放卡片。

## 家居与表情接入语音

实施依据：[家居控制与表情控制接入计划](docs/plans/voice-home-and-expression-integration-plan.md)。

- [ ] 家居工具对齐页面控制元语，打通实时语音直接查询、参数控制与房间批量操作，并同步 Pi 工具。
- [ ] 接入 72 表情口令及自主表达，统一显示优先级、到期恢复与会话清理。
- [ ] 完成双协议多工具按轮回传与续说、自动化回归及开发真机验收。

## 米家摄像头取流

三台摄像头的社区协议直连均已取得真实可解码视频，实测及原 HLS 失败证据分别见 [社区协议验证](docs/xiaomi-camera-community-verification.md) 与 [手机 HLS 验证](docs/xiaomi-camera-mobile-verification.md)。 接入按用户确认的「实时预览 + Agent 按需取帧」设计，见 [原生接入方案](docs/plans/xiaomi-camera-native-integration-plan.md) 与 [两端原生媒体研究](docs/xiaomi-camera-mobile-native-research.md)。

- [ ] 在真机验证前台无预览 JPEG、同 DID 共享解码与另一 DID 临时取帧，并接回 Agent 图片工具。现有 App 已接入 xiaomiio 账号和 MISS/CS2 原生预览；iPhone 16e 已显示大厅实时画面。复用范围与复杂度见 `docs/xiaomi-camera-community-solutions.md`。
- [ ] 新增 Pi 家居图片工具，返回真实 JPEG 图像块并接通当前视觉模型；现有家居工具仅返回文本，旧 VisionProvider 不是本链路。
- [ ] 在手机开发宿主验证真实显示首帧、连续播放、退出释放与前后台恢复；本轮成功证据来自 Mac 的三次约 20 秒媒体采样。
- [ ] 恢复魅族 20 Pro 的 USB/ADB 连接后，执行手机内置链路的延迟与播放／退出内存验收。

## 智能家居能力与视觉还原

实现说明：[家居能力与布局](docs/home-device-capabilities.md)。

- [x] 按真机调研补齐 MIoT 可写属性和动作映射、HA 风扇参数、能力元语组装；真实风扇具备 4 档风速、3 种模式、摇头及角度，空调具备温度/模式/风速，台灯具备亮度/色温及 11 项模式选择器。
- [x] 修复布局入口重复、尺寸按钮替代拖边、窗口宽度决定列数导致卡片过窄，以及 PM2.5 和家电图标缺少语义视觉的问题。
- [x] 修复洗碗机误归洗衣机、扫地机双刷耗材覆盖、电饭煲空转虚构进度、监控流/分辨率占位文案和存储单位（KB→GB）错误；证据见 `docs/artifacts/home-repair-audit/capability-inventory.json`。


## 设备排序与开关反馈

- [ ] 魅族 20 Pro 核对风扇开关的即时反馈与卡片位置保持；固定排序、乐观更新及轮询/连续点击/失败恢复回归已通过，开发宿主已热更新。

## Pi Agent 联网搜索与任务结果

- [ ] 区分执行循环结束与用户目标完成：上述真机任务 `toolCallsCount=0`，仍被保存为 `succeeded`；当前执行器只排除模型错误、取消和空回复。设计结果表达时覆盖能力不足和需要补充信息，避免通过匹配自然语言回复推断状态。

## Agent 记忆与上下文管理

依据见 [社区机制调研](docs/agent-memory-context-research.md)。

- [ ] 连接真机，横屏验收 Pi 标准资源与会话恢复、执行中补充要求、取消和 codemode 嵌套工具；自动化结果与接口见 [Pi 运行时接入](docs/pi-runtime.md)。
- [ ] 接通 MCP 首次浏览器登录：在 App 注册 `installNativeOAuthCallbackAdapter` 的 deep link 回调，并提供授权入口；已有令牌的保存与刷新已在真实 QuickJS 中验证。
- [ ] 基于现有 SQLite 持久化能力确定个人事实存储与统一写入入口，接通记住、纠正、遗忘及检索注入。
- [ ] 核对豆包/OpenAI 语音转写的持久化与摘要注入能力，确定语音重连接续逻辑会话的方式，并按实际模型窗口确定上下文预算。

## NSH Linux Shell 接入

依据见 [双端 Linux Shell 接入计划](docs/plans/nsh-linux-shell-openminis-plan.md)。

- [ ] 连接 iPhone 并配置有效开发签名后，运行 `test:ios --device <UDID>` 与 `test:linux:ios --device <UDID>`；本次用户确认 iOS 按双 SDK 构建检查交付，真机运行未执行。实现与验证见 `docs/nsh-linux-shell.md`、`docs/nsh-linux-shell-verification.md`。

## Android LIVE 音量键真机确认（2026-11-09）

- [ ] LIVE 声音偏小：已修复魅族 20 Pro 的默认听筒路由，真机确认 AAudio 输出切到扬声器 `deviceId:3`；待用户试听确认实际播报响度。
- [ ] 魅族 20 Pro 在 LIVE 实际播报时按实体音量键，确认改变的是语音外放响度；会话结束后确认音量键恢复原通道。开发宿主已安装，原生插件检查与 Java 编译通过。

## 中英双语接入

接入依据见 [NSH 中英双语接入调研](docs/nsh-multilingual-integration-research.md)，原执行步骤见 [历史计划](docs/plans/archive/nsh-bilingual-integration-plan.md)。

实现与验证见 [NSH 中英双语](docs/nsh-bilingual-integration.md)。
- [ ] 豆包英文专用音色 `en_female_jenny_uranus_bigtts` 在当前 `1.2.6.1` 模型与凭证下返回英文文本但零音频帧；如需提供英文专用音色，先核实适用的 S2S 音色 ID 并取得有声输出。

## LOOI 专属机械音色

- [ ] 试听 `assets/voice/looi-warm-mechanical-reference.wav` 后确定声线；在豆包音色设计或声音复刻中生成专属 Speaker ID，填入 NSH「语音 → 豆包输出音色」。当前 `DOUBAO_API_KEY` 请求 Seed Audio 1.0 返回 `403 resource not granted`。

## iOS 模拟器语音回灌（2026-11-08）

- [ ] 语音页待机仍显示旧对话：`VoiceSpaceView` 在非试听时直接显示非空字幕；`VoiceRuntime.preview` 保存助手字幕，`endSession`／`stop` 恢复，用户字幕也未清除。截图中的关灯确认来自 2026-11-14 12:57 的豆包会话 `8f7b076c70a84642b150736b6b75c814`：关灯任务结果经 `voice.notice` → `voice.delivery` → `speech_text_buffer.commit` 播报；MOSS 默认试听文本实际为「你好，我是 LOOI。我们可以开始聊天了。」。调整待机字幕展示及试听结束的字幕处理。
- [ ] iPhone 16e 外放回录与自动休眠：助手「大厅的灯已关闭，状态已确认」之后又开启近似同文用户话轮，约 65 秒后才在会话关闭时收尾；核对原始 VAD／转写活动与计时恢复，处理 AEC 回录。12 秒阈值未变，聚合记录尚不能确定具体未终结的阶段，见 [自动关闭核查](docs/voice-auto-sleep-diagnosis-2026-11-14.md)。

## NSH 自动语音唤醒 → 豆包 Realtime 对话（2026-11-07 规划）

调研与实施方案见 [开源社区调研](docs/voice-wake-realtime-community-research.md) 与 [NSH 语音唤醒实施方案](docs/plans/nsh-voice-wake-realtime-plan.md)。

- [ ] 排查魅族 20 Pro 横屏狼人杀「开局准备」偶发丢失唤醒监听。2026-11-22 复查时麦克风权限已授予、自动唤醒已开启，但最初无活动录音。进入「语音」页触发待机后，返回原页真人口述 Hey LOOI 成功。复发时记录关闭对话前后的语音阶段和原生音频错误码，定位待机未恢复的原因。
- [ ] 在魅族 20 Pro 横屏验证音频焦点恢复后，真人说出唤醒词能进入新的豆包会话。焦点归还后 KWS（唤醒词检测）录音恢复已在真机记录。

- [ ] **首版稳健基线（喊 Hey LOOI $\rightarrow$ 眼神/提示音就绪 $\rightarrow$ 开口多轮对话 + 12s 自动休眠）**
  - [x] 跨端原生库链接与模型资产打包管线：iOS 真机/模拟器静态链接、Android 三架构动态库注入和 16 KB 对齐、模型内嵌与沙盒释放。
  - [x] Rust 原生音频层：中英双语 KWS、专用推理线程、单流切换、就绪提示音与播放排空状态。
  - [x] `VoiceRuntime`：本地待机、Duplex 多轮与 12 秒静默自动休眠。
  - [x] 首屏和语音管理空间：唤醒开关、状态文案与前后台/米家登录生命周期联动。
  - [ ] 用真实麦克风分别说出 Hey LOOI、嘿露伊、你好露伊，记录唤醒准确率和误唤醒情况；iOS 模拟器已验证 Hey LOOI 口述命中并进入 LIVE 连接，其余口令和真机仍待测。
  - [ ] 用真实豆包 Duplex 凭证验证唤醒后的多轮播报、长句不误休眠与 12 秒静默回待机。
  - [ ] 用真实 OpenAI Realtime 凭证验证多轮、打断播放进度、工具续说与 Langfuse 中的完整 Voice → Agent Trace；当前已覆盖协议、运行时和追踪集成测试。
  - [x] Android API 34 模拟器首次麦克风授权、KWS 加载、单流切换与提示音探针通过；三 ABI APK 已构建并通过 16 KB 对齐验证。
- [ ] **后续备选优化：零等待连说增强（视首版实机体验按需启用）**
  - [ ] **备选 B1（冷启动有界 FIFO + 加速节拍追赶）**：唤醒词命中瞬间将词尾后的首句语音缓存在本地有界 FIFO（上限 3 秒），收到 `session.created` 后将豆包发送节拍器从 `20ms` 临时提速至 `11ms`（约 1.8x）排空积压帧后恢复 `20ms` 实时步进，支持 `"Hey LOOI 打开台灯"` 无需停顿连说。
  - [ ] **备选 B2（Warm Session 静音热备）**：在活跃交互驻座期预先建立豆包 WebSocket 并保持 `input_audio_mute.commit` 静默，本地 KWS 命中瞬间仅发送 `input_audio_unmute.commit` 实现 `0ms` 建连延迟。

## NSH 后续功能

- [x] LOOI 具身底座 SDK 与 NSH 接入（方案见 [`docs/plans/nsh-looi-sdk-integration-plan.md`](docs/plans/nsh-looi-sdk-integration-plan.md) 与 [`docs/plans/body-control-system-and-stepless-wheel-plan.md`](docs/plans/body-control-system-and-stepless-wheel-plan.md)）：已完成 iOS / Android 双端 `LooiBle` 原生桥接、`BodyRuntime`、实时语音与 Pi Agent 双通道 `control_looi_body` 工具（支持双轴无极脉冲、任意角度俯仰、无极补光亮度与电量查询），以及「底座」管理空间的 360° 无极变向摇杆轮盘、纵向头部滑动条、补光灯亮度滑杆与电量状态卡。
- [ ] LOOI 物理底座真机已验证 BLE 扫描、3 步握手及 `fed9` 上座通知；待实测脱座通知、360° 无极变向摇杆斜向转向手感与云台物理量程。
- [ ] 对照 [`andrey-tut/LOOI-Robot`](https://github.com/andrey-tut/LOOI-Robot) 的实测协议，完成以下真机核对：
  - [ ] 继续定位 [两套初始化真机对照](docs/looi-ble-live-verification.md) 中的具体必要步骤：记录目标底座固件版本，对照 `FEF0` 时间、`FEDA:8101`、通知顺序及社区 `FED8` 读取。
  - [ ] 真机核对新四方向字节 `7f00`、`8100`、`007f`、`0081` 及双轴合成向量是否产生预期的直行、原地旋转与差速弧线运动；既有三步握手配合 30 ms `FED0` 已保持连接约 6 分 27 秒。
  - [ ] 连续 `FED0` 心跳与头部/灯光写入并发时，真机曾显示“蓝牙特征值写入失败”：已定位 Android `BluetoothGatt.writeCharacteristic` 无应答写入在 `onCharacteristicWrite` 回调前仍占写锁，并在 `BodySupervisor` 中将 `FED0`/`FED1`/停止帧统一纳入 FIFO 30 ms 节流队列且在 `FED8`/`FED2` 60 ms 静默窗暂停无应答写入；待在物理底座上核对并发拖动摇杆、调节俯仰与灯光时是否彻底消除写忙报错。
  - [ ] 真机核对底座界面 `FED8` 电量/外接供电读取及 `FED2` 亮度滑杆（默认开灯 `50%` / `0x80`、满亮 `0xFF`）的物理效果。
  - [ ] 标定 `FED1` 的实际角度。用固定参考面测量中位 `0x87`、社区实测的 `0x5A` 和两端指令对应的姿态，记录有效控制区间。分步控制的真机对照见 [俯仰工具对照](docs/looi-ble-live-verification.md#俯仰工具对照2026-11-22)。
  - [ ] 评估 `FED9` 触摸与悬崖传感器解析。
- [ ] 蓝牙底座二次吸附真机联调：已在 `BodyRuntime` / `store.ts` 落地已配对底座的前台静默自动重连（`retrievePeripheralsWithIdentifiers:` / `TRANSPORT_LE` + 命中即停扫描）、手动断开保持，以及首屏二次吸附四重反馈（`dock_snap` / `undock_float` 表情、`LightToast`、`playDockCue` 音效与 `67° → 55°` 云台问候）；待搭配通电的 LOOI 物理底座核对真机断连恢复时延与 `FED9` 吸合/脱座手感。
- [ ] 双端真机麦克风、扬声器、AEC（回声消除）、后台音频和 LIVE 并发性能验证；模拟器合成 PCM 链路已有记录。
- [ ] MIoT 完整 OAuth fixture、回调 GET / POST 307 / 子资源请求测试及真实设备回读。
- [ ] 相机采集与视觉输入的原生接线。
- [ ] iOS 真机验证前台屏幕常亮、失活释放与再次激活恢复；设备目标编译检查已通过。
- [ ] 如需导入旧用户数据，实现旧端数据导出与 NSH 导入；旧源码见 `archive/legacy-hub-and-expo`。
- [ ] 商店签名、Android API 36 / AAB、32 位 ABI 运行与真机发布验证。
- [ ] Pi 预编译扩展、深链 OAuth 与图片处理的手机宿主验证；完整桌面 SDK 根入口的兼容问题见既有兼容层记录。

## 模型服务认证与订阅接入（2026-11-07 调研）

结论见 [接入范围与架构建议](docs/llm-provider-auth-research.md) 和 [MiniMax / MiMo 证据](docs/llm-china-provider-research.md)。

- [ ] ChatGPT 正式 plan usage：核验项目发行形态，手机系统浏览器 + 127.0.0.1 回调、OIDC 身份验证、注册复用、账号目录与 Responses 工具流。
- [ ] MiniMax M Plan：确认自有 App OAuth client 接入规则、国内/国际域名与个人交互用途；验证设备码登录和刷新。
- [ ] 小米 MiMo：先接按量 API 预设；第三方免 Key 授权与 Token Plan 对机器人场景的适用性待确认，不复用米家授权。
- [ ] 统一多连接/凭据生命周期、协议适配、旧配置迁移与模型发现；套餐额度耗尽不得静默转为按量扣费。

- [ ] 扩展候选落地：Kimi 会员 Key/OAuth 的自有客户端身份与个人交互范围；GLM 标准 API 明确避开 Pi 默认 Coding Plan endpoint；Qwen 新订阅第三方资格另验。
- [ ] 补齐 DeepSeek、Qwen/百炼、火山、硅基流动预设；腾讯/百度/OpenRouter 扩展目录；火山/Kimi 平台端超额计费设置需可见。


## 管理空间边缘衔接

- [ ] 连接开发真机核对管理空间横竖屏边缘与分隔线；代码已改为区域背景铺满、内容消费安全区，类型检查、构建、隔离后的 4 项 App UI 回归与独立审查通过。当前 ADB 无连接设备。

## 语音管理页

- [ ] 在已签名开发真机核对语音新布局、凭证保存、键盘输入及首次麦克风授权后重试。Mac 测试宿主保存凭证返回 `Keychain write unavailable (-34018)`；已配置截图采用内存状态预览。当前无连接真机。
- [ ] 开放服务切换时将语音服务选择落到 VoiceRuntime，保持豆包与 OpenAI 各自凭证及音色配置；当前顶栏标明 OpenAI Realtime 待接入。


## 语音主 Agent 与长期导演

实施顺序见 [Agent 架构微步骤计划](docs/plans/agent-coordinator-microsteps-plan.md)，社区依据见 [语音与多任务架构调研](docs/voice-agent-community-architecture-research.md)。

- [ ] 从微步骤 01 开始实施单任务启动入口，按 8 轮、56 步推进唯一持久协调 Agent 与多任务主链。
- [ ] 第 6 轮用真机对话记录调整观察频率与摘要预算；初版按完整对话轮次触发观察，结果汇总经过协调 Agent，表达复用语音空闲窗口。

## 大厅台灯控制回执（2026-11-12）

- [ ] 连接开发真机，横屏复测「关掉大厅台灯」、从两个候选中选择第二盏，以及大厅台灯亮度 255。核对米家动作与设备状态回读。当前 `devicectl` 和 ADB 均未发现真机。工程方案见 [语音家居控制优化](docs/plans/voice-home-target-resolution-plan.md)。
- [ ] 明确 `list_home_devices.query` 的原始名称／房间关键词契约；无匹配后扩大只读查询并结合 `room` 选择设备，回执区分无匹配与未连接。13:20 的 `hall 台灯 lamp` 被整段子串匹配过滤，13:21 的 `台灯` 查询成功并回读到关灯；诊断与重放证据见 [大厅台灯首次查询漏检](docs/home-device-query-diagnosis.md)。

## 家居设备离线卡片

- [ ] 连接开发真机，在横屏家居页核对设备断电与恢复后卡片、离线占位和控制入口随属性读取结果更新。

## 语音服务文档入口

- [ ] 连接开发真机，横屏核对「官方文档 ↗」在浅色／深色下的标题对齐与点击区域，并确认切换豆包、MOSS-Live、OpenAI 后系统浏览器打开对应文档；当前 devicectl 与 ADB 均未发现真机。


## 语音配置页模拟器 E2E 问题（2026-11-13）

- [x] 修复开启自动唤醒时停止试听／切换音色后的假对话状态：`VoiceRuntime.endSession()` 清除 purpose 后保留 speaking，异步 startWake 期间页面显示“对话中／正在回复”。实际 UI 与独立运行时探针均复现，见 [E2E 证据](docs/voice-preview-e2e-2026-11-13.md)。
- [ ] 听音复核切换音色后的实际听感与快速重播叠音；本轮已完成真实云端音频返回、UI 收尾及豆包连续五轮验收，未采集扬声器录音。

- [ ] 真机验证 MOSS 完整试听与唤醒交接；当前无连接设备，尚不能确定抢占是否为音频截断的唯一原因。若仍中断，读取 provider.response_cancelled / provider.audio_stop 的实际原因及播放回执失败记录。


## NSH 开发宿主热重载（2026-11-14）

- [ ] 修复公共 `nsh-dev` 客户端的接收容量与错误链，并重建开发宿主：普通包 32,873,600 字节触发 `Capacity(MessageTooLong { size: 32873600, max_size: 16777216 })`；独立探针只把帧上限设为现有消息上限 64 MiB 后，完整收到字节码和 14,215,726 字节 source map。NSH 0.5.1 仍未修复；现有 CLI 补丁不会更新已安装宿主。方案、分帧成本和验证范围见 [调研](docs/nsh-dev-transport-research.md)。8790 以 7.7 MB release 开发包恢复连接，修改后整包重载。


## 狼人杀 UI 视觉与舞台交互真机核验（2026-11-17）

- [ ] 连接已签名开发真机，在横屏（如 `844 × 390 pt`）浅色与深色模式下核验插件配置页角色行与总数摘要、首屏舞台 6 个核心画面（开局准备与双态切换、环视发牌、夜间隐私护盾及 LAN 副屏 `peek` 抽屉、白天桌席发言与 `StageCompanion` 字幕、公投进度条与 LAN 暗票等待、终局角色/时间线标签滑块）、以及顶栏状态胶囊 `[⋯]` `<Menu>` 与 `AlertDialog`/`Dialog` 弹窗交互。本轮检查 `xcrun devicectl list devices` 与 `adb devices -l` 均未发现已连接真机。

## 狼人杀语音与舞台状态

- [ ] 让实时语音根据狼人杀工具回执和当前舞台状态播报阶段。11 月 20 日 23:58 的豆包会话中，`werewolf_open_lobby` 返回 `phase: "lobby"`，随后助手口播进入狼人和预言家环节，期间没有后续工具调用。用户确认后续话轮由外放回录触发。复测时同时核对外放播报是否再次进入用户转写。

## 任务界面真机验证

- [ ] 在 iOS 与 Android 真机横屏复核任务页的触控、键盘弹出、VoiceOver／TalkBack 朗读顺序，以及减少动态效果设置下的标签切换。

## 豆包调光工具参数

- [ ] 复测豆包只调亮度时的工具参数。11 月 21 日 09:38 的大厅台灯会话前两次调用都提交 `color_temp_kelvin: "None"`，在 `tool.control_home_device` 阶段被拒绝，错误码为 `INVALID_ARGUMENT`。第三次调用省略该字段后回读亮度 255。

## 飞书群名查询

- [ ] 支持显示首批 100 个会话以外的群名。当前群名缓存只读取飞书会话列表的第一页，后续页的群在收发记录里显示为「群聊」。


## 低成本级联语音真机横屏验收（2026-11-30）

- [ ] 连接 iOS 真机执行 `pnpm dev:ios` 并在横屏下补测物理硬件相关项目（`iPhone 16e` 模拟器已完成模型流式下载/断点续传/SHA-256、`SystemTts` 试听、`NeuralGate` 启动、三槽位交互与横屏浅深色 UI 实测；当前 `xcrun devicectl list devices` 返回空）：
  - [ ] SenseVoiceSmall（~241 MB）冷加载耗时、通话峰值内存与停聊 90 s 后实例自动释放及二次唤醒恢复
  - [ ] 物理外放回声 AEC 不误打断与真机麦克风两段式打断（`<350 ms` 忽略 / 附和词 `-12 dB` 恢复 / 停机词静音 / `>=1.6 s` 或流式 `>=4` 字快断 + `chunkId` 已听截断回写）
  - [ ] 开启可选流式字幕时高负载丢新帧不积压延迟
- [ ] 连接 Android 真机在横屏下对齐复测 `AAudio` 动态 Ducking、`VOICE_COMMUNICATION` + `AcousticEchoCanceler`、`TextToSpeech` `onRangeStart` 兜底播报及骁龙设备 `libonnxruntime.so` 1.28.2 无 `SIGILL` 闪退（当前 `adb devices` 未连接设备）。
- [ ] 在真机设置或 `.env` 配置真实小米 MiMo（`mimo-v2.5-tts`）与 OpenAI（`gpt-4o-mini-tts`）Key 后，实测 MiMo 返回 WAV 头采样率/耗时与 OpenAI `pcm` 首包延迟（当前 `.env` 未包含对应 Key）。

## 狼人杀安卓真机实时播报

- [ ] 魅族 20 Pro 首轮白天复测记录一次豆包 `websocket.read / EPROTO`，底层原因是连接在关闭握手前被重置。最终轮连续点下一位时两条提示完整；连接重置的触发条件仍待定位。

## 飞书群列表访问

- [ ] iOS 模拟器已绑定机器人读取既有私聊成功，飞书群列表接口 `GET /open-apis/im/v1/chats` 返回 `230027`。需核对该机器人的租户授权与目标群可见性。

## 决策模型真机联调

- [ ] 在横屏真机配置有效凭据，验证插件请求和设置页的浅色、深色显示。

## 插件权限提示真机验收

- [ ] 在横屏真机触发飞书权限拒绝，用常用手机扫码开通权限，重试原操作后确认提示消失。
