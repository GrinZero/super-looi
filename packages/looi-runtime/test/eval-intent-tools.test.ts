import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import {
  createAssistantMessageEventStream,
  getCurrentTools,
  resolveTranscript,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
  type StreamFn,
} from "@earendil-works/pi-ai";
import { PiAgentExecutor } from "../src/agent/core/pi-executor.js";
import { applySmallModelToolSelection, type TieredRunnerDeps } from "../src/agent/core/tiered-runner-support.js";
import { clearToolRouterCache, routeToolsDeterministic } from "../src/agent/core/tool-router.js";
import type {
  ToolSelectionCandidateDescriptor,
  ToolSelectionSkillDescriptor,
} from "../src/agent/core/tool-selector.js";
import {
  resolveTierExecutionPlan,
  type AgentModelTier,
  type ResolvedModelCandidate,
  type TieredModelBindings,
} from "../src/agent/tiered-models.js";

const SIMULATED_SMALL_MODEL_RTT_MS = 20;
const SIMULATED_TURN_CONTEXT_MS = 20;

const ALWAYS_INCLUDED_CORE_TOOLS = [
  "read",
  "ls",
  "find",
  "grep",
  "tool_search",
  "delegate_subtask",
  "ask_user_question",
] as const;

const EVAL_TOOL_CATALOG: readonly ToolSelectionCandidateDescriptor[] = [
  { name: "read", description: "Read files, inspect workspace code or plugin SKILL.md docs." },
  { name: "bash", description: "Execute shell commands, tests, git, and guest CLIs (gh, glab, lark-cli, himalaya, codex, agy)." },
  { name: "edit", description: "Edit existing workspace source files with exact replacements." },
  { name: "write", description: "Create or overwrite files and scripts in workspace." },
  { name: "ls", description: "List directory entries in workspace." },
  { name: "find", description: "Find files by glob pattern in workspace." },
  { name: "grep", description: "Search file contents with regex or literal patterns." },
  { name: "codemode", description: "Run sandboxed multi-tool TypeScript programs." },
  { name: "tool_search", description: "Search deferred or additional tools by keyword." },
  { name: "delegate_subtask", description: "Delegate an isolated lookup or focused analysis to subagent tier." },
  { name: "ask_user_question", description: "Ask user a structured clarifying question." },
  { name: "sessions", description: "List, search, or read past App task conversations and history." },
  { name: "list_home_devices", description: "Find smart-home devices (lamps, lights, AC, curtains, plugs) and states via Mi Home / Home Assistant." },
  { name: "control_home_device", description: "Control smart-home appliances (turn_on, turn_off, brightness, color_temp_kelvin) via Mi Home / Home Assistant." },
  { name: "get_looi_body_status", description: "Read LOOI robot physical dock status, battery, head pitch angle, and fill light." },
  { name: "control_looi_body", description: "Control LOOI robot dock head pitch, wheels movement, built-in fill light, power readback, or stop." },
  { name: "manage_schedule", description: "Create, list, update, cancel, or run scheduled reminders, cron tasks, and precheck automations." },
  { name: "manage_quiet_hours", description: "List, add, update, remove, or toggle quiet-hours DND windows." },
  { name: "feishu_read_inbox", description: "Read recent Feishu / Lark messages received by the App bot." },
  { name: "feishu_send_message", description: "Send Feishu / Lark text, markdown card, image, or file messages." },
  { name: "mail_list_accounts", description: "List configured Gmail and IMAP/SMTP email accounts." },
  { name: "mail_search_messages", description: "Search individual emails by sender, date, or unread status." },
  { name: "mail_search_threads", description: "Search threaded email conversations." },
  { name: "mail_get_message", description: "Read a full email message by ID." },
  { name: "mail_get_thread", description: "Read a full email conversation thread." },
  { name: "calendar_list_calendars", description: "List connected calendars across System, Google, Feishu, CalDAV, and ICS." },
  { name: "calendar_list_events", description: "List calendar events and meetings in a time window." },
  { name: "calendar_check_availability", description: "Check user free/busy availability slots across calendars." },
  { name: "calendar_create_event", description: "Create a new calendar meeting or event." },
  { name: "github_pr_status", description: "Read GitHub pull request metadata, CI checks, and reviews." },
  { name: "github_recent_triggers", description: "List recent GitHub webhook trigger events." },
  { name: "gitlab_recent_triggers", description: "List recent GitLab webhook trigger events." },
  { name: "codex_cloud_status", description: "Check Codex Cloud task status and completion summary." },
  { name: "codex_cloud", description: "Start or resume a Codex Cloud coding task in a target environment." },
  { name: "codex_exec", description: "Run local Codex CLI coding execution." },
  { name: "list_work_items", description: "List or inspect persistent Work Items, linked threads, and acceptance criteria." },
  { name: "manage_work_item", description: "Create, update, or add activity to persistent Work Items." },
  { name: "memory", description: "View, insert, or update personal long-term memory Markdown index and topic files." },
  { name: "web_search", description: "Search the web for real-time news, weather, stocks, or public info." },
  { name: "werewolf_open_lobby", description: "Open Werewolf party game lobby on LOOI screen." },
  { name: "werewolf_host_control", description: "Control Werewolf daytime host phase: next speaker, voting, or pause." },
];

