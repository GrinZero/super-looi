# 当前进度

## App 自更新与插件更新机制（#57）

- [x] Step 1: 现状盘点、创建分支 `feat/app-and-plugin-update-mechanism`、落盘技术设计文档与 `progress.md`
- [x] Step 2: 修正 `apps/nsh/nsh.json` 版本号并实现构建期版本号同步脚本（`sync-app-version.ts` + `build-runtime.ts` + `mobile-build.yml` + 单测）
- [x] Step 3: 构建共享 Releases 解析与 App 自更新深模块（`apps/nsh/runtime/updates/`）
- [x] Step 4: 补齐插件更新闭环（`distribution.ts` / `host.ts` 原子回滚 / `controller.ts` 批量更新 / `MobileRuntime`）
- [x] Step 5: 实现双端与 Rust 原生桥接（`AppUpdateHost`、`AppUpdateBridge.java`、`UpdateApkProvider.java`、`AppUpdateNative.m`、`patch_manifest.py`）
- [x] Step 6: 接入 `store.ts`、i18n 与横屏 UI 组件（`AppUpdateCard.tsx`、`PluginUpdateBanner.tsx`、`ManagementShell.tsx`、`SettingsSpaceView.tsx`、`PluginsContextBar.tsx`、`PluginsSpaceView.tsx`）
- [x] Step 7: 补齐全部自动化测试（Node / Python / Rust 无头 UI）、更新 `docs/arch/` 并获取横屏浅色/深色视觉验收截图
  - [x] 7a: 补齐并跑通 `test:updates`、`test:plugin-host`、`test:ecosystem`、`test:plugins`、`test:build-env` 与 Rust `--lib`
  - [x] 7b: 编写并跑通 Rust 横屏无头 UI 测试 `apps/nsh/tests/updates_ui.rs`
  - [x] 7c: 抓取并逐张核验横屏浅色/深色实际截图（`docs/artifacts/app-plugin-updates/`）
  - [x] 7d: 同步更新 `docs/arch/architecture.js` 与 `docs/arch/index.html`
- [x] Step 8: 独立只读子代理审查修复、全量校验、推送分支并创建 PR 盯盘至就绪
  - [x] 8a: 完成独立 `research` 子代理代码与安全审查并修复全部有效问题 + 补充回归测试
  - [x] 8b: 运行全量最终校验后提交并推送分支、创建 PR 盯盘至就绪

## Issue #53：三层文本 Agent 模型路由与可插拔 Provider 插件体系（2026-12-06）

- [x] Phase 1 — 设计方案与进度清单落盘
  - [x] Step 1：切出功能分支 `feat/53-tiered-models-and-provider-plugins`，编写 [docs/plans/tiered-models-and-provider-plugins-plan.md](docs/plans/tiered-models-and-provider-plugins-plan.md) 并初始化 `progress.md`。
- [x] Phase 2 — 核心三层模型路由、Vault `v3` 与无静态厂商核心 (`packages/looi-runtime`)
  - [x] Step 1：新建 `packages/looi-runtime/src/agent/tiered-models.ts`（三层类型、严格计费隔离解析、显式回退执行与 `modelUsage` 汇总）。
  - [x] Step 2：重构 `packages/looi-runtime/src/agent/llm-providers.ts` 移除静态厂商适配，落地 `ModelProviderCatalogRegistry`、`CUSTOM_PROVIDER_BRAND`、`Vault v3` 无损迁移。
  - [x] Step 3：更新 `llm-observer.ts`，新建 `tool-selector.ts` 与 `delegate-subtask.ts`，串联 `pi-session.ts`、`pi-task-runner.ts`（含 `session_before_compact` 小模型摘要）、`pi-executor.ts` 与 `post-turn-observer.ts`。
  - [x] Step 4：更新并补全 `packages/looi-runtime/test/llm-providers.test.ts` 与 `tiered-models.test.ts`，完成构建与测试验证。
- [x] Phase 3 — 插件内核能力扩展与 5 家 Provider `.nshpkg` 插件拆出 (`apps/nsh`)
  - [x] Step 1：扩展插件权限/分类与 `HOST_PLUGIN_API_VERSION = 7`，新建 `model-provider-{contracts,registry,helpers}.ts` 并接入 `PluginHost` / `PluginController`。
  - [x] Step 2：抽离 `apps/nsh/plugins/provider-{openai,kimi,minimax,xiaomi,zai}`（保留精确模型清单与纯标准模块/fetch 的 PKCE/DeviceCode OAuth）及共用 UI `ModelProviderPluginSettingsView.tsx`。
  - [x] Step 3：升级 `LlmModelManager`（拆分 `model-tiers.ts` 与 `model-vault-ops.ts`）、`oauth.ts`、`AgentRuntime`、`MobileRuntime`、`voice/cascaded/tts.ts`、`llm-turn.ts`、`pi-sdk-bundler.ts` 与 `scripts/build-runtime.ts`。
