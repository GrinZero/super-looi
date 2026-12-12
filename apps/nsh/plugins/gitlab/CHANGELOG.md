# Changelog

## [1.1.2] - 2026-12-13

- 适配 NSH 0.9.0 与新版横屏 UI 设计系统，优化设置面板分组折叠、分段切换与交互细节。

## [1.1.1] - 2026-12-09

- 适配双 VM 隔离运行时（Host API v9），采用双入口签名插件包格式（`runtime.mjs` 与 `ui.mjs` 分离加载）。

## [1.1.0] - 2026-12-09

- GitLab Webhook 完成提醒接入宿主主动播报管线 `proposeAnnouncement`（兼容旧宿主 `speak` 回退），并将 `gitlab_recent_triggers` 迁移至后台任务工具集。

## [1.0.0] - 2026-12-05

- 首次发布，支持接收 GitLab Webhook 事件主动触发 Agent，并自动准备 `glab` CLI 与官方 SKILL。
