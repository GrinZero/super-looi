import type {
  ToolSelectionCandidateDescriptor,
  ToolSelectionSkillDescriptor,
} from "./tool-selector.js";

export interface DeterministicToolRouteInput {
  readonly userPrompt: string;
  readonly tools: readonly ToolSelectionCandidateDescriptor[];
  readonly skills?: readonly ToolSelectionSkillDescriptor[];
  readonly alwaysIncludeTools?: readonly string[];
  readonly minToolsForSelection?: number;
}

export interface DeterministicToolRouteResult {
  readonly confidence: "high" | "ambiguous";
  readonly selectedToolNames: string[];
  readonly matchedToolNames: string[];
  readonly matchedSkillNames: string[];
  readonly domain?: string;
  readonly reason: string;
  readonly cacheHit: boolean;
}

interface DomainRule {
  readonly id: string;
  readonly pattern: RegExp;
  readonly negativePattern?: RegExp;
  readonly selectTools: (prompt: string, available: ReadonlySet<string>) => string[];
  readonly skillMatchers?: readonly string[];
  readonly includeSkillRead?: boolean;
  readonly includeSkillBash?: boolean;
}

interface IndexedCatalog {
  readonly toolTokens: Map<string, Set<string>>;
  readonly skillTokens: Map<string, Set<string>>;
  readonly idf: Map<string, number>;
}

const MAX_ROUTE_CACHE = 256;
const MAX_CATALOG_CACHE = 16;
const routeCache = new Map<string, DeterministicToolRouteResult>();
const catalogCache = new Map<string, IndexedCatalog>();

const AMBIGUOUS_GUARD_RE =
  /(?:\b(?:follow up|same session|that thing|that update|let (?:them|the team|everyone) know|delegate\s+(?:analysis|this|that|it|the task)|from yesterday)\b|刚才说的|那个事|处理一下那个|弄一下那个|看看怎么回事|同步给大家)/i;

const ACTION_OR_TASK_CUE_RE =
  /(?:[\/~.]\S+|\.(?:ts|tsx|js|jsx|py|md|json|yaml|yml|sh)\b|\b(?:pr|mr|ci|api|http|git|gh|glab|bash|shell|cli|run|exec|check|search|find|list|read|write|edit|create|update|delete|remove|cancel|open|close|turn|dim|set|send|reply|book|schedule|remind|remember|forget|inspect|fix|refactor|test|build|deploy|analyze|delegate)\b|打开|关闭|关掉|开启|调亮|调暗|亮度|色温|查询|查看|查一下|检查|搜索|搜一下|提醒|定时|勿扰|别出声|飞书|邮件|邮箱|日历|会议|日程|预约|记住|忘掉|重构|修改|编辑|写入|创建|运行|执行|测试|删除|取消|停止|抬头|低头|前进|后退|左转|右转|补光灯|电量|狼人杀|天黑[\s,，、~～-]*请闭眼)/i;