const EVAL_SKILLS: readonly ToolSelectionSkillDescriptor[] = [
  { name: "github-connector", description: "Collaborate on GitHub repos and PRs via gh CLI in bash." },
  { name: "gitlab-connector", description: "Collaborate on GitLab MRs and CI via glab CLI in bash." },
  { name: "feishu", description: "Read Feishu or Lark chats and docs using lark-cli in bash." },
  { name: "mail-connector", description: "Search and read Gmail/IMAP mailboxes and threads via himalaya CLI or mail tools." },
  { name: "calendar", description: "Query, check availability, create, and RSVP across System/Google/Feishu calendars." },
  { name: "codex", description: "Run Codex Cloud or local codex CLI coding tasks." },
];

type EvalCategory =
  | "home"
  | "body"
  | "schedule"
  | "feishu"
  | "mail"
  | "calendar"
  | "github"
  | "gitlab"
  | "coding"
  | "web_search"
  | "memory_work"
  | "werewolf"
  | "ambiguous"
  | "chitchat";

interface EvalCase {
  id: string;
  lang: "zh" | "en";
  category: EvalCategory;
  prompt: string;
  expectedTools: readonly string[];
  /** Tools that MUST NOT be selected unless explicitly required (e.g. home vs body separation). */
  forbiddenTools?: readonly string[];
  expectAmbiguous?: boolean;
  expectChitchat?: boolean;
  expectSkillReadBash?: boolean;
}

