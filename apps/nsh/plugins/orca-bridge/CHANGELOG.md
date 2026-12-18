# Changelog

## [0.5.0] - 2026-12-18

- 彻底重构远程具身音视频流传输架构：移除旧版 Base64-over-WS / MJPEG 推流，改为局域网原生 WebRTC 直连（Rust `str0m` + iOS VideoToolbox / Android MediaCodec 硬件 H.264 最高 60fps），并保留按需单帧抓拍 `mobile.camera.capture` 供 Agent/CLI 调用。
- 新增双向 Opus 音频（桌面端实时收听 LOOI 现场声音 + 按住/开关对讲并复用端侧 AEC3 回声消除）与无序低延迟 `"teleop"` DataChannel 遥控及 10Hz 遥测回传。
- 支持免断链热切换前后置镜头、分辨率（320/640/1280p）、帧率（15/30/60fps）与音频开关，切后台/断连/急停自动释放 WebRTC 会话与硬件租约。

## [0.4.0] - 2026-12-17

- 新增「远程具身托管模式」：在手机端显式开启后，允许上游 Orca 桌面端与本地 Agent CLI 读取前置/后置摄像头单帧与 MJPEG 实时流，并控制 LOOI 底座移动、连续伺服（带 Watchdog 死人开关）、抬头角度、补光灯、急停与 IMU 航向角。
- 非托管模式或 App 切后台时自动锁定摄像头与底座控制，断连与退出模式自动停流并释放硬件租约。

## [0.3.2] - 2026-12-13

- 适配 NSH 0.9.0 与新版横屏 UI 设计系统，优化设置面板分组折叠、分段切换与交互细节。

## [0.3.1] - 2026-12-09

- 适配双 VM 隔离运行时（Host API v9），采用双入口签名插件包格式（`runtime.mjs` 与 `ui.mjs` 分离加载）。

## [0.3.0] - 2026-12-09

- 新增自动化配置与运行记录管理路由（`mobile.schedules.snapshot`、`runs.list`、`create`、`update`、`setEnabled`、`runNow`、`delete`、`sync`），支持在 Orca 插件及本地 Agent CLI 中查看、控制并原子向手机 `/workspace/schedules/` 写入声明式规则与预检脚本。
- 新增 `mobile.schedules.changed` 实时推送事件并在总览快照中补充自动化规则统计。

## [0.2.1] - 2026-12-09

- 修复首次配对成功后断线不会自动重连、以及旧 IP 不可达或重连退避期间切换地址/断开可能卡死的问题。
- 支持已配对状态下直接在设置页修改 Mac 连接地址（IP 或 IP:端口）并立即重连，切换局域网或 Tailscale 时无需解绑重配。

## [0.2.0] - 2026-12-07

- 新增 `mobile.tasks.exportTrace` 远程管理路由，支持从桌面端导出移动端任务执行链路追踪数据。

## [0.1.0] - 2026-12-05

- 首次发布 P0 版本，支持与 Mac 上运行的 Orca 加密配对联动，提供工作区状态感知与受控远程任务调度。
