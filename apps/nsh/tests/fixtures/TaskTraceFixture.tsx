import { mount, signal, View } from "nsh";
import type { NativeObservation, NativeTask } from "../../generated/looi-runtime.js";
import { TasksSpaceView } from "../../ui/TasksSpaceView";
import { ActionButton } from "../../ui/Controls";
import { voiceToolTask } from "../../runtime/voice-tool-history";

const startedAt = 1_700_000_000_000;
const nodes: NativeObservation[] = [
  { traceId: "trace", spanId: "task", name: "agent.run", type: "agent", startedAt, attributes: {} },
  { traceId: "trace", spanId: "context", parentSpanId: "task", name: "agent.context", type: "span", startedAt, endedAt: startedAt + 1, attributes: {
    "langfuse.observation.input": { history: [{ role: "user", content: "获取当前准确的具体时间，精确到时分秒" }], systemPrompt: "真实系统指令", userPrompt: "我上一轮问了什么？" },
    "langfuse.observation.output": { historyMessages: 1 },
  } },
  { traceId: "trace", spanId: "model", parentSpanId: "task", name: "llm.chat", type: "generation", startedAt: startedAt + 2, attributes: { "langfuse.observation.model.name": "test-model", "langfuse.observation.metadata.stopReason": "stop", "langfuse.observation.input": { tools: [{ name: "web_search", parameters: { type: "object" } }] } } },
  { traceId: "trace", spanId: "search", parentSpanId: "model", name: "agent.tool.web_search", type: "tool", startedAt: startedAt + 3, attributes: { "langfuse.observation.input": { type: "provider_hosted" } } },
];
const initial: NativeTask = { id: "fixture-task", sessionId: "fixture-session", prompt: "我上一轮问了什么？", state: "running", createdAt: new Date(startedAt).toISOString(), updatedAt: new Date(startedAt).toISOString(), homeActions: [], steps: [], trace: { traceId: "trace", spanId: "task" }, observations: nodes };
const legacy: NativeTask = { ...initial, id: "legacy", prompt: "旧任务的请求", state: "failed", error: "[stage=write code=EIO] 写入失败", trace: undefined, observations: [], steps: [{ step: 1, phase: "tool_start", summary: "旧版步骤甲" }, { step: 1, phase: "tool_end", summary: "旧版步骤乙" }] };
const voiceTool = (spanId: string, offset: number, output: unknown): NativeObservation => ({
  traceId: "voice", spanId, name: "realtime.tool_call", type: "tool", startedAt: startedAt + offset, endedAt: startedAt + offset + 100,
  attributes: {
    "langfuse.observation.input": { name: "control_home_device", arguments: '{"target":{"name":"大厅台灯"},"brightness":255}' },
    "langfuse.observation.output": [{ type: "input_text", text: JSON.stringify(output) }],
  },
});
const voiceCalls = [
  voiceTool("brightness-failed", 900, { error: { stage: "tool.control_home_device", code: "INVALID_ARGUMENT", message: "expected integer, got string" } }),
  voiceTool("brightness-applied", 1350, { simulation: false, receipt: { status: "verified", readbacks: [{ kind: "device_state", value: { state: "on", attributes: { brightness: 255 } } }] } }),
];
const voiceTasks: NativeTask[] = voiceCalls.map(node => ({
  ...initial, ...voiceToolTask(node, "control_home_device"), observations: [
    { traceId: "voice", spanId: "voice-session", name: "voice.session", type: "span", startedAt, endedAt: startedAt + 1700, attributes: {} },
    { traceId: "voice", spanId: "voice-turn", parentSpanId: "voice-session", name: "realtime.user_turn", type: "span", startedAt, endedAt: startedAt + 600, attributes: { "langfuse.observation.metadata.turn": 1, "langfuse.observation.output": "把大厅台灯调到最亮" } },
    { traceId: "voice", spanId: "voice-reply", parentSpanId: "voice-turn", name: "realtime.response", type: "generation", startedAt: startedAt + 620, endedAt: startedAt + 910, attributes: {} },
    { traceId: "voice", spanId: "voice-turn-two", parentSpanId: "voice-session", name: "realtime.user_turn", type: "span", startedAt: startedAt + 930, endedAt: startedAt + 1010, attributes: { "langfuse.observation.metadata.turn": 2, "langfuse.observation.output": "再试一次" } },
    { traceId: "voice", spanId: "voice-retry", parentSpanId: "voice-turn-two", name: "realtime.response", type: "generation", startedAt: startedAt + 1020, endedAt: startedAt + 1360, attributes: {} },
    ...voiceCalls.map((call, index) => ({ ...call, parentSpanId: index === 0 ? "voice-reply" : "voice-retry" })),
  ],
}));
const history = Array.from({ length: 7 }, (_, index) => ({ ...initial, id: `history-${index}`, prompt: `历史任务 ${index + 1}`, state: "succeeded" }));

