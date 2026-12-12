# Super-LOOI UI 八大交互体验标准深度优化计划

## 1. 目标与标准

在上一轮视觉系统与巨石拆解（`2026-12-12-ui-system-and-architecture-overhaul.md`）的基础上，围绕八项产品级交互标准对前台舞台、管理壳层、基础原语与全部 7 个后台空间进行系统性打磨：

1. **自解释（Self-explanatory）**：修复 `SelectField` 列表模式丢失 `subtitle`、`LightToast` 将 >48 字普通提示误标红、状态点无说明、工程术语直出（`dedupeKey`、`Zipformer 旁路`、`能量门降级`、`YOLO`、`Host API v2`、`EMA α`）、家居滑杆拖动静止与编辑布局无指引等问题。
2. **渐进式披露（Progressive Disclosure）**：折叠任务单次模型调用明细、级联语音低频技术项、模型 OAuth 手动回调粘贴区、预设决策模型网关/ID 字段、视觉追踪校准调参、问答选项的自定义输入框；在关闭自动唤醒时收起子选项。
3. **空间连续性（Spatial Continuity）**：为 `RetainedPage` 补齐原生 `createMotion` 轻入场过渡（遵循 `reduceMotion()`）；将文本模型与定时子页改为保活 `RetainedPage` 防止丢失草稿与滚动位置；为 `Menu`/`Select` 补齐锚点入离场类、为 `SelectField` 底部抽屉启用 `closeOnSwipe` 与 `grabber`；为跨空间跳转建立 `returnStack` 返回栈，插件依赖跳转建立详情导航栈；修复家居卡片缩放/排序松手回弹跳变。
4. **乐观更新（Optimistic UI）**：补齐 VM #1 → VM #2 跨进程写操作的即时状态投影与失败自动回滚（工作项清单与标准勾选、定时规则与勿扰开关、家居房间批量开关/源开关/6 处滑杆实时拖动与目标态保持/布局拖拽、底座自动连接与模式切换、模型角色/回退/决策保存、语音服务商/唤醒/静音/级联设置、插件启停、记忆开关回滚）。
5. **撤销优于确认（Undo over Confirmation）**：建立结构化 `ActiveToast` 与延迟提交撤销队列（`store-toast.ts`），将可逆操作（删除工作项、删除非运行中定时规则、删除勿扰时段、停用家居、房间批量开关、重置模型层级、移除回退项、停用模型插件）改为“乐观执行 + 5 秒撤销胶囊”；同时为真正不可逆或重认证成本极高的操作（清除模型/语音 API Key、退出米家+视频双登录态、卸载插件、删除 241MB 本地语音模型、硬件耗材寿命清零）补齐明确 `AlertDialog` 确认。
6. **边缘状态的同等打磨（Equal Polish for Edge States）**：补齐 `ActionButton` `busy` 旋转加载态、启动失败可重试态、家居离线/报错与“未开启源”分离、底座蓝牙权限被拒与断开引导、工作项筛选空与真为空分离、未缓存任务详情加载态、定时 `unconfirmed` 规则恢复闭环、语音麦克风权限被拒系统设置直跳入口、设置页修复 `requestSystemPermission` 硬编码 `"calendar"` 缺陷并支持 `read_only`/`write_only`/`denied` 系统设置跳转、插件更新“已是最新”反馈与 `ToolRegistryView` 容错。
7. **上下文感知（Context-aware）**：前台键盘展开时以单行引用保留上条回复而非抹空、Android 返回键优先收起输入栏、未配置模型/语音时在引导条直接提示并直达配置、后台有待处理项或更新时在前台齿轮上透出轻提醒点、家居详情返回按钮标注房间名、单设备房间隐藏布局编辑、模拟底座隐藏扫描按钮。
8. **意图驱动（Intent-driven）**：前台忙碌时 `StageComposeBar` 变形为“停止 / 中途引导（Steer）”、`ResponsePanel` 补充“复制 / 继续追问”、已安装厂商插件详情页一键直达「模型 → 提供商连接」并预选该厂商、`ModelTiersPanel`「前往连接」精准落到对应厂商、定时与勿扰空态提供一键常用模板、工作项阻塞横幅提供一键回复解阻、失败任务提供重试入口、摄像头鉴权报错一键拉起小米视频授权。

---

## 2. 架构权衡（Codebase Design）

### 2.1 结构化 Toast 与延迟提交 Undo 通道：`store-toast.ts` + `LightToast` vs `nsh/base` `ToastStack`

- **方案 A（采用）**：新增高内聚模块 `apps/nsh/store-toast.ts`（约 120 行）集中管理 `ActiveToast`（`id` / `text` / `tone` / `scope` / `detail` / `action`）与单槽延迟撤销任务（`scheduleUndoableAction`：乐观执行 → 展示 5s 撤销胶囊 → 撤销则回滚并取消定时器，到期或被新撤销项顶替时立即提交底层 RPC，提交失败自动回滚并透明上报 `[stage / code / reason]`）。`LightToast` 保留前后台双舞台配色（OLED 暗底 vs Warm Stone / Zinc 浮层）与既有 `testID` 契约，并新增 `createMotion` 轻滑淡入动画、`toast-action-btn` 撤销按钮槽与 `toast-inspect-btn` 显式详情指示器。
- **方案 B（舍弃）**：改用单一根级 `<ToastStack>`。会破坏前台深色玻璃舞台与后台明暗双主题的视觉隔离，并需大面积重写现有探针与定位逻辑。

### 2.2 跨空间返回栈（`returnStack`）与插件详情导航栈

- 在 `store.ts` 内维护有界 `returnStack`（上限 8 条），仅在显式跨空间深链跳转（定时→任务、任务→定时、插件→设置更新、插件→模型连接）时压栈；`goBack()` 优先弹出返回栈恢复源空间与子视图，栈空时保持既有子页回退→桌宠主页逻辑，100% 兼容 `app_ui.rs` 现有导航测试。

---

## 3. 动效清单补充（Motion Inventory）

| 触发场景 | 动效工具与参数 | `reduceMotion()` 降级 |
| :--- | :--- | :--- |
| `RetainedPage` 切入激活 | 单实例 `createMotion`：`opacity 0.92 → 1`、`translateY 6 → 0`（`150ms easeOut`） | 瞬时 `opacity: 1, translateY: 0` |
| `LightToast` 浮现（含撤销胶囊） | `createMotion`：`opacity 0 → 1`、`translateY 10 → 0`（`180ms easeOut`） | 瞬时呈现 |
| `ActionButton` `busy` 加载态 | 内联 `14×14` Canvas 圆弧复用 `createMotion().play("spin")`（受 `lifecycle() === "active"` 门控） | 静止圆弧展示 |
| `Select` / `Menu` 浮层开合 | `popupStartingClass="opacity-0 scale-95 -translate-y-1"` / `popupEndingClass="opacity-0 scale-95"`（`150ms`） | `motion-reduce:transition-none` 瞬时开合 |
| `SelectField` 底部抽屉手势 | `Sheet closeOnSwipe={true} grabber={true}` 跟随手指并原生弹簧吸附 | 原生瞬时收起 |
| `StageComposeBar` 显隐与发送↔停止切换 | `createMotion({ initial: { opacity: 0, translateY: 6 }, enter: { opacity: 1, translateY: 0 }, duration: 160, easing: "easeOut" })`；忙碌态平滑切色至停止/引导 | 瞬时显隐与切色 |
| 家居房间侧栏折叠与布局编辑切换 | `LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut)`（仅在 `!reduceMotion()` 调用） | 跳过 `LayoutAnimation` 瞬时重排 |
