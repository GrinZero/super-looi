# 日历聚合插件（Calendar Plugin）与宿主 API v5 实施方案

## 1. 背景与目标

在 Super LOOI 中以可选一等插件形态引入统一日历聚合插件（`calendar`），由 App 直接连接各日历服务与手机本机系统日历（不依赖开发机进程或外部中转服务器），实现以下核心能力：

1. **五类日历源统一聚合与读写**：
   - **系统日历（System）**：通过宿主 API v5 暴露的薄原生桥接 `CalendarHost`（iOS `EventKit` / Android `CalendarContract`）读写手机系统及已挂载的第三方日历。
   - **Google Calendar**：直连 REST API v3 + OAuth 2.0 PKCE 授权与令牌自动续期。
   - **飞书 / Lark Calendar**：直连 Calendar v4 OpenAPI + User OAuth（个人主日历读写与 RSVP）；支持安全复用 `connector.feishu` 应用身份发起用户授权（不暴露 `appSecret`），也支持在日历插件内独立配置飞书应用。
   - **CalDAV（RFC 4791）**：一套标准 WebDAV + iCalendar 实现覆盖 **iCloud、Nextcloud、Fastmail、QQ 邮箱、网易 163 邮箱、Synology** 及其他自托管 CalDAV 服务，内置服务商预设与 `.well-known/caldav` 自动发现。
   - **ICS / `webcal://` 订阅源**：只读 HTTP 订阅（覆盖节假日、课表、外部共享日历），支持 `ETag` / `Last-Modified` 条件缓存，与 CalDAV 共用零依赖 RFC 5545 解析引擎。
2. **双环 AI 能力与会前主动语音提醒**：
   - 实时语音工具（快速查日程、跨源空闲检测 Free/Busy、快速新建、拉起全屏日历舞台）与后台 Task 工具（完整 CRUD 与会议回复 RSVP），配套 `SKILL.md` 与 `ContextSlice` 近期日程注入。
   - 写操作严格遵循全局 `approvalMode`（`ask` / `local_auto` / `yolo`）并在 `check_only` 定时调度策略下拒绝写入。
   - 单定时器会前主动语音提醒（支持提前 5 / 10 / 15 / 30 分钟与去重），严格遵守全局勿扰时段（`ctx.ai.isQuietHoursNow()`）。
3. **双界面体验**：
   - **插件设置页（`SettingsView`）**：横屏双栏独立滚动，左栏管理多日历源、OAuth / 凭据配置与会前提醒策略，右栏配置子日历勾选、默认写入目标、聚合议程预览、快速新建与单源错误诊断。
   - **全屏 Stage 日历舞台（`StageCanvas` / `StageCapsule` / `StageCompanion` / `StageDrawer`）**：采用 OLED 深色舞台 Token（`split_left` 左伴随表情与下场倒计时 + 右今日/7 日聚合时间轴 + 抽屉式详情/RSVP/删除）。

---

## 2. 宿主微内核 v5 扩展与服务契约

| 扩展点 | 变更范围 | 边界说明 |
| --- | --- | --- |
| `apps/nsh/nsh.json` | HTTP 方法白名单放行 `PUT`、`PATCH`、`DELETE`、`HEAD`、`OPTIONS`、`PROPFIND`、`REPORT` | 让 Google REST、飞书 Calendar v4 与 CalDAV/ICS 直接走 NSH 原生 `fetch` |
| 插件内核 API v5 | `HOST_PLUGIN_API_VERSION = 5`、新增 `calendar.system` 权限与 `ctx.calendar` | 通过 `SystemCalendarBroker` 桥接，旧宿主或桌面测试环境自动呈现 `"unavailable"` |
| `CalendarHost` 原生桥接 | `apps/nsh/src/calendar_native/` + `CalendarNative.m`（iOS EventKit）+ `CalendarBridge.java`（Android CalendarContract） | 最小化读写系统日历，统一以 `[stage=... code=...] reason` 返回原生权限与执行错误 |
| `connector.feishu` v1.1.0 | `getAppIdentity()`、`exchangeUserOAuthCode()`、`refreshUserOAuthToken()` | 在飞书插件进程边界内完成用户态令牌换取与刷新，防止 `appSecret` 跨插件泄露 |
| `calendar.hub` v1.0.0 | 日历插件向 DAG 服务注册表导出 `CalendarHubService` | 供其他插件按需查询日程、检测空闲或刷新同步 |

---

## 3. 日历适配器与安全隔离设计

