import type { PluginStorage } from "../../../runtime/plugins/contracts.js";
import {
  DEFAULT_GITHUB_COMMAND_PREFIXES,
  type GitHubEventKind,
  type GitHubTriggerLogEntry,
  type GitHubTriggerRule,
} from "../contracts.js";

const STORAGE_KEYS = {
  dedupe: "triggerDedupeEntries",
  logs: "recentTriggerLogs",
  rules: "triggerRules",
} as const;

const MAX_DEDUPE_ENTRIES = 500;
const DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TRIGGER_LOGS = 40;

interface DedupeRecord {
  id: string;
  at: number;
}

const VALID_EVENT_KINDS = new Set<GitHubEventKind>([
  "pull_request",
  "issue",
  "comment",
  "push",
  "workflow_run",
]);

export function createDefaultTriggerRules(): GitHubTriggerRule[] {
  return [
    {
      id: "rule_mention_commands",
      name: "@Mention or Command (/looi, /review)",
      enabled: true,
      repositoryPattern: "*",
      events: ["comment", "pull_request", "issue"],
      requireMentionOrCommand: true,
      commandPrefixes: [...DEFAULT_GITHUB_COMMAND_PREFIXES],
      instruction:
        "Inspect the referenced PR or Issue with gh and fulfill the request concisely. Include <!-- looi-agent --> in any reply posted to GitHub.",
      voiceNotify: false,
    },
    {
      id: "rule_pr_review",
      name: "Auto-review Opened PRs",
      enabled: false,
      repositoryPattern: "*",
      events: ["pull_request"],
      actions: ["opened", "reopened"],
      requireMentionOrCommand: false,
      instruction:
        "Review this Pull Request diff using `gh pr view` and `gh pr diff`, summarize risks and suggestions, and reply with <!-- looi-agent --> when posting comments.",
      voiceNotify: true,
    },
    {
      id: "rule_workflow_failure",
      name: "Analyze Failed Workflows",
      enabled: false,
      repositoryPattern: "*",
      events: ["workflow_run"],
      actions: ["completed"],
      workflowConclusions: ["failure"],
      requireMentionOrCommand: false,
      instruction:
        "Inspect the failed GitHub Actions workflow run and failing step logs via `gh run view --log-failed`, identify root causes, and suggest fixes.",
      voiceNotify: true,
    },
  ];
}

export function normalizeTriggerRule(input: GitHubTriggerRule): GitHubTriggerRule {
  const events = Array.isArray(input.events)
    ? input.events.filter((e): e is GitHubEventKind => VALID_EVENT_KINDS.has(e))
    : [];
  const actions = Array.isArray(input.actions)
    ? input.actions.map((a) => a.trim().toLowerCase()).filter(Boolean)
    : undefined;
  const workflowConclusions = Array.isArray(input.workflowConclusions)
    ? input.workflowConclusions.map((c) => c.trim().toLowerCase()).filter(Boolean)
    : undefined;
  const commandPrefixes = Array.isArray(input.commandPrefixes)
    ? input.commandPrefixes.map((p) => p.trim()).filter(Boolean)
    : undefined;

  return {
    id: input.id.trim() || `rule_${Date.now()}`,
    name: input.name.trim() || "GitHub Rule",
    enabled: Boolean(input.enabled),
    repositoryPattern: input.repositoryPattern.trim() || "*",
    events: events.length > 0 ? [...new Set(events)] : ["comment"],
    ...(actions && actions.length > 0 ? { actions: [...new Set(actions)] } : {}),
    ...(workflowConclusions && workflowConclusions.length > 0
      ? { workflowConclusions: [...new Set(workflowConclusions)] }
      : {}),
    ...(input.branchPattern?.trim() ? { branchPattern: input.branchPattern.trim() } : {}),
    requireMentionOrCommand: Boolean(input.requireMentionOrCommand),
    ...(commandPrefixes && commandPrefixes.length > 0
      ? { commandPrefixes }
      : input.requireMentionOrCommand
        ? { commandPrefixes: [...DEFAULT_GITHUB_COMMAND_PREFIXES] }
        : {}),
    ...(input.instruction?.trim() ? { instruction: input.instruction.trim() } : {}),
    voiceNotify: Boolean(input.voiceNotify),
  };
}

