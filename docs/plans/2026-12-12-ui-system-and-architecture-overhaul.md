# Super-LOOI UI 设计系统与前端工程架构全面重构计划

## 1. 背景与痛点

基于 iOS 模拟器 26 屏实拍审核（深/浅双主题）与全量 71 个 UI 文件（31,491 行）的工程审计，当前 UI 存在以下系统性痛点：

1. **视觉层级失焦**：导航选中、Tab 选中、列表选中、开关激活与主行动按钮（Primary CTA）混用高反差 `bg-primary` 实心块，单屏出现 4–5 块刺眼高亮块。
2. **页面骨架与组件语言分裂**：顶栏切换器 3 套并行、弹窗样式 3 套并行、「任务-清单/会话」切换时跳外框布局、35 个业务文件绕过 `Controls.tsx` 直接裸用 180 处 `nsh/base` `<Button>`（焦点环覆率仅 30.6%、`motion-reduce:` 仅 12.8%）。
3. **390pt 横屏空间治理失控**：文本模型双层顶栏吃掉 28% 高度并 4 列挤压；新建任务/新建规则弹窗未弹键盘即截断且 6 处 `<Dialog>` 未避让 `cutoutInsets`；插件分类条右越界；家居首屏被空监控卡片霸占且亮错误绿点。
4. **前台舞台与全局 Toast 破坏沉浸**：后台错误 Toast（含长 URL）跨页残留并直接糊在桌宠眼睛上；浅色外观下前台暗底舞台混用后台 Token 导致悬停/焦点环对比度崩至 `1.03:1 / 1.07:1`；Agent 提问选项不可点击。
5. **工程巨石与死代码**：`HomeSpaceView.tsx`（4,863 行）、`RobotFace.tsx`（含 1,740 行生产 0 引用旧引擎）、`SchedulesSpaceView.tsx`（1,897 行）、`Controls.tsx`（1,319 行混杂业务摇杆与前台控件）、20 个废弃 Token 与 120+ 行核心 UI 硬编码中文。

---

## 2. 接口设计与备选方案对比（Codebase Design）

### 2.1 `ui/primitives/` 分层设计：聚合导出 vs 全面改路径

- **方案 A（推荐）：模块拆深 + `Controls.tsx` 兼容桶（Barrel）**
  - 按职责拆出 5 个高内聚深模块（每文件 < 400 行）：
    - `ui/primitives/Button.tsx`：`ActionButton`、`IconButton`、`SegmentedTabs`（统一全站顶栏与页内分段器）、`StatusBadge`、`ExternalLink`
    - `ui/primitives/Field.tsx`：`TextField`（`min-h-12` + `error`/`description`）、`SwitchRow`、`ToggleSwitch`、`CheckboxRow`（包装 `nsh/base` `Checkbox`）
    - `ui/primitives/Select.tsx`：`SelectField`（支持 `placeholder` 与统一无障碍焦点环）
    - `ui/primitives/Overlay.tsx`：`AppDialog` / `Panel`（统一消费 `safeAreaInsets + cutoutInsets + keyboardFrame` 与 `reduceMotion()`）、`LightToast`、`LoadingIndicator`、`SectionCard`
    - `ui/primitives/Icon.tsx`：统一矢量 `<Canvas>` 图标原语（替代分散的 Unicode 字符 `↗ ✓ ⋯ › → ▸ ▾ ‹` 与散落头标）
  - 领域专属组件迁回领域目录：`ui/stage/StageChrome.tsx`（`LiveVoiceButton`、`WaveOrnament`、`WakeGuideBar`、`ResponsePreview`、`ResponsePanel`）、`ui/body/SteplessWheel.tsx`（360° 摇杆）。
  - `ui/Controls.tsx` 保持轻量导出桶（< 80 行），现有 40+ 调用方无需机械改写导入路径即可立即受益，新拆模块按域直导。
- **方案 B**：全库删除 `Controls.tsx`，强制所有业务文件改导入路径。
  - **舍弃原因**：产生大面积低价值 import diff，且破坏外部测试/Probe 的兼容性。

### 2.2 全局 Toast 作用域与透明错误展示（Error Transparency）

- **约束**：必须保留底层 `stage`、`code` 与 `reason`（红线），同时不能让后台报错长 URL 遮挡标题或残留糊在桌宠脸上。
- **设计**：
  - `store` / `App` 为 Toast 附带来源作用域（`scope: "frontstage" | "backstage"`，默认随触发时 `activeSpace()` 自动标注）与可选原始诊断文本；
  - 后台触发的 Toast 仅在后台展示，切回桌宠前台（`face`）自动清除/隐藏，不再跨舞台污染；
  - `LightToast` 定位在安全区底部（或非标题遮挡区），最多两行紧凑展示，若消息含结构化诊断前缀（如 `[stage code] ...`），允许轻触展开只读诊断弹窗查看并复制完整 `stage` / `code` / `reason`（不截断丢失，也不糊脸）。

### 2.3 三档视觉层级规范（Token 与选中态收敛）

| 层级 | 语义用途 | 视觉呈现 | 数量约束 |
| :--- | :--- | :--- | :--- |
| **L1 · Primary CTA** | 页面唯一主行动按钮（保存、发送、创建、开启） | `bg-primary text-primary-foreground` | 每独立面板/弹窗至多 **1 个** |
| **L2 · Selected Surface** | 侧边导航选中、分段滑块选中、列表行选中、单选卡片选中 | `bg-card border border-border text-foreground font-semibold`（或浅/深柔和托底 `bg-accent`），**禁用 `bg-primary` 大实心砖块与单侧高亮竖条** | 每导航组 1 项 |
| **L3 · Quiet / Secondary** | 次级操作、筛选芯片、权限辅助按钮 | `bg-muted border border-border text-foreground` | 轻量克制 |

