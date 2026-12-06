# 可选插件发布

视觉座位追踪（`vision-person-tracker`）作为核心插件随 App 内置提供；其余可选插件（`agy`、`calendar`、`codex`、`feishu`、`github`、`gitlab`、`mail`、`orca-bridge`、`werewolf-judge` 及五家 `provider-*` 模型供给插件）各自使用清单文件 `apps/nsh/plugins/<id>/manifest.ts` 中的版本号，并通过单一滚动 GitHub Release `plugins-catalog` 独立发布与更新。

## 热更新调试插件

在仓库根目录运行 `pnpm dev:ios` 启动 iOS 模拟器开发宿主。Android 真机使用 `pnpm --filter @super-looi/nsh exec node --import tsx scripts/nsh.ts dev --target android --device <设备序列号>`。开发用的 `dev` 和 `run` 命令把当前源码生成的签名插件包及其附带工具放入开发包。从 App 首页点齿轮 → 插件 → 选中插件 → 安装，离线也能安装开发包所带的版本。安装后按插件需要启用和授权。

保持开发命令运行，保存 `apps/nsh/plugins/<id>/` 下的运行代码、界面或资源后，终端输出该插件的新签名包摘要。运行中的 App 自动加载已安装插件的新摘要，重新挂载插件界面，并保留安装状态、启停设置和持久化数据。插件自己的内存状态随重新激活而重建。同一版本号可以反复调试。

Android 真机默认通过 ADB 的 USB 端口转发访问开发服务，iPhone 真机通过局域网访问终端打印的地址。多网卡机器可以在仓库根目录的 `.env` 指定 `LOOI_PLUGIN_DEV_HOST`（设备可访问的开发机 IP）和 `LOOI_PLUGIN_DEV_PORT`（默认 38371）。开发服务只提供调试用签名包和工具，插件逻辑、CLI 与账号授权都在设备运行。

## 签名配置

iOS 和 Android 构建把同一把 Ed25519 根公钥编译进 NSH 引擎。使用固定版本的 NSH CLI 通过 `nsh keygen` 生成根密钥和发行密钥，通过 `nsh certify` 用根密钥为发行公钥签发允许 `com.superlooi.plugin.*` 的证书。

| GitHub Actions 配置 | 值 |
| --- | --- |
| 变量 `LOOI_PLUGIN_PUBLIC_KEY` | 根公钥文件中的 Base64 文本，本地构建可写入仓库根目录的 `.env` |
| 变量 `LOOI_PLUGIN_RELEASE_CERT` | NSH 发行证书文件内容 |
| 密钥 `LOOI_PLUGIN_RELEASE_KEY` | 发行私钥文件内容 |
| 变量 `LOOI_GMAIL_OAUTH_CLIENT_ID`（可选） | 邮件插件 Gmail OAuth Client ID |
| 密钥 `LOOI_GMAIL_OAUTH_CLIENT_SECRET`（可选） | 邮件插件 Gmail OAuth Client Secret |
| 变量 `LOOI_GITHUB_OAUTH_CLIENT_ID`（可选） | GitHub 插件 OAuth Device Flow Client ID |

根私钥离线保管。轮换发行密钥时，用同一根密钥签发新证书并替换流水线中的发行密钥和证书。轮换根公钥需要发布新版 App。

## 添加一个插件

在 `apps/nsh/plugins/<id>/` 新建插件。目录名使用 2–48 位小写字母、数字或连字符，以字母或数字开头。三个默认导出是流水线的编译入口：

| 文件 | 默认导出 |
| --- | --- |
| `manifest.ts` | `PluginManifest`，其中 `id` 与目录名相同，`minHostApiVersion` 表明所需的最低宿主 API 版本 |
| `runtime/index.ts` | 创建 `PluginDefinition` 的函数 |
| `ui/index.ts` | 含同一 `pluginId` 的 `PluginUiModule` |

专属测试可注册为 `test:<id>`（`provider-*` 共用 `test:provider-plugins`）。只要新增或修改使用现有宿主 API 的插件（`minHostApiVersion <= HOST_PLUGIN_API_VERSION`），就只需发布插件本身，无需重发 App。

## 发布一个版本

所有可选插件集中发布在固定 Release **`plugins-catalog`**（标记为 `--latest=false`，不干扰主 App `vX.Y.Z` 的 Latest Release），目录索引与不可变包结构为：

- 静态索引文件：`catalog.json`（由 `apps/nsh/scripts/release-plugins.ts` 合并生成，按 `minHostApiVersion` 分桶保留每个宿主档位最新 1 个稳定版并附带发布源信息与历史记录，自动清理被淘汰的旧资产）。
- 手写更新日志：每个可选插件目录下必须维护 `apps/nsh/plugins/<id>/CHANGELOG.md`（按 `## [x.y.z] - YYYY-MM-DD` 编写面向用户的更新说明），在 `pnpm check:guards` 与发版 `plan`/`build` 阶段强制校验。
- 版本化插件包：`<id>-<version>.nshpkg`（`codex` 同版本还携带 Linux ARM64 的 `codex-<version>-looi-cloud`，其 SHA-256 在编译期写入签名模块）。

日常发版流程：

1. **提升清单版本、更新 `CHANGELOG.md` 并合入 `main`**：更新一个或多个插件 `apps/nsh/plugins/<id>/manifest.ts` 中的三段式 `version`（例如 `"1.1.0"` -> `"1.2.0"`），并在同目录 `CHANGELOG.md` 补充该版本的变更条目。合入 `main` 后，[Plugin packages](../.github/workflows/plugin-build.yml) 流水线在 `ubuntu-24.04` 上运行（复用按 `resolve-nsh.ts` 哈希缓存的 `nsh-cli` 二进制）：
   - `plan` 步骤读取当前 `plugins-catalog/catalog.json`，自动识别版本高于线上（或尚未发布）的插件并提前校验对应的 `CHANGELOG.md`；若无版本提升则跳过打包。
   - 对变更插件执行宿主与专属测试、打包签名并本地验签，随后按「**先上传新 `.nshpkg` 与附属工具 → 再更新 `catalog.json` → 清理被淘汰旧资产 → 更新 `plugins-catalog` Release 正文（当前插件列表与最近更新记录）**」顺序原子发布。
2. **手动触发兜底**：在 GitHub Actions 的 **Plugin packages** 中通过 `workflow_dispatch` 可指定：
   - `plugins`：`changed`（默认自动差量）、`all` 或逗号分隔的插件 ID 列表；
   - `dry_run`：仅完成测试、签名、验签并上传 Workflow Artifact，不修改线上 Release；
   - `force`：强制按当前 `manifest.ts` 版本重打已发布的插件（用于更新共享依赖或重注环境变量）。
3. **客户端发现与校验**：App 直接通过静态 HTTPS 地址拉取 `plugins-catalog/catalog.json`（与主 App 的 `api.github.com` 自更新查询解耦，避免匿名 API 限流），下载 `.nshpkg` 后在写盘前校验字节流 SHA-256；首次加载及每次冷启动恢复时再由 NSH 原生引擎校验发行证书、Ed25519 签名与插件身份。

飞书连接器和 App 内的 Lark CLI 共用机器人应用身份。Codex CLI 和云任务客户端共用设备 Linux 环境内的 Codex 登录。插件获取并配置自己的工具，用户无需在开发机安装 CLI。
