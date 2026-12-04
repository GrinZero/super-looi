# 当前待办

## 语音、MOSS Live 与回声消除

### 问题修复与功能待办

- [ ] 修复 MOSS Live 狼人杀六人局主动播报截断：`session.commentary.append` 发出约 2 秒 PCM 后服务端返回 `response.audio.stop / playback_timeout`（`turn_id` 和 `chunk_id` 为空），`playback=server` 同现；复查主页长回复中途断连（8731 ms 时 WebSocket 读报 `EPROTO`、6000 ms 时报 `playback_timeout`），见 [对照记录](docs/artifacts/werewolf-e2e/2026-12-03/moss-announcements.json) 与 [模拟器实测](docs/artifacts/werewolf-e2e/2026-12-03/README.md)。
- [ ] 定位 MOSS-Live 间歇性 TLS 握手断开（`curl 35`），复现时关联代理路由与连接日志；见 [TLS 诊断](docs/moss-live-tls-diagnosis.md)。
- [ ] 定位豆包冷启动耗时：真机拆分计量网关连接、会话就绪与首包返回（现有进房到首段 PCM 中位数：关闭预热 2810 ms，开启预热 2833 ms）。
- [ ] 调整语音页待机字幕展示与试听结束字幕清理，避免待机时残留旧对话字幕。
- [ ] 排查豆包仅调亮度时提交 `color_temp_kelvin: "None"` 导致 `tool.control_home_device` 返回 `INVALID_ARGUMENT` 的参数容错或提示词约束。
- [ ] 核实豆包英文专用音色（原 `en_female_jenny_uranus_bigtts` 在 `1.2.6.1` 下返回英文文本但零音频帧），如需提供则更换有效 S2S 音色 ID；见 [NSH 中英双语](docs/nsh-bilingual-integration.md)。
- [ ] 将 72 表情口令／自主表达（含优先级、到期恢复与会话清理）及家居房间批量操作接入实时语音；见 [家居与表情接入计划](docs/plans/voice-home-and-expression-integration-plan.md)。
- [ ] Voice Agent 接入直接只读 shell（文件／日志／环境及设备／任务／App 数据查询），并按真实请求记录调整历史对话追问中的额外 `web_search` 调用；见 [只读 Shell 与委派调研](docs/voice-agent-readonly-shell-and-handoff-research.md)。
- [ ] 推进语音主 Agent 与长期导演多任务主链，并在第 6 轮用真机对话记录调整观察频率与摘要预算；见 [Agent 架构微步骤计划](docs/plans/agent-coordinator-microsteps-plan.md) 与 [社区架构调研](docs/voice-agent-community-architecture-research.md)。
- [ ] 试听 `assets/voice/looi-warm-mechanical-reference.wav` 确定 LOOI 专属机械音色声线，解决当前 `DOUBAO_API_KEY` 请求 Seed Audio 1.0 返回 `403 resource not granted` 后生成专属 Speaker ID。
- [ ] 可选调研与备选：核验 `/Users/bugyaluwang/Downloads/aec.model`（100076 字节、SAMI 标识）与独立 SAMICore 运行库兼容性；评估 LiveKit（OpenAI + 社区 Seeduplex）及 WebRTC/SDP 能力边界（见 [GPT-Live 与 SDK](docs/gpt-live-and-realtime-sdk-boundaries-2026-11-14.md)）；视实机体验按需启用唤醒零等待连说备选 B1（3 秒有界 FIFO + 11 ms 追赶）或 B2（Warm Session 静音热备）（见 [语音唤醒方案](docs/plans/nsh-voice-wake-realtime-plan.md)）。

### 横屏真机验收