const CHITCHAT_CLAUSE_RE =
  /^(?:你好(?:呀|啊|吗)?|嗨|哈喽|早(?:上好|安)|下午好|晚上好|晚安|在吗|在不在|谢谢(?:你)?(?:啦|啊|呀|了)?|多谢|辛苦了|不客气|拜拜|再见|(?:给我)?讲个?(?:冷)?笑话(?:吧|呀)?|(?:陪我)?聊聊天|今天(?:过得怎么样|心情不错|阳光真好)|(?:hi|hey|hello)(?:\s+there)?|good\s+(?:morning|afternoon|evening|night)|how\s+are\s+you(?:\s+doing)?(?:\s+today)?|what'?s\s+up|thanks?(?:\s+you)?|bye|goodbye|tell\s+me\s+(?:a\s+)?(?:funny\s+)?(?:joke|story)|who\s+are\s+you|what\s+is\s+your\s+name)$/;

function isPureChitchat(prompt: string): boolean {
  if (ACTION_OR_TASK_CUE_RE.test(prompt)) return false;
  const clauses = prompt.toLowerCase().split(/[,，!！?？。.;；~]+/).map((c) => c.trim()).filter(Boolean);
  return clauses.length > 0 && clauses.every((c) => CHITCHAT_CLAUSE_RE.test(c));
}

const pick = (available: ReadonlySet<string>, names: readonly string[]) => names.filter((n) => available.has(n));
const fixed = (names: readonly string[]) => (_prompt: string, available: ReadonlySet<string>) => pick(available, names);

const DOMAIN_RULES: readonly DomainRule[] = [
  {
    id: "home",
    pattern: /(?:智能家居|家居设备|客厅|卧室|书房|厨房|阳台|玄关|台灯|落地灯|吊灯|吸顶灯|床头灯|主灯|灯带|空调|窗帘|净化器|加湿器|插座|米家|smart\s*home|home\s*assistant|mijia|miot|(?:living\s*room|bedroom|study|kitchen|ceiling|desk|floor)\s*(?:lamp|light|ac)|air\s*conditioner|thermostat|curtain|humidifier|brightness|color\s*temp|kelvin|(?:turn\s*(?:on|off)|dim|switch\s*(?:on|off))\s+(?:the\s+)?(?:[\w\s]+\s+)?(?:lamp|light|lights|ac|fan))/i,
    negativePattern: /(?:底座.*(?:补光灯|灯)|机器人底座|补光灯|fill\s*light)/i,
    selectTools: (prompt, available) => {
      const wantsControl = /(?:打开|关闭|关掉|开启|调|设为|设置|开灯|关灯|turn\s*(?:on|off)|switch\s*(?:on|off)|dim|set\b|brightness|warm|cool|kelvin)/i.test(prompt);
      const wantsListOnly = /(?:有哪些|哪些.*开着|查看.*设备|列出.*设备|list.*device|what.*devices)/i.test(prompt) && !wantsControl;
      return pick(available, wantsListOnly ? ["list_home_devices"] : ["list_home_devices", "control_home_device"]);
    },
  },
  {
    id: "body",
    pattern: /(?:底座|机器人身体|机身|抬头|低头|回正|往前走|往后退|前进|后退|左转|右转|补光灯|电量|充电|looi\s*body|robot\s*(?:dock|body)|head\s*(?:up|down|center|pitch)|turn\s*(?:left|right)|move\s*(?:forward|backward)|fill\s*light|dock\s*battery|stop\s*moving)/i,
    selectTools: (prompt, available) => {
      const wantsStatus = /(?:电量|状态|几度|多少度|battery|status|pitch\s*angle|power\s*status|read_power|check.*dock)/i.test(prompt);
      const wantsControl = /(?:抬头|低头|回正|走|前进|后退|转|移动|停下|\bstop\b|打开|关闭|设为|调整|\bhead_?(?:up|down|center|set)\b|\bhead\s+(?:up|down|center)\b|\bmove\b|\bturn\b|\blight_?(?:on|off|set)\b|fill\s*light|brightness)/i.test(prompt);
      const out = wantsStatus ? ["get_looi_body_status"] : [];
      if (wantsControl || !wantsStatus) out.push("control_looi_body");
      return pick(available, out);
    },
  },
  { id: "quiet_hours", pattern: /(?:勿扰|免打扰|别出声|安静时段|静音时段|quiet[\s_-]*hours|do\s+not\s+disturb|\bdnd\b)/i, selectTools: fixed(["manage_quiet_hours"]) },
  {
    id: "schedule",
    pattern: /(?:定时|提醒我|闹钟|每天.*点|每周|每隔|分钟后|小时后|轮询|自动化任务|precheck|remind\s+me|schedule|cron|every\s+\d+\s*(?:min|minute|hour|sec)|in\s+\d+\s*(?:min|minute|hour)|recurring)/i,
    selectTools: (prompt, available) => pick(available, /(?:precheck|脚本|script|监控.*接口|轮询监控)/i.test(prompt) ? ["manage_schedule", "write", "bash"] : ["manage_schedule"]),
  },
  {
    id: "feishu",
    pattern: /(?:飞书|feishu|\blark\b|lark-cli)/i,
    skillMatchers: ["feishu"],
    includeSkillRead: true,
    includeSkillBash: true,
    selectTools: (prompt, available) => {
      const out: string[] = [];
      if (/(?:查|读|看|讨论|消息|收件箱|历史|\bsearch\b|\bread\b|\blist\b|\binbox\b|\brecent\b)/i.test(prompt)) out.push("feishu_read_inbox");
      if (/(?:发送|发一[条个份]|回复|通知|卡片|\bsend\b|\breply\b|\bpost\b)/i.test(prompt)) out.push("feishu_send_message");
      return pick(available, out.length ? out : ["feishu_read_inbox", "feishu_send_message"]);
    },
  },
  {
    id: "mail",
    pattern: /(?:邮件|邮箱|收件箱|未读邮件|himalaya|\bgmail\b|\bimap\b|\bsmtp\b|\be?mails?\b|\binbox\b)/i,
    skillMatchers: ["mail-connector"],
    includeSkillRead: true,
    includeSkillBash: true,
    selectTools: (prompt, available) => {
      const out: string[] = /(?:账号|账户|哪些邮箱|accounts?)/i.test(prompt) ? ["mail_list_accounts"] : [];
      if (/(?:会话|thread)/i.test(prompt)) out.push("mail_search_threads", "mail_get_thread");
      else {
        out.push("mail_search_messages");
        if (/(?:读|看|全文|正文)/.test(prompt) || /\b(?:read|open|get)\b/i.test(prompt)) out.push("mail_get_message");
      }
      return pick(available, out);
    },
  },
  {
    id: "calendar",
    pattern: /(?:日历|日程|会议|预约.*会|有没有空|有空吗|空闲时间|忙闲|calendar|meetings?|availability|free\/?busy|\brsvp\b|invite)/i,
    skillMatchers: ["calendar"],
    includeSkillRead: true,
    selectTools: (prompt, available) => {
      const out: string[] = [];
      if (/(?:有空|空闲|忙闲|availab|free\/?busy)/i.test(prompt)) out.push("calendar_check_availability");
      if (/(?:预约|创建|新建|约一个|安排.*会|book|create\s+(?:a\s+)?(?:meeting|event)|schedule\s+(?:a\s+)?meeting)/i.test(prompt)) out.push("calendar_create_event");
      if (/(?:什么会|有哪些|列出|查看|upcoming|list)/i.test(prompt)) out.push("calendar_list_events");
      return pick(available, out.length ? out : ["calendar_list_events"]);
    },
  },
  {
    id: "github",
    pattern: /(?:github|\bgh\b|\bpull\s+requests?\b|\bpr\s*#?\d+|\bgithub\s+skill\b)/i,
    skillMatchers: ["github-connector"],
    includeSkillRead: true,
    includeSkillBash: true,
    selectTools: (prompt, available) => {
      const out: string[] = [];
      if (/(?:pr|pull\s*request|checks?|review|状态)/i.test(prompt)) out.push("github_pr_status");
      if (/(?:trigger|webhook|事件|通知)/i.test(prompt)) out.push("github_recent_triggers");
      return pick(available, out);
    },
  },
  {
    id: "gitlab",
    pattern: /(?:gitlab|\bglab\b|\bmerge\s+requests?\b|\bmr\s*[!#]?\d+)/i,
    skillMatchers: ["gitlab-connector", "glab"],
    includeSkillRead: true,
    includeSkillBash: true,
    selectTools: fixed(["gitlab_recent_triggers"]),
  },
  {
    id: "codex",
    pattern: /(?:codex\s*cloud|\bcodex\b)/i,
    skillMatchers: ["codex"],
    selectTools: (prompt, available) => {
      const wantsStatus = /(?:状态|进度|status|check)/i.test(prompt);
      const wantsRun = /(?:修|fix|run|start|dispatch|派|写|task)/i.test(prompt);
      const out = wantsRun || !wantsStatus ? ["codex_cloud", "codex_cloud_status"] : ["codex_cloud_status"];
      if (/local|cli|codex_exec/i.test(prompt)) out.push("codex_exec");
      return pick(available, out);
    },
  },
  {
    id: "coding",
    pattern: /(?:重构|改代码|修改.*函数|写一?个.*(?:脚本|程序)|运行.*(?:测试|单测)|pnpm\s+test|npm\s+test|pytest|git\s+(?:diff|status)|\brefactor\b|\brun\s+(?:unit\s+)?tests?\b|\bwith\s+bash\b|\bparser\s+script\b|write\s+a\s+new\s+\w+|edit\s+(?:the\s+)?file)/i,
    negativePattern: /(?:codex\s*cloud|\bprecheck\b|定时任务)/i,
    selectTools: (prompt, available) => {
      const out = ["read"];
      if (/(?:重构|修改|编辑|\bedit\b|\brefactor\b|\bpatch\b)/i.test(prompt)) out.push("edit");
      if (/(?:新建|写一?个|创建.*脚本|\bwrite\b|\bcreate\b)/i.test(prompt)) out.push("write");
      if (/(?:运行|执行|测试|单测|\bbash\b|\bshell\b|\btest\b|\bgit\s+(?:diff|status)\b)/i.test(prompt)) out.push("bash");
      return pick(available, out);
    },
  },
  { id: "web_search", pattern: /(?:网上搜索|搜一下|search\s+the\s+web|web\s*search|look\s+up\s+online|实时.*汇率|weather\s+forecast)/i, selectTools: fixed(["web_search"]) },
  { id: "memory", pattern: /(?:个人记忆|记在.*记忆|记住我|忘掉.*记忆|personal\s*memory|remember\s+that|forget\s+that)/i, selectTools: fixed(["memory"]) },
  {
    id: "work_items",
    pattern: /(?:工作清单|验收标准|work\s*items?|acceptance\s+criteria)/i,
    selectTools: (prompt, available) => pick(available, /(?:更新|创建|添加|推进|update|create|add|manage)/i.test(prompt) ? ["list_work_items", "manage_work_item"] : ["list_work_items"]),
  },
  { id: "sessions", pattern: /(?:历史会话|之前的对话|上次.*聊|past\s+conversation|previous\s+session|search\s+sessions)/i, selectTools: fixed(["sessions"]) },
  {
    id: "werewolf",
    pattern: /(?:狼人杀|werewolf|天黑[\s,，、~～-]*请闭眼)/i,
    selectTools: (prompt, available) => {
      const out: string[] = [];
      if (/(?:打开|开局|大厅|lobby|open|天黑[\s,，、~～-]*请闭眼)/i.test(prompt)) out.push("werewolf_open_lobby");
      if (/(?:发言|公投|投票|暂停|speaker|voting|host|pause)/i.test(prompt)) out.push("werewolf_host_control");
      return pick(available, out.length ? out : ["werewolf_open_lobby", "werewolf_host_control"]);
    },
  },
];

function tokenize(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const part of text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9\u4e00-\u9fff]+/)) {
    if (!part) continue;
    if (/^[a-z0-9]+$/.test(part)) { if (part.length >= 2) tokens.add(part); }
    else for (const seg of part.match(/[\u4e00-\u9fff]+/g) ?? []) {
      if (seg.length <= 2) tokens.add(seg);
      else for (let i = 0; i < seg.length - 1; i++) tokens.add(seg.slice(i, i + 2));
    }
  }
  return tokens;
}

function getIndexedCatalog(tools: readonly ToolSelectionCandidateDescriptor[], skills: readonly ToolSelectionSkillDescriptor[]): IndexedCatalog {
  const key = `${tools.map((t) => t.name).join(",")}\0${skills.map((s) => s.name).join(",")}`;
  const cached = catalogCache.get(key);
  if (cached) { catalogCache.delete(key); catalogCache.set(key, cached); return cached; }
  const toolTokens = new Map<string, Set<string>>();
  const skillTokens = new Map<string, Set<string>>();
  const df = new Map<string, number>();
  const register = (target: Map<string, Set<string>>, name: string, desc?: string) => {
    const tokens = tokenize(`${name.replace(/[_-]+/g, " ")} ${desc ?? ""}`);
    target.set(name, tokens);
    for (const tok of tokens) df.set(tok, (df.get(tok) ?? 0) + 1);
  };
  for (const t of tools) register(toolTokens, t.name, t.description);
  for (const s of skills) register(skillTokens, s.name, s.description);
  const docCount = Math.max(1, tools.length + skills.length);
  const idf = new Map<string, number>();
  for (const [tok, freq] of df) idf.set(tok, Math.log(1 + (docCount - freq + 0.5) / (freq + 0.5)));
  const entry: IndexedCatalog = { toolTokens, skillTokens, idf };
  catalogCache.set(key, entry);
  if (catalogCache.size > MAX_CATALOG_CACHE) catalogCache.delete(catalogCache.keys().next().value!);
  return entry;
}

function scoreLexicalMatches(queryTokens: ReadonlySet<string>, docs: ReadonlyMap<string, ReadonlySet<string>>, idf: ReadonlyMap<string, number>) {
  const ranked: Array<{ name: string; score: number }> = [];
  for (const [name, docTokens] of docs) {
    let score = 0;
    for (const qt of queryTokens) if (docTokens.has(qt)) score += idf.get(qt) ?? 1;
    if (score > 0) ranked.push({ name, score });
  }
  return ranked.sort((a, b) => b.score - a.score);
}

function writeCache(key: string, value: DeterministicToolRouteResult): DeterministicToolRouteResult {
  routeCache.set(key, value);
  if (routeCache.size > MAX_ROUTE_CACHE) routeCache.delete(routeCache.keys().next().value!);
  return value;
}

function finalizeSelection(matchedTools: readonly string[], pinnedTools: readonly string[], validNames: ReadonlySet<string>) {
  const matchedSet = new Set(matchedTools.filter((name) => validNames.has(name)));
  const merged = new Set(matchedSet);
  for (const pinned of pinnedTools) if (validNames.has(pinned)) merged.add(pinned);
  if (validNames.has("tool_search")) merged.add("tool_search");
  return { selectedToolNames: [...merged], matchedToolNames: [...matchedSet] };
}

export function clearToolRouterCache(): void {
  routeCache.clear();
  catalogCache.clear();
}

/**
 * Deterministic zero-RTT bilingual intent-to-tool router.
 * Returns `"high"` confidence for clear domain intents, matched skills, or pure chitchat;
 * returns `"ambiguous"` so callers fall back seamlessly to the small-model LLM selector.
 */
export function routeToolsDeterministic(input: DeterministicToolRouteInput): DeterministicToolRouteResult {
  const prompt = input.userPrompt.trim();
  const skills = input.skills ?? [];
  const candidateNames = input.tools.map((t) => t.name);
  const validNames = new Set(candidateNames);
  const pinnedTools = (input.alwaysIncludeTools ?? []).filter((name) => validNames.has(name));
  if (input.tools.length <= (input.minToolsForSelection ?? 4)) {
    return { confidence: "high", selectedToolNames: candidateNames, matchedToolNames: candidateNames, matchedSkillNames: [], reason: "below_threshold", cacheHit: false };
  }

  const normalizedKey = `${prompt.toLowerCase().replace(/\s+/g, " ")}\0${candidateNames.join(",")}\0${skills.map((s) => s.name).join(",")}\0${pinnedTools.join(",")}`;
  const cached = routeCache.get(normalizedKey);
  if (cached) {
    routeCache.delete(normalizedKey);
    routeCache.set(normalizedKey, cached);
    return { ...cached, selectedToolNames: [...cached.selectedToolNames], matchedToolNames: [...cached.matchedToolNames], matchedSkillNames: [...cached.matchedSkillNames], cacheHit: true };
  }

  if (!prompt || AMBIGUOUS_GUARD_RE.test(prompt)) {
    return writeCache(normalizedKey, { confidence: "ambiguous", selectedToolNames: [], matchedToolNames: [], matchedSkillNames: [], reason: "ambiguous:guard_phrase", cacheHit: false });
  }
  if (isPureChitchat(prompt)) {
    return writeCache(normalizedKey, { confidence: "high", ...finalizeSelection([], pinnedTools, validNames), matchedSkillNames: [], domain: "chitchat", reason: "deterministic:chitchat", cacheHit: false });
  }

  const matchedRuleIds: string[] = [];
  const matchedToolList: string[] = [];
  const matchedSkills = new Set<string>();
  const skillByName = new Map(skills.map((s) => [s.name, s]));

  for (const rule of DOMAIN_RULES) {
    if (!rule.pattern.test(prompt) || rule.negativePattern?.test(prompt)) continue;
    const ruleTools = rule.selectTools(prompt, validNames);
    const matchedRuleSkills = (rule.skillMatchers ?? []).filter((name) => skillByName.has(name));
    if (ruleTools.length === 0 && matchedRuleSkills.length === 0) continue;
    matchedRuleIds.push(rule.id);
    matchedToolList.push(...ruleTools);
    for (const sName of matchedRuleSkills) matchedSkills.add(sName);
    if (matchedRuleSkills.length > 0 || rule.includeSkillRead) {
      if (rule.includeSkillRead && validNames.has("read")) matchedToolList.push("read");
      if (rule.includeSkillBash && validNames.has("bash")) matchedToolList.push("bash");
    }
  }
  if (matchedRuleIds.length > 0) {
    return writeCache(normalizedKey, { confidence: "high", ...finalizeSelection(matchedToolList, pinnedTools, validNames), matchedSkillNames: [...matchedSkills], domain: matchedRuleIds.join("+"), reason: `deterministic:domain:${matchedRuleIds.join("+")}`, cacheHit: false });
  }

  // Fallback BM25 lexical matching for dynamic / unseen tools & skills
  const catalog = getIndexedCatalog(input.tools, skills);
  const qTokens = tokenize(prompt);
  if (qTokens.size > 0) {
    const [topSkill] = scoreLexicalMatches(qTokens, catalog.skillTokens, catalog.idf);
    const [topTool, secondTool] = scoreLexicalMatches(qTokens, catalog.toolTokens, catalog.idf);
    if (topSkill && topSkill.score >= 3.2) {
      const skillDesc = skillByName.get(topSkill.name)?.description ?? "";
      const lexTools: string[] = [];
      if (validNames.has("read")) lexTools.push("read");
      if (/\b(?:bash|cli|shell|gh|glab|lark-cli|himalaya|codex|agy)\b/i.test(skillDesc) && validNames.has("bash")) lexTools.push("bash");
      if (topTool && topTool.score >= 2.5) lexTools.push(topTool.name);
      return writeCache(normalizedKey, { confidence: "high", ...finalizeSelection(lexTools, pinnedTools, validNames), matchedSkillNames: [topSkill.name], domain: `skill:${topSkill.name}`, reason: `deterministic:lexical_skill:${topSkill.name}`, cacheHit: false });
    }
    if (topTool && topTool.score >= 4.0 && topTool.score >= (secondTool?.score ?? 0) * 1.35) {
      return writeCache(normalizedKey, { confidence: "high", ...finalizeSelection([topTool.name], pinnedTools, validNames), matchedSkillNames: [], domain: `lexical:${topTool.name}`, reason: `deterministic:lexical_tool:${topTool.name}`, cacheHit: false });
    }
  }
  return writeCache(normalizedKey, { confidence: "ambiguous", selectedToolNames: [], matchedToolNames: [], matchedSkillNames: [], reason: "ambiguous:low_signal", cacheHit: false });
}
