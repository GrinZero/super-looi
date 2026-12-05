# Codex Cloud 续聊升级与带状态机的任务清单方案

## 1. 背景与目标

手机端 Super-LOOI 适合作为轻终端指挥台，代码编写、构建与测试这类长耗时重执行应交由 **Codex Cloud**（及后续 **agy Cloud**）运行。当前实现存在两处明显短板：

1. **云端链路割裂且无法续聊**：现有稳定版 Codex CLI 仅负责本地执行，云端任务由自研 Go 辅助进程 `looi-cloud` 每次重新创建新线程提交，既不能往同一 Cloud 线程续聊纠偏，又在客户端同时维护两套二进制与两套协议。
2. **缺少跨会话的任务状态机清单**：现有 `AgentTask` 只记录单次工具/对话调用（Run Log，运行日志），既没有明确的完成标准与状态流转，也会在对话切换或 App 重启后丢失长期推进脉络。

本方案将上游最新 `0.176+` 原生 `codex exec --cloud` / `resume` 能力接入 Codex 插件，同时在 `@super-looi/runtime` 与 NSH 工作台引入可持久化的 **任务清单（Work Item Checklist）**，让主会话与用户共同把每件跨轮次的事情推进到完成。

---

## 2. 新增实体与复杂度成本评估

| 新增部分 | 具体用途 | 复杂度成本与边界 |
| :--- | :--- | :--- |
| `codex/runtime/cloud-exec.ts` | 统一本地 `exec` 与云端 `exec --cloud` 的参数构造和 JSONL（逐行 JSON）流解析 | 从过大的 `index.ts` 拆出纯函数，不新增依赖或后台服务 |
| `@super-looi/runtime/work-items` | 管理 Work Item 状态机、完成标准、关联会话与活动时间线 | 一份领域状态机与 Store，纯计算与存储分离 |
| `storage/work-items-sqlite.ts` | 在现有 `/home/looi.sqlite` 增加 `work_items` 与 `work_item_activities` 两张表 | 复用既有 `SqliteRuntimeStore` 连接与事务原语 |
| `tools/work-item-tools.ts` | 向主会话提供 `list_work_items` 与 `manage_work_item` 工具，并向每轮上下文注入摘要 | 复用现有 `resolveTaskTools` 与 `assembleTurnContext` 注入点 |
| `WorkItemsSpaceView` + `WorkItemDialogs` | 在「任务」工作区呈现「清单（默认）/ 会话」双子视图，支持勾选标准、跳转会话与底部续推 | 复用 `ManagementShell`、`theme.json` Token 与原生控件，零修改保留 `TasksSpaceView` |

---

## 3. Codex Cloud `0.176+` 协议接入与参数隔离

### 3.1 版本探测与安装（`apps/nsh/plugins/codex/runtime/cli-update.ts`）
- 扩展版本解析 `parseCodexVersion` 与比较 `compareCodexVersions`，同时支持稳定版 `X.Y.Z` 与预发布版 `X.Y.Z-alpha.N`（排序满足 `0.176.0 > 0.176.0-alpha.14 > 0.174.0`）。
- 导出 `supportsNativeCloudExec(version?)`：当版本 `>= 0.176.0-alpha.1` 时为 `true`。
- `latestCliVersion()` 先检查 npm `latest`；若 `latest` 已具备原生 `--cloud` 能力则返回稳定版；否则检查 npm `alpha`，当 `alpha` 满足 `supportsNativeCloudExec` 且高于 `latest` 时返回 `alpha`（当前为 `0.176.0-alpha.14`），待 `0.176.0` 转正后自动切回稳定通道。
- `cliArchive()` 同步放开 `${version}-linux-arm64` 稳定与 alpha 包下载并校验官方 SHA-512 摘要。已核实 `0.176.0-alpha.14-linux-arm64` 包内 `package/vendor/aarch64-unknown-linux-musl/bin/{codex,codex-code-mode-host}` 布局与现安装脚本一致。

### 3.2 原生云端新建、续聊与参数隔离（`cloud-exec.ts` / `process.ts` / `index.ts`）
- **新建云端线程**：
  `codex -c cli_auth_credentials_store="file" exec --cloud --env <ENV_ID> [--model <MODEL>] --json -- <prompt>`
- **续聊已有云端线程**：
  `codex -c cli_auth_credentials_store="file" exec --cloud resume <threadId> --json -- <prompt>`