export class GitHubTriggerStore {
  private dedupeEntries: DedupeRecord[];
  private logs: GitHubTriggerLogEntry[];
  private rules: GitHubTriggerRule[];

  constructor(private readonly storage: PluginStorage) {
    const rawDedupe = storage.get<unknown>(STORAGE_KEYS.dedupe);
    this.dedupeEntries = Array.isArray(rawDedupe)
      ? rawDedupe.filter(
          (item): item is DedupeRecord =>
            Boolean(item) &&
            typeof item === "object" &&
            typeof (item as DedupeRecord).id === "string" &&
            typeof (item as DedupeRecord).at === "number",
        )
      : [];

    const rawLogs = storage.get<unknown>(STORAGE_KEYS.logs);
    this.logs = Array.isArray(rawLogs) ? (rawLogs.slice(-MAX_TRIGGER_LOGS) as GitHubTriggerLogEntry[]) : [];

    const rawRules = storage.get<unknown>(STORAGE_KEYS.rules);
    if (Array.isArray(rawRules) && rawRules.length > 0) {
      this.rules = rawRules.map((item) => normalizeTriggerRule(item as GitHubTriggerRule));
    } else {
      this.rules = createDefaultTriggerRules();
      this.storage.set(STORAGE_KEYS.rules, this.rules);
    }
  }

  getRules(): GitHubTriggerRule[] {
    return this.rules.map((r) => ({ ...r, events: [...r.events] }));
  }

  upsertRule(rule: GitHubTriggerRule): GitHubTriggerRule[] {
    const normalized = normalizeTriggerRule(rule);
    const index = this.rules.findIndex((item) => item.id === normalized.id);
    if (index >= 0) {
      this.rules[index] = normalized;
    } else {
      this.rules.push(normalized);
    }
    this.storage.set(STORAGE_KEYS.rules, this.rules);
    return this.getRules();
  }

  toggleRule(ruleId: string, enabled: boolean): GitHubTriggerRule[] {
    this.rules = this.rules.map((item) => (item.id === ruleId ? { ...item, enabled } : item));
    this.storage.set(STORAGE_KEYS.rules, this.rules);
    return this.getRules();
  }

  deleteRule(ruleId: string): GitHubTriggerRule[] {
    this.rules = this.rules.filter((item) => item.id !== ruleId);
    this.storage.set(STORAGE_KEYS.rules, this.rules);
    return this.getRules();
  }

  isDuplicateOrMarkDelivery(deliveryId: string, nowMs: number): boolean {
    const cutoff = nowMs - DEDUPE_TTL_MS;
    this.dedupeEntries = this.dedupeEntries.filter((item) => item.at >= cutoff);
    if (this.dedupeEntries.some((item) => item.id === deliveryId)) {
      this.storage.set(STORAGE_KEYS.dedupe, this.dedupeEntries.slice(-MAX_DEDUPE_ENTRIES));
      return true;
    }
    this.dedupeEntries.push({ id: deliveryId, at: nowMs });
    if (this.dedupeEntries.length > MAX_DEDUPE_ENTRIES) {
      this.dedupeEntries = this.dedupeEntries.slice(-MAX_DEDUPE_ENTRIES);
    }
    this.storage.set(STORAGE_KEYS.dedupe, this.dedupeEntries);
    return false;
  }

  listLogs(limit?: number): GitHubTriggerLogEntry[] {
    const slice = typeof limit === "number" && limit > 0 ? this.logs.slice(-limit) : this.logs;
    return slice.map((entry) => ({ ...entry }));
  }

  appendLog(entry: GitHubTriggerLogEntry): GitHubTriggerLogEntry[] {
    this.logs = [...this.logs, entry].slice(-MAX_TRIGGER_LOGS);
    this.storage.set(STORAGE_KEYS.logs, this.logs);
    return this.listLogs();
  }

  updateLog(triggerId: string, patch: Partial<GitHubTriggerLogEntry>): GitHubTriggerLogEntry[] {
    this.logs = this.logs.map((item) => (item.id === triggerId ? { ...item, ...patch } : item));
    this.storage.set(STORAGE_KEYS.logs, this.logs);
    return this.listLogs();
  }

  clearLogs(): GitHubTriggerLogEntry[] {
    this.logs = [];
    this.storage.set(STORAGE_KEYS.logs, this.logs);
    return [];
  }
}
