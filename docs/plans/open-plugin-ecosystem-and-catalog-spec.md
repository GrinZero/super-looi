# 开放插件源协议与第三方插件生态演进方案

## 背景与目标

早期插件分发存在两类结构性矛盾：

1. **官方 Release 页面与目录资产膨胀**：在迁移至单 Release `plugins-catalog` 前，主仓 Releases 页曾堆积十余个独立 `plugin-*-v*` Release；迁移后默认每插件保留 2 个版本且不生成 Release 正文，导致附件随迭代翻倍、页面缺少版本总览与可读变更日志，同时单插件 `releaseNotes` 误取仓库末次 commit 标题。
2. **第三方生态尚未解耦**：当前拉取与原生验签写死了官方 `PLUGIN_CATALOG_URL`、单一内置根公钥 `LOOI_PLUGIN_PUBLIC_KEY` 及 `com.superlooi.plugin.<id>` 身份前缀（见 [signed-plugin-modules.patch](../../apps/nsh/scripts/nsh-patches/signed-plugin-modules.patch)），外部开发者尚无法在不进主仓库的前提下发布按同一规范打包的插件。

本方案确立两项长期目标：
- **即刻收口官方分发**：每插件按宿主接口版本只留最新 1 份可用包，每个插件手写 `CHANGELOG.md`，自动生成官方 `Plugin Catalog` 页面版本表与更新记录，并清理历史独立插件 Release。
- **支持双轨第三方生态**：以同一套开放静态 `catalog.json` 协议为基础，同时承接**官方社区精选注册表（Community Registry，如 Obsidian / Raycast 模式）**与**用户自定义第三方源订阅（Custom Tap / Repo，如 Homebrew Tap / AltStore 模式）**。

---

## 一、开放插件源协议（Plugin Source Catalog v1）

所有插件源（官方源、社区精选源、第三方独立源）统一遵循由 [catalog-schema.ts](../../apps/nsh/runtime/plugins/catalog-schema.ts) 定义的 `PluginCatalogDocument` v1 契约，保持纯静态 JSON、零中心化服务端依赖、对既有客户端完全向下兼容：

```jsonc
{
  "schemaVersion": 1,
  "updatedAt": "2026-12-06T01:39:12.167Z",
  "source": {
    "id": "official",
    "name": "Super LOOI Official Plugins",
    "homepage": "https://github.com/GrinZero/super-looi",
    "maintainer": "Super LOOI",
    "trust": "official"
  },
  "plugins": {
    "provider-openai": [
      {
        "version": "1.0.1",
        "manifest": { "...": "..." },
        "packageAsset": "provider-openai-1.0.1.nshpkg",
        "packageUrl": "https://.../provider-openai-1.0.1.nshpkg",
        "sha256": "...",
        "size": 12345,
        "publishedAt": "2026-12-06T02:00:00.000Z",
        "releaseNotes": "- 为 OpenAI / ChatGPT 配置页补充官方品牌 Logo 图标。",
        "htmlUrl": "https://github.com/.../commit/..."
      }
    ]
  },
  "history": [
    {
      "pluginId": "provider-openai",
      "pluginName": "OpenAI / ChatGPT 模型供给",
      "version": "1.0.1",
      "previousVersion": "1.0.0",
      "publishedAt": "2026-12-06T02:00:00.000Z",
      "releaseNotes": "- 为 OpenAI / ChatGPT 配置页补充官方品牌 Logo 图标。",
      "commitSha": "...",
      "htmlUrl": "https://..."
    }
  ]
}
```

### 核心约束

1. **源标识与信任级别（`source`）**：
   - `id`、`name` 为必填，`trust` 取值为 `"official" | "community" | "third_party"`，可选 `publicKey` 声明该源的 Ed25519 签名公钥，便于 App 首次订阅时做公钥钉扎（TOFU，Trust On First Use）。
   - 既有未携带 `source` / `history` 的 `schemaVersion: 1` 文档仍可被 [catalog-releases.ts](../../apps/nsh/runtime/plugins/catalog-releases.ts) 正常解析。
2. **有界资产保留与原子切换**：
   - `mergePluginCatalog` 默认 `keepLatestPerPlugin = 1`：同一 `minHostApiVersion` 档位下仅保留最高版本包；仅当新版本提升了 `minHostApiVersion` 时，旧宿主 API 档位的最高兼容版才继续保留在对应分桶中。
   - 发布流程延续「先上传带版本号的新 `.nshpkg` → 再覆盖 `catalog.json` → 最后删除 `prunedAssets` 旧资产 → 更新 Release 正文」的原子顺序，避免客户端拉取时命中半成品状态。
