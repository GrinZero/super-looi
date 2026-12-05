# Super LOOI App 自更新与插件更新闭环技术设计方案

## 1. 现状盘点：已具备能力 vs 真实缺口

### 1.1 插件分发链路现状与缺口
**已具备能力**：
- 签发与验签：`apps/nsh/scripts/package-plugin.ts` 支持将可选插件打包为带 RFC 8032 Ed25519 证书链的 `.nshpkg` 存档并发布到 GitHub Releases（标签格式 `plugin-<id>-v<semver>`，资产包含 `manifest.json`、`{id}.nshpkg`，`codex` 额外附带 `looi-cloud`）。
- 原生模块隔离加载：`apps/nsh/scripts/nsh-patches/signed-plugin-modules.patch` 在 `nsh-engine` 拦截 `__nsh_import("looi-plugin-<id>-<sha256>.js")`，使用编译期注入的 `LOOI_PLUGIN_PUBLIC_KEY` 对 `.nshpkg` 做 SHA-256、根公钥信任链与插件包 ID 验签。
- 开发期热重载：`apps/nsh/scripts/watch-plugins.ts` + `PluginDistribution.development` 支持按内容摘要探测源码变更并实时热替换。
- 跨版本迁移：`PluginHost` 已在 SQLite `plugin_installations` 表记录 `installed_version` 并保留 `plugin_kv_storage` 与 `Vault` 密钥槽，支持 `definition.migrate(from, to, storage)`。

**真实缺口**：
1. **无插件更新状态识别与兼容性分离**：`PluginDistribution.publishedCatalog` 对 `minHostApiVersion > HOST_PLUGIN_API_VERSION` 的高版本直接跳过丢弃，且不对比本地已安装版本与远端兼容版本，界面无法区分「最新」「可更新 `old -> new`」「存在更高版本但需先升级 App」。
2. **无 Release Notes 提取**：只下载了 `manifest.json` URL，未提取 GitHub Release 的 `body`（更新说明摘要）与 `html_url` / `published_at`。
3. **无启动静默检查、缓存节流与一键「全部更新」**：仅在打开插件页时无节流拉取目录，未在启动后后台静默巡检一次，也缺少导航角标、待更新总数与一键批量升级能力。
4. **升级原子性不足**：`PluginHost.installDefinition` 在覆盖 `existingEntry` 时，过早写入 `existingEntry.definition` 并调用 `options.mounted?.()`（提交 `plugin_packages` 新 digest 并切换全局 UI 注册表），之后才执行 `migrate`、`initialState` 与 `activateInternal`。一旦新版本 `migrate`、`create` 或 `start` 失败，旧版本记录与 KV 数据已受污染且无法自动回滚。

### 1.2 App 自身更新链路现状与缺口
**已具备能力**：
- 发布产物已标准化：`.github/workflows/mobile-build.yml` 在推送 `vX.Y.Z` tag 时已构建并上传 `Super-LOOI-android-arm64.apk` 和 `Super-LOOI-ios-unsigned.ipa`。
- Android 二进制补丁体系完善：`scripts/native-plugins.mjs`、`native/android/merge_apk.py` 与 `patch_manifest.py` 支持在打包期安全编译自研 Java 桥接类并增量修补 `AndroidManifest.xml`。

**真实缺口**：
1. **版本号写死导致无法比较新旧**：`apps/nsh/nsh.json` 固定写死 `"version": "1.0.0"`、`"build": 1`（而根 `package.json` 与最新 tag 为 `0.2.0`），CI 打包也未同步真实 tag 版本与构建号，App 运行时也读不到自身版本、构建号与 `HOST_PLUGIN_API_VERSION`。
2. **缺少端内版本检查与持久化**：无模块分离 `^v\d+\.\d+\.\d+$` App Release 与 `plugin-*` Release，缺少后台静默检查节流、缓存以及「跳过此版本」持久化。
3. **缺少双端更新交付链路**：
   - Android 端缺少流式下载 APK 到 App 私有缓存目录（支持进度、取消、非空与 ZIP 魔数/大小校验）、`UpdateApkProvider`（App 自有 `ContentProvider` 安全暴露私有目录 APK URI）、`REQUEST_INSTALL_PACKAGES` 未知应用安装权限检查/设置跳转及系统包安装器调起。
   - iOS 端未接入版本提示与系统浏览器跳转到对应 Release 页面的闭环。