function Fixture() {
  const task = signal(initial);
  const offset = signal(0);
  const searchQuery = signal("");
  const statusFilter = signal<
    "all" | "active" | "succeeded" | "failed" | "cancelled" | "needs_selection" | "unknown"
  >("all");
  const selected = signal<string | undefined>(initial.id);
  const allItems = () => [task(), ...voiceTasks, ...history, legacy];
  const filteredItems = () => {
    const query = searchQuery().trim().toLowerCase();
    const status = statusFilter();
    return allItems().filter((item) => {
      if (status !== "all") {
        if (status === "active") {
          if (!["queued", "running", "awaiting_approval", "awaiting_input", "cancelling"].includes(item.state)) {
            return false;
          }
        } else if (item.state !== status) {
          return false;
        }
      }
      if (query) {
        const haystack = `${item.id} ${item.prompt} ${item.voiceToolName ?? ""}`.toLowerCase();
        if (!haystack.includes(query)) return false;
      }
      return true;
    });
  };
  const items = () => filteredItems().slice(offset(), offset() + 10);
  const store = {
    task: () => allItems().find(item => item.id === selected()),
    tasks: () => ({ items: items(), offset: offset(), total: filteredItems().length }),
    taskSearchQuery: () => searchQuery(),
    setTaskSearchQuery: (next: string) => { searchQuery.set(next); offset.set(0); },
    taskStatusFilter: () => statusFilter(),
    setTaskStatusFilter: (
      next: "all" | "active" | "succeeded" | "failed" | "cancelled" | "needs_selection" | "unknown",
    ) => { statusFilter.set(next); offset.set(0); },
    clearTaskFilters: () => { searchQuery.set(""); statusFilter.set("all"); offset.set(0); },
    inspectTask: (id: string) => { selected.set(id); },
    closeTask: () => { selected.set(undefined); },
    refreshTasks: (next: number) => { offset.set(next); selected.set(items()[0]?.id); },
    shellOutput: () => ({ taskId: initial.id, callId: "command", command: "pwd", text: "实时命令输出", status: "" }),
    copyTaskTrace: async (taskId: string) =>
      taskId === "legacy"
        ? {
            kind: "warning" as const,
            title: "Trace 体积超出剪贴板上限",
            detail: "诊断包大小 800.0 KB（剪贴板上限 512.0 KB），未截断数据；请点击「导出到工作区」保存完整 JSON。",
          }
        : {
            kind: "success" as const,
            title: "已复制完整 Trace",
            detail: "2.4 KB · 4 条观测记录",
          },
    exportTaskTraceFile: async (taskId: string) => ({
      kind: "success" as const,
      title: "已导出到工作区",
      detail: `/workspace/.looi-traces/${taskId}-2026-12-06.json（2.4 KB · 4 条观测记录）`,
    }),
  };
  return (
    <View class="flex-1 p-4 gap-4">
      <If when={selected() === initial.id}><View class="flex-row gap-2">
        <ActionButton testID="finish-search" label="完成搜索" onPress={() => task.set({
          ...task(),
          state: "succeeded",
          result: { answer: "这是最终回答。", executions: [{ callId: "command", command: "pwd", stdout: "/fixture/project", exitCode: 0, signal: null, timedOut: false, aborted: false }] },
          observations: nodes.map(node => node.spanId === "search" ? { ...node, endedAt: startedAt + 200, attributes: { ...node.attributes, "langfuse.observation.output": { status: "completed", action: { type: "search", queries: ["真实搜索词"] } } } } : node.spanId === "model" ? { ...node, endedAt: startedAt + 20, attributes: { ...node.attributes, "langfuse.observation.completion_start_time": startedAt + 9, "langfuse.observation.output": [{ type: "text", text: "调用搜索完成。" }] } } : node),
        })} />
      </View></If>
      <TasksSpaceView store={store} />
    </View>
  );
}
mount(Fixture);
