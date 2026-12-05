import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import type { GitHubTriggerRule } from "../plugins/github/contracts.js";
import { parseGitHubInstance } from "../plugins/github/runtime/client.js";
import {
  buildGhConfigYaml,
  buildGhHostsYaml,
  syncGitHubCli,
} from "../plugins/github/runtime/guest-cli.js";
import {
  AGENT_COMMENT_MARKER,
  buildTriggerPrompt,
  detectLoopOrSelfEvent,
  matchTriggerRule,
  matchWildcardPattern,
} from "../plugins/github/runtime/matcher.js";
import {
  sanitizePublicBaseUrl,
  validateWebhookPort,
} from "../plugins/github/runtime/state-helpers.js";
import {
  normalizeGitHubWebhook,
  verifyGitHubWebhookSignature,
} from "../plugins/github/runtime/webhook.js";

function signPayload(secret: string, body: string): string {
  const hex = createHmac("sha256", secret).update(body, "utf8").digest("hex");
  return `sha256=${hex}`;
}

test("parseGitHubInstance, GH hosts/config YAML generation, and listener validators", () => {
  assert.deepEqual(parseGitHubInstance("https://github.com/"), {
    webBaseUrl: "https://github.com",
    apiBaseUrl: "https://api.github.com",
    host: "github.com",
  });

  assert.deepEqual(parseGitHubInstance("https://github.corp.local:8443/"), {
    webBaseUrl: "https://github.corp.local:8443",
    apiBaseUrl: "https://github.corp.local:8443/api/v3",
    host: "github.corp.local:8443",
  });

  assert.throws(
    () => parseGitHubInstance("ftp://github.com"),
    (err: any) => err?.code === "ERR_GITHUB_UNSUPPORTED_PROTOCOL",
  );
  assert.throws(
    () => parseGitHubInstance("https://github.com?bad=1"),
    (err: any) => err?.code === "ERR_GITHUB_UNSUPPORTED_URL_PARTS",
  );
  assert.throws(
    () => sanitizePublicBaseUrl("https://user:pass@hook.example.com"),
    (err: any) => err?.code === "ERR_GITHUB_UNSUPPORTED_URL_PARTS",
  );
  assert.throws(
    () => validateWebhookPort(70000, 18766),
    (err: any) => err?.code === "ERR_GITHUB_INVALID_PORT",
  );
  assert.equal(validateWebhookPort(19001, 18766), 19001);

  const cfgYaml = buildGhConfigYaml();
  assert.match(cfgYaml, /git_protocol: https/);
  assert.match(cfgYaml, /prompt: disabled/);

  const hostsYaml = buildGhHostsYaml({
    instanceUrl: "https://github.corp.local:8443",
    token: 'ghp_"quoted":test',
    login: "looi-bot",
  });
  assert.match(hostsYaml, /^"github\.corp\.local:8443":$/m);
  assert.match(hostsYaml, /oauth_token: "ghp_\\"quoted\\":test"/);
  assert.match(hostsYaml, /user: "looi-bot"/);
});

test("syncGitHubCli rejects aborted signals and non-guest platforms cleanly", async () => {
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    () => syncGitHubCli("enable", undefined, aborted.signal),
    (err: any) => err?.code === "ERR_GITHUB_CLI_ABORTED",
  );
  await assert.rejects(
    () => syncGitHubCli("enable"),
    (err: any) => err?.code === "ERR_GITHUB_GUEST_REQUIRED",
  );
});