4. **缺少设置页与插件页联动入口**：设置页没有应用版本与更新卡片，导航轨没有更新提醒，插件页遇到 `minHostApiVersion` 不兼容时无法一键跳转到 App 更新入口。

---

## 2. 新增实体与复杂度成本审视

严格控制新增模块与概念数量，仅引入各自承担独立系统边界或状态机职责的深模块：

| 新增/扩展模块 | 职责与收益 | 复杂度成本控制 |
| :--- | :--- | :--- |
| `apps/nsh/scripts/sync-app-version.ts` | 单一真实来源解析 `LOOI_APP_VERSION`/`GITHUB_REF_NAME`/`nsh.json`，同步构建期版本号与构建号 | 纯函数 + ~120 行 CLI，无外部依赖 |
| `apps/nsh/runtime/updates/github-releases.ts` | 统一抓取并严格过滤 GitHub Releases，分离 App 与 Plugin Release，提取并清洗 Release Notes | 消除 `PluginDistribution` 与 `AppUpdateController` 两处重复请求与解析，一次请求共用结果 |
| `apps/nsh/runtime/updates/apk-download.ts` | 专职负责流式下载 APK 至私有目录、进度节流、取消与 ZIP 魔数/大小完整性校验 | 独立纯 IO 模块，单文件 < 180 行，可离线单测 |
| `apps/nsh/runtime/updates/app-update-controller.ts` | 封装 App 更新状态机、SQLite 持久化（跳过版本/检查时间/缓存 Release）、Android 下载安装编排与失败透传 | 将状态机完全移出 `store.ts`，`store.ts` 仅做信号订阅与薄转发 |
| `AppUpdateHost`（Rust + `AppUpdateBridge.java` + `UpdateApkProvider.java` + `AppUpdateNative.m`） | 提供系统真实包版本/构建号读取（Android `PackageInfo` / iOS `Info.plist`）与 Android 私有目录安全授权安装 | 直接复用现有 `CalendarHost` JNI/Obj-C 桥接模式和 `patch_manifest.py` AXML 补丁，零新增第三方 Gradle/AndroidX 依赖 |
| `apps/nsh/ui/AppUpdateCard.tsx` & `PluginUpdateBanner.tsx` | 设置页与插件页更新卡片/联动条 | 严格遵循 500 行上限与 `ui/Controls.tsx` + `theme.json` token 规范 |

---

## 3. 深模块边界与双端系统边界

### 3.1 版本同期与运行时版本读取
1. 修正 `apps/nsh/nsh.json` 默认版本为 `"0.2.0"`、`build: 1`。
2. `sync-app-version.ts` 解析优先级：`LOOI_APP_VERSION`/`LOOI_APP_BUILD` > `GITHUB_REF_TYPE=tag` 的 `vX.Y.Z` + `GITHUB_RUN_NUMBER` > 非 tag CI 的 `GITHUB_RUN_NUMBER` > `nsh.json` 默认值。
3. `apps/nsh/scripts/build-runtime.ts` 在构建运行时 bundle（前端运行脚本包）时同步注入编译期常量 `LOOI_APP_VERSION` 与 `LOOI_APP_BUILD`（即使用于桌面端/无头测试环境也可获得精确构建版本），移动端真机运行时再由 `AppUpdateHost.appInfo()` 合并来自 OS 包清单的权威 `version` 和 `build`。