- [x] Phase 4 — NSH 横屏三层配置与运行观测 UI、架构图同步
  - [x] Step 1：在 `apps/nsh/DESIGN.md` 补全 Motion Inventory，新增 `store-models.ts` 与 `tiered-models-catalog.ts` i18n 文案。
  - [x] Step 2：实现 `ModelTiersPanel.tsx`、`ModelProviderConnectionPanel.tsx`、`TaskModelUsageCard.tsx`，重构 `ModelsSpaceView.tsx`、守护 `OpenAiSetupGuide.tsx`/`ManagementShell.tsx`、更新 `PluginsSpaceView.tsx`/`PluginsContextBar.tsx`、`MorphableStage.tsx`/`App.tsx` 与 `TaskTrace*`。
  - [x] Step 3：同步更新 `docs/arch/architecture.js` 并重新生成 `docs/arch/sources.js`。
- [x] Phase 5 — 打包验签、全量测试、双主题横屏截图与独立审查交付
  - [x] Step 1：完成 5 个 Provider 插件 `package:plugin` 打包与 `nsh verify` 验签，补全并跑通 `agent-runtime.node.ts` 与 `provider-plugins.node.ts`。
  - [x] Step 2：编写并运行横屏 `ModelsTieredSpace.test.tsx`，采集浅/深色真实界面截图并逐张视觉核验。
  - [x] Step 3：跑通全量 `lint`、`typecheck`、核心与 NSH（含 Rust 无头 UI）测试，派独立只读子代理完成代码审查并修复问题，推送分支创建 PR 并等待 CI 绿色通过。

## Codex Cloud 续聊升级与带状态机的任务清单（2026-12-05）

- [x] Phase 1 — 落盘设计计划与进度清单
  - [x] Step 1：编写技术方案 [docs/plans/codex-cloud-resume-and-task-checklist-plan.md](docs/plans/codex-cloud-resume-and-task-checklist-plan.md) 与 `progress.md` 进度清单。
- [x] Phase 2 — 升级 Codex Cloud 支持 `0.176+` 原生新建与续聊
  - [x] Step 1：实测验证 npm `@openai/codex@0.176.0-alpha.14-linux-arm64` 压缩包与二进制路径结构。
  - [x] Step 2：升级 `apps/nsh/plugins/codex/runtime/cli-update.ts`（支持 Semver + alpha 排序、`supportsNativeCloudExec`、`latestCliVersion` 与 `cliArchive`）。
  - [x] Step 3：拆分新建 `apps/nsh/plugins/codex/runtime/cloud-exec.ts` 并更新 `process.ts`、`index.ts`、`contracts.ts`、`SettingsView.tsx`，打通原生 `codex_cloud` 新建与 `threadId` 续聊。
  - [x] Step 4：扩充 `apps/nsh/tests/codex-plugin.node.ts` 并运行 `test:codex` 与 `typecheck` 验证通过后提交。
- [x] Phase 3 — Work Item 状态机、SQLite 持久化、主会话工具与上下文注入
  - [x] Step 1：新建 `packages/looi-runtime/src/work-items/`（`types.ts`、`state-machine.ts`、`store.ts`、`index.ts`）并导出 `./work-items`。
  - [x] Step 2：新建 `packages/looi-runtime/src/storage/work-items-sqlite.ts` 并接入 `sqlite.ts`。
  - [x] Step 3：新建 `apps/nsh/runtime/tools/work-item-tools.ts` 并接入 `application.ts` 与 `scripts/build-runtime.ts`。
  - [x] Step 4：编写 `packages/looi-runtime/test/work-items.test.ts` 与 `apps/nsh/tests/work-item-tools.node.ts`，跑通单测与 `typecheck` 后提交。
- [x] Phase 4 — 新版「清单 / 会话」任务工作台 UI（横屏优先）
  - [x] Step 1：更新 `apps/nsh/store.ts` 接入清单状态、跳转关联会话与推进动作。
  - [x] Step 2：新建 `apps/nsh/ui/WorkItemDialogs.tsx`、`apps/nsh/ui/WorkItemDetailPane.tsx`、`apps/nsh/ui/work-item-view-model.ts` 与 `apps/nsh/ui/WorkItemsSpaceView.tsx`。
  - [x] Step 3：更新 `apps/nsh/ui/ManagementShell.tsx` 顶栏分段切换、导航点与子页挂载。
  - [x] Step 4：更新 `apps/nsh/i18n/extra-catalog.ts`、`apps/nsh/DESIGN.md` 与 `docs/arch/index.html`。
