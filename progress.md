# Progress: App Self-Update & Plugin Update Mechanism

- [x] Step 1: 现状盘点、创建分支 `feat/app-and-plugin-update-mechanism`、落盘技术设计文档与 `progress.md`
- [x] Step 2: 修正 `apps/nsh/nsh.json` 版本号并实现构建期版本号同步脚本（`sync-app-version.ts` + `build-runtime.ts` + `mobile-build.yml` + 单测）
- [x] Step 3: 构建共享 Releases 解析与 App 自更新深模块（`apps/nsh/runtime/updates/`）
- [x] Step 4: 补齐插件更新闭环（`distribution.ts` / `host.ts` 原子回滚 / `controller.ts` 批量更新 / `MobileRuntime`）
- [x] Step 5: 实现双端与 Rust 原生桥接（`AppUpdateHost`、`AppUpdateBridge.java`、`UpdateApkProvider.java`、`AppUpdateNative.m`、`patch_manifest.py`）
- [x] Step 6: 接入 `store.ts`、i18n 与横屏 UI 组件（`AppUpdateCard.tsx`、`PluginUpdateBanner.tsx`、`ManagementShell.tsx`、`SettingsSpaceView.tsx`、`PluginsContextBar.tsx`、`PluginsSpaceView.tsx`）
- [ ] Step 7: 补齐全部自动化测试（Node / Python / Rust 无头 UI）、更新 `docs/arch/` 并获取横屏浅色/深色视觉验收截图
  - [x] 7a: 补齐并跑通 `test:updates`、`test:plugin-host`、`test:ecosystem`、`test:plugins`、`test:build-env` 与 Rust `--lib`
  - [ ] 7b: 编写并跑通 Rust 横屏无头 UI 测试 `apps/nsh/tests/updates_ui.rs`
  - [ ] 7c: 抓取并逐张核验横屏浅色/深色实际截图
  - [ ] 7d: 同步更新 `docs/arch/architecture.js` 与 `docs/arch/sources.js`
- [ ] Step 8: 独立只读子代理审查修复、全量校验、推送分支并创建 PR 盯盘至就绪
