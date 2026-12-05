# ChatGPT Pro 两步一次性模型配置引导计划

## 目标与凭据分工
- 在 **模型** 工作区提供一次性两步引导，面向 ChatGPT Pro 订阅用户打通文本模型、Realtime（实时语音）和决策模型：
  1. **第一步（文本模型 · ChatGPT OAuth）**：使用现有 `Sign in with ChatGPT` OAuth（开放授权）登录 `vault("model").credentials.openai`，用订阅额度驱动文本对话；已连接后自动进入第二步。
  2. **第二步（Realtime 语音 + 决策模型 · OpenAI API Key）**：引导用户前往 `platform.openai.com` Billing（账单）用同邮箱绑定组织领取每月赠送 API 额度并创建 API Key，粘贴一次并完成在线连通性校验后，同时激活：
     - 语音模型：切换至 `openai` 并写入 `vault("voice")`；
     - 决策模型：切换至 `openai`（`gpt-6-luna`）并写入 `vault("decision")`。
- **共存不变量**：第二步写入语音与决策密钥时严禁覆盖第一步写入 `vault("model").credentials.openai` 的 OAuth 凭据；同时在 `DecisionModels` 中补齐对 `vault("model").credentials.openai`（仅当 `type === "api_key"`，严禁读取 `type === "oauth"` 令牌）的兜底复用，与 `VoiceCredentialStore` 保持一致。

## 模块边界
- [`apps/nsh/runtime/openai-setup.ts`](../../apps/nsh/runtime/openai-setup.ts)：官方地址常量、`verifyOpenAiApiKey`（保留阶段、底层错误码与脱敏后的真实原因）以及默认激活目标计算 `resolveOpenAiSetupTargets`。
- [`apps/nsh/runtime/decision.ts`](../../apps/nsh/runtime/decision.ts)：补齐 `resolveModelVaultOpenAiKey` 兜底（严格限定 `api_key` 类型）。
- [`apps/nsh/store.ts`](../../apps/nsh/store.ts)：聚合方法 `configureOpenAiProApiServices`，并使文本密钥变更同步刷新决策快照。
- [`apps/nsh/ui/OpenAiSetupGuide.tsx`](../../apps/nsh/ui/OpenAiSetupGuide.tsx)、[`apps/nsh/ui/ManagementShell.tsx`](../../apps/nsh/ui/ManagementShell.tsx)、[`apps/nsh/ui/ModelsSpaceView.tsx`](../../apps/nsh/ui/ModelsSpaceView.tsx)：在「模型」顶栏与 `OpenAI / ChatGPT` 面板提供入口（文本、语音、决策三项均配置完成后自动隐藏，主舞台保持纯正桌宠沉浸感）。

## 验收标准
1. 单独在模型库配置 OpenAI `api_key` 后，`DecisionModels` 状态变为就绪且可直接执行 `decide`；文本使用 ChatGPT `oauth` 令牌时不会误流入 `DecisionModels`。
2. 两步引导完成后，`vault("model")` 仍保留 `oauth` 凭据，同时语音与决策均已切换至 OpenAI 且立即可用。
3. 校验失败时保留 `stage`（validate / request / response）、底层错误码（如 `401` / `429` / `insufficient_quota` / `ETIMEDOUT` / 网络错误码）与脱敏后的原因。
4. `pnpm test:openai-setup`、`pnpm test:plugin-host`、`pnpm test:voice-runtime`、`pnpm typecheck` 与 NSH Rust 无头 UI 测试全部通过。