| 适配器 | 协议与端点 | 凭据存储边界（`ctx.secrets`） | 写入与失败语义 |
| --- | --- | --- | --- |
| `system` | `ctx.calendar`（EventKit / CalendarContract） | 无密文 | 遵循系统权限；桌面返回 `ERR_SYSTEM_CALENDAR_UNAVAILABLE` |
| `google` | Calendar API v3 + OAuth 2.0 PKCE | `clientSecret?`、`accessToken`、`refreshToken` | 支持 CRUD 与 RSVP；401/403 触发刷新或明确标为 `reauth_required` |
| `feishu` | Calendar v4 + Authen v2 User OAuth | 独立模式存 `appSecret`；用户态存 `userAccessToken` / `userRefreshToken` | 支持个人主日历 CRUD 与 RSVP；透传飞书权限缺失错误码 |
| `caldav` | RFC 4791 (`PROPFIND` / `REPORT` / `PUT` / `DELETE`) | 应用专用密码 `password` | 基于 `ETag` (`If-Match` / `If-None-Match`) 乐观并发控制 |
| `ics` | HTTP GET (`webcal://` -> `https://`) | 无（私有 URL 不外泄至未脱敏日志） | 严格只读，写入返回 `ERR_CALENDAR_READ_ONLY` |

- **局部容错与错误透传**：`CalendarHub` 通过 `Promise.allSettled` 并发同步多个已启用日历源；单源失败时记录精确 `{ sourceId, sourceName, provider, stage, code, reason }` 并继续展示其余健康日历源的日程。
- **OAuth 双通路回调**：支持通过 `ctx.lan.openRoom` 打开本地回环回调页，同时支持桌面/跨机扫码（`QrCodeCanvas`）及在移动端切换浏览器导致端口挂起后手动粘贴回调 URL 或授权码。

---

## 4. 模块与文件布局（单文件均控制在 500 行以内）

```text
apps/nsh/plugins/calendar/
├── manifest.ts                   # 清单：id="calendar", minHostApiVersion=5, category="productivity", provides=["calendar.hub"]
├── contracts.ts                  # 状态快照、命令契约、源配置与 CalendarHubService 接口
├── runtime/
│   ├── ical.ts                   # 零依赖 RFC 5545 解析/展开（RRULE/EXDATE/TZID/全天）与 VEVENT 序列化
│   ├── xml.ts                    # 零依赖 WebDAV/CalDAV XML 解析与请求构建
│   ├── oauth-loopback.ts         # PKCE + LanRoom 本地回调 + 手动粘贴回调兜底
│   ├── providers/
│   │   ├── types.ts              # CalendarProvider 统一接口与错误类型
│   │   ├── system.ts             # 系统日历适配器
│   │   ├── google.ts             # Google Calendar v3 + OAuth 适配器
│   │   ├── feishu.ts             # 飞书 / Lark Calendar v4 + User OAuth 适配器
│   │   ├── caldav.ts             # CalDAV (RFC 4791) + 常见服务商预设
│   │   └── ics.ts                # ICS / webcal 只读订阅适配器
│   ├── hub.ts                    # 多源并发聚合、局部容错、Free/Busy 空闲计算、默认写入路由
│   ├── reminder.ts               # 会前主动语音提醒单定时器与勿扰门控
│   ├── tools.ts                  # 语音/Task 工具、SKILL.md、ContextSlice 与策略拦截
│   └── index.ts                  # CalendarPlugin 主编排、DAG 服务与 Stage 租约管理
└── ui/
    ├── index.ts                  # UI 模块导出（SettingsView + Stage 四槽位）
    ├── logo.png                  # 144x144 RGBA 插件图标
    ├── SourceListPanel.tsx       # 设置页左栏：日历源管理、提醒配置与全屏舞台入口
    ├── SourceEditorDialog.tsx    # 新增/编辑日历源与 OAuth 引导弹窗
    ├── AgendaPreviewPanel.tsx    # 设置页右栏：子日历开关、默认写入、诊断与议程预览
    ├── SettingsView.tsx          # 横屏双栏独立滚动主设置页
    ├── StageChrome.tsx           # 舞台胶囊、左栏伴随日程与右抽屉详情（含 RSVP/删除）
    └── StageCanvas.tsx           # OLED 深色全屏舞台时间轴画布（今日 / 未来 7 天）
```

---

## 5. 验证策略

1. **宿主 Rust 原生桥接测试**：`cargo test --manifest-path apps/nsh/Cargo.toml calendar_native`
2. **Android 插件与清单合并测试**：`pnpm --filter @super-looi/nsh test:plugins`
3. **日历插件全链路离线单测**：`pnpm --filter @super-looi/nsh test:calendar`（覆盖 RFC 5545 `RRULE`/`TZID`/序列化、WebDAV XML、5 类适配器、局部容错、Free/Busy、秘密隔离、会前提醒与勿扰门控、审批策略、Stage 状态机）
4. **全仓回归、类型检查与构建**：`pnpm --filter @super-looi/nsh test:plugin-host`、`pnpm --filter @super-looi/nsh test:feishu`、`pnpm --filter @super-looi/nsh test:agent-runtime`、`pnpm --filter @super-looi/nsh typecheck`、`pnpm --filter @super-looi/nsh build`
5. **插件签名打包验证**：通过 `apps/nsh/scripts/package-plugin.ts` 编译并校验 `calendar.nshpkg` 与 `manifest.json`
6. **真机联调清单**：写入 `todo.md` 跟踪 iOS EventKit、Android CalendarContract、真实 Google / Feishu / CalDAV / ICS 账号与横屏舞台视觉验收
