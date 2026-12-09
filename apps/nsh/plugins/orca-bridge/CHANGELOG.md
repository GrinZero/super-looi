# Changelog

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
