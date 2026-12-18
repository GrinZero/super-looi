# Super LOOI NSH app

固定 NSH 0.9.0 / `24aaed6cad66d4456cbaae5145694dd9c1aafae0`，Rust typed class + TSX。桌宠主页提供圆眼表情、文字对话、LIVE 语音、任务停止与连接入口；管理空间分为模型、家居、底座、任务、定时、插件与设置。Pi Agent Loop 提供文件读写、Shell、用户问答与家居工具；模型由手机直连，模型与语音凭证存系统安全存储。任务与会话保存在本机，支持重开恢复。

应用图标使用 [`assets/brand/super-looi-app-icon.png`](../../assets/brand/super-looi-app-icon.png)；`nsh.json` 的 `icon` 字段供 NSH 打包时生成 iOS `AppIcon` asset catalog 和 Android launcher 图标。[iOS 模拟器桌面截图](../../docs/artifacts/app-icon/ios-home.png)展示安装后的图标。

## 模拟器开发

在仓库根目录运行 `pnpm dev:ios` 启动 iOS 模拟器开发版。默认使用已启动的模拟器，也可用 `pnpm dev:ios --device "iPhone 16e"` 指定设备。仓库的 NSH 启动脚本默认压缩应用代码。源码映射超过宿主的 16 MiB WebSocket 单帧上限时，开发服务移除映射里内嵌的源码文本，保留文件名和行列映射。保存源码后自动整页重载。

启动脚本为固定 NSH CLI 应用依赖监听补丁，首次编译后缓存。入口、已导入文件、主题和应用配置变化触发重建。业务源码由 esbuild 增量编译为独立的 `generated/looi-runtime.dev.js`，与测试探针及普通 build/check/test 的产物分开。相同内容不会重复写入。

## 真机运行与打包

根目录安装依赖并执行 `pnpm build` 后，使用连接的手机运行开发版本。NSH 开发会话默认使用压缩包，监听到构建输入变化后重新加载整包。

```sh
# Android：序列号由 adb devices 查看。
pnpm --filter @super-looi/nsh exec node --import tsx scripts/nsh.ts run --target android --device "<ADB_SERIAL>"
# iPhone：设备标识由 xcrun devicectl list devices 查看。
pnpm ios --device "<IPHONE_UDID>"
```

iPhone 在根目录 `.env` 配置 `IOS_SIGN_IDENTITY` 与 `IOS_PROVISIONING_PROFILE`。脚本会打包签名，再通过 `devicectl` 安装和运行；无设备参数的 `pnpm ios` / `pnpm mobile` 会提示指定真机。

Android 真机开发运行使用 NSH 开发宿主（`NshDev.apk` / `com.longbridge.nsh.DevActivity`），通过 `adb reverse` 连接本机开发服务与本地插件源（`38371` 端口），因此需要保持终端进程和 USB 连接运行：
- 因为 `nsh.json` 的 `id` 为 `com.superlooi.app`，`run --target android` 会按 `com.superlooi.app`（`versionCode=1`、debug 签名）安装开发宿主；如果手机已装正式版 `com.superlooi.app`，Android 会因版本降级/签名不同拒绝覆盖，需先导出数据并 `adb uninstall com.superlooi.app` 再安装开发宿主。
- 手机上若同时看到 `com.longbridge.nsh.host`，它是 NSH 官方运行 `nsh test --target android` 等测试时使用的共享测试宿主，无需手动卸载。
- 如需拔掉数据线独立运行的安装包，请使用下方的 `package --target android` 命令。

生成带项目图标的应用包：

```sh
pnpm --filter @super-looi/nsh exec node --import tsx scripts/nsh.ts package --target android --abi arm64-v8a
pnpm --filter @super-looi/nsh exec node --import tsx scripts/nsh.ts package --target ios --sign "<SIGN_IDENTITY>" --profile "/absolute/path/to/profile.mobileprovision"
```

Android 正式打包默认读取 `~/.config/super-looi/android-release/release.p12`（密钥别名 `super-looi`）和同目录的 `password` 文件。迁移构建机时，从安全备份恢复这两个文件，并限制为仅当前用户可读。也可以通过 `ANDROID_RELEASE_KEYSTORE` 指定密钥库绝对路径，通过 `NSH_KEYSTORE_PASSWORD` 提供口令。打包脚本会校验 APK 签名及正式证书的 SHA-256 指纹。

