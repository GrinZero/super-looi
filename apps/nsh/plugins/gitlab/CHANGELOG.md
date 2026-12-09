# Changelog

## [1.1.0] - 2026-12-09

- GitLab Webhook 完成提醒接入宿主主动播报管线 `proposeAnnouncement`（兼容旧宿主 `speak` 回退），并将 `gitlab_recent_triggers` 迁移至后台任务工具集。

## [1.0.0] - 2026-12-05

- 首次发布，支持接收 GitLab Webhook 事件主动触发 Agent，并自动准备 `glab` CLI 与官方 SKILL。
