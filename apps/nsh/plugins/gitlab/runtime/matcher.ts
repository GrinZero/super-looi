import {
  DEFAULT_GITLAB_COMMAND_PREFIXES,
  type GitLabAuthenticatedUser,
  type GitLabTriggerRule,
} from "../contracts.js";
import type { NormalizedGitLabEvent } from "./webhook.js";

export const AGENT_COMMENT_MARKER = "<!-- looi-agent -->";
const MAX_PROMPT_BODY_CHARS = 3500;

export function detectLoopOrSelfEvent(
  event: NormalizedGitLabEvent,
  options: {
    ignoreSelfActor: boolean;
    authenticatedUser?: GitLabAuthenticatedUser;
  },
): string | undefined {
  if (event.isSystem) {
    return "GitLab system-generated note ignored";
  }
  if (event.bodyText.includes(AGENT_COMMENT_MARKER)) {
    return `Event body contains ${AGENT_COMMENT_MARKER}`;
  }
  if (options.ignoreSelfActor && options.authenticatedUser) {
    const authUser = options.authenticatedUser;
    if (event.actorId !== undefined && event.actorId === authUser.id) {
      return `Actor ID ${event.actorId} matches authenticated user`;
    }
    if (
      event.actorUsername &&
      event.actorUsername.toLowerCase() === authUser.username.toLowerCase()
    ) {
      return `Actor @${event.actorUsername} matches authenticated user`;
    }
  }
  return undefined;
}

export function matchWildcardPattern(rawPattern: string, rawTarget: string): boolean {
  const pattern = rawPattern.trim().toLowerCase();
  const target = rawTarget.trim().toLowerCase();
  if (!pattern || pattern === "*" || pattern === "**") return true;

  let regexSrc = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        regexSrc += ".*";
        i += 1;
      } else {
        regexSrc += "[^/]*";
      }
    } else {
      regexSrc += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  regexSrc += "$";
  return new RegExp(regexSrc).test(target);
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function matchesMentionOrCommand(
  text: string,
  username: string | undefined,
  commandPrefixes: readonly string[],
): boolean {
  const body = text.trim();
  if (!body) return false;

  const trimmedUser = username?.trim();
  if (trimmedUser) {
    const mentionRe = new RegExp(`(^|[^a-zA-Z0-9_.-])@${escapeRegExp(trimmedUser)}(?=$|[^a-zA-Z0-9_.-])`, "i");
    if (mentionRe.test(body)) return true;
  }

  for (const rawPrefix of commandPrefixes) {
    const prefix = rawPrefix.trim();
    if (!prefix) continue;
    const cmdRe = new RegExp(`(?:^|\\s)${escapeRegExp(prefix)}(?=$|\\s|[:：,，.!！?？])`, "im");
    if (cmdRe.test(body)) return true;
  }
  return false;
}

export function matchTriggerRule(
  event: NormalizedGitLabEvent,
  rules: readonly GitLabTriggerRule[],
  authenticatedUsername?: string,
): GitLabTriggerRule | undefined {
  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (!matchWildcardPattern(rule.projectPattern || "*", event.projectPath)) continue;
    if (!rule.events.includes(event.eventKind)) continue;

    if (rule.actions && rule.actions.length > 0 && event.action) {
      if (!rule.actions.some((a) => a.trim().toLowerCase() === event.action)) continue;
    } else if (rule.actions && rule.actions.length > 0 && event.eventKind !== "note" && !event.action) {
      continue;
    }

    if (rule.pipelineStatuses && rule.pipelineStatuses.length > 0 && event.eventKind === "pipeline") {
      if (!event.pipelineStatus || !rule.pipelineStatuses.some((s) => s.trim().toLowerCase() === event.pipelineStatus)) {
        continue;
      }
    }

    if (rule.branchPattern?.trim()) {
      if (!event.branch || !matchWildcardPattern(rule.branchPattern, event.branch)) continue;
    }

    if (rule.requireMentionOrCommand) {
      const prefixes =
        rule.commandPrefixes && rule.commandPrefixes.length > 0
          ? rule.commandPrefixes
          : DEFAULT_GITLAB_COMMAND_PREFIXES;
      // For comment/note events, inspect only the comment body so keywords in a parent MR/issue title cannot trigger every comment.
      const inspectText =
        event.eventKind === "note" ? event.bodyText : `${event.title}\n${event.bodyText}`;
      if (!matchesMentionOrCommand(inspectText, authenticatedUsername, prefixes)) {
        continue;
      }
    }

    return rule;
  }
  return undefined;
}

export function buildTriggerPrompt(
  event: NormalizedGitLabEvent,
  rule: GitLabTriggerRule,
  instanceUrl: string,
): string {
  const truncatedBody =
    event.bodyText.length > MAX_PROMPT_BODY_CHARS
      ? `${event.bodyText.slice(0, MAX_PROMPT_BODY_CHARS)}\n...(truncated)`
      : event.bodyText;

  const lines = [
    `[GitLab Webhook Trigger · Rule: ${rule.name}]`,
    `Instance: ${instanceUrl}`,
    `Project: ${event.projectPath}${event.projectId !== undefined ? ` (id=${event.projectId})` : ""}`,
    `Event: ${event.eventKind} (${event.rawEventHeader})`,
    `Object: ${event.objectLabel} — ${event.title}`,
    `Actor: ${event.actorName} (@${event.actorUsername})`,
    ...(event.url ? [`URL: ${event.url}`] : []),
    ...event.extraSummaryLines,
  ];

  if (truncatedBody) {
    lines.push("", "Content:", truncatedBody);
  }
  if (rule.instruction?.trim()) {
    lines.push("", "Rule Instruction:", rule.instruction.trim());
  }
  lines.push(
    "",
    `Execution Notes: Use \`glab --repo ${event.projectPath}\` inside the Linux guest for inspection or follow-up actions. If posting any reply back to GitLab, include \`${AGENT_COMMENT_MARKER}\` in the comment body.`,
  );
  return lines.join("\n");
}
