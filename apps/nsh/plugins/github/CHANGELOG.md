# Changelog

## [1.2.2] - 2026-12-13

- 适配 NSH 0.9.0 与新版横屏 UI 设计系统，优化设置面板分组折叠、分段切换与交互细节。

## [1.2.1] - 2026-12-09

- 适配双 VM 隔离运行时（Host API v9），采用双入口签名插件包格式（`runtime.mjs` 与 `ui.mjs` 分离加载）。

## [1.2.0] - 2026-12-09

- GitHub Webhook 完成提醒接入宿主主动播报管线 `proposeAnnouncement`（兼容旧宿主 `speak` 回退），并移除冗余的语音直调触发记录工具（统一经由后台任务工具提供）。

## [1.1.0] - 2026-12-07

- 新增 `ai.context` 权限与实时状态上下文注入（登录态与 `gh` CLI 就绪度），并新增 `github_connector_status` 任务工具供 Agent 查询连接器状态与近期 Webhook 触发记录。

## [1.0.0] - 2026-12-05

- 首次发布，支持 PAT 与 OAuth Device Flow 登录、接收 GitHub Webhook 主动触发 Agent 并内置 `gh` CLI。