旧调试包与正式签名包之间互相切换时，Android 会因证书不同或 `versionCode` 降级拒绝覆盖安装。请先导出需要保留的数据，再卸载旧包并重新安装；卸载会清除应用私有数据。此后相同包名、相同发布证书且构建号递增的 APK 可通过应用内更新入口交给系统覆盖安装。

## Orca 桌面联动与远程具身共享模式

配对桌面端 Orca 插件（[`integrations/orca-plugin`](../../integrations/orca-plugin)）后，可在手机端 **插件 → Orca 桌面联动** 中开启 **「远程具身托管模式」**，将手机摄像头（前置/后置）与 LOOI 底座控制共享给上游桌面端或本地 Agent（如 Codex、机械臂脚本）：

- 非托管模式或 App 切后台时，手机端自动锁定摄像头与底座运动指令（仅放行只读状态查询、急停与关闭流）；断连、切后台或连续伺服超时（Watchdog）自动关闭 WebRTC 会话并急停底座。
- 桌面端 Orca 工作台通过现有加密 WebSocket 交换 SDP/ICE 信令后，直连手机端原生 Rust `str0m` WebRTC（iOS VideoToolbox / Android MediaCodec 硬编 H.264 15~60fps + 双向 Opus/AEC3 音频 + 无序 `"teleop"` DataChannel 遥控）；单帧抓拍继续保留给 Agent/CLI 按需调用。
- 本地 Agent 可直接调用 [`integrations/orca-plugin/bin/super-looi-bridge.mjs`](../../integrations/orca-plugin/bin/super-looi-bridge.mjs) CLI（完整命令见 [`integrations/orca-plugin/SKILL.md`](../../integrations/orca-plugin/SKILL.md)）：

```sh
node integrations/orca-plugin/bin/super-looi-bridge.mjs embodied status
node integrations/orca-plugin/bin/super-looi-bridge.mjs camera snap --facing front --out /tmp/looi.jpg
node integrations/orca-plugin/bin/super-looi-bridge.mjs webrtc status
node integrations/orca-plugin/bin/super-looi-bridge.mjs body move forward --ms 450
node integrations/orca-plugin/bin/super-looi-bridge.mjs body head 35
node integrations/orca-plugin/bin/super-looi-bridge.mjs body stop
```

Linux Shell 的构建依赖和平台实现见 [Linux Shell 说明](../../docs/nsh-linux-shell.md)。

## GitHub Actions 移动端构建

修改 App、工作区依赖或构建配置的 PR 及推送 `main` 会触发 **Mobile checks**（运行 lint、守卫与核心运行时单测）；推送数字版本 tag（如 `v0.2.1`）或手动触发时会运行 **Mobile builds** 生成并上传 Android APK 与未签名 iOS IPA（保留 7 天）。

Android 打包步骤从仓库 Actions Secrets 读取 `ANDROID_RELEASE_KEYSTORE_BASE64`（上述 PKCS#12 文件的 Base64 编码）和 `NSH_KEYSTORE_PASSWORD`。后续版本持续使用同一份密钥，CI 的运行序号写入 Android 构建号。

在要发布的提交上创建数字版本 tag（如 `v0.2.0`），然后用 `git push origin v0.2.0` 推送该 tag。Android 和 iOS 并行打包，任一平台完成后即增量发布到对应的 **GitHub Release**（先完成的平台创建 Release，后完成的平台向同一 Release 追加资产），在 **Assets** 中提供 `Super-LOOI-android-arm64.apk` 和 `Super-LOOI-ios-unsigned.ipa`。客户端更新检测会按当前平台过滤，仅在对应平台安装包已上传后才提示该版本更新。

| 平台 | 下载内容 | 用途 |
| --- | --- | --- |
| Android | `Super LOOI.apk` | arm64 真机包，使用固定的 Super LOOI 发布证书签名。 |
| iOS | `Super-LOOI-ios-unsigned.ipa` | 包含 arm64 真机版 `Payload/Super LOOI.app`，安装到 iPhone 前需要使用匹配的证书和描述文件签名。 |

## 构建与验证命令

