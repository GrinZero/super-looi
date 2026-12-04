import type { PluginStorage } from "../../../runtime/plugins/contracts.js";
import {
  DEFAULT_GITLAB_COMMAND_PREFIXES,
  type GitLabEventKind,
  type GitLabTriggerLogEntry,
  type GitLabTriggerRule,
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

const VALID_EVENT_KINDS = new Set<GitLabEventKind>([
  "merge_request",
  "issue",
  "note",
  "push",
  "pipeline",
]);

export function createDefaultTriggerRules(): GitLabTriggerRule[] {
  return [
    {
      id: "rule_mention_commands",
      name: "@Mention or Command (/looi, /review)",
      enabled: true,
      projectPattern: "*",
      events: ["note", "merge_request", "issue"],
      requireMentionOrCommand: true,
      commandPrefixes: [...DEFAULT_GITLAB_COMMAND_PREFIXES],
      instruction:
        "Inspect the referenced MR or Issue with glab and fulfill the request concisely. Include <!-- looi-agent --> in any reply posted to GitLab.",
      voiceNotify: false,
    },
    {
      id: "rule_mr_review",
      name: "Auto-review Opened MRs",
      enabled: false,
      projectPattern: "*",
      events: ["merge_request"],
      actions: ["open", "reopen"],
      requireMentionOrCommand: false,
      instruction:
        "Review this Merge Request diff using `glab mr view` and `glab mr diff`, summarize risks and suggestions, and reply with <!-- looi-agent --> when posting comments.",
      voiceNotify: true,
    },
    {
      id: "rule_pipeline_failure",
      name: "Analyze Failed Pipelines",
      enabled: false,
      projectPattern: "*",
      events: ["pipeline"],
      pipelineStatuses: ["failed"],
      requireMentionOrCommand: false,
      instruction:
        "Inspect the failed CI/CD pipeline and failing job traces via `glab ci get` and `glab api projects/:id/jobs/<job-id>/trace`, identify root causes, and suggest fixes.",
      voiceNotify: true,
    },
  ];
}

export function normalizeTriggerRule(input: GitLabTriggerRule): GitLabTriggerRule {
  const events = Array.isArray(input.events)
    ? input.events.filter((e): e is GitLabEventKind => VALID_EVENT_KINDS.has(e))
    : [];
  const actions = Array.isArray(input.actions)
    ? input.actions.map((a) => a.trim().toLowerCase()).filter(Boolean)
    : undefined;
  const pipelineStatuses = Array.isArray(input.pipelineStatuses)
    ? input.pipelineStatuses.map((s) => s.trim().toLowerCase()).filter(Boolean)
    : undefined;
  const commandPrefixes = Array.isArray(input.commandPrefixes)
    ? input.commandPrefixes.map((p) => p.trim()).filter(Boolean)
    : undefined;

  return {
    id: input.id.trim() || `rule_${Date.now()}`,
    name: input.name.trim() || "GitLab Rule",
    enabled: Boolean(input.enabled),
    projectPattern: input.projectPattern.trim() || "*",
    events: events.length > 0 ? [...new Set(events)] : ["note"],
    ...(actions && actions.length > 0 ? { actions: [...new Set(actions)] } : {}),
    ...(pipelineStatuses && pipelineStatuses.length > 0
      ? { pipelineStatuses: [...new Set(pipelineStatuses)] }
      : {}),
    ...(input.branchPattern?.trim() ? { branchPattern: input.branchPattern.trim() } : {}),
    requireMentionOrCommand: Boolean(input.requireMentionOrCommand),
    ...(commandPrefixes && commandPrefixes.length > 0
      ? { commandPrefixes }
      : input.requireMentionOrCommand
        ? { commandPrefixes: [...DEFAULT_GITLAB_COMMAND_PREFIXES] }
        : {}),
    ...(input.instruction?.trim() ? { instruction: input.instruction.trim() } : {}),
    voiceNotify: Boolean(input.voiceNotify),
  };
}

export class GitLabTriggerStore {
  private dedupeEntries: DedupeRecord[];
  private logs: GitLabTriggerLogEntry[];
  private rules: GitLabTriggerRule[];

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
    this.logs = Array.isArray(rawLogs) ? (rawLogs.slice(-MAX_TRIGGER_LOGS) as GitLabTriggerLogEntry[]) : [];

    const rawRules = storage.get<unknown>(STORAGE_KEYS.rules);
    if (Array.isArray(rawRules) && rawRules.length > 0) {
      this.rules = rawRules.map((item) => normalizeTriggerRule(item as GitLabTriggerRule));
    } else {
      this.rules = createDefaultTriggerRules();
      this.storage.set(STORAGE_KEYS.rules, this.rules);
    }
  }

  getRules(): GitLabTriggerRule[] {
    return this.rules.map((r) => ({ ...r, events: [...r.events] }));
  }

  upsertRule(rule: GitLabTriggerRule): GitLabTriggerRule[] {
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

  toggleRule(ruleId: string, enabled: boolean): GitLabTriggerRule[] {
    this.rules = this.rules.map((item) =>
      item.id === ruleId ? { ...item, enabled } : item,
    );
    this.storage.set(STORAGE_KEYS.rules, this.rules);
    return this.getRules();
  }

  deleteRule(ruleId: string): GitLabTriggerRule[] {
    this.rules = this.rules.filter((item) => item.id !== ruleId);
    this.storage.set(STORAGE_KEYS.rules, this.rules);
    return this.getRules();
  }

  /**
   * Returns true if `deliveryId` was seen within TTL (duplicate); otherwise records it and returns false.
   */
  markDeliveryIfNew(deliveryId: string, nowMs: number): boolean {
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

  listLogs(limit?: number): GitLabTriggerLogEntry[] {
    const slice = typeof limit === "number" && limit > 0 ? this.logs.slice(-limit) : this.logs;
    return slice.map((entry) => ({ ...entry }));
  }

  appendLog(entry: GitLabTriggerLogEntry): GitLabTriggerLogEntry[] {
    this.logs = [...this.logs, entry].slice(-MAX_TRIGGER_LOGS);
    this.storage.set(STORAGE_KEYS.logs, this.logs);
    return this.listLogs();
  }

  updateLog(
    triggerId: string,
    patch: Partial<GitLabTriggerLogEntry>,
  ): GitLabTriggerLogEntry[] {
    this.logs = this.logs.map((item) =>
      item.id === triggerId ? { ...item, ...patch } : item,
    );
    this.storage.set(STORAGE_KEYS.logs, this.logs);
    return this.listLogs();
  }

  clearLogs(): GitLabTriggerLogEntry[] {
    this.logs = [];
    this.storage.set(STORAGE_KEYS.logs, this.logs);
    return [];
  }
}
