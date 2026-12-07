# Changelog

## [1.1.0] - 2026-12-07

- 新增 `ai.context` 权限与实时状态上下文注入（登录态与 `gh` CLI 就绪度），并新增 `github_connector_status` 任务工具供 Agent 查询连接器状态与近期 Webhook 触发记录。

## [1.0.0] - 2026-12-05

- 首次发布，支持 PAT 与 OAuth Device Flow 登录、接收 GitHub Webhook 主动触发 Agent 并内置 `gh` CLI。