```sh
pnpm --filter @super-looi/nsh build
pnpm --filter @super-looi/nsh typecheck
pnpm --filter @super-looi/nsh test
pnpm --filter @super-looi/nsh test:voice-runtime
pnpm --filter @super-looi/nsh test:wake:ios
pnpm --filter @super-looi/nsh test:plugins
pnpm --filter @super-looi/nsh test:ios --device "<IPHONE_UDID>"
pnpm --filter @super-looi/nsh test:android --device "<ADB_SERIAL>"
pnpm --filter @super-looi/nsh test:live:ios
pnpm --filter @super-looi/nsh test:live:android
pnpm --filter @super-looi/nsh test:live:sdk:ios
pnpm --filter @super-looi/nsh test:live:sdk:android
pnpm --filter @super-looi/nsh test:ui:ios
pnpm --filter @super-looi/nsh test:ui:android
pnpm --filter @super-looi/nsh ios --device "<IPHONE_UDID>"
```

在「模型 → 语音模型」空间中可直接切换 `doubao`（豆包 Duplex V3）、`moss`（MOSS-Live）、`openai`（OpenAI Realtime）或 `cascaded`（端侧 SenseVoiceSmall + LLM + TTS）并保存对应凭证，无需修改 `.env` 重建。Hey LOOI 自动唤醒默认开启（仍可在管理页手动关闭）。前台待机时，Rust 音频线程把 16 kHz PCM 交给本机 sherpa-onnx KWS 工作线程；命中后沿用同一硬件音频流建立会话，播放就绪双音，再开始上行。会话在回复真正播完后继续聆听，12 秒无人说话便关闭连接并回到本地待机。进入后台或米家登录时停止麦克风，返回前台后恢复已启用的自动唤醒。

移动端构建自动运行 `scripts/prepare-sherpa-kws.mjs`，固定使用 sherpa-onnx v2.0.3 与中英双语 KWS 模型，缓存于 `~/.cache/super-looi/sherpa-onnx/v2.0.3/`。iOS 真机与模拟器静态链接模型推理库；Android APK 注入对应 ABI 的两个动态库并保持 16 KB 对齐。`test:wake:ios` 在模拟器上加载真实模型，检查待机、切流与提示音。

普通 build/run/check/test/package 自动生成业务 bundle，干净 checkout 直接 ios 不依赖预生成缓存。业务与十组兼容验收 bundle 分开，验收 fixtures 和独立 Android UI 测试 APK 不进入产品入口。生成物在 `generated/` / `.nsh/`，不提交；平台专用生成测试放隐藏 `.nsh/`，避免被普通 headless 测试发现。

脚本从 `.env` 读取 `NSH_CLI_PATH` 并核验版本/revision；没有匹配 CLI 则构建固定源码。仅白名单 Android SDK/NDK/JAVA_HOME 传到构建工具，不把模型/语音 Key 导出或打进 bundle。需要 Rust 1.97+、macOS/Xcode（iOS）或 Android SDK/NDK/JDK。

`NodeCompat` 构造从宿主 System 取得私有目录并校验 grant；JS 不传宿主路径。request/begin 同步入场，wait 单次消费；Shell/codemode 原生线程不依赖 NSH executor 提供 Tokio。`CredentialVault` 保持统一的 `get/set/remove` 槽位接口：iOS 使用 Keychain WhenUnlockedThisDeviceOnly；macOS 使用登录钥匙串；Android 使用不可导出的 Keystore AES-GCM 密钥、槽位 AAD、700/600 私有文件和进程锁；Linux 通过会话 D-Bus 连接系统 Secret Service（如 GNOME Keyring、支持该协议的 KWallet），使用 DH 加密会话和默认持久集合，以 `service/account` 属性识别槽位并替换已有值。Linux 需运行 Secret Service 提供程序并配置默认集合；锁定时由系统提供解锁交互。连接、解锁、读写失败保留具体阶段和底层错误。凭据目录不属于 Agent 文件命名空间。

`CredentialVault.backend()` 在真实平台分别返回 `ios-keychain`、`macos-keychain`、`android-keystore`、`linux-secret-service`。宿主声明的 OS 与编译平台不同时（例如 macOS 上的移动 UI 无头测试），返回 `emulated-memory`：凭据由当前 VM 的 locals 持有，同 VM 重开可读，不同 VM 相互隔离，VM 结束后释放，不访问宿主系统凭据库。桌面实际存储回归使用专用 `probe` 槽位，运行 `cargo test --manifest-path apps/nsh/Cargo.toml desktop_system_store_round_trip -- --ignored`，覆盖缺失、Unicode、重开、覆盖更新和幂等删除。

