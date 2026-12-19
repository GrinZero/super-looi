<div align="center">
  <img src="assets/brand/super-looi-app-icon.png" width="96" alt="Super-LOOI 图标" />
  <h1>Super-LOOI</h1>
  <p><a href="README.md">English</a> · <strong>简体中文</strong></p>
  <p><strong>让手机成为有表情、会对话、能做事的桌面伙伴。</strong></p>
  <p>iOS / Android · 72 种表情 · 实时语音 · 本机 Agent · 智能家居 · LOOI 蓝牙底座</p>
  <p><a href="#快速上手">快速上手</a> · <a href="#使用场景">使用场景</a> · <a href="#界面画廊">界面画廊</a> · <a href="#架构与源码">架构与源码</a> · <a href="#文档导航">文档导航</a></p>
</div>

![Super-LOOI 桌宠主页，摄于 Android 魅族 20 Pro](docs/artifacts/display-cutout/android-meizu20pro-face.png)

Super-LOOI 是运行在手机上的个人 AI Agent（智能体）。平时，它以暖米色圆眼和动态表情陪在桌面；说一声 **「Hey LOOI」**，就能开启实时对话。你也可以输入任务，让它查资料、读写文件、运行命令，或操作已连接的家居设备。

接上 LOOI 底座后，手机上的伙伴有了可以转向、抬头和补光的身体。Agent 与任务运行时在手机本机运行，手机直接连接模型、语音和家居服务；模型推理与实时语音需要对应的云端服务账号。

## 欢迎贡献者

