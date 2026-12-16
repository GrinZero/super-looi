# Changelog

## [1.1.4] - 2026-12-16

- 修复 ChatGPT 订阅 OAuth 令牌交换出现 `400 invalid_grant` 时的问题：按 OpenAI SIWC 规范持久化并复用签发的 `client_id`（绑定当前安装 `ext_agent_host_id`），在首次动态注册 `invalid_grant` 后自动执行一次有界重试（不携带 `agent_name_hint`），支持重授权回调省略 `client_id`，在 `invalid_client` / 重试失败后清理失效 `client_id` 防状态投毒，并透传脱敏后的错误阶段、错误码与 `request_id`。

## [1.1.3] - 2026-12-13

- 适配 NSH 0.9.0 与新版共享 UI 原语及主题令牌，重新打包插件界面。

## [1.1.2] - 2026-12-09

- 适配双 VM 隔离运行时（Host API v9），采用双入口签名插件包格式（`runtime.mjs` 与 `ui.mjs` 分离加载）。

## [1.1.1]

- 支持在本机接收 ChatGPT 订阅登录的浏览器回调。

## [1.1.0] - 2026-12-07

- 为 OpenAI / ChatGPT 通道补充主模型、子代理模型与轻量小模型三层槽位推荐模型配置，并在配置页同步默认模型（`gpt-5.4`）。

## [1.0.1] - 2026-12-06

- 为 OpenAI / ChatGPT 配置页补充官方品牌 Logo 图标。

## [1.0.0] - 2026-12-05

- 首次发布，支持 OpenAI API Key 与 ChatGPT 订阅 OAuth 登录及 Responses 模型目录。
