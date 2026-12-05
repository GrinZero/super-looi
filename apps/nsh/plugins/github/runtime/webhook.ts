import { createHash, createHmac } from "node:crypto";
import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { GitHubEventKind } from "../contracts.js";
import { GITHUB_PLUGIN_ID } from "../manifest.js";

export interface NormalizedGitHubPing {
  kind: "ping";
  deliveryId: string;
  zen: string;
  repository?: string;
}

export interface NormalizedGitHubEvent {
  kind: "event";
  deliveryId: string;
  eventKind: GitHubEventKind;
  rawEventHeader: string;
  action?: string;
  workflowConclusion?: string;
  repository: string;
  objectLabel: string;
  title: string;
  bodyText: string;
  actorId?: number;
  actorLogin: string;
  url?: string;
  branch?: string;
  sourceBranch?: string;
  targetBranch?: string;
  isBotActor: boolean;
  sessionId: string;
  extraSummaryLines: string[];
}

export type ParsedGitHubWebhook = NormalizedGitHubPing | NormalizedGitHubEvent;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asStr(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asNum(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned || "item";
}

function buildSessionId(repository: string, scopeKey: string): string {
  const repoHash = sha256Hex(repository).slice(0, 10);
  const tail = sanitizeSegment(scopeKey).slice(0, 48);
  return `github_${repoHash}_${tail}`.slice(0, 100);
}

function stripRefPrefix(rawRef: string): string {
  return rawRef.replace(/^refs\/(heads|tags)\//, "");
}

function constantTimeHexEqual(leftHex: string, rightHex: string): boolean {
  if (leftHex.length !== rightHex.length) return false;
  let diff = 0;
  for (let i = 0; i < leftHex.length; i++) {
    diff |= leftHex.charCodeAt(i) ^ rightHex.charCodeAt(i);
  }
  return diff === 0;
}

export function verifyGitHubWebhookSignature(
  signatureHeader: string | undefined,
  secret: string | undefined,
  rawBody: string,
): boolean {
  const header = (signatureHeader ?? "").trim();
  const key = (secret ?? "").trim();
  if (!key || !/^sha256=[0-9a-f]{64}$/i.test(header)) return false;
  const receivedHex = header.slice(7).toLowerCase();
  const expectedHex = createHmac("sha256", key).update(rawBody, "utf8").digest("hex").toLowerCase();
  return constantTimeHexEqual(receivedHex, expectedHex);
}

export function normalizeGitHubWebhook(
  headers: Record<string, string>,
  rawBody: string,
): ParsedGitHubWebhook {
  const stage = "github.webhook.parse";
  let payload: Record<string, unknown> | undefined;
  try {
    payload = asRecord(JSON.parse(rawBody));
  } catch (error) {
    throw new PluginKernelError({
      stage,
      code: "ERR_GITHUB_WEBHOOK_BAD_JSON",
      pluginId: GITHUB_PLUGIN_ID,
      reason: error instanceof Error ? error.message : "Invalid GitHub webhook JSON payload",
      cause: error,
    });
  }
  if (!payload) {
    throw new PluginKernelError({
      stage,
      code: "ERR_GITHUB_WEBHOOK_NOT_OBJECT",
      pluginId: GITHUB_PLUGIN_ID,
      reason: "GitHub webhook body must be a JSON object",
    });
  }

  const rawEventHeader = asStr(headers["x-github-event"]).toLowerCase();
  const deliveryHeader = asStr(headers["x-github-delivery"]);
  const deliveryId = deliveryHeader || `sha256:${sha256Hex(`${rawEventHeader}:${rawBody}`).slice(0, 32)}`;
  const repoObj = asRecord(payload.repository);
  const repository = asStr(repoObj?.full_name) || asStr(repoObj?.name) || "unknown-repo";

  if (rawEventHeader === "ping") {
    return {
      kind: "ping",
      deliveryId,
      zen: asStr(payload.zen) || "pong",
      ...(repository !== "unknown-repo" ? { repository } : {}),
    };
  }

  const sender = asRecord(payload.sender);
  const actorId = asNum(sender?.id);
  const actorLogin = asStr(sender?.login) || "unknown";
  const isBotActor = asStr(sender?.type).toLowerCase() === "bot";

  if (rawEventHeader === "pull_request") {
    const pr = asRecord(payload.pull_request);
    const num = asNum(payload.number) ?? asNum(pr?.number);
    const action = asStr(payload.action).toLowerCase() || undefined;
    const targetBranch = asStr(asRecord(pr?.base)?.ref) || undefined;
    const sourceBranch = asStr(asRecord(pr?.head)?.ref) || undefined;
    const title = asStr(pr?.title) || (num !== undefined ? `Pull Request #${num}` : "Pull Request");
    const objectLabel = num !== undefined ? `PR #${num}` : "PR";
    return {
      kind: "event",
      deliveryId,
      eventKind: "pull_request",
      rawEventHeader,
      ...(action ? { action } : {}),
      repository,
      objectLabel,
      title,
      bodyText: asStr(pr?.body),
      ...(actorId !== undefined ? { actorId } : {}),
      actorLogin,
      url: asStr(pr?.html_url) || undefined,
      branch: targetBranch ?? sourceBranch,
      sourceBranch,
      targetBranch,
      isBotActor,
      sessionId: buildSessionId(repository, num !== undefined ? `pr_${num}` : `pr_${deliveryId}`),
      extraSummaryLines: [
        ...(action ? [`Action: ${action}`] : []),
        ...(sourceBranch && targetBranch ? [`Branches: ${sourceBranch} -> ${targetBranch}`] : []),
        ...(asStr(pr?.state) ? [`State: ${asStr(pr?.state)}`] : []),
      ],
    };
  }

  if (rawEventHeader === "issues") {
    const issue = asRecord(payload.issue);
    const num = asNum(issue?.number);
    const action = asStr(payload.action).toLowerCase() || undefined;
    const title = asStr(issue?.title) || (num !== undefined ? `Issue #${num}` : "Issue");
    const objectLabel = num !== undefined ? `Issue #${num}` : "Issue";
    return {
      kind: "event",
      deliveryId,
      eventKind: "issue",
      rawEventHeader,
      ...(action ? { action } : {}),
      repository,
      objectLabel,
      title,
      bodyText: asStr(issue?.body),
      ...(actorId !== undefined ? { actorId } : {}),
      actorLogin,
      url: asStr(issue?.html_url) || undefined,
      isBotActor,
      sessionId: buildSessionId(repository, num !== undefined ? `issue_${num}` : `issue_${deliveryId}`),
      extraSummaryLines: [
        ...(action ? [`Action: ${action}`] : []),
        ...(asStr(issue?.state) ? [`State: ${asStr(issue?.state)}`] : []),
      ],
    };
  }

  if (
    rawEventHeader === "issue_comment" ||
    rawEventHeader === "pull_request_review" ||
    rawEventHeader === "pull_request_review_comment"
  ) {
    const action = asStr(payload.action).toLowerCase() || undefined;
    const pr = asRecord(payload.pull_request);
    const issue = asRecord(payload.issue);
    const comment = asRecord(payload.comment);
    const review = asRecord(payload.review);

    const isPr = Boolean(pr) || Boolean(asRecord(issue?.pull_request));
    const num = asNum(pr?.number) ?? asNum(issue?.number);
    const scopeKey =
      num !== undefined
        ? isPr
          ? `pr_${num}`
          : `issue_${num}`
        : `comment_${asNum(comment?.id) ?? asNum(review?.id) ?? deliveryId}`;
    const objectLabel =
      num !== undefined
        ? `${isPr ? "PR" : "Issue"} #${num} comment`
        : "Comment";
    const title = asStr(pr?.title) || asStr(issue?.title) || objectLabel;
    const bodyText =
      rawEventHeader === "pull_request_review" ? asStr(review?.body) : asStr(comment?.body);
    const branch = asStr(asRecord(pr?.base)?.ref) || asStr(asRecord(pr?.head)?.ref) || undefined;
    const reviewState = asStr(review?.state).toLowerCase();
    const url =
      asStr(comment?.html_url) ||
      asStr(review?.html_url) ||
      asStr(pr?.html_url) ||
      asStr(issue?.html_url) ||
      undefined;

    return {
      kind: "event",
      deliveryId,
      eventKind: "comment",
      rawEventHeader,
      ...(action ? { action } : {}),
      repository,
      objectLabel,
      title,
      bodyText,
      ...(actorId !== undefined ? { actorId } : {}),
      actorLogin,
      url,
      ...(branch ? { branch } : {}),
      isBotActor,
      sessionId: buildSessionId(repository, scopeKey),
      extraSummaryLines: [
        ...(action ? [`Action: ${action}`] : []),
        ...(reviewState ? [`Review State: ${reviewState}`] : []),
      ],
    };
  }

  if (rawEventHeader === "push") {
    const rawRef = asStr(payload.ref);
    const branch = stripRefPrefix(rawRef) || "default";
    const commits = Array.isArray(payload.commits) ? payload.commits : [];
    const commitLines = commits
      .slice(0, 8)
      .map((item) => {
        const c = asRecord(item);
        if (!c) return "";
        const sha = asStr(c.id).slice(0, 8);
        const msg = asStr(c.message).split("\n")[0] || "";
        return sha ? `- ${sha}: ${msg}` : msg;
      })
      .filter(Boolean);
    const firstTitle = commitLines[0]?.replace(/^- [0-9a-f]+:\s*/, "") || `Push to ${branch}`;
    return {
      kind: "event",
      deliveryId,
      eventKind: "push",
      rawEventHeader,
      repository,
      objectLabel: `push ${branch}`,
      title: firstTitle,
      bodyText: commitLines.join("\n"),
      ...(actorId !== undefined ? { actorId } : {}),
      actorLogin,
      url: asStr(payload.compare) || asStr(repoObj?.html_url) || undefined,
      branch,
      isBotActor,
      sessionId: buildSessionId(repository, `push_${branch}`),
      extraSummaryLines: [
        `Ref: ${rawRef || branch}`,
        `Commits: ${commits.length}`,
      ],
    };
  }

  if (rawEventHeader === "workflow_run") {
    const run = asRecord(payload.workflow_run);
    const action = asStr(payload.action).toLowerCase() || undefined;
    const runId = asNum(run?.id);
    const workflowName = asStr(run?.name) || asStr(asRecord(payload.workflow)?.name) || "Workflow";
    const status = asStr(run?.status).toLowerCase() || "unknown";
    const conclusion = asStr(run?.conclusion).toLowerCase() || undefined;
    const branch = asStr(run?.head_branch) || undefined;
    const prs = Array.isArray(run?.pull_requests) ? run.pull_requests : [];
    const linkedPrNum = asNum(asRecord(prs[0])?.number);
    const scopeKey = linkedPrNum !== undefined ? `pr_${linkedPrNum}` : `workflow_${runId ?? deliveryId}`;
    return {
      kind: "event",
      deliveryId,
      eventKind: "workflow_run",
      rawEventHeader,
      ...(action ? { action } : {}),
      ...(conclusion ? { workflowConclusion: conclusion } : {}),
      repository,
      objectLabel: runId !== undefined ? `Run #${runId}` : "Workflow Run",
      title: `${workflowName}: ${conclusion ?? status}${branch ? ` (${branch})` : ""}`,
      bodyText: "",
      ...(actorId !== undefined ? { actorId } : {}),
      actorLogin,
      url: asStr(run?.html_url) || undefined,
      branch,
      isBotActor,
      sessionId: buildSessionId(repository, scopeKey),
      extraSummaryLines: [
        ...(action ? [`Action: ${action}`] : []),
        `Status: ${status}`,
        ...(conclusion ? [`Conclusion: ${conclusion}`] : []),
        ...(branch ? [`Branch: ${branch}`] : []),
        ...(linkedPrNum !== undefined ? [`Pull Request: #${linkedPrNum}`] : []),
      ],
    };
  }

  throw new PluginKernelError({
    stage,
    code: "ERR_GITHUB_UNSUPPORTED_EVENT",
    pluginId: GITHUB_PLUGIN_ID,
    reason: `Unsupported GitHub webhook event "${rawEventHeader || "unknown"}"`,
  });
}
