# Super-LOOI 离线评估集（Offline Evaluation Suites）

本目录保存受 Git 版本控制的黄金评估集与脱敏回放磁带（Replay Cassette），直接驱动真实生产模块（非简化 Mock 逻辑），支持零 API 成本确定性回放、真实模型多轮采样统计与 A/B 显著性对比。

## 目录结构

- `datasets/`：5 大核心能力套件的 JSONL 黄金样本（当前共 80 条，中英双语 + 对抗/边界用例）：
  - `voice-memory.jsonl` — 语音旁路记忆提取、精准 `replace`/`remove` 编号纠错、防误记与防注入（18 条）
  - `post-turn-followup.jsonl` — 回合后 4 道门禁短路与异步跟进精确抽取（16 条）
  - `memory-dream.jsonl` — 夜间记忆合并整理、克制性 SHA-256 检验、断链修复与防幻觉（10 条）
  - `agent-trajectory.jsonl` — `PiAgentExecutor` 沙箱多步执行、反假成功、错误透明性、审批拒绝与 Prompt Cache 工具前缀稳定（16 条）
  - `voice-intent.jsonl` — 真实语音系统提示词 + 真实语音工具 + 模拟世界终态校验 + 口语卫生（20 条）
- `cassettes/golden-replay.json`：脱敏确定性回放磁带，保证 `pnpm eval replay` 在无外网/无密钥下 100% 复现闭环
- `runs/`：本地评测报告产出目录（已加入 `.gitignore`）

## 常用命令

```bash
# 1. 校验全部数据集格式与 PII/密钥隐私风险
pnpm eval:validate

# 2. 全量离线确定性回放（含真实工具执行与世界终态断言）
pnpm eval:replay

# 3. 跑单套件并生成离线交互式 HTML 看板 + Markdown 报告
pnpm eval run --mode replay --suite voice-intent --md evals/runs/vi.md --html evals/runs/vi.html

# 4. 接真实模型做 3 轮采样（计算 pass@k、pass^k、Wilson 95% CI）并录制磁带
pnpm eval run --mode live --trials 3 --suite voice-memory --record evals/runs/new-cassette.json --json evals/runs/cand.json

# 5. A/B 回归对比（Exact McNemar 显著性检验 + Paired Bootstrap CI + 门禁阻断）
pnpm eval compare --baseline evals/runs/base.json --candidate evals/runs/cand.json --md evals/runs/diff.md

# 6. 将真机/模拟器导出的 TaskTraceExporter JSON 蒸馏为新样本草稿（自带 PII 扫描）
pnpm eval distill --trace .looi-traces/task_xxx.json --out evals/datasets/draft.jsonl

# 7. 运行现有五大确定性性能评估脚本
pnpm eval:perf
```

## 相关文档

- 平台架构与设计权衡：[离线评估体系方案](../docs/plans/offline-eval-platform-plan.md)
- 五大性能基线与优化：[性能优化与评估集方案](../docs/plans/perf-100x-optimization-and-evals.md)
