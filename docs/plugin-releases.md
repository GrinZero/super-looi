# 可选插件发布

飞书（`feishu`）、Codex（`codex`）、狼人杀（`werewolf-judge`）、日历（`calendar`）、GitLab（`gitlab`）和邮件（`mail`）各自使用插件清单里的版本号。视觉座位追踪（`vision-person-tracker`）随 App 内置提供。

## 热更新调试插件

在仓库根目录运行 `pnpm dev:ios` 启动 iOS 模拟器开发宿主。Android 真机使用 `pnpm --filter @super-looi/nsh exec node --import tsx scripts/nsh.ts dev --target android --device <设备序列号>`。保持开发命令运行，从 App 首页点齿轮 → 插件 → 选中插件 → 安装。

保存 `apps/nsh/plugins/<id>/` 下的运行代码、界面或资源后，终端输出该插件的新签名包摘要。运行中的 App 自动加载已安装插件的新摘要，重新挂载插件界面，并保留安装状态、启停设置和持久化数据。插件自己的内存状态随重新激活而重建。同一版本号可以反复调试。

Android 真机默认通过 ADB 的 USB 端口转发访问开发服务，iPhone 真机通过局域网访问终端打印的地址。多网卡机器可以在仓库根目录的 `.env` 指定 `LOOI_PLUGIN_DEV_HOST`（设备可访问的开发机 IP）和 `LOOI_PLUGIN_DEV_PORT`（默认 38371）。开发服务只提供调试用签名包和工具，插件逻辑、CLI 与账号授权都在设备运行。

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