### 3.2 Releases 共享拉取与过滤契约
- **App Release 规则**：严格匹配 `^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$`，排除 `draft === true`、`prerelease === true`、带有 `-alpha`/`-rc` 后缀的版本以及 `plugin-*` 标签；按 SemVer 降序取最高版本。提取 `Super-LOOI-android-arm64.apk`（URL 与字节大小）、`Super-LOOI-ios-unsigned.ipa` URL、`html_url`、`published_at` 与清洗后的 `releaseNotes`。
- **Plugin Release 规则**：匹配 `^plugin-([a-z0-9][a-z0-9-]{1,47})-v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$`，排除 `draft`/`prerelease` 与内置核心插件（`vision-person-tracker`）。
  - 对每个插件记录两路结果：
    1. **最高兼容版本**：满足 `minHostApiVersion <= HOST_PLUGIN_API_VERSION` 的最高 SemVer，进入可安装/可更新目录；
    2. **被宿主版本拦下的更高版本**：若存在比本地及最高兼容版本都高、但 `minHostApiVersion > HOST_PLUGIN_API_VERSION` 的 Release，记录为 `blocked` 元数据（含目标版本、所需 `minHostApiVersion`、更新说明），在插件快照上产出 `update.status = "host_upgrade_required"`。
- **单次启动合并请求**：`MobileRuntime.checkAllUpdates({ manual })` 拉取一次 GitHub Releases 列表并分别投喂给 `AppUpdateController` 与 `PluginController`（开发期 `plugin.dev` 开启时，仅由 `AppUpdateController` 查 App Release，不干扰 `plugin.dev` 热重载）。静默检查受 6 小时缓存节流控制，绝不阻塞启动主链路。

### 3.3 插件原子升级、伴生工具同步与失败回滚
1. `PluginController.loadPackage(id)` 流程：下载 `.nshpkg`（原子写 `.part` -> 重命名）-> `distribution.prepare(id, digest)`（Rust 端 Ed25519 证书链 + SHA-256 + 插件 ID 验签并加载新模块）-> 校对 manifest 版本。若下载或验签阶段失败，旧 `plugin_packages` 记录、旧运行态和旧 UI 均未受任何影响，且会清理失效 `.part`/孤立文件。
2. `PluginHost.installDefinition` 升级路径原子回滚：
   - 替换前完整快照：`prevDefinition`、`prevTopology`、`prevInstalledVersion`、`prevMigrated`、`prevState`、`prevAuth`、`prevLastExecution`、`prevLastError`、`wasEnabled` 及 `prevKv = storage.entries()`。
   - 停用旧实例 -> 更新拓扑 -> 执行新 `migrate` 与 `initialState` -> 若 `wasEnabled` 则激活新实例（`activateInternal`，对 `codex` 会触发探测与下载新版 `looi-cloud` 二进制）。
   - **仅在全部成功后再执行 `options.mounted?.()`**（提交 `plugin_packages` 新 digest 并热替换 `ui/plugins/registry.ts` 中的 UI 模块）。
   - 若 `migrate`、`initialState`、`create`、`start` 或 `mounted` 任一步失败，立即释放新 scope，事务性还原 `plugin_kv_storage`、`plugin_installations`、`prevTopology`、`prevDefinition` 与旧态，若 `wasEnabled` 则重新拉起旧版本并广播快照，随后向外原封不动抛出带真实 `stage`/`code`/`reason` 的错误（脱敏只移除凭据）。
3. 升级前后自动保留插件 `enabled` 开关、`Vault` 凭据槽（`plugin.<id>`）与全部 `plugin_kv_storage` 业务数据。
4. 批量更新：`PluginController.updateAllPackages(action)` 串行依次升级全部 `update_available` 的已安装插件，单插件失败记录真实失败信息并继续其余插件，返回 `{ updated, failed }`。

