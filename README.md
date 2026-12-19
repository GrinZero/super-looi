<div align="center">
  <img src="assets/brand/super-looi-app-icon.png" width="96" alt="Super-LOOI icon" />
  <h1>Super-LOOI</h1>
  <p><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>
  <p><strong>Turn your phone into a desk companion that talks, shows emotion, and gets things done.</strong></p>
  <p>iOS / Android · 72 expressions · Live voice · On-device agent · Smart home · LOOI Bluetooth dock</p>
  <p><a href="#quick-start">Quick start</a> · <a href="#use-cases">Use cases</a> · <a href="#gallery">Gallery</a> · <a href="#architecture-and-source">Architecture</a> · <a href="#documentation">Documentation</a></p>
</div>

![Super-LOOI companion screen on a Meizu 20 Pro Android phone](docs/artifacts/display-cutout/android-meizu20pro-face.png)

Super-LOOI is a personal AI agent that runs on your phone. Warm, expressive eyes keep you company on your desk; say **“Hey LOOI”** to start a live conversation. You can also type a task and ask it to research a topic, read and write files, run commands, or control connected home devices.

Connect a LOOI dock to give your companion a body that can turn, tilt its head, and adjust its light. The agent and task runtime run on the phone, which connects directly to model, voice, and home services. Model inference and live voice use your accounts with the respective cloud providers.

## Contributors welcome