**我们明确欢迎并积极接受社区 PR！** 欢迎大家[提交 Issue](https://github.com/GrinZero/super-looi/issues/new/choose)、分享想法、完善文档或[提交 PR](https://github.com/GrinZero/super-looi/pulls)，共同建设 Super-LOOI。欢迎首次参与开源的贡献者，小型 PR 无需提前获得批准。详见[开放贡献者计划](CONTRIBUTING.md#open-contributor-program--开放贡献者计划)。

## 它能做什么

| 能力 | 你可以怎样使用 |
| --- | --- |
| 👀 **有表情的桌面伙伴** | 72 种声明式表情，覆盖待机、聆听、思考、说话、情绪与底座交互；眨眼、眼神和微动作随状态变化。 |
| 🎙️ **唤醒与实时对话** | 前台待机时本地识别「Hey LOOI」，应用内直接切换 **豆包 Duplex V3**、**MOSS-Live**、**OpenAI Realtime** 与 **端侧级联语音**（SenseVoiceSmall + LLM + TTS）；语音可以发起 Agent 任务并查询进度。 |
| 🧠 **选择自己的模型** | 初始仅内置自定义兼容 API；可按需安装 `apps/nsh/plugins/provider-*` 可选插件接入 OpenAI / ChatGPT、Kimi、MiniMax、小米 MiMo、智谱 / Z.AI，并按 **主（main）/ 子（subagent）/ 小（small）** 三层角色独立绑模与配置显式回退。 |
| 🛠️ **在手机上完成任务** | Agent 读写工作区文件、运行 Shell、提问并等待你的回答；任务页查看清单、会话、产物、终端输出与分层模型用量。官方 OpenAI 通道支持联网搜索和可点击来源。 |
| 🐧 **手机内的 Linux 环境** | 内嵌 Debian 13.8 Linux，Android 通过 PRoot、iOS 通过 iSH 执行命令（预装 `python3`、`pip`、`venv`、`jq`、`curl`）；按需安装 Git、Node.js、pnpm 等工具。 |
| 🏠 **一个家居控制空间** | 接入米家直连与 Home Assistant，按房间聚合设备，以多尺寸卡片控制灯光、开关等能力；没有设备也能体验离线演示。 |
| 🤖 **连接 LOOI 身体** | 蓝牙连接底座，用方向轮盘、头部滑条与补光滑杆手动控制，也能通过文字或语音调用底座工具。 |
| 🌗 **适应日常使用** | 管理空间支持浅色 / 深色主题、横屏管理布局和简体中文 / English；模型与语音凭证保存在系统安全存储。 |

## 快速上手

### 直接下载体验（v0.2.14 Beta）

如果不想从源码构建，可以直接从 [`v0.2.14` 发布页](https://github.com/GrinZero/super-looi/releases/tag/v0.2.14) 下载预构建安装包：

- **Android（arm64）**：[`Super-LOOI-android-arm64.apk`](https://github.com/GrinZero/super-looi/releases/download/v0.2.14/Super-LOOI-android-arm64.apk) — 适用于 Android arm64 设备，下载后直接侧载安装。
- **iOS**：[`Super-LOOI-ios-unsigned.ipa`](https://github.com/GrinZero/super-looi/releases/download/v0.2.14/Super-LOOI-ios-unsigned.ipa) — 未签名 Beta 包，需通过 AltStore / SideStore / Sideloadly / Xcode 签名后侧载安装。

**无需 LOOI 底座**，任意备用手机即可独立运行，且内置离线智能家居演示；可选插件可在应用内直接从 [`plugins-catalog`](https://github.com/GrinZero/super-looi/releases/tag/plugins-catalog) 安装。安装后可直接跳至[第 3 步](#3-连接账号开始使用)连接账号。

或者从源码构建：

### 1. 准备环境

从源码构建需要：

| 环境 | 要求 |
| --- | --- |
| JavaScript | Node.js **24.9+**，pnpm **9.15.9**（仓库固定版本） |
| Rust | **1.97+**，以及目标平台的 Rust 编译目标 |
| Rust 编译缓存 | Kache **2.4.0**。每台开发机安装一次：在仓库外运行 `cargo install kache --version 2.4.0 --locked`。[跨工作树构建与缓存诊断](docs/kache.md) |
| iOS | macOS、Xcode、已连接的 iPhone，以及开发签名和 provisioning profile（描述文件） |
| Android | Android SDK / NDK、JDK，以及开启 USB 调试的 Android 手机 |
| Linux 环境构建 | macOS 上安装 Go 1.24+、`meson`、`ninja`、`llvm`、`lld`、`libarchive`；详见 [Linux Shell 构建说明](docs/nsh-linux-shell.md#构建) |

构建脚本固定使用 **NSH 0.9.0**，找不到匹配的 CLI 时会构建锁定的源码版本；首次构建还会下载语音唤醒模型与 Linux 依赖。

### 2. 克隆与安装

```sh
git clone https://github.com/GrinZero/super-looi.git
cd super-looi
pnpm install --frozen-lockfile
pnpm build
```

平台工具链与签名配置写在根目录 `.env`。模型账号与实时语音凭证在应用内连接。

**Android 真机**：用 `adb devices` 查看设备序列号，再启动 NSH 开发宿主（通过 `adb reverse` 连接本机开发服务与本地插件源；若手机已安装正式版 `com.superlooi.app`，因包名相同且开发宿主 `versionCode=1`，需先卸载正式版再装开发宿主；另见 [NSH 应用说明](apps/nsh/README.md#真机运行与打包) 中关于 `com.longbridge.nsh.host` 共享测试宿主及独立打包 `package --target android` 的说明）：

```sh
pnpm --filter @super-looi/nsh exec node --import tsx scripts/nsh.ts run --target android --device "<ADB_SERIAL>"
```

**iPhone 真机**：先在 `.env` 配置签名：

```dotenv
IOS_SIGN_IDENTITY="Apple Development: Your Name (TEAMID)"
IOS_PROVISIONING_PROFILE=/absolute/path/to/profile.mobileprovision
```

用 `xcrun devicectl list devices` 查看设备标识，再构建、签名并安装：

```sh
pnpm ios --device "<IPHONE_UDID>"
```

`<ADB_SERIAL>`、`<IPHONE_UDID>` 和签名值需替换为自己的配置。`pnpm mobile` 与 `pnpm ios` 是同一入口，也需要指定 iPhone。更多构建命令见 [NSH 应用说明](apps/nsh/README.md)。

<details>
<summary>也可以复制给 AI，让它帮你配置开发环境</summary>

```text
请帮我从源码构建并在真机运行 Super-LOOI。
仓库：https://github.com/GrinZero/super-looi

请先阅读 README.md、AGENTS.md 和 apps/nsh/README.md，使用 pnpm。
检查 Node.js、Rust、目标平台工具链与已连接手机，准备 .env 中的构建配置，
然后安装依赖、构建，并按 README 的真机命令安装运行。
如果缺少 iPhone 签名或需要我完成账号登录，请告诉我具体需要填写或操作的位置。
```

</details>

### 3. 连接账号，开始使用

1. **选择模型**：从主页右上角进入管理空间，在「模型」选择服务商与接入渠道，填写 API Key 或完成 OAuth（账号授权），再选择模型。
2. **发起任务**：回到主页打开文字对话，输入一个任务；在「任务」查看执行过程、终端输出和结果，继续追问或停止任务。
3. **开启语音**：在「语音」保存实时语音凭证。自动唤醒默认开启，前台待机时说「Hey LOOI」，进入聆听状态后即可说话；也可点击主页语音入口。回复后继续聆听，静默 12 秒返回待机。
4. **连接家居**：在「家居」绑定米家或 Home Assistant；首次体验可选择「离线演示」。连接方式见 [家居连接说明](apps/nsh/README.md#家居连接)。
5. **连接底座**：有 LOOI 时，在「底座」扫描并连接蓝牙设备，使用方向轮盘、俯仰和补光控制。

在「模型 → 语音模型」中可直接切换 **豆包 Duplex V3**、**MOSS-Live**、**OpenAI Realtime** 与 **端侧级联语音**，无需修改 `.env` 重建。文字任务模型（按主/子/小三层）与实时语音服务分别配置。

## 使用场景

连接对应服务或设备后，可以直接输入或说出这些请求：

| 场景 | 示例 |
| --- | --- |
| 联网查资料 | 「查一下这个开源项目的用途和最近进展，附上来源链接。」使用官方 OpenAI 通道的搜索能力。 |
| 整理文件 | 「读取工作区里的笔记，整理成一份 Markdown 摘要，保存为 summary.md。」 |
| 运行代码 | 「用 Python 统计这份 CSV 每列的缺失值，把结果写成报告。」 |
| 控制灯光 | 「找到书房台灯，打开并把亮度调到一半。」 |
| 控制底座 | 「把头抬高一点，再把补光灯调到一半。」 |
| 具身共享（Orca / 本地 CLI） | 在手机「Orca 桌面联动」开启远程具身托管模式后，桌面端 Orca 工作台可通过局域网 WebRTC 直连高帧率 H.264 视频、双向 Opus 音频与 DataChannel 遥控，Codex 等本地 Agent 也可通过 [`super-looi-bridge`](integrations/orca-plugin/SKILL.md) CLI 按需抓拍并控制 LOOI 底座。 |
| 语音委派任务 | 「帮我整理工作区里的文件。」之后继续问「刚才的任务做完了吗？」 |

### 模型接入

| 服务商（`apps/nsh/plugins/provider-*`） | 应用内提供的接入方式 |
| --- | --- |
| 自定义兼容 API（内置） | 配置兼容端点、API Key 与模型 ID |
| `provider-openai` | 官方 API Key、ChatGPT 订阅 OAuth |
| `provider-kimi` | Kimi Code 会员 Key / OAuth、Moonshot 国内 / 国际 API |
| `provider-minimax` | 国内站 / 国际站 API Key |
| `provider-xiaomi` | 按量 API、国内 / 新加坡 / 欧洲 Token Plan Key |
| `provider-zai` | 国内 / 国际标准 API、Coding Plan Key |

已连接服务商的模型列表可从账号接口刷新，并按 `main` / `subagent` / `small` 独立配置模型与显式回退策略；三层路由、计费隔离与凭据库实现见 [`tiered-models.ts`](packages/looi-runtime/src/agent/tiered-models.ts) 与 [`llm-providers.ts`](packages/looi-runtime/src/agent/llm-providers.ts)。

### 文件与终端

任务文件与 Shell 共享 `/workspace`。内嵌 Debian 13.8 镜像已预装 `python3`、`python3-pip`、`python3-venv`、`jq` 与 `curl`，需要其他工具时，可以让 Agent 安装，也可以让它执行：

```sh
apt-get update && apt-get install -y git nodejs npm ripgrep
npm install -g pnpm
```

软件包和工作区文件保留在应用私有目录，重启后继续使用。`bash` 工具实际执行 `/bin/sh -c`；需要 Bash 专用语法时先安装 Bash。操作方法与平台实现见 [Linux Shell 说明](docs/nsh-linux-shell.md)。

## 界面画廊

桌宠主页保持深色，管理空间提供浅色与深色主题。下列运行截图保存在仓库内，点击可以查看原图。

| 模型连接 · English 浅色 | 底座控制 · 深色演示模式 |
| --- | --- |
| ![模型连接空间的英文界面](docs/artifacts/multilingual/ios-models-en.png) | ![演示模式下的底座方向轮盘与俯仰控制](docs/artifacts/nsh-node-compat/ios-settings-body.png) |

| 实时语音 | Android Linux 终端输出 |
| --- | --- |
| ![实时语音设置](docs/artifacts/nsh-node-compat/ios-settings-voice.png) | ![Android 真机 Linux 命令输出](docs/artifacts/nsh-linux-shell/android-output.png) |

<details>
<summary>家居与表情设计图</summary>

**家居空间设计参考**：按房间组织设备，聚合米家与 Home Assistant 的状态和控制。实现使用可调整尺寸与顺序的设备卡片。

![家居空间深色设计参考](docs/artifacts/home-redesign/01-home-devices-dark.jpg)

**72 种表情设计参考**：圆眼、眼睑、嘴形与微符号组合成不同情绪和交互姿态；运行时配方见 [`face-recipes.ts`](apps/nsh/ui/face-recipes.ts)。

![72 种表情与 LOOI 底座设计参考](docs/artifacts/face-expressions/01-hero-dock-showcase.png)

</details>

## 架构与源码

应用使用 **NSH（Native Shell，原生壳）+ TSX + Rust**。QuickJS 中的 Pi Agent Loop 负责模型与工具循环，Rust 宿主提供音频、蓝牙、凭据、SQLite、文件和 Linux 执行能力。

```mermaid
flowchart TD
    UI[桌宠主页 / 管理空间] --> Runtime[手机本机运行时]
    Runtime --> Agent[Pi Agent Loop]
    Runtime --> Voice[本地唤醒 / 实时语音]
    Runtime --> Home[家居网关]
    Runtime --> Body[蓝牙底座控制]
    Agent --> Models[模型服务 / 官方 OpenAI 搜索]
    Agent --> Tools[文件 / Linux Shell / 家居与底座工具]
    Voice --> Realtime[豆包 / OpenAI Realtime]
    Voice --> Agent
    Home --> Devices[米家 / Home Assistant / 离线演示]
    Body --> LOOI[LOOI BLE 底座]
```

| 模块 | 职责 |
| --- | --- |
| [`apps/nsh`](apps/nsh/README.md) | TSX 界面、应用状态、任务 / 语音 / 家居 / 底座 / 更新运行时，以及双端原生桥接与打包。 |
| [`apps/nsh/plugins/*`](docs/plugin-releases.md) | 内置核心 `vision-person-tracker` 与 14 个可选插件（5 个 `provider-*`、`feishu`、`github`、`gitlab`、`mail`、`calendar`、`codex`、`agy`、`orca-bridge`、`werewolf-judge`）。 |
| [`packages/looi-runtime`](packages/looi-runtime/src/index.ts) | 分层模型执行器、任务清单（Work Items）、凭据库、会话存储、语音协议及观测。 |
| [`packages/nsh-node-compat`](packages/nsh-node-compat/README.md) | 把 Pi 所需的 Node API 接到 QuickJS / Rust 宿主。 |
| [`packages/home-devices`](packages/home-devices/src/index.ts) | 设备实体聚合、能力映射和卡片布局偏好。 |
| [`packages/home-assistant`](packages/home-assistant/src/core/gateway.ts) | Home Assistant、米家 MIoT 与演示数据的传输、设备发现及控制。 |
| [`packages/looi-driver`](packages/looi-driver/src/body-supervisor.ts) | LOOI BLE 协议、身体状态与动作调度。 |
| [`packages/search`](packages/search/src/index.ts) | 共享 BM25 与中文/Unicode 分词搜索引擎。 |
| [`packages/orca-bridge-protocol`](packages/orca-bridge-protocol/src/index.ts) | 移动端与 Orca 桌面端加密帧协议、校验器与配对码。 |
| [`packages/contracts`](packages/contracts/src/index.ts) | 跨模块共享的数据契约与协议类型。 |
| [`integrations/orca-plugin/orca-plugin.json`](integrations/orca-plugin/orca-plugin.json) | 独立的 Orca 桌面端伴侣插件，支持扫码配对与远程会话。 |

任务、会话和家居配置保存在手机本机；凭证由 iOS Keychain / Android Keystore 支持的安全存储管理。需要追踪语音、模型与工具调用时，可接入 Langfuse；配置见 [NSH 应用说明](apps/nsh/README.md#开发观测)。可浏览 [架构图源码](docs/arch/index.html) 中的模块与调用关系。

## 开发与文档

在上述构建环境中运行：

```sh
pnpm lint
pnpm check:guards
pnpm check:arch
pnpm typecheck
pnpm test
pnpm build
```

`pnpm install` 会安装 Git 提交钩子。每次提交时，Oxlint 会检查 `apps/`、`packages/`、`scripts/` 与 `integrations/orca-plugin/src/` 中已暂存的 JavaScript 和 TypeScript 文件。根据诊断修复问题并重新暂存后即可再次提交。

暂存 `apps/nsh/` 或 `packages/nsh-node-compat/rust/` 下的 Rust 源码、包根目录的 `Cargo.toml` 或 `Cargo.lock` 时，提交钩子会用 rustfmt 检查暂存的 Rust 文件，再用 Clippy 检查对应包在开发机平台上的库、二进制和测试目标。格式差异和 Clippy 错误会阻止提交，警告按工具默认级别报告。使用 rustup 的开发者可运行 `rustup component add rustfmt clippy` 安装这两个组件。

提交标题使用 `type(scope): English summary`，例如 `fix(camera): restore live audio`。标题最多 100 个可打印 ASCII 字符，摘要至少包含一个英文字母。范围使用小写字母、数字和连字符，可在右括号后加 `!` 标记破坏性变更。类型支持 `feat`、`fix`、`docs`、`style`、`refactor`、`perf`、`test`、`build`、`ci`、`chore`、`revert` 和 `design`。标题与正文之间留一行空行，正文可以使用中文。钩子放行常用的 Git 合并、回退和自动压缩提交标题。

平台探针、打包和更多定向验证命令见 [NSH 应用说明](apps/nsh/README.md)。原生能力通过 [`apps/nsh/nsh.json`](apps/nsh/nsh.json) 与 [`apps/nsh/Cargo.toml`](apps/nsh/Cargo.toml) 中的 `[package.metadata.nsh]` 声明接入。

### 文档导航

| 想了解什么 | 从这里开始 |
| --- | --- |
| 原生构建、真机运行与验证命令 | [NSH 应用说明](apps/nsh/README.md) |
| 文档导航 | [文档索引](docs/README.md) |
| 模块关系与源码调用路径 | [架构图](docs/arch/index.html) |
| 界面布局、主题与交互规则 | [NSH 设计规范](apps/nsh/DESIGN.md) |
| Linux 环境、包管理与源码构建 | [Linux Shell](docs/nsh-linux-shell.md) |
| 米家与 Home Assistant 接入 | [手机内家居连接](apps/nsh/README.md#家居连接) |
| 蓝牙握手与底座实测 | [LOOI BLE 验证记录](docs/looi-ble-live-verification.md) |
| 表情系统与视觉规范 | [72 种表情设计](docs/super-looi-72-expressions-design.md) |
| 尚待完成的功能与真机验证 | [todo.md](todo.md) |

早期原型历史源码保存于仓库 Git 提交历史中。

## 许可证

Super-LOOI 使用 **GNU General Public License v3.0，仅第 3 版**（`GPL-3.0-only`），完整条款见 [LICENSE](LICENSE)。

第三方组件保留各自许可证：
- 内嵌 Linux 组件声明与 iOS 对应源码：[Linux Shell 许可证章节](docs/nsh-linux-shell.md#第三方许可证与-ios-对应源码) 与 [`apps/nsh/native/linux/licenses/NOTICE.md`](apps/nsh/native/linux/licenses/NOTICE.md)
- 米家摄像头协议适配：[`apps/nsh/native/licenses/xiaomi-camera/NOTICE`](apps/nsh/native/licenses/xiaomi-camera/NOTICE)
- Expo 模板原始 MIT 声明：[LICENSES/Expo-MIT.txt](LICENSES/Expo-MIT.txt)