### 3.4 双端 App 更新交付边界
- **Android**：
  1. JS 层使用 `downloadAppApk` 将 `Super-LOOI-android-arm64.apk` 流式下载到 `/home/app-updates/Super-LOOI-<version>.apk`（底层映射至 App 私有 `data_dir/node-compat/files/home/app-updates/`），过程中实时向 UI 推送下载进度并支持 `AbortController` 立即取消。
  2. 下载完成后校验文件非空、ZIP 魔数 `PK\x03\x04` 与声明大小（无压缩编码时）。
  3. 调用 `AppUpdateHost.installApk(virtualPath)`：
     - Rust 端再次校验路径安全性与文件非空/魔数；
     - Java 端 `AppUpdateBridge` 检查 `PackageManager.canRequestPackageInstalls()`（Android O+）：若未授权则返回 `permission_required` 状态并引导跳转 `Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES`；用户在系统设置授权返回前台时，`onForegroundResumed()` 自动复检并将状态切回就绪；
     - 已授权时将 APK 复制到 `<cacheDir>/app-updates/` 私有缓存目录并通过自有 `UpdateApkProvider` 生成 `content://<pkg>.update-apk/...` URI，发起带 `FLAG_GRANT_READ_URI_PERMISSION | FLAG_ACTIVITY_NEW_TASK` 的 `Intent.ACTION_VIEW`（`application/vnd.android.package-archive`）拉起系统包安装器。
  4. 提供浏览器打开 Release HTML 页的备选链接。
- **iOS**：
  - 遵守 iOS 沙盒与签名边界（App 无法在端内静默覆盖安装未签名或签名 IPA），界面清晰展示当前版本 → 最新版本、更新日志摘要，主操作为「前往下载新版」按钮，通过 `openUrl(release.htmlUrl)` 拉起系统浏览器访问对应 GitHub Release 页面。

---

## 4. 横屏 UI 信息架构与 Motion Inventory（动效清单）

### 4.1 信息架构（以横屏 844×390 为基线，兼顾窄屏）
1. **左导航轨（`ManagementShell.tsx`）**：
   - `nav-plugins`：当存在可更新插件时显示简洁计数角标（例如 `2`）；仅存在 `host_upgrade_required` 时显示警告点；保留 `accessibilityLabel` 语义播报。
   - `nav-settings`：存在未跳过的 App 新版本或已下载待安装 APK 时显示圆点提示。
2. **设置页右栏顶部（`SettingsSpaceView.tsx` + `AppUpdateCard.tsx`）**：
   - 置于右栏首位，呈现「应用版本与更新」卡片：
     - 标题栏：当前版本徽标（如 `v0.2.0 (1)` · `插件宿主 API v6`）+「检查更新」次级按钮（或「已跳过 vX.Y.Z · 恢复提示」）；
     - 发现新版时：展示 `v0.2.0 → v0.3.0` 变更标签、发布时间与精简 Release Notes 摘要；
     - 操作区：
       - Android：主按钮按状态递进（`下载并安装` -> 进度条 + `取消下载` -> `立即安装` / `前往开启安装权限`）；并附带「浏览器打开发行页」外链；
       - iOS / 桌面：主按钮 `前往下载新版`（`openUrl`）；
       - 辅助次操作：「跳过此版本」。
     - 错误态：inline 错误条直接显示 `[stage=... code=...] reason` 实情并允许重试。
3. **插件页（`PluginsContextBar.tsx` + `PluginsSpaceView.tsx` + `PluginUpdateBanner.tsx`）**：
   - 目录顶栏：保留 `检查更新` 按钮；当有 ≥1 个插件可更新时呈现主按钮 `全部更新 (N)`，批量更新中展示进度。
   - 目录顶部联动提示条：当存在 `host_upgrade_required` 插件时，出现克制的提示条（说明有插件的新版需更高宿主版本）与一键按钮 `前往升级 App`（调用 `store.openSpace("settings")`）。
   - 插件卡片：展示当前版本；若有更新则同行显示 `v1.0.0 → v1.1.0` 与克制的角标（`可更新` 或 `需升级 App`）。
   - 插件详情页顶部与顶栏：
     - 顶栏增加 `更新到 vX.Y.Z` 快捷操作按钮；
     - 详情主体顶部出现更新摘要横幅（包含 Release Notes 与一键升级或跳转 App 升级按钮）。

