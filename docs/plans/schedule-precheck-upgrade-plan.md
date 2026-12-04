# 声明式文件夹 + `precheck`（前置检查）轻量化定时系统升级方案

## 1. 升级目标与边界

为现有轻量化定时系统引入声明式规则目录与确定性 `precheck`（前置检查）门控：

- **声明式落盘**：每条规则以独立目录存在于可见工作区 `/workspace/schedules/<id>/`，包含结构化元数据 `rule.json`、可执行提示词 `prompt.md`，以及任意大小的本地 `precheck` 脚本（如 `precheck.py` / `precheck.sh`）与持久化状态文件 `state.json`。
- **双层真相源切分**：静态声明由磁盘目录唯一承载，运行态状态机与执行账本由 SQLite（`/home/looi.sqlite`）唯一承载，避免双写冲突。
- **0 Token 前置门控**：带 `precheck` 的规则在到期后先执行本地固定化检查脚本，仅当结果显式命中（`trigger: true`）时才占用 `PiAgentExecutor` 并发槽唤醒 Agent（智能体）；未命中时在本地原子更新状态并推进下次触发。

---

## 2. 目录结构与双层真相源

### 2.1 目录结构

```text
/workspace/schedules/
  <rule-id>/
    rule.json         # 结构化声明：id、title、enabled、origin、executionPolicy、stopOnMatch、trigger、precheck 等
    prompt.md         # 触发时交给 Agent 的完整指令（可选；缺失时回退读 rule.json.prompt）
    precheck.py       # 可选：确定性检查脚本（支持任意大小；亦可用 precheck.sh 或子目录脚本）
    state.json        # 可选：脚本自由读写的持久化状态文件（无大小限制）
```

`rule.json` 结构示例：

```json
{
  "schemaVersion": 1,
  "id": "watch-skills-release",
  "title": "监控 skills 包新版本",
  "enabled": true,
  "origin": "user",
  "executionPolicy": "check_only",
  "stopOnMatch": false,
  "trigger": {
    "kind": "interval",
    "everySeconds": 300
  },
  "precheck": {
    "kind": "script",
    "entry": "precheck.py",
    "timeoutSeconds": 30
  },
  "misfireGraceSeconds": 3600
}
```

### 2.2 静态声明 vs 运行态账本

| 维度 | 归属存储 | 管理内容 | 同步与冲突规则 |
| --- | --- | --- | --- |
| **静态声明** | `/workspace/schedules/<id>/` | `rule.json`、`prompt.md`、`precheck.*`、`state.json` | 原子写盘（同目录临时文件 + `renameSync`）；允许用户或 Agent 直接用文件工具编辑 |
| **运行态与账本** | `/home/looi.sqlite` | `state`（`active`/`running`/`paused`/`completed`/`expired`/`cancelled`/`unconfirmed`）、`next_run_at`、`active_run_id`、`definition_hash`、`precheck_state_json`、`schedule_runs` 历史 | 保留两阶段原子 Claim/Settlement 事务与冷启动 `result_unconfirmed` 保护 |

### 2.3 同步、迁移与容错

- **`syncFromDisk()` 增量同步**：按 `rule.json` + `prompt` 计算 SHA-256 `definitionHash`，在引擎初始化、进入前后台/回合结束、`listRules`/`snapshotSync`、`reconcileDueRules` 与 `runNow` 前执行增量对账：
  - 磁盘新增合法规则 → 写入 SQLite 并计算初始 `nextRunAt`；
  - 磁盘 `definitionHash` 变化且当前非 `running` → 同步声明字段并按需更新 `state`/`nextRunAt`，同时保留 `precheckState` 与运行历史；
  - 带有 `definitionHash` 的非终态规则在磁盘目录消失 → 自动置为 `cancelled`。
- **老规则迁移**：启用 `schedulesDir` 初始化时，自动把 SQLite 中尚未落盘的非 `cancelled` 历史规则导出至对应目录并回填 `definitionHash`。
- **损坏隔离**：单个目录 `rule.json` 语法或校验错误时，保留真实错误阶段与原因记录至 `snapshot.loadErrors`（如 `stage: "schedule.manifest.parse"`），不中断其余正常规则。
- **删除与淘汰清理**：删除规则或淘汰过期 `agent_inferred` 隐式规则时同步删除对应文件夹。

---

## 3. `precheck` 脚本运行与三态协议

### 3.1 执行环境与输入契约

