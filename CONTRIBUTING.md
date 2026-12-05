# Contributing to Super-LOOI

## Open contributor program / 开放贡献者计划

**Super-LOOI welcomes and actively accepts community pull requests.** We want to build this project together with its users and contributors. Everyone is welcome, regardless of previous contributions or professional experience.

**Super-LOOI 明确欢迎并积极接受社区 PR。** 我们希望与用户和贡献者共同建设这个项目。无论你是否有开源贡献经验，都欢迎参与。

### What to contribute / 贡献方向

- Bug reports, feature requests, questions, experiments and design proposals / 缺陷反馈、功能建议、问题咨询、实验与设计提案。
- Agent runtime, voice, perception, model integrations, mobile UI, hardware and smart home integrations / Agent 运行时、语音、感知、模型接入、移动端 UI、硬件和智能家居。
- Documentation, translations, tests, device compatibility and developer experience / 文档、翻译、测试、设备兼容性与开发体验。

### How to participate / 如何参与

- [Open an issue](https://github.com/GrinZero/super-looi/issues/new/choose) or join an existing discussion. Ideas do not need to be fully developed before sharing. / 欢迎直接提出 Issue 或参与已有讨论，不必等到想法完全成熟。
- Fork the repository, create a branch and [open a PR](https://github.com/GrinZero/super-looi/pulls). Small fixes and improvements do not require a prior issue or maintainer approval. / Fork 仓库、创建分支并提交 PR。小型修复和改进无需提前创建 Issue 或获得维护者批准。
- For substantial features or architectural changes, early discussion is encouraged to reduce rework; draft PRs are welcome. / 较大的功能或架构调整建议提前讨论，以减少返工；欢迎提交 Draft PR。
- Explain what changed and why, link related issues when available, and describe relevant verification. If device testing is unavailable, say what remains unverified. / 说明改动及原因，关联已有 Issue，并提供相关验证结果；无法进行真机测试时，说明待验证内容。

### Our review commitments / 维护者承诺

- We review external PRs with the same criteria as maintainer PRs and actively work toward merging useful contributions. / 外部 PR 与维护者自己的 PR 采用相同评审标准，积极推动有价值的贡献合并。
- Acceptance is based on project fit, correctness, maintainability and relevant verification, not the contributor's identity or history. Contributions need not already be on the roadmap. / 依据项目契合度、正确性、可维护性及相关验证决定是否合并，不以贡献者身份或历史贡献为门槛，也不要求贡献必须已列入路线图。
- Review feedback should be actionable and distinguish merge-blocking concerns from optional suggestions. If a PR cannot be accepted, explain why and, where practical, offer a path forward. / Review 应提供可执行的反馈，区分阻塞合并的问题与非阻塞建议；无法接受时说明具体原因，并尽可能给出改进路径。
- We aim to acknowledge contributions promptly and avoid leaving PRs without a clear next step. Contributors are welcome to follow up on stalled reviews. / 尽快回应贡献，避免 PR 长期缺少明确下一步；欢迎贡献者主动跟进停滞的 Review。

### Growing with the project / 贡献者成长

Every contribution matters, including non-code contributions. Contributors who repeatedly demonstrate sound judgment and constructive collaboration may be invited to help triage issues, review PRs and maintain relevant modules. Responsibilities and repository access grow with demonstrated contributions and mutual agreement, rather than a fixed number of merged PRs.

每一份贡献都值得认可，包括非代码贡献。持续展现良好判断力与协作能力的贡献者，可以受邀参与 Issue 分类、PR Review 和相关模块维护。职责与仓库权限依据实际贡献和双方意愿逐步扩大，不设置机械的 PR 数量门槛。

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
| Agent | `agent`, `memory`, `tools`, `work-items` |
| Interaction | `realtime`, `voice`, `audio`, `vision` |
| Plugins | `plugin`, `im`, `mail`, `providers`, `updates` |
| Integrations | `feishu`, `github`, `gitlab`, `calendar`, `codex`, `agy`, `orca` |
| Hardware | `hardware`, `ble`, `home` |
| Client | `app`, `ios`, `android`, `ui` |
| Games | `werewolf` |
| Infrastructure | `runtime`, `scheduler`, `search`, `build`, `ci` |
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

## Local checks & commit format / 本地检查与提交规范

Run `pnpm lint`, `pnpm check:guards`, `pnpm check:arch`, `pnpm typecheck`, and `pnpm test` locally before opening a PR. Commit titles are checked by `.husky/commit-msg` using `type(scope): English summary` (<=100 ASCII chars, blank line before body).

## Existing issues / 历史 Issue

Normalize active project issues using their body and milestone as context. Preserve the original intent, body, discussion, labels and milestone. Prioritize open issues; leave closed historical issues unchanged unless there is a concrete reason to rename them.
