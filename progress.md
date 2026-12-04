# 当前进度

## 邮件连接器插件（mail：Google Gmail OAuth + 自定义 IMAP/SMTP + himalaya CLI）

- [x] Step 1 — 落盘方案文档 [docs/plans/mail-connector-plugin-plan.md](docs/plans/mail-connector-plugin-plan.md)，明确 Issue #20 / #19 范围、双引擎适配器与 #21 增量游标预留。
- [x] Step 2 — 新增宿主共享 `mail.reader` 契约（[apps/nsh/runtime/plugins/mail-contracts.ts](apps/nsh/runtime/plugins/mail-contracts.ts)）、`PluginVectorIcon` 邮件图标与 `package-plugin.ts` 默认 Google OAuth Client 环境变量注入挂钩。
- [x] Step 3 — 创建 `apps/nsh/plugins/mail/manifest.ts`、`contracts.ts` 与 `runtime/presets.ts`（支持 Gmail 应用专用密码、QQ、163 与自定义服务器预设，Gmail 与 pimdir SEARCH 查询编译）。
- [x] Step 4 — 实现 Gmail OAuth 2.0 + PKCE 引擎与直连 Gmail REST API 客户端（`runtime/gmail-oauth.ts`、`gmail-mime.ts`、`gmail-client.ts`、`oauth-flow.ts`），覆盖默认/自定义 OAuth Client、Workspace `hd`、单飞刷新、401 自动重连、`invalid_grant` 切 `reauth_required`、MIME 解码与 `mail.google.com` 原邮件定位。
- [x] Step 5 — 实现 Linux Guest `himalaya v3.0.0` 安装器（ARM64 SHA-256 校验、`/root/.looi-mail/gmail-token.sh` 自动刷新脚本、`SKILL.md`）与 `ImapClient`（含 RFC 5322 `References`/`In-Reply-To` 并查集线程聚合）。
- [x] Step 6 — 实现多账号存储隔离（`runtime/account-store.ts`）、5 个只读双环工具（`runtime/tools.ts`）与 `MailPlugin` 运行时编排（`runtime/index.ts`、`account-actions.ts`、`validators.ts`、`explorer.ts`）。
- [x] Step 7 — 生成 `ui/logo.png`、补齐 `apps/nsh/i18n/plugins-catalog.ts` 双语词条，并实现横屏双栏 UI（`AccountPanel.tsx`、`GmailOAuthCard.tsx`、`ImapAccountForm.tsx`、`MailExplorerPanel.tsx`、`MessageCard.tsx`、`SettingsView.tsx`）。
- [x] Step 8 — 编写 `apps/nsh/tests/mail-plugin.node.ts` 并通过 `test:mail`、`test:plugin-host`、`test:feishu`、`tsc -p tsconfig.runtime.json` 及 `mail.nshpkg` 独立编译打包与签名校验。

## Calendar 插件（calendar）与宿主 API v5

- [x] Step 1 — 落盘方案文档 [docs/plans/calendar-plugin-plan.md](docs/plans/calendar-plugin-plan.md) 并在本文件建立任务清单。
- [x] Step 2 — 升级宿主插件内核至 v5（放行 `nsh.json` HTTP 方法、`calendar.system` 权限与 `ctx.calendar` 能力、`CalendarHost` Rust / iOS EventKit / Android CalendarContract 原生桥接）。
- [x] Step 3 — 在 `connector.feishu` 扩展不暴露 `appSecret` 的 User OAuth 换取与刷新委托接口，并更新飞书单测。
- [x] Step 4 — 实现 `apps/nsh/plugins/calendar/runtime/`（RFC 5545、WebDAV XML、OAuth 双通路回调、5 类日历适配器、`CalendarHub`、会前提醒与双环工具）。
- [x] Step 5 — 实现 `apps/nsh/plugins/calendar/ui/`（横屏双栏设置页与 OLED 深色 Stage 全屏日历舞台）。
- [x] Step 6 — 编写 `apps/nsh/tests/calendar-plugin.node.ts`，运行 Rust / Android / JS 单测、构建、`.nshpkg` 打包验签、文件行数审计与架构文档更新。
- [x] Step 7 — 派发独立只读子代理完成代码与设计审查并修复发现问题。

## GitLab 连接器插件（Webhook 触发与 glab CLI / SKILL 默认安装）

- [x] Step 1 — 落盘方案文档 [docs/plans/gitlab-connector-plugin-plan.md](docs/plans/gitlab-connector-plugin-plan.md) 并在本文件建立任务清单。
- [x] Step 2 — 放宽 `LanRoomHost` 请求体上限至 20 MiB，并将 `AgentRuntime.runPluginBackgroundTask` 改为跨插件串行 FIFO 排队；验证 Rust 与 Agent 运行时测试（5/5 Rust 测试与 7/7 Agent 测试通过）。
- [x] Step 3 — 创建 `apps/nsh/plugins/gitlab/manifest.ts` 与 `contracts.ts`（连接器服务契约、状态、指令、事件模型）。
- [x] Step 4 — 实现 `runtime/guest-cli.ts`（`glab v1.135.0` ARM64 安装、SHA-256 校验、隔离 `config.yml` `chmod 600`、Linux Guest 全局 SKILL 与宿主 SKILL 自动导出）。
- [x] Step 5 — 实现 `runtime/client.ts`、`runtime/webhook.ts` 与 `runtime/trigger-store.ts`（5 类事件标准化、常量时间验签、规则匹配、持久去重、防自触发循环与触发日志）。
- [x] Step 6 — 实现 `runtime/index.ts`（本地 Webhook 监听、CLI/SKILL 安装同步、后台任务调度、可选语音通知与 `gitlab_recent_triggers` 语音工具）。
- [x] Step 7 — 制作 `ui/logo.png`、补齐 `apps/nsh/i18n/plugins-catalog.ts` 双语词条并实现横屏双栏 `SettingsView` UI。
- [x] Step 8 — 编写并拆分 `tests/gitlab-webhook.node.ts`、`tests/gitlab-plugin.node.ts`，完成独立代码审查与全部关键缺陷修复；验证 `lan_room` (5/5)、`test:gitlab` (4/4)、`test:agent-runtime` (7/7)、`test:plugin-host` (18/18)、`test:feishu` (17/17)、`tsconfig.runtime.json`、独立沙箱 `nsh check` 与 `.nshpkg` 打包验签全数通过。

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
