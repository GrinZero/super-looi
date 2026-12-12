# Changelog

## [1.0.4] - 2026-12-13

- 适配 NSH 0.9.0 与新版横屏 UI 设计系统，优化设置面板分组折叠、分段切换与交互细节。

## [1.0.3] - 2026-12-09

- 适配双 VM 隔离运行时（Host API v9），采用双入口签名插件包格式（`runtime.mjs` 与 `ui.mjs` 分离加载）。

## [1.0.2] - 2026-12-09

- 将 `agy` CLI 实时输出流透传给宿主 `onShellOutput` 回调，支持任务卡片与语音交互期间的实时进度展示。

## [1.0.1] - 2026-12-07

- 为内置 `AGY_SKILL` 说明文档补充 YAML frontmatter（`name` 与 `description`），修复技能元数据加载问题。

## [1.0.0] - 2026-12-05

- 首次发布，支持 Google Antigravity (`agy`) 本地代理执行、Google OAuth / Gemini API Key 鉴权与 Remote Agents 远程任务委派。
