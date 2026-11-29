# 飞书一键扫码绑定（One-Click QR Binding）方案

## 1. 背景与协议事实

当前 Super LOOI 飞书连接器插件需要用户手动打开飞书开放平台创建企业自建应用、开启机器人能力、逐项勾选权限、配置长连接并复制 `App ID` 与 `App Secret`。

飞书与 Lark 开放平台均直接提供基于 RFC 8628（OAuth 2.0 Device Authorization Grant）的 `PersonalAgent` 一键创建并绑定协议：

- **域名与端点**：
  - 中国版飞书：`POST https://accounts.feishu.cn/oauth/v1/app/registration`
  - 国际版 Lark：`POST https://accounts.larksuite.com/oauth/v1/app/registration`
- **请求编码**：`application/x-www-form-urlencoded`
- **阶段 1（`action=begin`）**：
  - 参数：`action=begin&archetype=PersonalAgent&auth_method=client_secret&request_user_info=open_id`
  - 返回：`device_code`、`user_code`、`verification_uri_complete`、`interval`（默认 5 秒）、`expires_in` / `expire_in`（实测 3600 秒，未返回时回退 600 秒）
  - 链接装饰：在 `verification_uri_complete` 追加 `from=sdk&tp=sdk&source=super-looi&name=LOOI`，在飞书创建确认页预填机器人名称。
- **阶段 2（`action=poll`）**：
  - 参数：`action=poll&device_code=<device_code>`
  - **关键协议细节**：`authorization_pending` 与 `slow_down` 以 HTTP 400 + JSON 返回，因此必须在判断 `response.ok` 之前优先解析 JSON；收到 `slow_down` 时将轮询间隔增加 5 秒。
  - **跨区自动纠正**：若用户选错服务版本但实际用另一端账号扫码，响应 `user_info.tenant_brand`（`"lark"` 或 `"feishu"`）会提示切换目标域名并立即重查一次，切换后凭据落库至实际区域。
  - **终止态**：成功返回 `client_id`、`client_secret`、`user_info.open_id`；拒绝返回 `access_denied`；过期返回 `expired_token`。

---

## 2. 模块边界与复杂度权衡

1. **零新增第三方依赖**：复用项目内原生 `fetch`、`URL`、`URLSearchParams` 与现有无依赖纯 TS QR 矩阵绘制器，适配移动端 QuickJS 运行时，且不依赖开发机进程或中转服务。
2. **拆出独立 `runtime/registration.ts`**：`FeishuClient` 面向已配置的租户 OpenAPI（`open.feishu.cn` + `tenant_access_token`），而注册设备流面向 `accounts.feishu.cn` / `accounts.larksuite.com` 且在拿到凭据前无 `appId`/`appSecret`。将无状态协议调用与 `FeishuRegistrationRunner` 状态机收敛于 `runtime/registration.ts`，与 `FeishuClient` 解耦。
3. **共享 `<QrCodeCanvas />`**：将 `apps/nsh/plugins/werewolf-judge/ui/QrCodeCanvas.tsx` 提升至 `apps/nsh/ui/QrCodeCanvas.tsx`，避免复制 ISO/IEC 18004 矩阵编码与点击放大 `Dialog`；并将编码容量从 Version 6（134 字节）扩展至 Version 9 Level L（230 字节），支持约 140–170 字节的带参飞书注册链接。

---

## 3. 安全与生命周期不变量

1. **零敏感信息入快照与 SQLite**：`device_code` 仅驻留内存轮询循环；`client_secret` 获取后仅写入 `ctx.secrets`（Rust `CredentialVault` `plugin.feishu` 槽位）并同步触发 `FeishuClient` 脱敏，`FeishuPluginState` 仅暴露 `hasAppSecret` 与 `userCode`。
2. **后台非阻塞与并发互斥**：`begin_registration` 拿到二维码链接后立即返回 `pending` 状态解除界面 `busy()`；`onAuthorized` 通过 `lifecycleQueue` 串行落盘并启动 `connectConfigured()`；执行 `stop()`、`cancel_registration`、`save_credentials` 或 `clear_credentials` 时立刻自增 epoch、中止 `AbortController` 并清理定时器。
3. **前台唤醒与网络容错**：同一手机跳转飞书 App 确认返回后，`onAppForegroundChange(true)` 立即唤醒轮询定时器完成检出；后台切换期间允许最多 5 次连续瞬时网络失败重试，超过后保留原始 `ERR_FEISHU_NETWORK` 阶段与错误码暴露给界面。

---

## 4. UI 布局与动效清单（`FeishuSettingsView`）

- **左栏（连接与一键绑定）**：
  - 顶部连接状态头：机器人名称、状态点/文案、已绑定时显示 `appId · 服务版本` 与 `测试连接 / 重新连接 / 清除凭据`。
  - 主路径「扫码一键绑定」：服务版本选择器；空闲/成功态展示主按钮「扫码一键绑定飞书 / Lark」；`starting` 态复用 `<LoadingIndicator />`；`pending` 态展示 `<QrCodeCanvas />`（支持点击放大弹窗）、等待指示与「打开链接 / 复制链接 / 取消」操作行（及等宽授权码）；`expired` / `denied` / `error` 态展示结构化诊断框与「重新生成二维码」。
  - 折叠区「手动配置 App ID / App Secret」：默认折叠，展开后保留原有 `App ID`、`App Secret` 输入框、「保存并连接」及 3 步开放平台配置指南。
- **动效降级**：所有颜色仅取 `theme.json` 语义令牌；触发按钮 `min-h-11`；`Dialog` 与 `<LoadingIndicator />` 遵循 `reduceMotion()`。
