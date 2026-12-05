import {
  DEFAULT_GITHUB_COMMAND_PREFIXES,
  type GitHubAuthenticatedUser,
  type GitHubTriggerRule,
} from "../contracts.js";
import { parseGitHubInstance } from "./client.js";
import type { NormalizedGitHubEvent } from "./webhook.js";

export const AGENT_COMMENT_MARKER = "<!-- looi-agent -->";
const MAX_PROMPT_BODY_CHARS = 3500;

export function detectLoopOrSelfEvent(
  event: NormalizedGitHubEvent,
  options: {
    ignoreSelfActor: boolean;
    authenticatedUser?: GitHubAuthenticatedUser;
  },
): string | undefined {
  if (event.bodyText.includes(AGENT_COMMENT_MARKER)) {
    return `Event body contains ${AGENT_COMMENT_MARKER}`;
  }
  if (options.ignoreSelfActor && options.authenticatedUser) {
    const authUser = options.authenticatedUser;
    if (event.actorId !== undefined && event.actorId === authUser.id) {
      return `Actor ID ${event.actorId} matches authenticated user`;
    }
    if (event.actorLogin.toLowerCase() === authUser.login.toLowerCase()) {
      return `Actor @${event.actorLogin} matches authenticated user`;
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
  login: string | undefined,
  commandPrefixes: readonly string[],
): boolean {
  const body = text.trim();
  if (!body) return false;

  const trimmedLogin = login?.trim();
  if (trimmedLogin) {
    const mentionRe = new RegExp(`(^|[^a-zA-Z0-9_-])@${escapeRegExp(trimmedLogin)}(?=$|[^a-zA-Z0-9_-])`, "i");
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
  event: NormalizedGitHubEvent,
  rules: readonly GitHubTriggerRule[],
  authenticatedLogin?: string,
): GitHubTriggerRule | undefined {
  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (!matchWildcardPattern(rule.repositoryPattern || "*", event.repository)) continue;
    if (!rule.events.includes(event.eventKind)) continue;

    if (rule.actions && rule.actions.length > 0 && event.action) {
      if (!rule.actions.some((a) => a.trim().toLowerCase() === event.action)) continue;
    } else if (rule.actions && rule.actions.length > 0 && event.eventKind !== "comment" && !event.action) {
      continue;
    }

    if (rule.workflowConclusions && rule.workflowConclusions.length > 0 && event.eventKind === "workflow_run") {
      if (
        !event.workflowConclusion ||
        !rule.workflowConclusions.some((c) => c.trim().toLowerCase() === event.workflowConclusion)
      ) {
        continue;
      }
    }

    if (rule.branchPattern?.trim()) {
      if (!event.branch || !matchWildcardPattern(rule.branchPattern, event.branch)) continue;
    }

    if (rule.requireMentionOrCommand) {
      if (event.eventKind === "comment" && event.action === "deleted") {
        continue;
      }
      const prefixes =
        rule.commandPrefixes && rule.commandPrefixes.length > 0
          ? rule.commandPrefixes
          : DEFAULT_GITHUB_COMMAND_PREFIXES;
      const inspectText =
        event.eventKind === "comment" ? event.bodyText : `${event.title}\n${event.bodyText}`;
      if (!matchesMentionOrCommand(inspectText, authenticatedLogin, prefixes)) {
        continue;
      }
    }

    return rule;
  }
  return undefined;
}

export function buildTriggerPrompt(
  event: NormalizedGitHubEvent,
  rule: GitHubTriggerRule,
  instanceUrl: string,
): string {
  const truncatedBody =
    event.bodyText.length > MAX_PROMPT_BODY_CHARS
      ? `${event.bodyText.slice(0, MAX_PROMPT_BODY_CHARS)}\n...(truncated)`
      : event.bodyText;

  const lines = [
    `[GitHub Webhook Trigger · Rule: ${rule.name}]`,
    `Instance: ${instanceUrl}`,
    `Repository: ${event.repository}`,
    `Event: ${event.eventKind} (${event.rawEventHeader})`,
    `Object: ${event.objectLabel} — ${event.title}`,
    `Actor: @${event.actorLogin}`,
    ...(event.url ? [`URL: ${event.url}`] : []),
    ...event.extraSummaryLines,
  ];

  if (truncatedBody) {
    lines.push("", "Content:", truncatedBody);
  }
  if (rule.instruction?.trim()) {
    lines.push("", "Rule Instruction:", rule.instruction.trim());
  }
  const { host } = parseGitHubInstance(instanceUrl);
  const repoTarget = host === "github.com" ? event.repository : `${host}/${event.repository}`;
  lines.push(
    "",
    `Execution Notes: Use \`gh --repo ${repoTarget}\` inside the Linux guest for inspection or follow-up actions. If posting any reply back to GitHub, include \`${AGENT_COMMENT_MARKER}\` in the comment body.`,
  );
  return lines.join("\n");
}