3. **单插件手写 `CHANGELOG.md` 规范**：
   - 每个可选插件在自身目录下维护 `CHANGELOG.md`，按 `## [x.y.z] - YYYY-MM-DD` 编写面向用户的更新条目（`## [Unreleased]` 自动跳过）。
   - 由 [plugin-changelog.ts](../../apps/nsh/scripts/plugin-changelog.ts) 解析并注入 `catalog.json` 的 `releaseNotes`、`history` 以及 GitHub Release 正文（顶部「当前插件列表」总览表 + 下方按时间倒序的「最近更新记录」）。
   - 缺少当前 `manifest.version` 对应的非空说明时，[release-plugins.ts](../../apps/nsh/scripts/release-plugins.ts) 与 [check-repo-guards.mjs](../../scripts/check-repo-guards.mjs) 均直接阻断，不再静默回退到无关的全局 commit 标题。

---

## 二、双轨第三方插件生态演进路线

结合前期 [plugin-catalog-release-optimization.md](./plugin-catalog-release-optimization.md) 的静态分发基础，第三方生态按三阶段推进：

### 阶段 1：官方源协议与发版治理收口（当前落地）
- 完成 `catalog.json` 的 `source` / `history` 扩展与默认 `keepLatestPerPlugin: 1` 收口。
- 全部 14 个可选插件建立手写 `CHANGELOG.md`，接入仓库守卫、打包计划校验与 GitHub Release 正文自动化更新。
- 清理历史 12 个独立 `plugin-*-v*` Release，保证主仓 Releases 页仅保留宿主 App 版本与单一滚动 `Plugin Catalog`。

### 阶段 2：第三方开发者工具链与命名空间隔离
1. **插件 ID 命名空间隔离（Namespace Isolation）**：
   - 官方内置与官方源插件保持现有短 ID（如 `feishu`、`codex`），隐式归属官方信任域。
   - 所有外部/社区插件 ID 强制采用反向域名或作者前缀格式（如 `io.github.alice.notion`），在清单校验与原生加载两层禁止第三方包声明无前缀短名或 `com.superlooi.plugin.*` 身份，从根源阻断撞名与版本覆盖劫持。
2. **独立插件 SDK 与打包模板仓库**：
   - 将当前耦合在主仓的 [package-plugin.ts](../../apps/nsh/scripts/package-plugin.ts) 对 `apps/nsh/ui/`、`apps/nsh/i18n/` 的本地拷贝抽离为独立可发布的插件 SDK 包及 GitHub 模板仓库（含预设 CI Action）。
   - 外部作者仅需在自己仓库编写 `manifest.ts`、`CHANGELOG.md`、Runtime/UI 代码并运行模板 Action，即可自动签名产物并生成符合上述 `PluginCatalogDocument` v1 规范的静态 `catalog.json` 与 `.nshpkg`。

### 阶段 3：App 多源订阅与分层验签
1. **双轨发现入口**：
   - **社区精选注册表（模式 A）**：建立独立注册表仓库（如 `super-looi-plugins`），接收社区插件 PR 登记与自动化安全审查；审核通过后收录进精选 `catalog.json`（由官方代理构建签发或记录源签名公钥），用户在 App 插件市场默认可见、一键安装。
   - **自定义源订阅（模式 B）**：在 App 插件市场提供「添加插件源」入口，支持用户填入第三方仓库的 `catalog.json` 地址；客户端对官方源、社区源与自定义源聚合检索并清晰标注信任来源与申请的 `permissions`（权限清单）。
2. **原生分层验签与密钥绑定**：
   - 升级 [distribution.ts](../../apps/nsh/runtime/plugins/distribution.ts) 与 [signed-plugin-modules.patch](../../apps/nsh/scripts/nsh-patches/signed-plugin-modules.patch)，将单一硬编码 `LOOI_PLUGIN_PUBLIC_KEY` 扩展为「官方内置根公钥 + 用户已批准的第三方源公钥表（SQLite / Keystore 持久化）」。
   - 原生加载层校验证书签名外，**强制绑定「签名公钥 ↔ 允许签发的命名空间前缀」**：只有官方根密钥可签发无前缀官方插件，第三方公钥只能签发其绑定前缀下的插件包，且同插件后续更新必须沿用已钉扎公钥。