### 4.2 Motion Inventory（动效清单）

| 界面状态变化 | 使用工具与 Token | 减弱动效 (`reduceMotion` / `motion-reduce:`) 行为 |
| :--- | :--- | :--- |
| 卡片与按钮（检查更新、全部更新、下载/安装、跳过、前往升级）悬停与按压 | CSS 过渡 `transition-colors duration-150` + `active:opacity-75` / `ActionButton` 统一按压态 | `motion-reduce:transition-none`，状态直接切换 |
| 导航轨更新角标 / 提示点出现与消失 | 条件渲染配合过渡（随所在按钮 `transition-colors duration-150`） | 立即显隐 |
| 设置页更新卡片状态切换（检查中 / 发现新版 / 下载进度 / 待安装 / 错误） | 文本、进度条宽度由状态驱动更新；状态按钮使用 `transition-colors duration-150`；进度条采用稳定宽度插值与 `tabular-nums` 百分比（避免逐帧位移动画） | 瞬时切换，百分比与进度条直接反映当前值 |
| 插件卡片更新标签与详情横幅出现 | 同卡片 `transition-colors duration-150` 保持视觉一致；不做多余弹出或弹性缩放 | `motion-reduce:transition-none`，瞬时显现 |

---

## 5. 测试与验收计划
1. **构建版本号脚本单测 (`apps/nsh/tests/sync-app-version.node.ts`)**：tag 同步、显式环境变量覆盖、非法版本/构建号拒绝、`nsh.json` 写入幂等性。
2. **更新领域全链路集成测试 (`apps/nsh/tests/update-system.node.ts`)**：
   - SemVer 比较与 Releases 严格过滤（`vX.Y.Z` vs `plugin-<id>-vX.Y.Z` vs draft/prerelease）；
   - 插件目录兼容与 `host_upgrade_required` 识别、静默节流缓存、批量 `updateAllPackages`；
   - 插件原子升级保留 `enabled`/`storage`/密钥、`migrate` 或 `start` 失败完整回滚旧版本并透传真实 `stage`/`code`/`reason`；
   - `plugin.dev` 热更新模式完全兼容；
   - App 版本检查、跳过版本与更高版本自动唤醒；
   - Android APK 下载进度/取消/ZIP 魔数与大小校验/`REQUEST_INSTALL_PACKAGES` 授权状态机/安装器契约；iOS 仅通过浏览器跳转契约。
3. **Android Manifest & Provider 单测 (`apps/nsh/native/android/test_plugin.py`)**：验证 `REQUEST_INSTALL_PACKAGES` 与 `UpdateApkProvider` 属性 (`authorities`、`exported=false`、`grantUriPermissions=true`) 及重复补丁幂等性。
4. **Rust 单元测试与无头横屏 UI 测试 (`apps/nsh/tests/updates_ui.rs`)**：`AppUpdateHost` 路径安全与魔数校验单元测试；844×390 横屏下验证设置页更新卡片、跳过版本、导航角标、插件更新按钮与 `host_upgrade_required` 一键跳转设置页（覆盖浅色/深色与 `reduce_motion`）。
5. **横屏视觉验收截图**：使用 NSH 原生 macOS 宿主在 844×390 横屏（浅色与深色双主题）真实渲染并截取设置页（发现新版本、下载进度）与插件页（更新角标、高宿主版本提示），全部保存至 `docs/artifacts/app-plugin-updates/` 并人工用工具查图核验。