- [ ] AEC3 与判停：在 iOS 与 Android 横屏真机外放测试上行残余、误转写、双讲插话首词完整度、实际路由与 AEC 状态，以及句中停顿到服务端判停间隔（`end_smooth_window_ms=2500`、`enable_custom_vad=true`），同时核查外放回录导致的 12 秒自动休眠延迟（见 [自动关闭核查](docs/voice-auto-sleep-diagnosis-2026-11-14.md)）。
- [ ] 级联语音（Cascaded Voice）：iOS 真机补测 SenseVoiceSmall（~241 MB）冷加载／峰值内存／停聊 90 s 自动释放与二次唤醒、物理外放两段式打断（`<350 ms` / 附和词 `-12 dB` / 停机词 / `>=1.6 s` 或 `>=4` 字快断 + `chunkId` 截断回写）及流式字幕高负载丢帧；Android 真机补测 `AAudio` 动态 Ducking、`VOICE_COMMUNICATION` + `AcousticEchoCanceler`、`TextToSpeech` `onRangeStart` 兜底及骁龙设备 `libonnxruntime.so` 1.28.2 稳定性；补配小米 MiMo（`mimo-v2.5-tts`）与 OpenAI（`gpt-4o-mini-tts`）真实 Key 实测首包延迟与采样率。
- [ ] 自动唤醒：真机麦克风实测 `Hey LOOI`／`嘿露伊`／`你好露伊` 准确率与误唤醒；排查魅族 20 Pro 狼人杀「开局准备」偶发丢失唤醒监听，以及验证音频焦点恢复后口述唤醒进入豆包会话。
- [ ] 实时语音与配置页：在 iOS／Android 横屏真机实测豆包／MOSS-Live／OpenAI 三服务（含 SDK 会话、真实云端 E2E、多轮／打断／工具续说／家居与任务回播／自然委派，见 [接入记录](docs/openai-agents-sdk-integration-2026-11-14.md) 与 [自然委派方案](docs/plans/voice-natural-handoff-plan.md)）、MiniMax 与豆包预置音色选配／试听听感与快速重播防叠音、横屏长句转写、Android LIVE 外放响度与实体音量键通道恢复、以及「官方文档 ↗」浅／深色对齐与跳转。

## 狼人杀插件

### 问题修复与功能待办

依据：[狼人杀审阅与优化方案](docs/plans/werewolf-review-and-optimization-2026-11-15.md)。

- [ ] P1：将副屏“狼人白天战术／狼人拍刀自爆”等角色专属内容纳入私密区域，遮牌时不暴露阵营。
- [ ] P1：随对局检查点保存并恢复 LAN 端口，验证主机 IP 未变时冷启动后原玩家页面与座位凭据仍可用。
- [ ] P2：暂停后在 LAN 动作执行处阻止阶段推进，副屏展示暂停状态并保留选择草稿。
- [ ] P2：未收齐票时的结算入口改为“提前结束，未投视为弃票”，并降低视觉优先级。
- [ ] 合并舞台防遮挡方案，优化大厅规则层级、当前发言焦点、LAN 收票进度与代操作入口。
- [ ] 让实时语音严格依据工具回执与当前舞台状态播报阶段，防止 `werewolf_open_lobby` 后越权口播未进入的夜间环节。
- [ ] 定位魅族 20 Pro 狼人杀白天复测中偶发的豆包 `websocket.read / EPROTO` 连接重置触发条件。
- [ ] 用 NshDev 六人局验证终局快速结算时旧台词中止、排队台词丢弃与终局播报。

### 横屏真机验收

- [ ] 在 iOS／Android 真机横屏（浅色与深色）核对插件配置页、历史列表与双栏复盘（安全区、换行、滚动、系统返回、夜晚与票型展开），以及舞台六大核心画面和顶栏菜单／弹窗触控交互。
- [ ] 在真机横屏复测豆包环视发牌（反复看牌／遮牌下的连接稳定）、快速前进／回退切座旧座号即时停播，以及最后一位领牌倒计时与静音时口述「开始游戏」入夜。
- [ ] 吸合真实 LOOI 蓝牙底座，在木质／玻璃圆桌实测 `vision-person-tracker` 硬件人脸 `offsetX` 比例对脸闭环、黑夜声学掩护归位（`Decoy Sweep`）防方位泄密、以及多人同局域网／热点微信扫码副屏盲操与终局外放复盘。

## 飞书、Codex 与可选插件

### 问题修复与功能待办