- **参数隔离不变量**：上游 `CloudOptions::validate()` 会拒绝任何本地沙箱与审批覆写项，因此 `--cloud` 模式**严禁**传入 `--sandbox`、`--skip-git-repo-check`、`-c approval_policy="never"`、`-c sandbox_workspace_write.network_access=true`。
- **共享 JSONL 事件流解析**：`createCodexJsonlTracker()` 解析 `thread.started`（提取 `threadId`）、`item.started` / `item.completed`（提取 `agent_message` 文本与活动摘要）、`turn.completed` / `turn.failed`，并识别云端等待审批/人工输入的事件提示产出 `outcome: "needs_approval"`。
- **未升级兜底与只读查询**：
  - 当已安装 CLI `< 0.176.0-alpha.1` 且调用方传入 `threadId` 续聊时，直接返回 `{ stage: "cloud.resume", code: "ERR_CODEX_UPGRADE_REQUIRED" }`，不静默重开新线程；未传 `threadId` 时保留 `looi-cloud submit` 兼容路径。
  - 保留 `codex_cloud_status`（通过 `looi-cloud status <taskId>`）用于 App 切后台或重启后的只读状态回读。

---

## 4. 任务清单（Work Item）数据模型、状态机与主会话闭环

### 4.1 四要素结构（`packages/looi-runtime/src/work-items/types.ts`）
1. **Title 与状态机**：
   - 状态枚举：`todo`（待开始）、`in_progress`（推进中）、`waiting_cloud`（云端执行中）、`needs_user`（待确认/卡点）、`done`（已完成）、`cancelled`（已取消）。
   - 核心字段：`id`、`title`、`state`、`summary`（当前进展摘要）、`nextAction`（下一步计划）、`blocker`（`needs_user` 时的阻塞原因与决策点）、`createdAt`、`updatedAt`、`completedAt`。
2. **关联的会话（`sessions: WorkItemSessionRef[]`）**：
   - `kind`: `"main_chat" | "agent_run" | "codex_cloud" | "agy_cloud" | "codex_local" | "schedule_rule"`
   - `id`、`label`、`provider`、`environmentId`、`environmentName`、`url`、`linkedAt`，按 `(kind, id)` 幂等合并更新。
3. **完成标准（`acceptanceCriteria: WorkItemCriterion[]`）**：
   - 结构化可勾选列表：`{ id, text, done, evidence? }`。
4. **总结下来的活动项（`activities: WorkItemActivity[]`）**：
   - Agent 行为与状态迁移时间线：`{ id, workItemId, kind, summary, detail?, sessionRef?, createdAt }`，其中 `kind` 涵盖 `created | state_changed | agent_action | cloud_turn | user_note | verification`。

### 4.2 状态迁移规则与上下文注入（`state-machine.ts`）
```mermaid
stateDiagram-v2
  [*] --> todo
  todo --> in_progress
  todo --> waiting_cloud
  todo --> needs_user
  todo --> cancelled
  in_progress --> waiting_cloud
  in_progress --> needs_user
  in_progress --> done
  in_progress --> cancelled
  waiting_cloud --> in_progress
  waiting_cloud --> needs_user
  waiting_cloud --> done
  waiting_cloud --> cancelled
  needs_user --> in_progress
  needs_user --> waiting_cloud
  needs_user --> done
  needs_user --> cancelled
  done --> in_progress
  cancelled --> in_progress
```
- 非法状态迁移抛出 `stage: "work_item.transition"`、`code: "ERR_INVALID_WORK_ITEM_TRANSITION"`。
- `formatWorkItemsContextBlock()` 在每轮主会话开跑前通过 `assembleTurnContext` 注入活跃清单摘要（按 `needs_user > in_progress > waiting_cloud > todo` 排序，附带清单 `id`、未完成标准、已绑定的 `codex_cloud` `threadId` 与 `nextAction`），防止跨对话或重启后遗忘。

### 4.3 SQLite 持久化与主会话工具
- **`work-items-sqlite.ts`**：建立 `work_items`（索引 `state, updated_at DESC`）和 `work_item_activities`（索引 `work_item_id, created_at DESC`）两张表，所有变更包在同一 SQLite 事务内。
- **`work-item-tools.ts`**：
  - `list_work_items`：只读查询列表或单条详情；
  - `manage_work_item`：支持 `create | update | add_activity | link_session | toggle_criterion`；`create` 自动关联当前 `main_chat` 与 `agent_run`；在定时巡检 `check_only` 策略下仍允许追加活动与更新云端回读状态（`waiting_cloud`/`needs_user`/`done`），确保自动化巡检能把云端真实进展回写到清单。