**We actively welcome and accept community PRs!** Help shape Super-LOOI by [opening issues](https://github.com/GrinZero/super-looi/issues/new/choose), proposing ideas, improving documentation, or [submitting pull requests](https://github.com/GrinZero/super-looi/pulls). First-time contributors are welcome, and small PRs need no prior approval. See our [open contributor program](CONTRIBUTING.md#open-contributor-program--开放贡献者计划).

## What it can do

| Capability | What you can do with it |
| --- | --- |
| 👀 **An expressive desk companion** | 72 declarative expressions cover idle, listening, thinking, speaking, emotions, and dock interactions. Blinks, gaze, and small movements respond to its state. |
| 🎙️ **Wake word and live voice** | Local “Hey LOOI” detection while the app is in the foreground, with in-app switching among **Doubao Duplex V3**, **MOSS-Live**, **OpenAI Realtime**, and **Cascaded Local Voice** (SenseVoiceSmall + LLM + TTS). Voice can start agent tasks and check their progress. |
| 🧠 **Bring your own model** | Clean install starts with custom compatible APIs; install optional provider plugins (`apps/nsh/plugins/provider-*`) for OpenAI / ChatGPT, Kimi, MiniMax, Xiaomi MiMo, and Zhipu / Z.AI, and assign models across **main**, **subagent**, and **small** tiers with explicit fallback policies. |
| 🛠️ **Get work done on your phone** | The agent reads and writes workspace files, runs shell commands, and asks you questions when it needs input. View checklists, sessions, artifacts, terminal output, and model usage in Tasks. Official OpenAI connections support web search with clickable sources. |
| 🐧 **Linux inside your phone** | Embedded Debian 13.8 Linux runs through PRoot on Android and iSH on iOS (`python3`, `pip`, `venv`, `jq`, and `curl` are pre-installed). Install Git, Node.js, pnpm, and other tools as needed. |
| 🏠 **A shared space for your home** | Connect directly to Xiaomi Home or use Home Assistant. Group devices by room and control lights, switches, and other capabilities with resizable tiles. Try the offline demo without any devices. |
| 🤖 **Give LOOI a body** | Connect the dock over Bluetooth. Use the direction pad, head tilt slider, and light control manually, or ask the agent to operate them through text or voice. |
| 🌗 **Make it your own** | Light and dark management themes, landscape layouts, and Simplified Chinese / English. Model and voice credentials are kept in system-backed secure storage. |

## Quick start

### 1. Download beta (v0.2.14)

Try Super-LOOI on any spare phone without building from source using the prebuilt packages on the [`v0.2.14` release page](https://github.com/GrinZero/super-looi/releases/tag/v0.2.14):

- **Android (arm64):** [`Super-LOOI-android-arm64.apk`](https://github.com/GrinZero/super-looi/releases/download/v0.2.14/Super-LOOI-android-arm64.apk) — direct sideload on Android arm64 devices.
- **iOS:** [`Super-LOOI-ios-unsigned.ipa`](https://github.com/GrinZero/super-looi/releases/download/v0.2.14/Super-LOOI-ios-unsigned.ipa) — unsigned beta build; sign and sideload with AltStore / SideStore / Sideloadly / Xcode.

**No LOOI dock is required.** The app runs in landscape mode on any spare phone, the agent and embedded Debian Linux shell run locally on the phone, and optional plugins install in-app from [`plugins-catalog`](https://github.com/GrinZero/super-looi/releases/tag/plugins-catalog).

### 2. Run your first task (or try the offline demo)

1. **Connect a text model:** open the management space from the top-right corner of the companion screen. In **Models**, configure a custom OpenAI-compatible API key or install a provider plugin (`OpenAI / ChatGPT`, `Kimi`, `MiniMax`, `Xiaomi MiMo`, or `Zhipu / Z.AI`), then select a model. Model inference and live voice use your own provider accounts; text tasks do not require voice setup.
2. **Try your first task:** return to the companion screen, open text chat, and paste:

   ```text
   Run a system check inside the app’s Linux environment. Show me the Debian version and the Python version in two lines.
   ```

   Open **Tasks** to inspect the live terminal output and both version lines.
3. **No model account handy yet?** Open **Home** and tap **Enable Full-House Demo** to explore multi-room smart-home controls offline without connecting any API key or hardware.
4. **Optional next steps:**
   - **Live voice:** switch among **Doubao Duplex V3**, **MOSS-Live**, **OpenAI Realtime**, and **Cascaded Local Voice** inside **Models → Voice** (say “Hey LOOI” while the app is in the foreground, or tap the voice button). Text task models (`main`/`subagent`/`small`) and live voice are configured independently.
   - **Smart home:** link Xiaomi Home or Home Assistant in **Home**. See [home connections](apps/nsh/README.md#家居连接).
   - **LOOI dock:** scan and connect over Bluetooth in **Dock** to drive the direction pad, head tilt, and light.

<details>
<summary>Build from source (Android / iOS)</summary>

#### 1. Prepare your environment

To build from source, you need:

| Environment | Requirements |
| --- | --- |
| JavaScript | Node.js **24.9+**, pnpm **9.15.9** (pinned by the repository) |
| Rust | **1.97+**, with the compilation targets for your platform |
| Rust compiler cache | Kache **2.4.0**. Install once per build machine by running `cargo install kache --version 2.4.0 --locked` outside the checkout. [Worktree builds and cache diagnostics](docs/kache.md) |
| iOS | macOS, Xcode, a connected iPhone, a development signing identity, and a provisioning profile |
| Android | Android SDK / NDK, a JDK, and an Android phone with USB debugging enabled |
| Linux guest build | On macOS, install Go 1.24+, `meson`, `ninja`, `llvm`, `lld`, and `libarchive`. See the [Linux Shell build guide](docs/nsh-linux-shell.md#构建). |

The build scripts pin **NSH 0.9.0** and build the locked source revision if a matching CLI is unavailable. The first build also downloads the wake word model and Linux dependencies.

#### 2. Clone and install

```sh
git clone https://github.com/GrinZero/super-looi.git
cd super-looi
pnpm install --frozen-lockfile
pnpm build
```

Put platform toolchain and signing settings in the root `.env` file. Connect model accounts and configure live voice credentials inside the app.

**Android phone:** find its serial number with `adb devices`, then start the NSH development host (connects back to the local dev server and dev plugin feed over `adb reverse`; if a signed release build of `com.superlooi.app` is already installed, uninstall it first because the dev host shares `com.superlooi.app` with `versionCode=1`; `com.longbridge.nsh.host` is NSH's separate shared test host, and `package --target android` builds a standalone APK—see [NSH app guide](apps/nsh/README.md#真机运行与打包)):

```sh
pnpm --filter @super-looi/nsh exec node --import tsx scripts/nsh.ts run --target android --device "<ADB_SERIAL>"
```

**iPhone:** first add your signing settings to `.env`:

```dotenv
IOS_SIGN_IDENTITY="Apple Development: Your Name (TEAMID)"
IOS_PROVISIONING_PROFILE=/absolute/path/to/profile.mobileprovision
```

Find the device identifier with `xcrun devicectl list devices`, then build, sign, and install:

```sh
pnpm ios --device "<IPHONE_UDID>"
```

Replace `<ADB_SERIAL>`, `<IPHONE_UDID>`, and the signing values with your own settings. `pnpm mobile` is an alias for `pnpm ios` and also requires an iPhone identifier. See the [NSH app guide](apps/nsh/README.md) for more build commands.

<details>
<summary>Or ask your AI assistant to set up the development environment</summary>

```text
Help me build Super-LOOI from source and run it on a physical phone.
Repository: https://github.com/GrinZero/super-looi

Read README.md, AGENTS.md, and apps/nsh/README.md first. Use pnpm.
Check Node.js, Rust, the target platform's toolchain, and connected phones.
Prepare the build settings in .env, install dependencies, build the app,
and use the physical-device commands in the README to install and run it.
If you need iPhone signing details or an account sign-in from me,
point me to the exact setting or step I need to complete.
```

</details>

</details>

## Use cases

Once the relevant services or devices are connected, try these requests in text or voice:

| Scenario | Example |
| --- | --- |
| Research on the web | “Find out what this open-source project does and what's new. Include source links.” Uses search through an official OpenAI connection. |
| Organize files | “Read the notes in my workspace, summarize them in Markdown, and save the result as summary.md.” |
| Run code | “Use Python to count missing values in each column of this CSV and write a report.” |
| Control lights | “Find the desk lamp in the study, turn it on, and set the brightness to half.” |
| Move the dock | “Tilt your head up a little, then set the light to half brightness.” |
| Embodied sharing (Orca / CLI) | Enable **Remote Embodied Mode** in **Orca Desktop Bridge** on the phone to stream native LAN WebRTC H.264 video (up to 60fps), bidirectional Opus audio, and DataChannel base teleop to Orca Workbench, plus on-demand JPEG snapshots and base control for local Agents (e.g. Codex) via [`super-looi-bridge`](integrations/orca-plugin/SKILL.md). |
| Delegate by voice | “Help me organize the files in my workspace.” Later, ask “Has that task finished?” |

### Model connections

| Provider (`apps/nsh/plugins/provider-*`) | Connection options in the app |
| --- | --- |
| Custom compatible API (built-in) | Set a compatible endpoint, API key, and model ID |
| `provider-openai` | Official API key, ChatGPT subscription OAuth |
| `provider-kimi` | Kimi Code subscription key / OAuth, Moonshot API for China / international |
| `provider-minimax` | API keys for China / international sites |
| `provider-xiaomi` | Pay-as-you-go API, Token Plan keys for China / Singapore / Europe |
| `provider-zai` | Standard APIs for China / international, Coding Plan keys |

Refresh a connected provider's model list from its account API, and bind providers independently to `main`, `subagent`, and `small` tiers. See [`tiered-models.ts`](packages/looi-runtime/src/agent/tiered-models.ts) and [`llm-providers.ts`](packages/looi-runtime/src/agent/llm-providers.ts) for tier routing, billing isolation, and vault storage.

### Files and terminal

Task files and the shell share `/workspace`. The embedded Debian 13.8 image already includes `python3`, `python3-pip`, `python3-venv`, `jq`, and `curl`. Ask the agent to install additional tools, or have it run:

```sh
apt-get update && apt-get install -y git nodejs npm ripgrep
npm install -g pnpm
```

Packages and workspace files stay in the app's private directory and persist across restarts. The `bash` tool executes `/bin/sh -c`; install Bash first if you need Bash-specific syntax. See the [Linux Shell guide](docs/nsh-linux-shell.md) for usage and platform details.

## Gallery

The companion screen stays dark, while management spaces offer light and dark themes. These runtime screenshots live in the repository; click an image to view it at full size.

| Model connections · English, light theme | Dock controls · dark theme, demo mode |
| --- | --- |
| ![Model connections in English](docs/artifacts/multilingual/ios-models-en.png) | ![Dock direction pad and head tilt in demo mode](docs/artifacts/nsh-node-compat/ios-settings-body.png) |

| Live voice | Android Linux terminal output |
| --- | --- |
| ![Live voice settings](docs/artifacts/nsh-node-compat/ios-settings-voice.png) | ![Linux command output on a physical Android phone](docs/artifacts/nsh-linux-shell/android-output.png) |

<details>
<summary>Home and expression design references</summary>

**Home space design reference:** organize devices by room and bring Xiaomi Home and Home Assistant status and controls together. The implementation uses tiles with adjustable size and order.

![Dark home space design reference](docs/artifacts/home-redesign/01-home-devices-dark.jpg)

**72-expression design reference:** eyes, eyelids, mouths, and small symbols combine into emotions and interaction poses. See [`face-recipes.ts`](apps/nsh/ui/face-recipes.ts) for the runtime recipes.

![72 expressions and LOOI dock design reference](docs/artifacts/face-expressions/01-hero-dock-showcase.png)

</details>

## Architecture and source

The app uses **NSH (Native Shell) + TSX + Rust**. The Pi Agent Loop in QuickJS handles model calls and tool execution. The Rust host provides audio, Bluetooth, credentials, SQLite, files, and Linux execution.

```mermaid
flowchart TD
    UI[Companion screen / Management space] --> Runtime[On-device runtime]
    Runtime --> Agent[Pi Agent Loop]
    Runtime --> Voice[Local wake word / Live voice]
    Runtime --> Home[Home gateway]
    Runtime --> Body[Bluetooth dock control]
    Agent --> Models[Model services / Official OpenAI search]
    Agent --> Tools[Files / Linux Shell / Home and dock tools]
    Voice --> Realtime[Doubao / OpenAI Realtime]
    Voice --> Agent
    Home --> Devices[Xiaomi Home / Home Assistant / Offline demo]
    Body --> LOOI[LOOI BLE dock]
```

| Module | Responsibility |
| --- | --- |
| [`apps/nsh`](apps/nsh/README.md) | TSX UI, app state, task / voice / home / dock / update runtimes, native bridges, and packaging for both platforms. |
| [`apps/nsh/plugins/*`](docs/plugin-releases.md) | Built-in `vision-person-tracker` core plugin plus 14 optional plugins (`provider-*`, `feishu`, `github`, `gitlab`, `mail`, `calendar`, `codex`, `agy`, `orca-bridge`, `werewolf-judge`). |
| [`packages/looi-runtime`](packages/looi-runtime/src/index.ts) | Tiered agent execution, work items, model vault, conversation/task storage, voice protocols, and observability. |
| [`packages/nsh-node-compat`](packages/nsh-node-compat/README.md) | Maps the Node APIs required by Pi to the QuickJS / Rust host. |
| [`packages/home-devices`](packages/home-devices/src/index.ts) | Device entity aggregation, capability mapping, and tile layout preferences. |
| [`packages/home-assistant`](packages/home-assistant/src/core/gateway.ts) | Transport, discovery, and control for Home Assistant, Xiaomi MIoT, and demo data. |
| [`packages/looi-driver`](packages/looi-driver/src/body-supervisor.ts) | LOOI BLE protocol, body state, and action scheduling. |
| [`packages/search`](packages/search/src/index.ts) | Shared BM25 and Unicode/Chinese tokenization search engine. |
| [`packages/orca-bridge-protocol`](packages/orca-bridge-protocol/src/index.ts) | Encrypted mobile-to-desktop Orca bridge framing, validators, and pairing codes. |
| [`packages/contracts`](packages/contracts/src/index.ts) | Shared data contracts and protocol types. |
| [`integrations/orca-plugin/orca-plugin.json`](integrations/orca-plugin/orca-plugin.json) | Standalone Orca desktop companion plugin for pairing and remote sessions. |

Tasks, conversations, and home settings are stored on the phone. Credentials use secure storage backed by iOS Keychain / Android Keystore. Connect Langfuse to trace voice sessions, model calls, and tool execution; see [development observability](apps/nsh/README.md#开发观测). Browse module relationships and call paths in the [architecture diagram source](docs/arch/index.html).

## Development and docs

With the build environment above, run:

```sh
pnpm lint
pnpm check:guards
pnpm check:arch
pnpm typecheck
pnpm test
pnpm build
```

`pnpm install` sets up the Git pre-commit hook. On commit, Oxlint checks staged JavaScript and TypeScript files under `apps/`, `packages/`, `scripts/`, and `integrations/orca-plugin/src/`. Fix any reported issues and stage the changes before retrying.

Staging Rust source, the package manifest, or the lockfile in `apps/nsh/` or `packages/nsh-node-compat/rust/` checks the staged Rust files with rustfmt, then runs Clippy on the affected package’s host targets, including tests. Formatting differences and Clippy errors block the commit. Warnings use their default severity. With rustup, install both tools with `rustup component add rustfmt clippy`.

Use `type(scope): English summary` for commit titles, for example `fix(camera): restore live audio`. Use up to 100 printable ASCII characters with at least one letter in the summary. Use lowercase letters, digits and hyphens for the scope. An optional `!` after the scope marks a breaking change. Allowed types are `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert` and `design`. Separate the title from the body with a blank line. The body may use any language. The hook accepts common Git merge, revert and autosquash subjects.

See the [NSH app guide](apps/nsh/README.md) for platform probes, packaging, and targeted verification commands. Native capabilities are configured through [`apps/nsh/nsh.json`](apps/nsh/nsh.json) and `[package.metadata.nsh]` in [`apps/nsh/Cargo.toml`](apps/nsh/Cargo.toml).

### Documentation

| Topic | Start here |
| --- | --- |
| Documentation index | [Documentation](docs/README.md) |
| Native builds, physical devices, and verification commands | [NSH app guide](apps/nsh/README.md) |
| Module relationships and source call paths | [Architecture diagram](docs/arch/index.html) |
| Layout, themes, and interaction rules | [NSH design guide](apps/nsh/DESIGN.md) |
| Linux, package management, and source builds | [Linux Shell](docs/nsh-linux-shell.md) |
| Xiaomi Home and Home Assistant setup | [In-app home connections](apps/nsh/README.md#家居连接) |
| Bluetooth handshake and dock testing | [LOOI BLE verification](docs/looi-ble-live-verification.md) |
| Expressions and visual design | [72-expression design](docs/super-looi-72-expressions-design.md) |
| Remaining features and device testing | [todo.md](todo.md) |

Early historical prototypes are preserved in the Git commit history.

## License

Super-LOOI is licensed under the **GNU General Public License v3.0 only** (`GPL-3.0-only`). See [LICENSE](LICENSE) for the full terms.

Third-party components retain their own licenses:
- Embedded Linux components and iOS corresponding source: [Linux Shell license section](docs/nsh-linux-shell.md#第三方许可证与-ios-对应源码) and [`apps/nsh/native/linux/licenses/NOTICE.md`](apps/nsh/native/linux/licenses/NOTICE.md)
- Xiaomi camera protocol adaptation: [`apps/nsh/native/licenses/xiaomi-camera/NOTICE`](apps/nsh/native/licenses/xiaomi-camera/NOTICE)
- Original Expo template attribution: [LICENSES/Expo-MIT.txt](LICENSES/Expo-MIT.txt)
