# Contributing to Super-LOOI

## Issue titles / Issue 标题

Use `type(scope): description` for project issues. 中文和英文均可。

Examples:

- `feat(feishu): 支持消息接收 Reaction 反馈`
- `bug(feishu): App 扫码绑定无法打开授权页`
- `research(app): 验证 iOS 与 Android 全天候运行边界`
- `test(werewolf): 验证本机整局 E2E 流程`
- `perf(audio): Reduce audio capture latency`

### Type

| Type | 用途 / Purpose |
| --- | --- |
| `feat` | 新功能 / New capability |
| `bug` | 已存在的缺陷 / Existing defect |
| `enhance` | 已有功能增强 / Improvement |
| `refactor` | 代码或架构重构 / Restructuring |
| `perf` | 性能优化 / Performance |
| `research` | 技术调研、可行性验证 / Investigation |
| `test` | 测试、E2E、真机验收 / Verification |
| `docs` | 文档 / Documentation |
| `chore` | 工程维护 / Maintenance |
| `security` | 安全问题 / Security |
| `question` | 用户咨询 / Question |
| `discussion` | 设计讨论 / Discussion |

Use `bug` for an issue describing a defect, rather than `fix` (which describes an implemented change).

### Scope

Use the most specific owning module. The initial vocabulary is:

| Area | Scopes |
| --- | --- |
| Agent | `agent`, `memory`, `tools` |
| Interaction | `realtime`, `voice`, `audio`, `vision` |
| Plugins | `plugin`, `im`, `mail` |
| Integrations | `feishu`, `slack`, `gmail`, `codex` |
| Hardware | `hardware`, `ble`, `homekit` |
| Client | `app`, `ios`, `android`, `ui` |
| Games | `werewolf` |
| Infrastructure | `runtime`, `scheduler`, `build`, `ci` |
| Governance | `repo` |

This list is a vocabulary, not a closed allowlist: new scopes may be used when an actual module warrants one. Prefer existing scopes over synonyms. Use lowercase ASCII letters, digits and hyphens, beginning with a letter.

### Description

- Use a concise, specific problem or outcome in Chinese or English.
- Keep titles within 80 characters where practical; move reproduction details and acceptance criteria to the body.
- One issue should have one primary goal.
- Do not add emoji, priority, assignee or release prefixes. Use labels, assignees and milestones for those attributes.
- Avoid vague descriptions such as "优化一下" or "Fix issues".

The title checker comments on invalid formats without closing issues. Maintainers may normalize titles without translating the contributor's language or changing the original intent. For unrelated or off-topic issues, use normal triage rather than inventing a module.

## Issue body / Issue 正文

Use the matching issue form when possible. Bug reports should include actual and expected behavior, reproduction steps and environment. Feature requests should state the use case, desired outcome and acceptance criteria. Research issues should identify the question, expected evidence and deliverable. For other issue types, state the objective and how completion can be verified.

## Existing issues / 历史 Issue

Normalize active project issues using their body and milestone as context. Preserve the original intent, body, discussion, labels and milestone. Prioritize open issues; leave closed historical issues unchanged unless there is a concrete reason to rename them.
