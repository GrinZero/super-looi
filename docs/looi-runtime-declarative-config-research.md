# Looi Runtime 的声明式配置与 Pi 下游产品

这份调研追踪配置从用户入口进入运行时的路径。最接近 Looi 的案例是带语音的个人助手、可配置角色的本地桌面 App，以及直接复用 Pi 资源加载的宿主。源码链接固定到核对过的提交。现有 Looi 任务执行使用 Pi 1.5.0 的 `createAgentSession()`。 [Looi 的 Pi 接入](pi-runtime.md)

## 个人助手和可配置角色

### kcosr/assistant

这是形态上最接近 Looi 的案例。产品有文本、语音和可扩展的面板。在同一个产品中，进程内聊天用 Pi 1.5.2 系列的底层 `Agent` 搭配 `ModelRuntime`。另一个名为 `pi-cli` 的入口启动单独的 Pi 进程。它自己组织聊天执行、工具和状态，Pi 提供 Agent 循环、模型连接及部分工具。 [Agent 构造](https://github.com/kcosr/assistant/blob/101db5745a1d289bef4d33c22af052bde67c1d73/packages/agent-server/src/chatRunCore.ts#L1457-L1494) · [模型运行时](https://github.com/kcosr/assistant/blob/101db5745a1d289bef4d33c22af052bde67c1d73/packages/agent-server/src/llm/piSdkRuntime.ts#L46-L79) · [CLI 入口](https://github.com/kcosr/assistant/blob/101db5745a1d289bef4d33c22af052bde67c1d73/docs/CONFIG.md#L1079-L1111)

服务端配置用 `agents[].systemPrompt` 描述角色，用 `chatProfiles` 声明若干角色共用的模型和推理等级。Agent Registry 读取角色设置后组装聊天提示词。实时语音另有 `voice.realtime.instructions`，对话和实时语音各自有编辑入口。这说明共享模型配置和共享人物口吻需要分别建模。对 Looi 来说，后者有明确的跨会话用途。其 SDK 模式会从服务宿主的 Pi 目录读取模型与认证，Looi 的同等职责由 App 自身承担。 [服务配置](https://github.com/kcosr/assistant/blob/101db5745a1d289bef4d33c22af052bde67c1d73/docs/CONFIG.md#L347-L399) · [提示词组装](https://github.com/kcosr/assistant/blob/101db5745a1d289bef4d33c22af052bde67c1d73/packages/agent-server/src/systemPrompt.ts#L114-L150) · [实时语音配置](https://github.com/kcosr/assistant/blob/101db5745a1d289bef4d33c22af052bde67c1d73/docs/CONFIG.md#L76-L120)

### ChromeClaw

ChromeClaw 在浏览器扩展里使用 Pi 0.53 的 `Agent` 核心。用户可以在界面为命名 Agent 配置模型、工具和工作区资料，用 `SOUL.md` 写口吻，用 `USER.md` 写用户信息。宿主把启用的工作区文件、工具说明和角色信息组合进系统提示词，创建底层 Agent。语音是 STT 转录与 TTS 播报，输出内容由同一条文本 Agent 链路生成。对 Looi 而言，可借鉴的是用户可编辑的内容边界。Looi 的双工语音模型单独生成措辞，因此同一偏好需要显式传给两个模型。 [角色设置](https://github.com/algopian/chromeclaw/blob/633fa6ffd5f09c0dd6ce0b25e53a38ba6f3b44b5/docs/agents/index.md) · [提示词组装](https://github.com/algopian/chromeclaw/blob/633fa6ffd5f09c0dd6ce0b25e53a38ba6f3b44b5/packages/shared/lib/prompts.ts#L106-L127) · [Agent 构造](https://github.com/algopian/chromeclaw/blob/633fa6ffd5f09c0dd6ce0b25e53a38ba6f3b44b5/chrome-extension/src/background/agents/agent-setup.ts#L187-L236) · [语音路径](https://github.com/algopian/chromeclaw/blob/633fa6ffd5f09c0dd6ce0b25e53a38ba6f3b44b5/README.md#text-to-speech-tts)

### PiBot

PiBot 在桌面 UI 给自定义角色提供 Persona 文本框和模型选择。聊天角色的 Persona 可以作为 `systemPrompt` 写入角色记录。运行时拼入身份、技能说明和工作流，随后通过静态 `ResourceLoader` 交给 Pi 1.4 的 `createAgentSession()`。工作区、记忆和任务等动态内容通过各自的提示词段落注入。这种做法的收益是角色编辑过程无需了解 Pi 的文件目录。Looi 已经使用 Pi 的资源加载，按偏好增加提示词段落即可复用两者的长处。 [新建表单](https://github.com/w01fb0ss/PiBot/blob/d7245b690c4e5436a6536fed7f3c129a4dd84f33/apps/desktop/src/renderer/features/workspace/new-chat/CustomBotCreate.tsx#L130-L174) · [提交角色设置](https://github.com/w01fb0ss/PiBot/blob/d7245b690c4e5436a6536fed7f3c129a4dd84f33/apps/desktop/src/renderer/features/workspace/new-chat/use-new-bot.ts#L88-L104) · [Pi 会话](https://github.com/w01fb0ss/PiBot/blob/d7245b690c4e5436a6536fed7f3c129a4dd84f33/packages/agent/src/runtime/runtime-parts/runtime-session.ts#L300-L340) · [动态提示段落](https://github.com/w01fb0ss/PiBot/blob/d7245b690c4e5436a6536fed7f3c129a4dd84f33/packages/agent/src/extensions/prompt-context.ts#L42-L69)

## 其他已核对的 Pi 下游

| 项目 | Pi 接入方式 | 配置怎样进入运行时 |
| --- | --- | --- |
| **pi-gui** | 桌面进程通过 `pi-sdk-driver` 嵌入 Pi。 | 选择全局默认模型时写 Pi `SettingsManager`。项目默认模型写项目级设置，保存后重新加载。UI、附件和定时任务有独立的 App 存储。 [模型设置实现](https://github.com/minghinmatthewlam/pi-gui/blob/faf8edd6d7a7e3bf3c508d6f600a22d3821ac108/packages/pi-sdk-driver/src/runtime-supervisor.ts#L251-L283) · [数据归属](https://github.com/minghinmatthewlam/pi-gui/blob/faf8edd6d7a7e3bf3c508d6f600a22d3821ac108/docs/architecture.md#L38-L64) |
| **PI-Desktop（vastsa）** | `agent-runtime` 依赖 Pi 1.5.2，原生 Pi 会话路径用 `createAgentSession()`。 | 原生会话以当前工作目录和 Agent 目录创建 `SettingsManager` 与 `DefaultResourceLoader`。这是与 Looi 版本最接近的桌面实现之一。 [依赖](https://github.com/vastsa/PI-Desktop/blob/8e258d0bf85c30affcb664c9c48a3368eb50b7c1/packages/agent-runtime/package.json#L32-L40) · [原生会话](https://github.com/vastsa/PI-Desktop/blob/8e258d0bf85c30affcb664c9c48a3368eb50b7c1/packages/agent-runtime/src/native-pi-session.ts#L1368-L1388) |
| **pi-app（justhil）** | Electron 为会话启动 utility process（辅助进程），进程内调用 Pi SDK。 | 系统提示词预览复用 Pi 的资源加载与会话组装，设置编辑者能看到实际拼装结果。语音按钮把转录文字填入输入框。 [会话 worker](https://github.com/justhil/pi-app/blob/70faca61dbc34dc6bb517a19b8112f2e31dfbf4c/src/worker/worker-runtime.ts#L287-L320) · [提示词预览](https://github.com/justhil/pi-app/blob/70faca61dbc34dc6bb517a19b8112f2e31dfbf4c/src/main/system-prompt-preview.ts#L138-L164) · [语音入口](https://github.com/justhil/pi-app/blob/70faca61dbc34dc6bb517a19b8112f2e31dfbf4c/README.md) |
| **heypi** | Slack、Discord、Telegram 等通道共用嵌入的 Pi 会话工厂。 | `loadAgent()` 读一份 Agent 目录，`system.md` 和 `instructions.md` 分别映射到 Pi 的 `SYSTEM.md` 与 `APPEND_SYSTEM.md`。宿主传入模型和工具配置。适合从仓库维护一套偏好，再交给现有 Pi 加载。 [配置入口](https://github.com/hunvreus/heypi/blob/436da22ceab0bc4e2db133e8626649b4bf76286d/packages/heypi/docs/configuration/agent.md) · [目录映射](https://github.com/hunvreus/heypi/blob/436da22ceab0bc4e2db133e8626649b4bf76286d/packages/heypi/src/agent.ts#L20-L62) · [会话工厂](https://github.com/hunvreus/heypi/blob/436da22ceab0bc4e2db133e8626649b4bf76286d/packages/heypi/src/pi.ts#L121-L167) |
| **telepi** | Telegram 网关启动 worker，由 worker 加载 Pi 1.5.2 SDK 并运行原生 RPC。 | YAML 把聊天话题绑定到 Agent 和会话。话题可以覆写模型，省略时继承该 Agent 主话题的值。身份 Markdown 也会传给 Pi。适合参考「只写差异」及明确的继承规则。 [模型解析](https://github.com/OEvgeny/telepi/blob/6ac12275a65623359f0cb6b9ea1bfd29fad0d49e/src/config.js#L172-L179) · [运行时参数](https://github.com/OEvgeny/telepi/blob/6ac12275a65623359f0cb6b9ea1bfd29fad0d49e/src/pi/runtime.js#L14-L41) · [RPC worker](https://github.com/OEvgeny/telepi/blob/6ac12275a65623359f0cb6b9ea1bfd29fad0d49e/src/pi/worker.js#L95-L118) |
| **Greg** | 以 Pi 底层 Agent 核心组成个人助理，提供 TUI 和 Telegram 语音消息。 | 用户在带类型的 `~/.greg/config.ts` 选择模型、语音服务和通道。工作区 Markdown 保存记忆与周期检查指令。宿主组装提示词，再传给 Pi 核心。 [配置与语音](https://github.com/kvendrik/greg/blob/88e9a8dc5ae8cacbcfbbfdece1210be0decd9d1b/README.md) · [Agent 构造](https://github.com/kvendrik/greg/blob/88e9a8dc5ae8cacbcfbbfdece1210be0decd9d1b/agent/Agent.ts#L580-L628) |
| **Majordomo** | 个人事务助理直接调用 Pi `createAgentSession()`。 | 读取角色文本，通过 `systemPromptOverride` 交给资源加载器，另外提供工具和会话配置。适合观察完整替换提示词的边界。 [会话代码](https://github.com/bketelsen/majordomo/blob/961ed67e8bf6afad52f68cfbd36c0fc1aaa11562/packages/agent/main.ts#L65-L125) |
| **pi-telegram-agent** | 单用户 Telegram 助理直接嵌入 SDK。 | 宿主提供静态 `ResourceLoader`、内存 SettingsManager 和 Markdown 记忆工具。这是代码内装配如何直接约束可配置范围的例子。 [Agent 实现](https://github.com/analyticalmonk/pi-telegram-agent/blob/70de2a54416638474121e1f0d366aeb4d06c6502/src/agent.ts#L13-L102) |
| **Butterbot** | Slack 助理沿用 Mom 的思路，进程内创建 Pi 底层 Agent。 | 宿主根据作用域选择技能和记忆，把它们与基础指令组合。这是 Bot 配置与频道上下文分开读取的例子。 [提示词组装](https://github.com/civio/butterbot/blob/76e15891fea72dc8b936dcf4ea87aef03abbd9af/src/agent.js#L32-L73) · [Agent 构造](https://github.com/civio/butterbot/blob/76e15891fea72dc8b936dcf4ea87aef03abbd9af/src/agent.js#L283-L319) |

**Lefos** 是 Earendil 的个人邮件助理。联合创始人披露，团队在为 Lefos 等项目选择模型抽象时引入了 Pi。公开材料能确认采用背景，具体使用的 Pi API 和个性化配置调用链仍无法从源码核对。 [联合创始人的技术选型说明](https://www.linkedin.com/pulse/partners-mario-pi-colin-daymond-hanna-v5pie) · [产品公告](https://earendil.com/posts/announcing-pi-and-lefos/)

## OpenClaw 与 Pi 的版本分界

OpenClaw v2026.5.6 在宿主内调用 Pi `createAgentSession()`，再装入自己的系统提示词。从已核对的 v2026.11.8 源码看，内置执行循环已由 `@openclaw/agent-core` 提供，旧的 `pi` runtime 配置名是兼容别名。Pi 的 TUI 组件库仍被使用。OpenClaw 的 `SOUL.md`、`USER.md` 和设置界面仍可作为产品入口参考。Pi 上游的 Mom 也是有源码可追的历史案例，v0.70.2 的 Slack 助理直接组装 Pi Agent 和 AgentSession，并区分全局与频道记忆。 [OpenClaw 早期嵌入](https://github.com/openclaw/openclaw/blob/c97b9f79ec43b531a3472c3219ca51efbf7695a3/src/agents/pi-embedded-runner/run/attempt.ts#L1575-L1627) · [内置运行时变更](https://github.com/openclaw/openclaw/blob/2d4ab292114df2ab9670c91c9b846f701c565bd7/docs/agent-runtime-architecture.md#L6-L25) · [工作区入口](https://docs.openclaw.ai/concepts/agent-workspace#workspace-file-map) · [Mom 源码](https://github.com/earendil-works/pi/blob/48aa882b5a51e4478da1b65f98c3401151f22e3f/packages/mom/src/agent.ts#L408-L485)

## 对 Looi 的配置边界

| 用户想改什么 | 合适的入口 | 对应的运行时 |
| --- | --- | --- |
| 「叫我阿王，先给结论」 | App 里一段可编辑的回复偏好 | 实时语音组装指令与 Pi 每轮组装指令都读取，同一份内容分别注入 |
| 「这个项目使用哪些规则和 Skills」 | Pi 已有的项目指令、资源文件和设置 | App 目录内的 Pi `DefaultResourceLoader` |
| 「将任务模型切到另一个已登录的服务」「换音色」 | 现有 App 设置，可在同一界面按用途组织 | 各自的模型管理器或语音服务配置 |
| 「换一种定时行为」「为某个插件选择设备」 | 对应领域的现有设置或规则 | 定时调度与插件继续应用各自的数据结构 |

`MobileRuntime` 已经负责装配依赖。Pi 路径已经用 `app_instructions`、任务上下文和调度要求分别写入提示词段落，语音路径在 `renderInstructions()` 拼入连续对话和插件上下文。用这两个位置做同一项偏好的接入，可以保留两条路径各自的工具说明与生效时机。可为 Pi 增加一个具名的偏好段落，避免把 App 的跨场景偏好塞进项目级 `APPEND_SYSTEM.md`。产品默认值由 App 组装层持有，个人值由 App 保存，项目规则由 Pi 加载。 [App 装配](../apps/nsh/runtime/application.ts#L27) · [Pi 提示段落](../packages/looi-runtime/src/agent/core/pi-task-runner.ts#L590) · [语音指令入口](../apps/nsh/runtime/voice/live-session.ts#L701) · [Pi 资源构造](../packages/looi-runtime/src/agent/core/pi-session.ts#L94)

先用三个实际改动衡量入口是否直观。改称呼应同时影响语音和任务。换任务模型应影响后续任务使用的模型。修改项目规则应在对应项目里生效。三者的配置归属与生效范围都可以从编辑入口读出来时，就有了进一步考虑预设的依据。会话历史、凭据与项目资源各有现成的生命周期，为所有设置再建一套通用合并和持久层会增加每个字段的映射成本。

## 其他格式参考

Pi 1.5.0 自身提供 `settings.json`、`SYSTEM.md`、`APPEND_SYSTEM.md` 和扩展入口。OpenCode 的 Markdown 文件头可存模型等字段，正文存指令。Home Assistant 的蓝图适合复用有明确输入的自动化，ESPHome 的配置包适合复用经常一起使用的默认值。多层覆盖的成本主要在于解释标量、字典和列表各自怎么合并。 [Pi 配置](https://github.com/earendil-works/pi/blob/v1.5.0/packages/coding-agent/docs/configuration.md) · [OpenCode Agent 格式](https://opencode.ai/docs/agents/#formats) · [Home Assistant 蓝图](https://www.home-assistant.io/docs/automation/using_blueprints/) · [ESPHome 配置包](https://esphome.io/components/packages/)
