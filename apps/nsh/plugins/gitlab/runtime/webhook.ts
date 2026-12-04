import { createHash } from "node:crypto";
import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { GitLabEventKind } from "../contracts.js";
import { GITLAB_PLUGIN_ID } from "../manifest.js";

export interface NormalizedGitLabEvent {
  deliveryId: string;
  eventKind: GitLabEventKind;
  rawEventHeader: string;
  action?: string;
  pipelineStatus?: string;
  projectId?: number;
  projectPath: string;
  objectLabel: string;
  title: string;
  bodyText: string;
  actorId?: number;
  actorUsername: string;
  actorName: string;
  url?: string;
  branch?: string;
  sourceBranch?: string;
  targetBranch?: string;
  isSystem: boolean;
  sessionId: string;
  extraSummaryLines: string[];
}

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

function sanitizeSessionSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned || "item";
}

function buildSessionId(projectPath: string, scopeKey: string): string {
  const projHash = sha256Hex(projectPath).slice(0, 10);
  const tail = sanitizeSessionSegment(scopeKey).slice(0, 48);
  return `gitlab_${projHash}_${tail}`.slice(0, 100);
}

function stripRefPrefix(rawRef: string): string {
  return rawRef.replace(/^refs\/(heads|tags)\//, "");
}

export function verifyGitLabWebhookToken(
  received: string | undefined,
  expected: string | undefined,
): boolean {
  const left = (received ?? "").trim();
  const right = (expected ?? "").trim();
  if (!left || !right) return false;
  // Constant-time byte XOR on fixed-length digests so QuickJS/LLRT runtimes without crypto.timingSafeEqual stay safe.
  const leftDigest = createHash("sha256").update(left, "utf8").digest();
  const rightDigest = createHash("sha256").update(right, "utf8").digest();
  if (leftDigest.length !== rightDigest.length) return false;
  let diff = 0;
  for (let i = 0; i < leftDigest.length; i++) {
    diff |= leftDigest[i]! ^ rightDigest[i]!;
  }
  return diff === 0;
}

function resolveEventKind(rawEventHeader: string, objectKind: string): GitLabEventKind | undefined {
  const kind = objectKind.toLowerCase();
  const header = rawEventHeader.toLowerCase();
  if (kind === "merge_request" || header.includes("merge request")) return "merge_request";
  if (kind === "issue" || kind === "work_item" || header.includes("issue")) return "issue";
  if (kind === "note" || header.includes("note")) return "note";
  if (kind === "push" || kind === "tag_push" || header.includes("push")) return "push";
  if (kind === "pipeline" || header.includes("pipeline")) return "pipeline";
  return undefined;
}

export function normalizeGitLabWebhook(
  headers: Record<string, string>,
  rawBody: string,
): NormalizedGitLabEvent {
  const stage = "gitlab.webhook.parse";
  let payloadRecord: Record<string, unknown> | undefined;
  try {
    payloadRecord = asRecord(JSON.parse(rawBody));
  } catch (error) {
    throw new PluginKernelError({
      stage,
      code: "ERR_GITLAB_WEBHOOK_BAD_JSON",
      pluginId: GITLAB_PLUGIN_ID,
      reason: error instanceof Error ? error.message : "Invalid GitLab webhook JSON payload",
      cause: error,
    });
  }
  if (!payloadRecord) {
    throw new PluginKernelError({
      stage,
      code: "ERR_GITLAB_WEBHOOK_NOT_OBJECT",
      pluginId: GITLAB_PLUGIN_ID,
      reason: "GitLab webhook body must be a JSON object",
    });
  }

  const rawEventHeader = asStr(headers["x-gitlab-event"]) || asStr(payloadRecord.event_name) || "unknown";
  const objectKind = asStr(payloadRecord.object_kind) || asStr(payloadRecord.event_type);
  const eventKind = resolveEventKind(rawEventHeader, objectKind);
  if (!eventKind) {
    throw new PluginKernelError({
      stage,
      code: "ERR_GITLAB_UNSUPPORTED_EVENT",
      pluginId: GITLAB_PLUGIN_ID,
      reason: `Unsupported GitLab webhook event "${rawEventHeader}" (${objectKind || "unknown"})`,
    });
  }

  const project = asRecord(payloadRecord.project);
  const attrs = asRecord(payloadRecord.object_attributes);
  const userObj = asRecord(payloadRecord.user);
  const projectId = asNum(project?.id) ?? asNum(payloadRecord.project_id);
  const projectPath =
    asStr(project?.path_with_namespace) ||
    asStr(asRecord(payloadRecord.repository)?.name) ||
    (projectId !== undefined ? `project-${projectId}` : "unknown-project");

  const deliveryHeader = asStr(headers["x-gitlab-event-uuid"]) || asStr(headers["x-gitlab-webhook-uuid"]);
  const deliveryId = deliveryHeader || `sha256:${sha256Hex(`${rawEventHeader}:${rawBody}`).slice(0, 32)}`;

  const actorId = asNum(userObj?.id) ?? asNum(payloadRecord.user_id);
  const actorUsername = asStr(userObj?.username) || asStr(payloadRecord.user_username) || "unknown";
  const actorName = asStr(userObj?.name) || asStr(payloadRecord.user_name) || actorUsername;

  if (eventKind === "merge_request") {
    const iid = asNum(attrs?.iid);
    const title = asStr(attrs?.title) || (iid !== undefined ? `Merge Request !${iid}` : "Merge Request");
    const action = asStr(attrs?.action).toLowerCase() || undefined;
    const targetBranch = asStr(attrs?.target_branch) || undefined;
    const sourceBranch = asStr(attrs?.source_branch) || undefined;
    const objectLabel = iid !== undefined ? `!${iid}` : "MR";
    const sessionId = buildSessionId(projectPath, iid !== undefined ? `mr_${iid}` : `mr_${deliveryId}`);
    return {
      deliveryId,
      eventKind,
      rawEventHeader,
      ...(action ? { action } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
      projectPath,
      objectLabel,
      title,
      bodyText: asStr(attrs?.description),
      ...(actorId !== undefined ? { actorId } : {}),
      actorUsername,
      actorName,
      url: asStr(attrs?.url) || undefined,
      branch: targetBranch ?? sourceBranch,
      sourceBranch,
      targetBranch,
      isSystem: false,
      sessionId,
      extraSummaryLines: [
        ...(action ? [`Action: ${action}`] : []),
        ...(sourceBranch && targetBranch ? [`Branches: ${sourceBranch} -> ${targetBranch}`] : []),
        ...(asStr(attrs?.state) ? [`State: ${asStr(attrs?.state)}`] : []),
      ],
    };
  }

  if (eventKind === "issue") {
    const iid = asNum(attrs?.iid);
    const title = asStr(attrs?.title) || (iid !== undefined ? `Issue #${iid}` : "Issue");
    const action = asStr(attrs?.action).toLowerCase() || undefined;
    const objectLabel = iid !== undefined ? `#${iid}` : "Issue";
    const sessionId = buildSessionId(projectPath, iid !== undefined ? `issue_${iid}` : `issue_${deliveryId}`);
    return {
      deliveryId,
      eventKind,
      rawEventHeader,
      ...(action ? { action } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
      projectPath,
      objectLabel,
      title,
      bodyText: asStr(attrs?.description),
      ...(actorId !== undefined ? { actorId } : {}),
      actorUsername,
      actorName,
      url: asStr(attrs?.url) || undefined,
      isSystem: false,
      sessionId,
      extraSummaryLines: [
        ...(action ? [`Action: ${action}`] : []),
        ...(asStr(attrs?.state) ? [`State: ${asStr(attrs?.state)}`] : []),
      ],
    };
  }

  if (eventKind === "note") {
    const mr = asRecord(payloadRecord.merge_request);
    const issue = asRecord(payloadRecord.issue);
    const commit = asRecord(payloadRecord.commit);
    const noteableType = asStr(attrs?.noteable_type);
    const noteText = asStr(attrs?.note);
    const isSystem = attrs?.system === true;

    let scopeKey = `note_${asNum(attrs?.id) ?? deliveryId}`;
    let objectLabel = "Note";
    let targetTitle = noteableType || "Comment";
    let branch: string | undefined;

    if (mr && asNum(mr.iid) !== undefined) {
      const mrIid = asNum(mr.iid)!;
      scopeKey = `mr_${mrIid}`;
      objectLabel = `!${mrIid} comment`;
      targetTitle = asStr(mr.title) || `MR !${mrIid}`;
      branch = asStr(mr.target_branch) || asStr(mr.source_branch) || undefined;
    } else if (issue && asNum(issue.iid) !== undefined) {
      const issueIid = asNum(issue.iid)!;
      scopeKey = `issue_${issueIid}`;
      objectLabel = `#${issueIid} comment`;
      targetTitle = asStr(issue.title) || `Issue #${issueIid}`;
    } else if (commit && asStr(commit.id)) {
      const shortSha = asStr(commit.id).slice(0, 8);
      scopeKey = `commit_${shortSha}`;
      objectLabel = `commit ${shortSha}`;
      targetTitle = asStr(commit.title) || `Commit ${shortSha}`;
    }

    return {
      deliveryId,
      eventKind,
      rawEventHeader,
      ...(projectId !== undefined ? { projectId } : {}),
      projectPath,
      objectLabel,
      title: targetTitle,
      bodyText: noteText,
      ...(actorId !== undefined ? { actorId } : {}),
      actorUsername,
      actorName,
      url: asStr(attrs?.url) || asStr(mr?.url) || asStr(issue?.url) || undefined,
      ...(branch ? { branch } : {}),
      isSystem,
      sessionId: buildSessionId(projectPath, scopeKey),
      extraSummaryLines: [
        ...(noteableType ? [`Target Type: ${noteableType}`] : []),
        ...(asNum(attrs?.id) !== undefined ? [`Note ID: ${asNum(attrs?.id)}`] : []),
      ],
    };
  }

  if (eventKind === "push") {
    const rawRef = asStr(payloadRecord.ref);
    const branch = stripRefPrefix(rawRef) || "default";
    const totalCommits = asNum(payloadRecord.total_commits_count);
    const commits = Array.isArray(payloadRecord.commits) ? payloadRecord.commits : [];
    const commitLines = commits
      .slice(0, 8)
      .map((item) => {
        const c = asRecord(item);
        if (!c) return "";
        const sha = asStr(c.id).slice(0, 8);
        const msg = asStr(c.title) || asStr(c.message).split("\n")[0] || "";
        return sha ? `- ${sha}: ${msg}` : msg;
      })
      .filter(Boolean);
    const firstTitle = commitLines[0]?.replace(/^- [0-9a-f]+:\s*/, "") || `Push to ${branch}`;
    return {
      deliveryId,
      eventKind,
      rawEventHeader,
      ...(projectId !== undefined ? { projectId } : {}),
      projectPath,
      objectLabel: `push ${branch}`,
      title: firstTitle,
      bodyText: commitLines.join("\n"),
      ...(actorId !== undefined ? { actorId } : {}),
      actorUsername,
      actorName,
      url: asStr(asRecord(commits[commits.length - 1])?.url) || asStr(project?.web_url) || undefined,
      branch,
      isSystem: false,
      sessionId: buildSessionId(projectPath, `push_${branch}`),
      extraSummaryLines: [
        `Ref: ${rawRef || branch}`,
        ...(totalCommits !== undefined ? [`Commits: ${totalCommits}`] : []),
      ],
    };
  }

  // Pipeline event
  const mr = asRecord(payloadRecord.merge_request);
  const mrIid = asNum(mr?.iid);
  const pipelineId = asNum(attrs?.id);
  const pipelineStatus = asStr(attrs?.status).toLowerCase() || "unknown";
  const ref = asStr(attrs?.ref) || undefined;
  const builds = Array.isArray(payloadRecord.builds) ? payloadRecord.builds : [];
  const failedJobs = builds
    .map((item) => asRecord(item))
    .filter((job): job is Record<string, unknown> => job !== undefined && asStr(job.status).toLowerCase() === "failed")
    .slice(0, 8)
    .map((job) => {
      const id = asNum(job.id);
      const name = asStr(job.name) || "job";
      const stageName = asStr(job.stage) || "stage";
      const reason = asStr(job.failure_reason);
      return `- #${id ?? "?"} ${name} (${stageName})${reason ? `: ${reason}` : ""}`;
    });

  const scopeKey = mrIid !== undefined ? `mr_${mrIid}` : `pipeline_${pipelineId ?? deliveryId}`;
  const projectWeb = asStr(project?.web_url);
  const pipelineUrl = asStr(attrs?.url) || (projectWeb && pipelineId !== undefined ? `${projectWeb}/-/pipelines/${pipelineId}` : "");

  return {
    deliveryId,
    eventKind,
    rawEventHeader,
    pipelineStatus,
    ...(projectId !== undefined ? { projectId } : {}),
    projectPath,
    objectLabel: pipelineId !== undefined ? `Pipeline #${pipelineId}` : "Pipeline",
    title: `Pipeline ${pipelineStatus}${ref ? ` (${ref})` : ""}`,
    bodyText: failedJobs.length > 0 ? `Failed jobs:\n${failedJobs.join("\n")}` : "",
    ...(actorId !== undefined ? { actorId } : {}),
    actorUsername,
    actorName,
    url: pipelineUrl || undefined,
    branch: ref,
    isSystem: false,
    sessionId: buildSessionId(projectPath, scopeKey),
    extraSummaryLines: [
      `Pipeline Status: ${pipelineStatus}`,
      ...(ref ? [`Ref: ${ref}`] : []),
      ...(mrIid !== undefined ? [`Merge Request: !${mrIid}`] : []),
      ...(asNum(attrs?.duration) !== undefined ? [`Duration: ${asNum(attrs?.duration)}s`] : []),
    ],
  };
}