---

## 5. UI 信息架构与 Motion Inventory

### 5.1 「任务」工作区结构（`ManagementShell.tsx` + `WorkItemsSpaceView.tsx` + `WorkItemDialogs.tsx`）
- **顶栏原生分段器（`ModelSegmentedTabs`）**：在「清单（默认，`tasks-tab-checklist`）」与「会话（原单次执行 Trace，`tasks-tab-sessions`）」之间切换；右侧提供 `+ 新建任务`（清单态）与刷新按钮；左侧导航轨在存在 `needs_user` 时点亮 `warning` 黄点，存在运行中清单时点亮 `verified` 绿点。
- **横屏主从双栏（`>= 600pt`，edge-to-edge）**：
  - **左栏（约 38%，`bg-background`）**：状态筛选胶囊（`全部` / `进行中` / `待确认` / `已完成`，等宽 `tabular-nums` 计数）+ 清单列表行（整块填充选中态 `bg-card border-border`，不使用侧边条；展示状态点+标签、更新时间、Title、完成标准进度 `done/total`、关联云端/会话短标识与卡点摘要）。
  - **右栏（约 62%，`bg-card`）**：
    - 固定头部：Title、状态切换 `SelectField`、`⋯` 原生 `<Menu>`（编辑… / 删除）、以及 `needs_user` 语义阻塞提示条；
    - 独立滚动区（以 `1px border-border` 分割，不套娃卡片）：① **完成标准**（可勾选列表 + 内联快速新增）；② **关联会话**（按类型展示胶囊，支持点击直达「会话」页对应 Trace、切换主对话或刷新云端）；③ **活动记录**（倒序时间线，含类型徽标、摘要、详情展开与关联执行跳转）；
    - 固定底部 **推进/续聊条**：适配 `env(keyboard-inset-height)` 的单行输入 + 唯一 `primary` 主按钮（`发送推进` / `继续推进`），若绑定了 `codex_cloud` 附带只读状态刷新按钮。
- **旧测试兼容（方案 A）**：同步更新 `apps/nsh/tests/app_ui.rs` 与 `apps/nsh/tests/task_recovery.rs` 中先切换至 `tasks-tab-sessions` 再检视历史记录；`apps/nsh/tests/task_trace.rs` 与 `TasksSpaceView` 保持零变更。

### 5.2 Motion Inventory（NSH 设计规范必填）
| 状态变化 | 工具与参数 | 减少动态效果（`reduceMotion`） |
| :--- | :--- | :--- |
| 分段切换（清单 ↔ 会话） | 共享 `ModelSegmentedTabs` 原生弹簧滑块（`base`） | 滑块立即切换，无位移动画 |
| 筛选胶囊 / 按钮按压 | `transition-transform duration-150 active:scale-[0.97]` | `motion-reduce:active:scale-100`，仅保留背景色反馈 |
| 列表行选中与悬停 | 背景与边框 `transition-colors duration-120`（`instant`） | `motion-reduce:duration-0`，即时切换 |
| 完成标准勾选状态切换 | 复选框色阶 `transition-colors duration-150` | `motion-reduce:duration-0`，即时响应 |
| 弹窗（新建/编辑/删除确认）与菜单 | 系统 `Dialog` / `AlertDialog` / `Menu` 默认转场（`slow` 入 / `base` 出） | 系统减少动态效果直接即时呈现 |
| 清单异步推进 / 刷新云端状态 | 内联加载态随 `workItemBusy` 切换 | 静态文案反馈，无连续旋转动画 |

---

## 6. 验收标准

1. **Codex Cloud**：`0.176+` 下 `codex_cloud` 分别用 `exec --cloud --env` 新建和 `exec --cloud resume` 续聊，且不传入任何本地沙箱/审批覆写参数；低于 `0.176` 时续聊返回 `ERR_CODEX_UPGRADE_REQUIRED`；`codex_cloud_status` 保持只读可用。
2. **Work Item 状态机与持久化**：覆盖状态机合法/非法迁移、SQLite 重启恢复、完成标准勾选、关联会话幂等绑定、活动记录倒序查询及 `check_only` 策略下写回状态。
3. **UI 与横屏验收**：通过 `work_items_ui.rs`、`task_trace.rs`、`task_recovery.rs`、`app_ui.rs` 无头横屏测试（`844 × 390`，含 `reduce_motion = true/false`），并在横屏浅色/深色模式下完成运行态视觉截图与独立子 agent 审查。