test("HMAC-SHA256 verification, ping, 5 event normalizations, rule matching, and loop guards", () => {
  const rawPing = JSON.stringify({ zen: "Keep it logically awesome.", repository: { full_name: "org/repo" } });
  const validSig = signPayload("my-secret", rawPing);
  assert.equal(verifyGitHubWebhookSignature(validSig, "my-secret", rawPing), true);
  assert.equal(verifyGitHubWebhookSignature(validSig.replace(/.$/, validSig.endsWith("0") ? "1" : "0"), "my-secret", rawPing), false);
  assert.equal(verifyGitHubWebhookSignature("sha1=deadbeef", "my-secret", rawPing), false);
  assert.equal(verifyGitHubWebhookSignature("", "my-secret", rawPing), false);

  const ping = normalizeGitHubWebhook({ "x-github-event": "ping", "x-github-delivery": "d-ping" }, rawPing);
  assert.equal(ping.kind, "ping");
  assert.equal(ping.zen, "Keep it logically awesome.");

  assert.equal(matchWildcardPattern("*", "org/repo"), true);
  assert.equal(matchWildcardPattern("org/*", "org/repo"), true);
  assert.equal(matchWildcardPattern("org/*", "other/repo"), false);

  const prParsed = normalizeGitHubWebhook(
    { "x-github-event": "pull_request", "x-github-delivery": "d-pr-1" },
    JSON.stringify({
      action: "opened",
      number: 42,
      repository: { full_name: "GrinZero/super-looi" },
      sender: { id: 10, login: "alice", type: "User" },
      pull_request: {
        number: 42,
        title: "feat: /looi helper command",
        body: "Support streaming",
        state: "open",
        html_url: "https://github.com/GrinZero/super-looi/pull/42",
        head: { ref: "feat/stream" },
        base: { ref: "main" },
      },
    }),
  );
  assert.equal(prParsed.kind, "event");

  // Parent PR title contains "/looi", but comment body only says "LGTM" -> must NOT match mention/command rule.
  const plainComment = normalizeGitHubWebhook(
    { "x-github-event": "issue_comment", "x-github-delivery": "d-comment-plain" },
    JSON.stringify({
      action: "created",
      repository: { full_name: "GrinZero/super-looi" },
      sender: { id: 10, login: "alice" },
      issue: {
        number: 42,
        title: "feat: /looi helper command",
        pull_request: { url: "https://api.github.com/repos/GrinZero/super-looi/pulls/42" },
      },
      comment: { id: 900, body: "LGTM" },
    }),
  );
  assert.equal(plainComment.kind, "event");

  const reviewComment = normalizeGitHubWebhook(
    { "x-github-event": "pull_request_review", "x-github-delivery": "d-review-1" },
    JSON.stringify({
      action: "submitted",
      repository: { full_name: "GrinZero/super-looi" },
      sender: { id: 10, login: "alice" },
      pull_request: { number: 42, title: "feat: streaming", base: { ref: "main" } },
      review: { id: 901, body: "@looi-bot check edge cases", state: "commented" },
    }),
  );
  assert.equal(reviewComment.kind, "event");
  assert.equal(reviewComment.sessionId, prParsed.sessionId);

  const markedComment = normalizeGitHubWebhook(
    { "x-github-event": "issue_comment" },
    JSON.stringify({
      action: "created",
      repository: { full_name: "GrinZero/super-looi" },
      sender: { id: 10, login: "alice" },
      issue: { number: 5, title: "Issue" },
      comment: { id: 902, body: `Done ${AGENT_COMMENT_MARKER}` },
    }),
  );
  assert.equal(markedComment.kind, "event");
  assert.ok(detectLoopOrSelfEvent(markedComment, { ignoreSelfActor: false }));

  const workflow = normalizeGitHubWebhook(
    { "x-github-event": "workflow_run", "x-github-delivery": "d-wf-1" },
    JSON.stringify({
      action: "completed",
      repository: { full_name: "GrinZero/super-looi" },
      sender: { id: 12, login: "bob" },
      workflow_run: {
        id: 555,
        name: "CI",
        status: "completed",
        conclusion: "failure",
        head_branch: "main",
        html_url: "https://github.com/GrinZero/super-looi/actions/runs/555",
        pull_requests: [{ number: 42 }],
      },
    }),
  );
  assert.equal(workflow.kind, "event");
  assert.equal(workflow.sessionId, prParsed.sessionId);
  assert.equal(workflow.workflowConclusion, "failure");

  const issue = normalizeGitHubWebhook(
    { "x-github-event": "issues", "x-github-delivery": "d-issue-1" },
    JSON.stringify({
      action: "opened",
      repository: { full_name: "GrinZero/super-looi" },
      sender: { id: 12, login: "bob" },
      issue: { number: 9, title: "Bug", body: "Crash" },
    }),
  );
  assert.equal(issue.kind, "event");
  assert.equal(issue.objectLabel, "Issue #9");

  const push = normalizeGitHubWebhook(
    { "x-github-event": "push", "x-github-delivery": "d-push-1" },
    JSON.stringify({
      ref: "refs/heads/release/v2",
      repository: { full_name: "GrinZero/super-looi" },
      sender: { id: 12, login: "bob" },
      commits: [{ id: "abcdef123456", message: "chore: bump\n\ndetails" }],
    }),
  );
  assert.equal(push.kind, "event");
  assert.equal(push.branch, "release/v2");

  const rules: GitHubTriggerRule[] = [
    {
      id: "r1",
      name: "CI fail",
      enabled: true,
      repositoryPattern: "GrinZero/*",
      events: ["workflow_run"],
      actions: ["completed"],
      workflowConclusions: ["failure"],
      branchPattern: "main",
    },
    {
      id: "r2",
      name: "Comment mention",
      enabled: true,
      repositoryPattern: "*",
      events: ["comment"],
      requireMentionOrCommand: true,
    },
  ];
  assert.equal(matchTriggerRule(plainComment, rules, "looi-bot"), undefined);
  assert.equal(matchTriggerRule(workflow, rules, "looi-bot")?.id, "r1");
  assert.equal(matchTriggerRule(reviewComment, rules, "looi-bot")?.id, "r2");

  const prompt = buildTriggerPrompt(reviewComment, rules[1]!, "https://github.com");
  assert.match(prompt, /gh --repo GrinZero\/super-looi/);
  assert.match(prompt, /<!-- looi-agent -->/);

  const ghesPrompt = buildTriggerPrompt(reviewComment, rules[1]!, "https://github.corp.local");
  assert.match(ghesPrompt, /gh --repo github\.corp\.local\/GrinZero\/super-looi/);
});