- [ ] 飞书群名查询支持翻页读取首批 100 个会话以外的群名（当前后续页群聊显示为「群聊」）。
- [ ] 排查飞书群列表接口 `GET /open-apis/im/v1/chats` 返回 `230027` 的机器人租户授权与目标群可见性。
- [ ] Codex CLI（见 [CLI 升级与云端目录](docs/plans/codex-cli-update-and-cloud-picker.md)）：处理默认 `workspace-write` sandbox 依赖 guest 内 bubblewrap 的限制；定位 iSH 中 vendored OpenSSL 的 `0A000119 decryption failed or bad record mac`（当前已固定走验证通过的 rustls 路径）；确认新版环境详情的仓库与分支字段以展示实际分支。
- [ ] 配置仓库发行证书并发布首版可选插件，在 iOS／Android 横屏真机完成从正式目录地址的安装、登录、重启恢复与卸载验收。

### 横屏真机验收

- [ ] 飞书连接器（见 [飞书连接器方案](docs/plans/feishu-connector-plugin-plan.md) 与 [一键扫码绑定方案](docs/plans/feishu-one-click-binding-plan.md)）：实测一键扫码绑定、同机跳转授权、跨区自动切换、密钥库存储与长连接上线，以及手动配置、切网／前后台重连与清除凭据退出；验证私聊与群聊 `@机器人` 多模态（图／文件／Markdown 卡片／`/new`）与未 `@` 群消息仅入收件箱；在 `ask` / `local_auto` / `yolo` 下验证任务驱动与语音 `feishu_send_message` 审批；验证智能语音提醒（`muted_broadcast`）、全局勿扰跳过，以及触发权限拒绝后扫码开通并重试使提示消失。
- [ ] Codex Cloud：在 iOS／Android 横屏真机验证插件页首次下载 CLI、升级、重启版本与登录态保持、过期令牌刷新后加载个人／工作区环境；通过 `codex_exec` 建环境再用 `codex_cloud` 跑任务并核对回执；选择 `video2rig` 核对 Prewarm、首条消息受理、状态轮询与最终回复。
- [ ] 插件系统 v2 与本机前后摄：真机横屏实测 `DeviceCameraHost` 权限弹窗、`<DeviceCameraPreview />` 横屏正向预览与前后台重绑、`VisionBroker` 多插件共享采样、连续伺服 `acquireServo` 与首屏 `MorphableStage` 五姿态切换。
- [ ] 邮件连接器插件真机横屏验收（跟踪于 Issue `#19` / `#20`，方案见 [邮件连接器方案](docs/plans/mail-connector-plugin-plan.md)）：使用真实 Google Gmail（个人账号或 Workspace 自定义域名 + 自定义 Google OAuth Client）完成 App 内 OAuth 登录、Token 刷新（`刷新授权`）与 `invalid_grant` 后的重新登录，验证按发件人/时间/未读搜索邮件与线程、打开完整对话线程并点击「在原邮箱打开」定位原邮件；同时补充验证自定义 IMAP/SMTP 邮箱（如 Gmail 应用专用密码 / QQ / 163）及 Linux Guest 中 `himalaya --json account check`。

## 智能家居与米家摄像头

### 问题修复与功能待办

- [ ] 新增 Pi 家居图片工具，返回真实 JPEG 图像块并接通当前视觉模型（见 [原生接入方案](docs/plans/xiaomi-camera-native-integration-plan.md) 与 [社区方案复用](docs/xiaomi-camera-community-solutions.md)）。
- [ ] 补齐 MIoT 完整 OAuth fixture、回调 `GET / POST 307` 与子资源请求测试及真实设备回读。

### 横屏真机验收

- [ ] 米家摄像头：在真机验证前台无预览 JPEG、同 DID 共享解码与另一 DID 临时取帧；验证大厅 `039a01` 蜂窝公网自动起播、重连与 UDP 控制回执（见 [公网直播方案](docs/plans/xiaomi-camera-remote-streaming-plan.md)）；分别在局域网与中继下验证现场声音开关、切换全屏声音连续及关闭／退出立即静音；恢复魅族 20 Pro ADB 后验收手机内置链路的真实首帧延迟、连续播放、退出释放、前后台恢复及内存占用。
- [ ] 智能家居控制与状态：真机横屏复测底座断连下台灯（家居）与补光灯（底座）语义分离及家居错误透传；复测语音「关掉大厅台灯」、双候选选第二盏及亮度 255 回读（见 [语音家居控制优化](docs/plans/voice-home-target-resolution-plan.md)）；魅族 20 Pro 核对风扇开关即时反馈与固定排序；核对设备断电与恢复后的离线卡片状态与控制入口实时更新。

