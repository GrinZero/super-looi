# 文档索引

## 当前实现与使用

| 主题 | 入口 |
| --- | --- |
| 构建、真机运行与服务连接 | [NSH 应用说明](../apps/nsh/README.md) |
| 模块关系与源码调用路径 | [架构图](arch/index.html) |
| 手机运行时、数据归属与验证记录 | [NSH 运行时](nsh-runtime.md) |
| 界面、主题与交互规范 | [NSH 设计说明](../apps/nsh/DESIGN.md) |
| 可选插件发布与热更新 | [可选插件发布](plugin-releases.md) |
| Rust 跨工作树构建缓存 | [Kache 使用指南](kache.md) |
| Pi 会话、工具、Skills、MCP 与压缩 | [Pi 运行时](pi-runtime.md) |
| QuickJS 的 Node API 与 SDK 适配 | [Node 兼容包](../packages/nsh-node-compat/README.md) |
| Linux 执行环境 | [Linux Shell](nsh-linux-shell.md) · [验证记录](nsh-linux-shell-verification.md) |
| 家居能力与卡片布局 | [家居能力说明](home-device-capabilities.md) |
| 蓝牙底座初始化 | [真机对照记录](looi-ble-live-verification.md) |
| 中英界面与对话语言 | [双语说明](nsh-bilingual-integration.md) |
| 表情与外观设计 | [72 种表情](super-looi-72-expressions-design.md) · [工业设计](super-looi-industrial-design.md) |
| 路由与绘制性能 | [导航性能](navigation-performance.md) |

## 调研、计划与未解决问题

| 主题 | 入口 |
| --- | --- |
| 功能缺口与设备验收 | [当前待办](../todo.md) |
| 实施方案 | [计划目录](plans/) |
| Agent 记忆与上下文 | [机制调研](agent-memory-context-research.md) · [Rust Harness 调研](rust-agent-harness-research-2026-11-16.md) |
| 语音委派与多任务 | [社区架构](voice-agent-community-architecture-research.md) · [只读 Shell 与委派](voice-agent-readonly-shell-and-handoff-research.md) |
| 模型厂商与认证 | [认证与架构建议](llm-provider-auth-research.md) · [MiniMax / MiMo 调研](llm-china-provider-research.md) |
| Agents SDK 会话层 | [接入记录](openai-agents-sdk-integration-2026-11-14.md) · [SDK／GPT-Live 边界](gpt-live-and-realtime-sdk-boundaries-2026-11-14.md) |
| 回声与自动休眠 | [AEC 与轮次](voice-duplex-aec-and-turn-taking.md) · [可移植音频处理](realtime-portability-and-aec-research.md) · [自动休眠诊断](voice-auto-sleep-diagnosis-2026-11-14.md) |
| MOSS 建连 | [TLS 诊断](moss-live-tls-diagnosis.md) |
| 相机预览与取帧 | [原生接入方案](plans/xiaomi-camera-native-integration-plan.md) · [社区方案复用](xiaomi-camera-community-solutions.md) |
| 狼人杀具身视觉与底座 | [具身视觉与底座方案](plans/werewolf-embodied-vision-and-base-plan.md) |

## 历史资料

旧 Hub／Expo 源码保存于 `archive/legacy-hub-and-expo` 分支，早期的设计报告与已归档历史文档保存在 Git 提交历史中。
