# 可选插件发布

飞书（`feishu`）、Codex（`codex`）和狼人杀（`werewolf-judge`）各自使用插件清单里的版本号。视觉座位追踪随 App 提供。

## 签名配置

iOS 和 Android 构建把同一把 Ed25519 根公钥编译进 NSH 引擎。使用固定版本的 NSH CLI 通过 `nsh keygen` 生成根密钥和发行密钥，通过 `nsh certify` 用根密钥为发行公钥签发允许 `com.superlooi.plugin.*` 的证书。

| GitHub Actions 配置 | 值 |
| --- | --- |
| 变量 `LOOI_PLUGIN_PUBLIC_KEY` | 根公钥文件中的 Base64 文本，本地构建可写入仓库根目录的 `.env` |
| 变量 `LOOI_PLUGIN_RELEASE_CERT` | NSH 发行证书文件内容 |
| 密钥 `LOOI_PLUGIN_RELEASE_KEY` | 发行私钥文件内容 |

根私钥离线保管。轮换发行密钥时，用同一根密钥签发新证书并替换流水线中的发行密钥和证书。轮换根公钥需要发布新版 App。

## 添加一个插件

在 `apps/nsh/plugins/<id>/` 新建插件。目录名使用 2–48 位小写字母、数字或连字符，以字母或数字开头。三个默认导出是流水线的编译入口：

| 文件 | 默认导出 |
| --- | --- |
| `manifest.ts` | `PluginManifest`，其中 `id` 与目录名相同，`minHostApiVersion` 表明所需的最低宿主 API 版本 |
| `runtime/index.ts` | 创建 `PluginDefinition` 的函数 |
| `ui/index.ts` | 含同一 `pluginId` 的 `PluginUiModule` |

专属测试可注册为 `test:<id>`。每个 Release 携带自己的 `manifest.json` 和 `<id>.nshpkg`。插件页汇总正式 Release，为每个 ID 选择当前宿主支持的最高稳定版本。安装记录和最近一次成功读取的清单缓存在设备上，重启直接验证本机插件包。新增使用现有能力的插件只需发布该插件。

## 发布一个版本

1. 修改目标插件的清单版本。在 Actions 的 **Plugin packages** 中输入插件 ID并手动运行，可以下载该次构建签名并验签后的产物。
2. 推送与清单版本相符的标签，例如 `plugin-feishu-v1.0.1`。流水线运行插件测试，编译运行模块和界面，签名后发布到该标签的 GitHub Release。Codex 的同一 Release 还包含 Linux ARM64 的 `looi-cloud`，其 SHA-256 已写入签名模块。
3. 用户从 App 插件页安装或更新。App 查询已发布的稳定版，下载对应的 `.nshpkg`。NSH 引擎在首次加载和下次启动时验证证书、签名、内容摘要和插件身份。插件只在验证成功后注册运行能力与界面。

飞书连接器和 App 内的 Lark CLI 共用机器人应用身份。Codex CLI 和云任务客户端共用设备 Linux 环境内的 Codex 登录。插件获取并配置自己的工具，用户无需在开发机安装 CLI。