## LOOI 物理底座

在已通电的 LOOI 物理底座上完成真机联调（对照 [真机对照记录](docs/looi-ble-live-verification.md) 与 [`andrey-tut/LOOI-Robot`](https://github.com/andrey-tut/LOOI-Robot)）：

- [ ] 实测脱座通知、360° 无极摇杆斜向手感与云台物理量程，以及二次吸附自动重连时延与 `FED9` 吸合／脱座四重反馈。
- [ ] 核对初始化必要步骤（记录固件版本，对照 `FEF0` 时间、`FEDA:8101`、通知顺序与社区 `FED8` 读取）。
- [ ] 核对四方向字节 `7f00`、`8100`、`007f`、`0081` 及双轴合成向量对应的直行、原地旋转与差速弧线运动。
- [ ] 并发拖动摇杆（`FED0`）与调节俯仰（`FED1`）／灯光（`FED2`），验证 FIFO 30 ms 节流队列与 60 ms 静默窗是否彻底消除 Android `BluetoothGatt` 写忙报错。
- [ ] 核对 `FED8` 电量／外接供电读取与 `FED2` 亮度滑杆物理效果；用固定参考面标定 `FED1`（中位 `0x87`、社区 `0x5A` 及两端）的实际角度区间（见 [俯仰工具对照](docs/looi-ble-live-verification.md#俯仰工具对照2026-11-22)）。
- [ ] 评估 `FED9` 触摸与悬崖传感器解析。

## Agent 记忆与上下文管理

依据见 [社区机制调研](docs/agent-memory-context-research.md)。

- [ ] 基于现有 SQLite 持久化确定个人事实存储与统一写入入口，接通记住、纠正、遗忘与主动检索注入（跟踪于 Issue `#34`）。
- [ ] 核对豆包／OpenAI 语音转写持久化与摘要注入能力，确定语音重连接续逻辑会话的方式，并按实际模型窗口管理上下文预算。
- [ ] 区分执行循环结束与用户目标完成（避免 `toolCallsCount=0` 仍标记 `succeeded`），在结果表达中显式区分能力不足与需要补充信息。
- [ ] 接通 MCP 首次浏览器登录：在 App 注册 `installNativeOAuthCallbackAdapter` 的 deep link 回调并提供授权入口。
- [ ] 核实 `rpi`（Rust Agent Harness）的 iOS／Android 构建依赖，以及与当前 Pi 会话格式、工具事件的映射（见 [Rust Harness 调研](docs/rust-agent-harness-research-2026-11-16.md)）。
- [ ] 真机横屏验收 Pi 标准资源与会话恢复、执行中补充要求、取消、codemode 嵌套工具、预编译扩展与图片处理（见 [Pi 运行时接入](docs/pi-runtime.md)）。

## 模型服务与决策模型

调研依据见 [认证与架构建议](docs/llm-provider-auth-research.md) 与 [MiniMax / MiMo 证据](docs/llm-china-provider-research.md)。

- [ ] 补齐剩余厂商预设：DeepSeek、Qwen／百炼、火山、硅基流动，以及腾讯／百度／OpenRouter 扩展目录，并确保火山／Kimi 平台端超额计费提示可见。
- [ ] 确认 MiniMax M Plan 自有 App 设备码 OAuth 接入规则与国内／国际域名、Qwen 新订阅第三方资格；统一多连接／凭据生命周期并在套餐额度耗尽时禁止静默转为按量扣费。
- [ ] 在横屏真机配置有效决策模型凭据，验收插件请求及浅色／深色设置页显示。

## 定时调度、任务界面与通用 UI

- [ ] 轻量定时调度与勿扰真机验收（见 [轻量定时调度方案](docs/plans/lightweight-schedule-plan.md)）：Android（含 Android 15+）实测短窗口 `dataSync` 保活与 `Service.onTimeout()`、长延迟 `AlarmManager` 锁屏／进程回收后重判勿扰与点击补跑；iOS 实测 `UNUserNotificationCenter` 锁屏点击唤起；双端复核 VoiceOver／TalkBack 朗读顺序。
- [ ] 任务真实链路与界面真机横屏验收（见 [任务执行链路方案](docs/plans/task-execution-trace-plan.md)）：核对任务选择、长上下文展开、搜索、失败／取消标记、返回语音的跨连接播报、触控、键盘弹出、辅助朗读及减少动态效果下的标签切换。
- [ ] 在开发真机横屏核对管理空间边缘背景、安全区消费与分隔线。

## 构建、平台宿主与发布

- [ ] 修复 Android 开发宿主重新构建的 Rust `E0308`：生成的 `android/lib.rs` 在 `nsh::ui_sets!` 中混用了两个 `nsh_core` 来源的 `Registry`。
- [ ] 为 Android 开发宿主将 NSH 脚本重载与 `android:debuggable` 分开配置（单变量对照显示关闭调试标志后切页 P95 从 48–57 ms 降至 8 ms），并在已加载模型目录的同一配置下分别测量管理页整页透明度动画与模型列表虚拟化对慢帧的影响；见 [导航性能](docs/navigation-performance.md)。
- [ ] 修复 `packages/nsh-node-compat/scripts/check-exports.ts` 在 Node 中直接加载 `dist/shims/crypto.js` 因 `__nsh_native/crypto` 无法解析而失败的问题。
- [ ] NSH Linux Shell 真机验证：连接已签名 iPhone 运行 `test:ios --device <UDID>` 与 `test:linux:ios --device <UDID>`（见 [Linux Shell 说明](docs/nsh-linux-shell.md) 与 [验证记录](docs/nsh-linux-shell-verification.md)）。
- [ ] NSH 0.7.0 iPhone 真机验收横屏首页、首次授予麦克风权限后的语音唤醒，以及前台屏幕常亮／失活释放／再次激活恢复。
- [ ] Linux 桌面凭据存储：在运行 Secret Service 且配置默认集合的 Linux 桌面执行 `desktop_system_store_round_trip --ignored`，核对重开、覆盖、幂等删除与锁定集合解锁交互。
- [ ] 发行与数据迁移：完成商店签名、Android API 36 / AAB、32 位 ABI 运行与真机发布验证；如需导入旧用户数据，再实现旧端数据导出与 NSH 导入（旧源码见 `archive/legacy-hub-and-expo`）。

## 日历插件（Calendar）真机联调清单

- [ ] iOS 真机 `EventKit`（`CalendarNative.m`）联调：验证 `NSCalendarsFullAccessUsageDescription` 权限弹窗、系统日历列表读取、创建/修改/删除事件与 RRULE 展开。
- [ ] Android 真机 `CalendarContract`（`CalendarBridge.java`）联调：验证 `READ_CALENDAR` / `WRITE_CALENDAR` 授权（`REQUEST_CODE = 7404`）及本地/谷歌同步日历读写与写目标回退行为。
- [ ] Google / 飞书 User OAuth 真机联调：验证 App 拉起系统浏览器与局域网 `LanRoomBroker` 回调、二维码扫码及手动粘贴回调 URL/授权码三条通路，`connector.feishu` 委托换取/刷新 token 全程不暴露 `appSecret`。
- [ ] CalDAV 与 `webcal://` 真实账号联调：实测 iCloud（App 专用密码）、Nextcloud、QQ 邮箱、网易 163 邮箱与常见开源社区/工作排期 ICS 订阅源，核对夏令时与 `TZID` 解析。
- [ ] 阶段舞台与会前提醒实机验收：横屏真机核对双栏设置页滚动条独立性、OLED Stage 大字体看板及 44pt 触控区域，以及全局勿扰时段内抑制主动语音提醒的行为。