- [x] Phase 5 — 全量测试、横屏视觉验收与独立 Review
  - [x] Step 1：按方案 A 更新 `apps/nsh/tests/app_ui.rs` 与 `apps/nsh/tests/task_recovery.rs`，新建 `apps/nsh/tests/work_items_ui.rs` 并跑通全部 TS 与 Rust 测试。
  - [x] Step 2：在横屏浅/深色运行态截取新任务工作台截图交付验收并修正列表重算与裁剪细节。
  - [x] Step 3：派独立只读子 agent 审查并修复所有问题，完成终态验证并提交。

## 飞书代理人模式

- [x] 核对个人身份授权、个人消息搜索和原消息回复接口。
- [ ] 接入个人授权、代理开关、收信与署名代发。
- [ ] 验证收信范围、关闭行为与插件集成，完成独立评审。

## 狼人杀环视认座、内置具身视觉插件与底座发牌（2026-11-22）

- [x] Milestone 0A — 插件边界重划分 + IMU 纯 Rust 主机 + 相机/头像缓存/底座原语基座
  - [x] Step 1：编写技术方案 [docs/plans/werewolf-embodied-vision-and-base-plan.md](docs/plans/werewolf-embodied-vision-and-base-plan.md) 与 `progress.md` 步骤清单。
  - [x] Step 2：扩展 `PluginManifest.builtinCore`、`"sensor.motion"`、`PluginHost` 核心强制启用语义、`PluginsSpaceView` 只读核心徽标及 `vision-person-tracker`（`1.1.0`, `builtinCore: true`）。
  - [x] Step 3：实现纯 Rust Android NDK (`libandroid.so`) + iOS `DeviceMotion.m` 六轴重力轴航向主机、`DeviceMotionHost`、`MotionBroker` 与 `PluginContext.motion`。
  - [x] Step 4：扩展 `DeviceCameraHost`（Rust / iOS / Android）与 `VisionBroker`：`hfovDeg`、`capturedMonotonicMs` / `facesMonotonicMs`、无 JPEG `capture_faces`、单人头像 `<sys.data_dir>/portraits/*.jpg` 裁剪落盘与 `delete_portrait`。
  - [x] Step 5：扩展 `BodySupervisor.onRawNotification` 与 `BodyRuntime`（`FED9 01` 四路悬崖传感器解析、`acquireServo().setDriveVector` Latest-Wins 合并）。
  - [x] Step 6：补全并运行 Rust `cargo test --lib`、iOS ObjC 语法检查、`looi-driver` 构建与单测、`nsh` 类型检查与插件/具身/狼人杀单测。
- [ ] Milestone 0B — 真机实验性旋转标定（Experimental Calibration）与无磁闭环扫视原语
  - [ ] Step 1：在 `vision-person-tracker` 实现微步试转标定（视觉-IMU 比例增益 $k$、开环角速度曲线、死区补偿）与持久化。
  - [ ] Step 2：实现 IMU + 视觉偏移闭环角位移控制与悬崖安全中断原语并在真实 LOOI 底座实测收敛度。
- [ ] Milestone 1 — 360° 环视认座、重开局 `"对齐 1 号"` 与底座发牌（`on_device` 单机版）
  - [ ] Step 1：360° 扫视提取桌面玩家方位表，单人面孔触发磁盘头像裁剪缓存与确认界面联动。
  - [ ] Step 2：重开新局支持 `"对齐 1 号"` 零点重校准；接入 `setDealingTarget` 仅转向发牌与夜间纯听写禁令、语音/长按冻结电机。
- [ ] Milestone 2 — 双机协同分层、白天可选眼神复用与 Stage 2 轮差/防跌落回归
  - [ ] Step 1：`lan_companion` 与 `on_device` 能力分层、白天自由发言复用座位角度表与夜间严格封禁验证。
  - [ ] Step 2：左右轮差标定、`FED9` 实时悬崖急停回归与 `docs/arch/index.html` 架构图同步。

## 文本模型选择面板

- [x] 确认横屏长列表占满弹层时缺少可点的关闭入口。
- [x] 为角色绑定和添加回退模型的面板加入固定「取消」，完成 TypeScript 检查与独立审查。
- [x] 在横屏 iOS 模拟器核对取消后保留当前模型，截取浅色、深色滚动后及取消后的界面。