- 工作目录（`cwd`）：固定为当前规则目录 `/workspace/schedules/<id>`。
- 运行器：依据 `precheck.runtime`（未显式指定时按 `.py` → `python3`、`.sh` → `/bin/sh`）执行脚本文件路径，校验 `entry` 不允许绝对路径或 `..` 逃逸目录。
- 输入环境变量（兼容桌面 Node、iOS iSH 与 Android PRoot 中 `stdin=/dev/null` 的约束）：
  - `LOOI_SCHEDULE_DIR`：当前规则目录绝对路径
  - `LOOI_SCHEDULE_STATE_FILE`：默认状态文件路径（`<ruleDir>/state.json`）
  - `LOOI_PRECHECK_META`：轻量元信息 JSON（`ruleId`、`title`、`now`、`triggerReason`、`dryRun`、`lastCheckedAt`、`lastTriggeredAt`）

### 3.2 输出契约与三态分支

脚本通过退出码与 `stdout` 最后一行 JSON（或完整 `stdout` JSON）表达结果：

```json
{
  "trigger": true,
  "summary": "skills 从 1.10.0 更新到 1.11.0",
  "context": { "previous": "1.10.0", "current": "1.11.0" }
}
```

| 判定结果 | 触发条件 | 引擎行为 |
| --- | --- | --- |
| **`matched`** | `exitCode === 0` 且解析到 `trigger: true` | 更新 `precheckState`；将 `[Precheck Matched]` 上下文拼入本次 Prompt，经原有两阶段事务唤醒 Agent；若配置 `stopOnMatch: true` 且执行成功且无续检规则，rule 自动转 `completed` |
| **`unmatched`** | `exitCode === 0` 且解析到 `trigger: false` | 更新 `precheckState`（`consecutiveUnmatched + 1`、`consecutiveErrors = 0`）；后台周期规则不写入 `schedule_runs` 避免刷屏，只推进 `nextRunAt`；`once` 或 `manual_now` 写入 `status: "precheck_unmatched"` 记录 |
| **`error`** | 启动失败、超时、非 `0` 退出码、信号终止或 `stdout` 非法 | 保真记录 `stage`（`spawn`/`timeout`/`exec`/`parse`/`missing`）、退出码/`signal` 与脱敏 stderr，写入 `status: "failed"` 运行记录；`once`、`manual_now` 或周期规则每连续失败 3 次升级为 `notify` 通知 |

---

## 4. 创建期试跑、冷启动与模块结构

- **创建/更新自动试跑**：`manage_schedule` 创建或更新带 `precheck` 规则时（除非显式 `skipPrecheckDryRun: true`），默认同步执行一次 `dryRun: true` 试跑；新建规则若试跑报错直接回滚目录与记录并返回真实错误，试跑成功则一并完成基线状态初始化。
- **冷启动安全性**：`precheck` 阶段运行在进入 `PiAgentExecutor` 之前，未产生 Agent 外部动作；若在 `precheck` 期间被系统中断，重开后直接按宽限期重新评估，不误置 `result_unconfirmed`。
- **核心改动模块**：
  - `packages/looi-runtime/src/schedule/types.ts`：新增 `SchedulePrecheck`、`SchedulePrecheckRuntimeState`、`SchedulePrecheckRunMeta`、`ScheduleManifestError` 与 `"precheck_unmatched"` 状态。
  - `packages/looi-runtime/src/storage/sqlite.ts`：幂等迁移 `precheck_json`、`stop_on_match`、`precheck_state_json`、`definition_hash` 列。
  - `packages/looi-runtime/src/schedule/manifest-store.ts`：目录扫描、原子落盘、路径安全校验与 `definitionHash` 计算。
  - `packages/looi-runtime/src/schedule/precheck.ts`：进程执行器、环境变量注入、输出解析与 `[Precheck Matched]` 上下文构建。
  - `packages/looi-runtime/src/schedule/engine.ts`：`syncFromDisk`、迁移导出、`testPrecheck`、三态门控及 `stopOnMatch` 结算。
  - `apps/nsh/runtime/schedule.ts`、`apps/nsh/runtime/application.ts`、`apps/nsh/runtime/tools/schedule-tools.ts`、`apps/nsh/ui/SchedulesSpaceView.tsx`、`apps/nsh/i18n/extra-catalog.ts`：宿主目录注入（`/workspace/schedules`）、工具动作扩展（`test_precheck` / `reload`）与 UI 状态展示。