---

## 3. 分阶段落地方案与验证

1. **主题与基础原语**：清理 `theme.json` 20 个废弃 Token；新增 `stage-ring`、`stage-hover-bg`、`stage-popover`、`stage-popover-border`、`verified-bg`/`border`、`warning-bg`/`border`、`destructive-bg`/`border`；调深亮色下 `subtle-text`、`verified`、`warning` 对比度过 AA 4.5:1；落地 `ui/primitives/*`、`ui/stage/StageChrome.tsx`、`ui/body/SteplessWheel.tsx`。
2. **前台舞台与全局交互**：修复 `App.tsx` 提问选项可点并正确回传 `selected`；落地作用域 Toast 与可查诊断详情；拆解 `MorphableStage.tsx`（抽 `StageHeader.tsx`、`StageComposeBar.tsx`），修复亮色暗底舞台对比度、Compose 聚焦描边、模型胶囊宽度与选中态、以及狼人杀舞台顶栏与身份揭晓卡片。
3. **管理壳层与全站顶栏统一**：瘦身 `ManagementShell.tsx`（去废弃竖屏布局、收敛左栏 7 项高度避免 390pt 溢出、柔和化左侧选中态）；家居/底座/自动顶栏统一接入 `ModelSegmentedTabs`；对齐 `任务-会话` 与 `任务-清单` 容器骨架并移除左侧高亮竖条。
4. **重点页面整治**：拍扁文本模型双层顶栏与 4 列挤压、移除双「安装提供商插件」按钮；拍平语音页 API Key 嵌套并移除重复唤醒开关；拆解 `SchedulesSpaceView.tsx` 为 5 个 < 500 行模块、统一命名消歧、修复弹窗截断与勿扰删除确认、清私货/枚举文案；优化底座（忘记确认 + 同心圆角）、设置（每卡最多 1 个 primary + 去孤字）、插件（分类条不越界 + 润色简介）。
5. **家居巨石拆解与工程清债**：将 4,863 行 `HomeSpaceView.tsx` 拆至 `ui/home/` 多个 < 500 行模块，修复监控卡霸屏/错亮绿点/编辑态撑破/风扇空页/写死家名，补齐全量 i18n；清理 `RobotFace.tsx` 1,740 行生产 0 引用旧代码与 `QrCodeCanvas.tsx` 算法抽离；删除确认 0 引用的 `TasksPanel.tsx` / `VoicePanel.tsx`；加固 `scripts/check-repo-guards.mjs`。
6. **验收闭环**：`pnpm lint` + `pnpm typecheck` + `pnpm check:guards` + `pnpm test` 全绿；重跑 iOS 模拟器横屏 26 屏实拍逐张肉眼核验前后对比；交独立只读子 Agent 做最终 Review；更新 `apps/nsh/DESIGN.md`。

---

## 4. 实施结果与验收记录（2026-12-12）

- **状态**：已完成全部 6 阶段改造与验收。
- **核心工程减负**：
  - `HomeSpaceView.tsx`：`4,863` 行 → `52` 行（拆解为 `ui/home/` 下 17 个逻辑/视图模块 + 5 个图标子模块，全员 `<= 484` 行）
  - `RobotFace.tsx`：`2,029` 行 → `209` 行（测试参考渲染器迁移至 `tests/face-reference/`）
  - `SchedulesSpaceView.tsx`：`1,897` 行 → `90` 行（拆解至 `ui/schedules/` 7 个子模块，全员 `<= 478` 行）
  - `Controls.tsx`：`1,319` 行 → `29` 行（拆解至 `ui/primitives/` + `ui/stage/StageChrome.tsx` + `ui/body/SteplessWheel.tsx`）
  - `QrCodeCanvas.tsx`：`1,119` 行 → `483` 行（ISO/IEC 18004 编码器抽离至 `runtime/qr-encoder.ts` & `runtime/qr-version-specs.ts`）
  - `ManagementShell.tsx`（`792` → `450` 行）、`BodySpaceView.tsx`（`776` → `452` 行）、`MorphableStage.tsx`（`620` → `488` 行）、`ModelTiersPanel.tsx`（`570` → `487` 行）、`ModelProviderConnectionPanel.tsx`（`521` → `383` 行）、`TasksSpaceView.tsx`（`506` → `401` 行）；删除确认 0 引用的 `TasksPanel.tsx` 与 `VoicePanel.tsx`。
- **关键缺陷顺带修复**：
  - 修复 `store.ts` 中 `syncVoiceConfig` 未兼容 worker RPC 异步 `Promise` 返回值且 `onVoiceState` 漏同步 `voice.configuration()` 导致的语音服务商切换失步缺陷。
  - 修复 `MorphableStage.tsx` `<ErrorBoundary>` 预求值 JSX 导致插件异常无法被边界捕获的问题。
  - 修复非诊断短 Toast 阻塞底层按钮点击的问题，并补齐硬件吸合提示 `"global"` 作用域。
- **自动化验证**：
  - `pnpm check:guards`：全部通过（含加固后的 `.ts/.tsx` 令牌、原色调与左侧竖条门禁）
  - `pnpm typecheck`：10 个 workspace 全部 0 错误
  - `pnpm lint`（`oxlint`）：926 个文件 0 warnings / 0 errors
  - `apps/nsh` 全量测试（Rust UI + TSX）：162 passed, 0 failed, 1 skipped
  - iOS 模拟器（iPhone 17 Pro Max，iOS 26.3）横屏深/浅双主题 26 屏实拍前后逐张对比确认通过。

