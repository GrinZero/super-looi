# 插件发版流水线与静态目录分发优化方案

## 背景与现存痛点

当前可选插件通过 `plugin-<id>-v<x.y.z>` Git Tag 逐个触发 [plugin-build.yml](../../.github/workflows/plugin-build.yml) 发布，存在以下四方面问题：

1. **GitHub Releases / Tags 碎片化**：14 个可选插件每次改版都在主仓库生成独立的 Tag 与 GitHub Release，主 App 版本（`vX.Y.Z`）被淹没在插件 Release 中；批量发布时需人工修改多份清单并逐个推 Tag。
2. **CI 算力开销与重复编译**：每次只打包单个插件，且固定调度在 `macos-26` runner 上，无 `nsh-cli` 二进制缓存。每次执行都需从头克隆并 Cargo 编译一次 `nsh-cli`。
3. **客户端目录拉取受限于 GitHub API**：App 每次通过 `api.github.com/repos/.../releases` 分页扫描 Release 再逐个拉取 `manifest.json`，受匿名 IP 每小时 60 次限流与 10 页（1,000 条）上限约束，与主 App 自更新检查强耦合。
4. **现存测试与配置缺口**：`provider-*` 插件的 `test:provider-plugins` 未被按插件名匹配执行；`mail` 与 `github` 的编译期 OAuth Client 环境变量未在 CI 中传入。

---

## 架构选型与取舍

| 方案 | 做法 | 结论 |
| --- | --- | --- |
| **单一滚动 Release `plugins-catalog` + `catalog.json`（采用）** | 主仓库维护唯一固定 Release `plugins-catalog`（`--latest=false`），存放聚合索引 `catalog.json` 及不可变版本化资产（`<id>-<version>.nshpkg`、`codex-<version>-looi-cloud`） | 零外部服务器依赖，复用 `GITHUB_TOKEN`；App 通过静态下载直链单次 GET 获取目录，彻底绕过 `api.github.com` 限流；主仓 Releases 页仅保留主 App 与单一插件目录 |
| GitHub Pages 托管 `catalog.json` | 通过 Pages / `gh-pages` 分支托管索引 | 需额外维护 Pages 部署配置或分支历史，收益不如单 Release 直观 |
| 插件拆分为独立仓库 | 迁移到独立仓库并发布共用 UI/i18n npm 包 | 插件深度复用 `apps/nsh/ui/`、`apps/nsh/i18n/` 与本地热重载，拆仓复杂度成本高于收益 |

---

## 核心设计

### 1. `PluginCatalogDocument` v1 契约

`catalog.json` 作为静态目录单一真源，包含：
- `schemaVersion`: 固定为 `1`
- `updatedAt`: ISO 8601 时间戳
- `plugins`: 按插件 ID 字典序排列的映射表，每个插件下按版本降序记录各 `PluginCatalogReleaseRecord`：
  - `version` / `manifest`（完整 `PluginManifest`，含 `minHostApiVersion` 与内联图标 Data URL）
  - `packageAsset`（如 `feishu-1.1.0.nshpkg`）、`packageUrl`、`sha256`、`size`
  - `publishedAt`、`releaseNotes`、`htmlUrl`
  - `auxiliaryAssets`（可选附属工具，如 `codex-1.1.0-looi-cloud`）

### 2. 有界资产保留与原子发布顺序

- **多宿主兼容与有界保留**：`mergePluginCatalog` 对每个插件按 `minHostApiVersion` 分桶，保留**每个宿主 API 档位下的最高稳定版**，同时保底保留**最新 2 个版本**；旧版本不再被保留的资产名由 `prunedAssets` 返回（排除仍被其它记录引用的文件）。
- **原子上传顺序**：CI 发布时严格遵循「**先上传新 `.nshpkg` 与附属二进制 → 再覆盖上传 `catalog.json` → 最后删除 `prunedAssets` 旧资产**」，确保客户端在任意时刻读到的 `catalog.json` 指向的包都已就绪。

### 3. 声明式差量发版与 Ubuntu 缓存 CI

- **触发**：合入 `main` 时由 `plan` 步骤拉取线上 `catalog.json` 与本地 `apps/nsh/plugins/*/manifest.ts` 对比，自动选出版本号高于线上或尚未发布的插件；无版本提升时直接跳过打包。同时支持 `workflow_dispatch` 手动指定 `plugins`（`changed` / `all` / 逗号列表）、`dry_run` 与 `force`。
- **错误透明度**：`plan` 仅在 GitHub API 明确返回 HTTP 404（首次创建 `plugins-catalog`）时按空目录初始化；任何 403/5xx/网络/JSON 错误直接失败阻断，绝不把错误降级为空目录导致覆盖线上索引。
- **速度优化**：迁移到 `ubuntu-24.04`，按 `apps/nsh/scripts/resolve-nsh.ts` 内容哈希缓存预编译好的 `nsh-cli` 二进制，单次运行完成去重后的受影响测试（含 `test:provider-plugins`）与全部插件打包签名，并透传 `LOOI_GMAIL_OAUTH_CLIENT_ID`、`LOOI_GMAIL_OAUTH_CLIENT_SECRET`、`LOOI_GITHUB_OAUTH_CLIENT_ID`。

### 4. 客户端深模块边界与安全校验

- [catalog-releases.ts](../../apps/nsh/runtime/plugins/catalog-releases.ts)：收拢目录解析（`parsePluginCatalogDocument`）、纯版本筛选（`selectCatalogEntries`）、目录合并（`mergePluginCatalog`）与静态拉取（`fetchPublishedCatalog`）。
- [distribution.ts](../../apps/nsh/runtime/plugins/distribution.ts)：下载 `.nshpkg` 后在写盘前强制校对 `sha256` 与目录声明一致（`ERR_PLUGIN_DIGEST_MISMATCH`）；加载时继续经由原生 Rust 引擎按内嵌根公钥校验签名链与 `com.superlooi.plugin.<id>` 身份。保持旧版 SQLite `plugin_catalog` 记录（缺省 `sha256` 字段）向后兼容。
- [application.ts](../../apps/nsh/runtime/application.ts)：`checkAllUpdates()` 并行独立执行 `updates.checkForUpdate()` 与 `plugins.refreshCatalog()`，彻底解除 GitHub API 限流对插件目录刷新的连带影响。
- 本地开发热更新（`watch-plugins.ts` + `package-plugin.ts --development`）保持不变。

---

## 验证标准

- `pnpm --filter @super-looi/nsh typecheck`、`pnpm lint` 通过。
- `pnpm --filter @super-looi/nsh test:plugin-host`、`test:updates`、`test:provider-plugins` 全部通过（覆盖目录解析、版本选择、裁剪集合、SHA-256 校验、App/插件检查解耦、CLI plan）。
- `pnpm --filter @super-looi/nsh release:plugins plan --plugins changed` 与单插件本地 `package:plugin` + `nsh verify` 冒烟验证通过。
- 完成独立 review 子 agent 审查并处理发现项。