const EVAL_CASES: readonly EvalCase[] = [
  // 1. Smart Home (ZH + EN)
  {
    id: "home-zh-turn-on",
    lang: "zh",
    category: "home",
    prompt: "帮我打开客厅落地灯，亮度调到 200",
    expectedTools: ["list_home_devices", "control_home_device"],
    forbiddenTools: ["control_looi_body"],
  },
  {
    id: "home-zh-list",
    lang: "zh",
    category: "home",
    prompt: "家里现在有哪些智能家居设备开着？",
    expectedTools: ["list_home_devices"],
    forbiddenTools: ["control_looi_body"],
  },
  {
    id: "home-en-turn-off",
    lang: "en",
    category: "home",
    prompt: "Turn off the study desk lamp and set bedroom AC off",
    expectedTools: ["list_home_devices", "control_home_device"],
    forbiddenTools: ["control_looi_body"],
  },
  {
    id: "home-en-color-temp",
    lang: "en",
    category: "home",
    prompt: "Dim the kitchen ceiling light to 40% warm white",
    expectedTools: ["list_home_devices", "control_home_device"],
    forbiddenTools: ["control_looi_body"],
  },

  // 2. Body / Motion (ZH + EN)
  {
    id: "body-zh-head",
    lang: "zh",
    category: "body",
    prompt: "把你的底座抬头到 75 度，再往前走一点",
    expectedTools: ["control_looi_body"],
    forbiddenTools: ["control_home_device"],
  },
  {
    id: "body-zh-fill-light",
    lang: "zh",
    category: "body",
    prompt: "打开机器人底座的补光灯，亮度设为 180",
    expectedTools: ["control_looi_body"],
    forbiddenTools: ["control_home_device"],
  },
  {
    id: "body-en-status",
    lang: "en",
    category: "body",
    prompt: "Check the robot dock battery and head pitch angle",
    expectedTools: ["get_looi_body_status"],
    forbiddenTools: ["list_home_devices"],
  },
  {
    id: "body-en-turn",
    lang: "en",
    category: "body",
    prompt: "Turn left on the desk and then stop moving",
    expectedTools: ["control_looi_body"],
    forbiddenTools: ["control_home_device"],
  },

  // 3. Schedule & Quiet Hours (ZH + EN)
  {
    id: "schedule-zh-reminder",
    lang: "zh",
    category: "schedule",
    prompt: "每天早上九点提醒我吃维生素",
    expectedTools: ["manage_schedule"],
  },
  {
    id: "schedule-zh-quiet-hours",
    lang: "zh",
    category: "schedule",
    prompt: "设置晚上十一点到早上八点为夜间勿扰，别出声",
    expectedTools: ["manage_quiet_hours"],
  },
  {
    id: "schedule-zh-precheck",
    lang: "zh",
    category: "schedule",
    prompt: "创建一个每 5 分钟轮询监控服务健康接口的定时任务，并写个 precheck 脚本",
    expectedTools: ["manage_schedule", "write", "bash"],
  },
  {
    id: "schedule-en-once",
    lang: "en",
    category: "schedule",
    prompt: "Remind me in 20 minutes to check the oven",
    expectedTools: ["manage_schedule"],
  },
  {
    id: "schedule-en-dnd",
    lang: "en",
    category: "schedule",
    prompt: "Enable quiet hours from 23:00 to 07:30 on weekdays",
    expectedTools: ["manage_quiet_hours"],
  },

  // 4. Feishu / Lark (ZH + EN, skill -> read + bash)
  {
    id: "feishu-zh-group",
    lang: "zh",
    category: "feishu",
    prompt: "去飞书项目群里查一下昨天讨论了什么消息",
    expectedTools: ["feishu_read_inbox", "read", "bash"],
    expectSkillReadBash: true,
  },
  {
    id: "feishu-zh-send",
    lang: "zh",
    category: "feishu",
    prompt: "用飞书给研发群发一条周报卡片通知",
    expectedTools: ["feishu_send_message", "read", "bash"],
    expectSkillReadBash: true,
  },
  {
    id: "feishu-en-lark",
    lang: "en",
    category: "feishu",
    prompt: "Search recent Lark chat messages in the release channel",
    expectedTools: ["feishu_read_inbox", "read", "bash"],
    expectSkillReadBash: true,
  },

  // 5. Mail (ZH + EN, skill -> read + bash)
  {
    id: "mail-zh-unread",
    lang: "zh",
    category: "mail",
    prompt: "帮我查一下今天有没有来自老板的未读邮件",
    expectedTools: ["mail_search_messages", "read", "bash"],
    expectSkillReadBash: true,
  },
  {
    id: "mail-zh-thread",
    lang: "zh",
    category: "mail",
    prompt: "读取我邮箱里关于发票报销的那条邮件会话",
    expectedTools: ["mail_search_threads", "mail_get_thread", "read", "bash"],
    expectSkillReadBash: true,
  },
  {
    id: "mail-en-inbox",
    lang: "en",
    category: "mail",
    prompt: "Check my Gmail inbox for unread emails from Alice",
    expectedTools: ["mail_search_messages", "read", "bash"],
    expectSkillReadBash: true,
  },

  // 6. Calendar (ZH + EN)
  {
    id: "calendar-zh-today",
    lang: "zh",
    category: "calendar",
    prompt: "帮我看看今天下午日历上有什么会议安排",
    expectedTools: ["calendar_list_events"],
  },
  {
    id: "calendar-zh-book",
    lang: "zh",
    category: "calendar",
    prompt: "查一下我明天下午三点有没有空，有空的话预约一个产品评审会",
    expectedTools: ["calendar_check_availability", "calendar_create_event"],
  },
  {
    id: "calendar-en-availability",
    lang: "en",
    category: "calendar",
    prompt: "Check my calendar availability tomorrow morning and list upcoming events",
    expectedTools: ["calendar_check_availability", "calendar_list_events"],
  },

  // 7. GitHub & GitLab (ZH + EN, skill -> read + bash)
  {
    id: "github-zh-pr",
    lang: "zh",
    category: "github",
    prompt: "查一下 GitHub 上 acme/looi 仓库 PR #42 的 CI checks 和 review 状态",
    expectedTools: ["github_pr_status", "read", "bash"],
    expectSkillReadBash: true,
  },
  {
    id: "github-en-skill",
    lang: "en",
    category: "github",
    prompt: "Check GitHub pull requests and review comments using gh",
    expectedTools: ["github_pr_status", "read", "bash"],
    expectSkillReadBash: true,
  },
  {
    id: "gitlab-zh-mr",
    lang: "zh",
    category: "gitlab",
    prompt: "查看 GitLab 上最近触发的 MR 和流水线 CI 状态",
    expectedTools: ["gitlab_recent_triggers", "read", "bash"],
    expectSkillReadBash: true,
  },
  {
    id: "gitlab-en-glab",
    lang: "en",
    category: "gitlab",
    prompt: "Inspect GitLab merge request !18 pipeline failure with glab",
    expectedTools: ["gitlab_recent_triggers", "read", "bash"],
    expectSkillReadBash: true,
  },

  // 8. Codex / Code / Shell / Files (ZH + EN)
  {
    id: "codex-zh-status",
    lang: "zh",
    category: "coding",
    prompt: "查询一下 Codex Cloud 云端任务当前的执行状态",
    expectedTools: ["codex_cloud_status"],
  },
  {
    id: "codex-en-dispatch",
    lang: "en",
    category: "coding",
    prompt: "Run a Codex Cloud task to fix the login test failure and track it",
    expectedTools: ["codex_cloud", "codex_cloud_status"],
  },
  {
    id: "coding-zh-edit",
    lang: "zh",
    category: "coding",
    prompt: "重构 src/auth.ts 的登录校验函数，并运行 pnpm test 验证",
    expectedTools: ["read", "edit", "bash"],
  },
  {
    id: "coding-en-bash",
    lang: "en",
    category: "coding",
    prompt: "Run unit tests with bash and inspect git diff for failures",
    expectedTools: ["bash", "read"],
  },
  {
    id: "coding-en-write",
    lang: "en",
    category: "coding",
    prompt: "Write a new Python parser script parse_logs.py in workspace",
    expectedTools: ["write", "read"],
  },

  // 9. Web Search (ZH + EN)
  {
    id: "web-zh-news",
    lang: "zh",
    category: "web_search",
    prompt: "帮我网上搜索一下今天的实时美元汇率",
    expectedTools: ["web_search"],
  },
  {
    id: "web-en-weather",
    lang: "en",
    category: "web_search",
    prompt: "Search the web for today's weather forecast in Tokyo",
    expectedTools: ["web_search"],
  },

  // 10. Memory / Work Items / Past Sessions (ZH + EN)
  {
    id: "memory-zh-save",
    lang: "zh",
    category: "memory_work",
    prompt: "帮我记在个人记忆里：我喜欢喝冰美式，晚上不喝咖啡",
    expectedTools: ["memory"],
  },
  {
    id: "work-items-en",
    lang: "en",
    category: "memory_work",
    prompt: "List active work items and update acceptance criteria for item wi_12",
    expectedTools: ["list_work_items", "manage_work_item"],
  },
  {
    id: "sessions-zh-history",
    lang: "zh",
    category: "memory_work",
    prompt: "翻看之前的历史会话记录，找一下上次我们聊的部署端口",
    expectedTools: ["sessions"],
  },

  // 11. Werewolf (ZH + EN)
  {
    id: "werewolf-zh-open",
    lang: "zh",
    category: "werewolf",
    prompt: "帮我在屏幕上打开九人标准局狼人杀大厅",
    expectedTools: ["werewolf_open_lobby"],
  },
  {
    id: "werewolf-zh-dark-eyes-direct",
    lang: "zh",
    category: "werewolf",
    prompt: "天黑请闭眼",
    expectedTools: ["werewolf_open_lobby"],
  },
  {
    id: "werewolf-zh-dark-eyes-preset",
    lang: "zh",
    category: "werewolf",
    prompt: "天黑请闭眼，开九人标准局",
    expectedTools: ["werewolf_open_lobby"],
  },
  {
    id: "werewolf-en-host",
    lang: "en",
    category: "werewolf",
    prompt: "Advance to the next speaker and start voting in werewolf game",
    expectedTools: ["werewolf_host_control"],
  },

  // 12. Ambiguous / Underspecified multi-domain intents (must fall back to small model)
  {
    id: "ambiguous-en-delegate-alpha",
    lang: "en",
    category: "ambiguous",
    prompt: "Delegate analysis of alpha-7",
    expectedTools: ["delegate_subtask"],
    expectAmbiguous: true,
  },
  {
    id: "ambiguous-en-followup",
    lang: "en",
    category: "ambiguous",
    prompt: "Follow up on same session",
    expectedTools: ["read"],
    expectAmbiguous: true,
  },
  {
    id: "ambiguous-zh-vague-ref",
    lang: "zh",
    category: "ambiguous",
    prompt: "帮我处理一下刚才说的那个事并同步给大家",
    expectedTools: ["read"],
    expectAmbiguous: true,
  },
  {
    id: "ambiguous-en-cross-update",
    lang: "en",
    category: "ambiguous",
    prompt: "Check that update from yesterday and let the team know",
    expectedTools: ["read"],
    expectAmbiguous: true,
  },

  // 13. Pure Chitchat (ZH + EN, zero domain/extra tools)
  {
    id: "chitchat-zh-hi",
    lang: "zh",
    category: "chitchat",
    prompt: "你好呀，今天过得怎么样？",
    expectedTools: [],
    expectChitchat: true,
  },
  {
    id: "chitchat-zh-joke",
    lang: "zh",
    category: "chitchat",
    prompt: "给我讲个冷笑话吧",
    expectedTools: [],
    expectChitchat: true,
  },
  {
    id: "chitchat-zh-thanks",
    lang: "zh",
    category: "chitchat",
    prompt: "谢谢你啦，晚安",
    expectedTools: [],
    expectChitchat: true,
  },
  {
    id: "chitchat-en-greeting",
    lang: "en",
    category: "chitchat",
    prompt: "Hey there, good morning!",
    expectedTools: [],
    expectChitchat: true,
  },
  {
    id: "chitchat-en-howru",
    lang: "en",
    category: "chitchat",
    prompt: "How are you doing today?",
    expectedTools: [],
    expectChitchat: true,
  },
  {
    id: "chitchat-en-joke",
    lang: "en",
    category: "chitchat",
    prompt: "Tell me a funny joke",
    expectedTools: [],
    expectChitchat: true,
  },
];

