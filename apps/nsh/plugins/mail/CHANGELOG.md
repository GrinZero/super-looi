# Changelog

## [1.1.1] - 2026-12-09

- 适配双 VM 隔离运行时（Host API v9），采用双入口签名插件包格式（`runtime.mjs` 与 `ui.mjs` 分离加载）。

## [1.1.0] - 2026-12-09

- 移除冗余的语音直调邮件工具，统一由后台 Agent 任务工具集与内置 `himalaya` CLI 执行邮件检索与会话阅读。

## [1.0.0] - 2026-12-05

- 首次发布，支持 Google Gmail (OAuth) 与自定义 IMAP/SMTP 邮箱检索、读线程与原邮件定位，内置 `himalaya` CLI。
