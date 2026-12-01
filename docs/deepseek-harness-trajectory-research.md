# DeepSeek Harness 的执行轨迹与 LOOI 任务记录

DeepSeek Harness 把两种阅读方式放在同一段会话里。聊天中可以扫一眼“读了哪个文件、改了几行”，开发者视图 Trajectory（执行轨迹）则可以追到“第几轮的哪个模型请求触发了这次调用、传了什么、拿到了什么”。对 LOOI 的小重构，最值得借鉴的是后者的调用归属，以及前者把动作和结果压在一行的写法。[官方交互演示](https://www.deepseek.com/zh/harness/) · [官方轨迹界面截图](https://www.deepseek.com/harness/images/feat-trace-zh.webp)

## 一次调用如何变成一行

本次核对的上游提交是 `841f76d`。Harness 的 Session（会话）按序保存事件，每条有序号、时间、类型和数据。Trajectory 从这个事件序列生成界面，重开历史时能重建轮次、步骤和调用；同仓库的实验插件 Timeline 则记录智能体维护的任务计划及完成度。LOOI 的“执行过程”对应前者。[会话事件结构](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/docs/subsystems/session.md) · [轨迹的数据来源](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-trajectory/README.zh.md) · [Timeline 的任务树](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/experimental/timeline/README.md)

以官网演示中的两次文件读取为例。它们属于同一轮，工具都叫 `read`，目标分别是 `nav-a.md` 和 `nav-b.md`。列表在两行里分别显示参数和返回摘要。在这类并行场景中，“同一轮”回答任务归属，“同一个调用 ID”才决定哪个结果对应哪个请求。[官网开发者工具演示](https://www.deepseek.com/zh/harness/) · [工具事件映射源码](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-trajectory/src/client/trajectory-tool-definition.ts)

| 阅读时的问题 | Harness 的做法 |
| --- | --- |
| 为什么会出现这次调用？ | 按用户轮次和模型步骤组织记录。本步的用户输入、上下文和提示词变化放在请求分隔行与助手输出之前。轮次、调用、子调用可分别折叠。[轨迹说明](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-trajectory/README.zh.md) |
| 哪个工具在等，哪个已经返回？ | 持久化的 `tool/call` 建立调用记录，配对的 `tool/result` 补入结果。程序内发起的子调用按显式父子调用 ID 嵌套。模型生成结束、工具返回、整轮结束各有自己的状态。[工具映射](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-trajectory/src/client/trajectory-tool-definition.ts) · [请求状态说明](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-trajectory/README.zh.md) |
| 一眼能读到什么？ | 表格用短标签区分用户、系统、上下文、助手、工具。用户用主题主色，上下文用绿，助手用紫，工具用琥珀色，子工具沿用较淡的琥珀色。工具行同时放入请求摘要、箭头和结果摘要，失败结果另标红。因此两次同名工具仍可通过目标和结果区分。[表格渲染](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-trajectory/src/client/TrajectoryTable.tsx#L3092-L3160) · [标签配色](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-trajectory/src/client/TrajectoryTable.module.css#L613-L719) |
| 点开后能查什么？ | 工具详情提供参数、结果、Schema（参数结构定义）与计时；助手行可查输出和用量，所属步骤的输入与上下文各有独立记录。成功调用的实时原始值按活跃会话保存在内存，历史可看的渲染结果另有来源。这一区别在需要重启后排障的产品中很重要。[检查器与历史数据说明](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-trajectory/README.zh.md) |
| 时间花在哪里？ | 顶部概览把调用投到同一时间轴，重叠区间可见。模型条在数据齐备时区分首个 token 等待时间与后续生成时间。尚在执行的调用只画开始标记。选中时间区间可以缩小下方表格的范围。[时间概览](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-trajectory/src/client/TrajectoryTimeline.tsx) · [时间条样式](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-trajectory/src/client/TrajectoryTimeline.module.css#L175-L220) |

## LOOI 的数据够不够

LOOI 已用 SQLite 按 `spanId` 保存每段调用，同一调用结束时更新原记录。后台任务的工具通过 `callId` 配对开始和结束事件；创建工具节点时优先关联当前模型调用，缺少该关联时挂到任务根。界面按 `parentSpanId` 排子树，同级再按开始时间排序。因此已有数据能表达“哪次请求调用了哪个工具”，也能诚实呈现只知道任务归属的工具。[SQLite 存储](../packages/looi-runtime/src/storage/sqlite.ts) · [后台任务执行器](../packages/looi-runtime/src/agent/core/pi-task-runner.ts) · [调用树](../apps/nsh/ui/task-trace-model.ts)

| 当前看见的现象 | 实现中的原因 | 对阅读的影响 |
| --- | --- | --- |
| 点进一条语音直调记录，也能看到同会话的其他调用 | 详情按整个 `traceId` 读取，页面对全部节点建树，只用“当前任务”标签标出选中节点 | 同一段语音两次调灯时，读者得先找到自己点的是哪一次。[详情读取](../apps/nsh/runtime/agent/history.ts) · [执行过程界面](../apps/nsh/ui/TaskTraceView.tsx) |
| 两条语音工具行都叫“语音工具调用”，预览都是 `control_home_device` | 标题取节点类型，预览只取工具名。已有解析函数实际上能取出设备名、回读值、失败阶段和错误码 | 现有样例里一条返回 `INVALID_ARGUMENT`，另一条回读亮度 255。折叠行能看到失败或结束，但看不出失败原因和实际效果。[预览规则](../apps/nsh/ui/task-trace-model.ts) · [回执解析](../apps/nsh/runtime/voice-tool-history.ts) · [两条调用的样例](../apps/nsh/tests/fixtures/TaskTraceFixture.tsx) |
| 模型行预览常常只有模型名，普通工具行常常只有输入 | 模型预览直接取模型名，普通节点从错误消息、输入、输出中取第一个可用值；工具的结构化失败还可能位于输出中 | 查“模型接下来做了什么”和“工具返回了什么”通常都要展开。页面已经有输入消息、输出、用量与原始数据，可继续用作详情。[摘要选择](../apps/nsh/ui/task-trace-model.ts) · [展开内容](../apps/nsh/ui/TaskTraceView.tsx) |

## 建议的小重构

1. **以选中的任务为阅读起点。** 进入“执行过程”优先展示任务根及其后代。若任务来自一段语音，顶部保留可展开的上级路径，方便追到触发它的语音响应，也能主动查看同会话调用。复用已取回的节点与父子关系即可；主要成本在于区分两种历史数据：只有部分节点时展示仍可定位的调用，完全没有调用记录时沿用已有步骤。
2. **让折叠行回答“做了什么，结果怎样”。** 在现有调用树上给模型、工具、上下文使用稳定的带文字色签，结果另用状态文字表示。语音工具优先显示设备目标及回读值或错误码；搜索显示查询词及已记录状态；模型显示本次实际输出的一句摘要或工具调用，模型名、耗时放次要位置。普通工具保留已有通用展示。维护成本集中在少数已知工具的字段映射。
3. **用已有样例判断改动是否值得。** 针对同名调灯记录，列表应能直接读出下列两种结果；展开失败行可查失败阶段 `tool.control_home_device`、错误码 `INVALID_ARGUMENT`、原始原因 `expected integer, got string` 及完整参数。这里的“已验证”来自设备回执的 `verified` 和 `readback`，单有调用结束时间只能写“已结束”。[样例数据](../apps/nsh/tests/fixtures/TaskTraceFixture.tsx) · [回执状态含义](../apps/nsh/runtime/voice-tool-history.ts)

| 类型 | 折叠行示意 | 结果 |
| --- | --- | --- |
| 工具 | 大厅台灯 · 设置亮度 255 → 参数类型错误（`INVALID_ARGUMENT`） | 失败 |
| 工具 | 大厅台灯 · 设置亮度 255 → 设备回读 255 | 已验证 |

可缩放时间轴适合回答并行与延迟问题，移植到横屏手机要额外解决触控缩放、滚动和条形选中。当前两个问题是调用归属和结果可读性，修改现有“执行过程”的节点选择与摘要即可覆盖。官网演示和固定提交可复核 Harness 的行为，LOOI 示例取自仓库测试数据。