权限、`allowBackup`、`Info.plist`、iOS `linkerArgs`、Android 组件（含初始化 `SuperLooiInitProvider`）与本地构建的 Android AAR 库（`.nsh/android/super-looi-native.aar`，含 Java 字节码、`jni/<abi>/*.so` 与 Linux assets）均由 `nsh.json` 及 `Cargo.toml` 的 `[package.metadata.nsh]` 原生配置承载，iOS 模拟器测试 Keychain 身份（`simulator.xcent`）与开发宿主 `ios.infoPlist` 亦由 NSH `v0.9.0` 原生提供，Rust JNI 桥接统一经 NSH 初始化的 `ndk-context` 获取 `JavaVM` 与 `ClassLoader`，无需自定义 `Application` 子类或 `registerVm` 钩子；`native/plugins.json` 仅保留横屏守卫配置。app 局部 SDK overlay 仅在签名前增量修补 NSH `v0.9.0` 尚未原生提供的横屏 `screenOrientation` 与开发包 `extractNativeLibs="true"`（发行包已由 NSH `#3800` 原生开启），发行包签名校验在 `nsh package` 完成后直接调用真实 `apksigner verify --print-certs` 完成。真机签名仍使用真实 provisioning profile，模拟器身份不能用于发行。

`App.tsx` 整页测试在 `tests/app_ui.rs` 中通过 Rust `Headless` 配置私有临时目录；普通 TSX headless `open()` 不提供数据目录，`App.test.tsx` 仅测试不依赖原生存储的国际化格式化。Android UI 验证采用独立系统 UiAutomation instrumentation（`scripts/verify-android-ui.mjs`）。

当前应用不依赖 Hub 或 Expo。LOOI 底座已通过 iOS / Android 原生 BLE 桥接接入；双端媒体/AEC、相机与商店签名等后续工作见根目录 [todo.md](../../todo.md)。模块关系与源码调用路径见 [架构图](../../docs/arch/index.html)。

## 家居连接

在管理空间「家居」的服务绑定面板中配置：

- **米家直连**：选择账号所属地区，在登录页完成小米账号授权，再刷新设备。手机直接访问 MIoT 服务。
- **Home Assistant**：填写手机可访问的 **HTTPS** 实例地址，以及在 Home Assistant「个人资料 → 安全」创建的长期访问令牌，点击连接。地址和令牌在应用内保存。
- **离线演示**：启用演示设备后即可体验房间分类与设备卡片；操作改变本地演示状态。

如需在本机部署 Home Assistant，可运行 `docker compose -f docker-compose.home.yml up -d`，并为手机提供可访问的 HTTPS 入口。使用 HA 接入米家时，在 HA 中添加 Xiaomi Home 集成。米家直连与 HA 的设备由应用聚合到家居空间。设备能力、命令分层与卡片布局见 [家居能力说明](../../docs/home-device-capabilities.md)。

## 开发观测

在根目录 `.env` 设置 `LANGFUSE_BASE_URL`、`LANGFUSE_PUBLIC_KEY` 与 `LANGFUSE_SECRET_KEY`。Android 真机开发运行（`run --target android --device <serial>`）会检查 Langfuse 健康端点：服务运行时自动开启上报，本机地址自动通过 ADB 转发对应端口；服务不可用时关闭本次启动的上报。其他平台的开发运行通过 `LOOI_DEBUG_TELEMETRY=1` 开启。开发运行将语音会话、模型请求与工具执行通过 OTLP 发送到 Langfuse；语音发起的 Agent 任务通过 Trace Context（追踪上下文）关联。

本地 Langfuse 可通过 `docker compose -f docker-compose.langfuse.yml up -d` 启动，`LANGFUSE_BASE_URL` 需填写手机可访问的地址，并符合 `nsh.json` 的网络能力配置。通过上面的 Android 开发运行命令或 `pnpm ios --device "<IPHONE_UDID>"` 启动。显式执行 `scripts/nsh.ts package` 的发布打包不包含开发观测凭证。