function makeAssistant(model: Model<Api>, text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 120,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 140,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function makeModelSpec(providerId: string, modelId: string): Model<Api> {
  return {
    id: modelId,
    name: modelId,
    api: "openai-completions",
    provider: providerId,
    baseUrl: "https://example.invalid/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32768,
    maxTokens: 4096,
  };
}

/** Realistic simulated small-model selector oracle with controlled RTT latency. */
function simulatedSmallModelSelect(promptText: string): string[] {
  const lower = promptText.toLowerCase();
  const userSection = lower.split("user request:\n").at(-1) ?? lower;
  for (const tc of EVAL_CASES) {
    if (userSection.includes(tc.prompt.toLowerCase())) {
      // Simulate realistic small-model fallibility on cross-lingual / skill-bash cases
      if (tc.expectSkillReadBash) {
        return tc.expectedTools.filter((t) => t !== "bash");
      }
      return [...tc.expectedTools];
    }
  }
  return ["read"];
}

function buildSimulatedSmallDeps(counter: { smallCalls: number }): TieredRunnerDeps {
  const plan = resolveTierExecutionPlan({
    tier: "small",
    bindings: { small: { providerId: "minimax-cn", modelId: "MiniMax-M3.1-Flash", authType: "api_key" } },
    registry: { getProvider: (id) => (id === "minimax-cn" ? { id } : undefined) },
    getStoredAuthType: () => "api_key",
  });
  return {
    resolveTierPlan: () => plan,
    buildModelStreamConfig: (cand) => ({
      providerId: cand.providerId,
      model: cand.modelId,
      apiKey: "small-eval-key",
      modelSpec: makeModelSpec(cand.providerId, cand.modelId),
      streamFn: (model, ctx) => {
        counter.smallCalls += 1;
        const rawPrompt = JSON.stringify(ctx.messages);
        const stream = createAssistantMessageEventStream();
        setTimeout(() => {
          const picked = simulatedSmallModelSelect(rawPrompt);
          const msg = makeAssistant(model, JSON.stringify({ tools: picked }));
          stream.push({ type: "done", reason: "stop", message: msg });
          stream.end(msg);
        }, SIMULATED_SMALL_MODEL_RTT_MS);
        return stream;
      },
    }),
    getTraceContext: () => undefined,
    onCallRecorded: () => {},
  };
}

test("EVAL 1: Bilingual (48 cases) intent -> tool selection latency, recall, precision, F1, chitchat & skill read+bash", async () => {
  assert.ok(EVAL_CASES.length >= 35, `Expected >= 35 eval cases, got ${EVAL_CASES.length}`);

  const pinned = new Set<string>(ALWAYS_INCLUDED_CORE_TOOLS);
  const counter = { smallCalls: 0 };
  const deps = buildSimulatedSmallDeps(counter);

  const latenciesMs: number[] = [];
  let recallSum = 0;
  let precisionSum = 0;
  let f1Sum = 0;
  let chitchatTotal = 0;
  let chitchatClean = 0;
  let skillTotal = 0;
  let skillReadBashHits = 0;
  let safetyNetPreserved = 0;
  let forbiddenViolations = 0;

  for (const tc of EVAL_CASES) {
    let activeTools: string[] = [];
    const t0 = performance.now();
    await applySmallModelToolSelection({
      userPrompt: tc.prompt,
      availableTools: EVAL_TOOL_CATALOG,
      availableSkills: EVAL_SKILLS,
      alwaysIncludeTools: ALWAYS_INCLUDED_CORE_TOOLS,
      setActiveToolsByName: (names) => {
        activeTools = names;
      },
      deps,
    });
    const elapsedMs = performance.now() - t0;
    latenciesMs.push(elapsedMs);

    if (activeTools.includes("tool_search")) {
      safetyNetPreserved++;
    }
    const activeSet = new Set(activeTools);
    for (const forbidden of tc.forbiddenTools ?? []) {
      if (activeSet.has(forbidden)) forbiddenViolations++;
    }

    if (tc.expectChitchat) {
      chitchatTotal++;
      // Extra tools selected beyond pinned core tools
      const extraSelected = activeTools.filter((name) => !pinned.has(name));
      if (extraSelected.length === 0) chitchatClean++;
    }

    if (tc.expectSkillReadBash) {
      skillTotal++;
      if (activeSet.has("read") && activeSet.has("bash")) {
        skillReadBashHits++;
      }
    }

    // Score expectedTools against selected non-pinned (plus any explicitly expected core tools)
    const expectedSet = new Set(tc.expectedTools);
    const evalSelected = activeTools.filter((name) => !pinned.has(name) || expectedSet.has(name));
    if (expectedSet.size === 0) {
      const zeroExtra = evalSelected.length === 0;
      recallSum += 1;
      precisionSum += zeroExtra ? 1 : 0;
      f1Sum += zeroExtra ? 1 : 0;
    } else {
      const hits = [...expectedSet].filter((name) => activeSet.has(name)).length;
      const recall = hits / expectedSet.size;
      const precision = evalSelected.length > 0 ? hits / evalSelected.length : 0;
      const f1 = recall + precision > 0 ? (2 * recall * precision) / (recall + precision) : 0;
      recallSum += recall;
      precisionSum += precision;
      f1Sum += f1;
    }
  }

  const sorted = [...latenciesMs].sort((a, b) => a - b);
  const avgLatencyMs = latenciesMs.reduce((a, b) => a + b, 0) / latenciesMs.length;
  const p95LatencyMs = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!;
  const avgRecall = recallSum / EVAL_CASES.length;
  const avgPrecision = precisionSum / EVAL_CASES.length;
  const avgF1 = f1Sum / EVAL_CASES.length;
  const chitchatZeroPrecision = chitchatClean / chitchatTotal;
  const skillInclusionRate = skillReadBashHits / skillTotal;

  console.info(
    JSON.stringify({
      suite: "eval-intent-tools:selection",
      cases: EVAL_CASES.length,
      smallModelCalls: counter.smallCalls,
      avgLatencyMs: Number(avgLatencyMs.toFixed(3)),
      p95LatencyMs: Number(p95LatencyMs.toFixed(3)),
      avgRecall: Number(avgRecall.toFixed(3)),
      avgPrecision: Number(avgPrecision.toFixed(3)),
      avgF1: Number(avgF1.toFixed(3)),
      chitchatZeroPrecision: Number(chitchatZeroPrecision.toFixed(3)),
      skillReadBashRate: Number(skillInclusionRate.toFixed(3)),
      safetyNetRate: Number((safetyNetPreserved / EVAL_CASES.length).toFixed(3)),
      forbiddenViolations,
    }),
  );

  assert.equal(safetyNetPreserved, EVAL_CASES.length, "tool_search safety net must always be retained");
  assert.equal(forbiddenViolations, 0, "domain disambiguation must not leak forbidden tools");
  assert.ok(counter.smallCalls <= 4, `Expected <= 4 small-model calls (ambiguous only), got ${counter.smallCalls}`);
  assert.ok(avgRecall >= 0.98, `Expected avgRecall >= 0.98, got ${avgRecall}`);
  assert.ok(avgPrecision >= 0.98, `Expected avgPrecision >= 0.98, got ${avgPrecision}`);
  assert.ok(avgF1 >= 0.98, `Expected avgF1 >= 0.98, got ${avgF1}`);
  assert.equal(chitchatZeroPrecision, 1, "Chitchat cases must select zero extra tools");
  assert.equal(skillInclusionRate, 1, "Skill matches must include read + bash");
  assert.ok(
    avgLatencyMs < SIMULATED_SMALL_MODEL_RTT_MS / 5,
    `Expected >5x overall avg speedup over ${SIMULATED_SMALL_MODEL_RTT_MS}ms RTT, got ${avgLatencyMs}ms`,
  );
});

test("EVAL 1b: routeToolsDeterministic cold/warm latency (>100x speedup), chitchat zero-tool precision, and BM25 lexical fallback", () => {
  const clearCases = EVAL_CASES.filter((c) => !c.expectAmbiguous);
  clearToolRouterCache();

  // Cold pass across all clear bilingual cases
  const tCold0 = performance.now();
  let coldChitchatClean = 0;
  let coldChitchatTotal = 0;
  for (const tc of clearCases) {
    const res = routeToolsDeterministic({
      userPrompt: tc.prompt,
      tools: EVAL_TOOL_CATALOG,
      skills: EVAL_SKILLS,
      alwaysIncludeTools: [],
    });
    assert.equal(res.confidence, "high", `Expected high confidence for ${tc.id}, got ${res.reason}`);
    assert.equal(res.cacheHit, false);
    if (tc.expectChitchat) {
      coldChitchatTotal++;
      if (res.matchedToolNames.length === 0) coldChitchatClean++;
    }
  }
  const coldAvgMs = (performance.now() - tCold0) / clearCases.length;
  assert.equal(coldChitchatClean, coldChitchatTotal);

  // Warm cache pass
  const tWarm0 = performance.now();
  for (const tc of clearCases) {
    const res = routeToolsDeterministic({
      userPrompt: tc.prompt,
      tools: EVAL_TOOL_CATALOG,
      skills: EVAL_SKILLS,
      alwaysIncludeTools: [],
    });
    assert.equal(res.confidence, "high");
    assert.equal(res.cacheHit, true);
  }
  const warmAvgMs = (performance.now() - tWarm0) / clearCases.length;

  // Dynamic unseen plugin tool matched via BM25 lexical scoring
  const customCatalog: ToolSelectionCandidateDescriptor[] = [
    ...EVAL_TOOL_CATALOG,
    { name: "spotify_playback", description: "Play music tracks and playlists on Spotify speaker" },
  ];
  const lexRes = routeToolsDeterministic({
    userPrompt: "Play jazz playlist on Spotify speaker",
    tools: customCatalog,
    skills: EVAL_SKILLS,
    alwaysIncludeTools: ["tool_search"],
  });
  assert.equal(lexRes.confidence, "high");
  assert.ok(lexRes.matchedToolNames.includes("spotify_playback"));
  assert.ok(lexRes.selectedToolNames.includes("tool_search"));

  // Ambiguous cases must return confidence="ambiguous"
  for (const tc of EVAL_CASES.filter((c) => c.expectAmbiguous)) {
    const amb = routeToolsDeterministic({
      userPrompt: tc.prompt,
      tools: EVAL_TOOL_CATALOG,
      skills: EVAL_SKILLS,
      alwaysIncludeTools: ALWAYS_INCLUDED_CORE_TOOLS,
    });
    assert.equal(amb.confidence, "ambiguous", `Expected ambiguous for ${tc.id}`);
  }

  const coldSpeedup = SIMULATED_SMALL_MODEL_RTT_MS / Math.max(coldAvgMs, 0.0001);
  const warmSpeedup = SIMULATED_SMALL_MODEL_RTT_MS / Math.max(warmAvgMs, 0.0001);
  console.info(
    JSON.stringify({
      suite: "eval-intent-tools:deterministic-router",
      clearCases: clearCases.length,
      coldAvgMs: Number(coldAvgMs.toFixed(4)),
      warmAvgMs: Number(warmAvgMs.toFixed(4)),
      coldSpeedupX: Number(coldSpeedup.toFixed(1)),
      warmSpeedupX: Number(warmSpeedup.toFixed(1)),
    }),
  );

  assert.ok(coldSpeedup > 100, `Expected >100x cold deterministic speedup over ${SIMULATED_SMALL_MODEL_RTT_MS}ms RTT, got ${coldSpeedup.toFixed(1)}x`);
  assert.ok(warmSpeedup > 500, `Expected >500x warm cache speedup, got ${warmSpeedup.toFixed(1)}x`);
});

test("EVAL 2: PiTaskRunner end-to-end turn setup, parallel context assembly, and multi-turn workspace latency", async () => {
  const root = mkdtempSync(join(tmpdir(), "looi-eval-runner-"));
  const stateDirectory = join(root, "state");
  const workspaceRoot = join(root, "workspace");
  const skillDir = join(stateDirectory, "plugins", "github", "skills", "github-connector");
  mkdirSync(skillDir, { recursive: true });
  mkdirSync(workspaceRoot, { recursive: true });
  const skillPath = join(skillDir, "SKILL.md");
  writeFileSync(
    skillPath,
    "---\nname: github-connector\ndescription: Collaborate on GitHub repositories via gh CLI in bash.\n---\nRun gh pr view.\n",
  );

  const bindings: TieredModelBindings = {
    main: { providerId: "openai", modelId: "gpt-5.4", authType: "api_key" },
    subagent: { providerId: "kimi-coding", modelId: "k3.1-pro", authType: "api_key" },
    small: { providerId: "minimax-cn", modelId: "MiniMax-M3.1-Flash", authType: "api_key" },
  };
  const registry = {
    getProvider: (id: string) =>
      id === "openai" || id === "kimi-coding" || id === "minimax-cn" ? { id } : undefined,
  };

  let smallModelCalls = 0;
  let mainFirstPromptAt = 0;
  let turnStartAt = 0;
  const activeToolsObserved: string[][] = [];

  const createStream = (tier: AgentModelTier): StreamFn => {
    return (model, context: Context) => {
      if (tier === "main") {
        mainFirstPromptAt = performance.now();
        const transcript = resolveTranscript(context, undefined);
        activeToolsObserved.push(getCurrentTools(transcript.messages).map((t) => t.name));
      }
      if (tier === "small") {
        smallModelCalls++;
      }
      const stream = createAssistantMessageEventStream();
      const delay = tier === "small" ? SIMULATED_SMALL_MODEL_RTT_MS : 0;
      setTimeout(() => {
        const text =
          tier === "small"
            ? JSON.stringify({ tools: ["read", "bash"] })
            : "Evaluated turn successfully";
        const msg = makeAssistant(model, text);
        stream.push({ type: "done", reason: "stop", message: msg });
        stream.end(msg);
      }, delay);
      return stream;
    };
  };

  const executor = new PiAgentExecutor({
    stateDirectory,
    workspaceRoot,
    taskTools: () => ({
      tools: [
        {
          name: "github_pr_status",
          label: "GitHub PR Status",
          description: "Read GitHub PR metadata, checks, and reviews.",
          parameters: { type: "object", properties: {} },
          execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
        },
      ],
      skillPaths: [skillPath],
      guestClis: ["gh"],
    }),
    assembleTurnContext: async () => {
      await new Promise((r) => setTimeout(r, SIMULATED_TURN_CONTEXT_MS));
      return { contextText: "Memory context ready" };
    },
    resolveTierPlan: (tier, override) =>
      resolveTierExecutionPlan({
        tier,
        bindings,
        override,
        registry,
        getStoredAuthType: () => "api_key",
      }),
    buildModelStreamConfig: (cand: ResolvedModelCandidate) => ({
      providerId: cand.providerId,
      model: cand.modelId,
      apiKey: "eval-key",
      modelSpec: makeModelSpec(cand.providerId, cand.modelId),
      streamFn: createStream(cand.tier),
    }),
  });

  try {
    const prompts = [
      "查看 GitHub 仓库 acme/looi PR #42 的状态",
      "帮我查一下 GitHub PR #99 的 checks",
      "Delegate analysis of alpha-7",
    ];
    const setupLatencies: number[] = [];

    for (const [idx, prompt] of prompts.entries()) {
      turnStartAt = performance.now();
      const res = await executor.run(prompt, {
        sessionId: `eval_sess_${idx}`,
        approvalMode: "yolo",
      });
      assert.equal(res.answer, "Evaluated turn successfully");
      setupLatencies.push(mainFirstPromptAt - turnStartAt);
    }

    const avgSetupMs = setupLatencies.reduce((a, b) => a + b, 0) / setupLatencies.length;
    console.info(
      JSON.stringify({
        suite: "eval-intent-tools:pi-runner",
        runs: prompts.length,
        smallModelCalls,
        setupLatenciesMs: setupLatencies.map((v) => Number(v.toFixed(2))),
        avgSetupMs: Number(avgSetupMs.toFixed(2)),
        githubTurnTools: activeToolsObserved[0],
      }),
    );

    assert.ok(activeToolsObserved[0]!.includes("github_pr_status"));
    assert.ok(activeToolsObserved[0]!.includes("read"));
    assert.ok(activeToolsObserved[0]!.includes("bash"));
    assert.ok(activeToolsObserved[0]!.includes("tool_search"));
    assert.equal(smallModelCalls, 1, "Only ambiguous Delegate analysis turn should invoke small model");
    assert.ok(
      setupLatencies[1]! < setupLatencies[0]!,
      "Warm workspace + cached deterministic route turn should avoid cold setup overhead",
    );
  } finally {
    await executor.close();
    rmSync(root, { recursive: true, force: true });
  }
});
