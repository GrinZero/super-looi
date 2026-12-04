import assert from "node:assert/strict";
import test from "node:test";
import type { GitLabTriggerRule } from "../plugins/gitlab/contracts.js";
import {
  buildGlabConfigYaml,
  parseGitLabInstance,
  syncGitLabCli,
} from "../plugins/gitlab/runtime/guest-cli.js";
import {
  AGENT_COMMENT_MARKER,
  buildTriggerPrompt,
  detectLoopOrSelfEvent,
  matchTriggerRule,
  matchWildcardPattern,
} from "../plugins/gitlab/runtime/matcher.js";
import {
  sanitizePublicBaseUrl,
  validateWebhookPort,
} from "../plugins/gitlab/runtime/state-helpers.js";
import {
  normalizeGitLabWebhook,
  verifyGitLabWebhookToken,
} from "../plugins/gitlab/runtime/webhook.js";

test("parseGitLabInstance, validateWebhookPort, sanitizePublicBaseUrl, and buildGlabConfigYaml preserve port hosts & strict validation", () => {
  const com = parseGitLabInstance("https://gitlab.com/");
  assert.deepEqual(com, {
    baseUrl: "https://gitlab.com",
    host: "gitlab.com",
    apiHost: "gitlab.com",
    apiProtocol: "https",
    subfolder: "",
  });

  const selfHosted = parseGitLabInstance("http://git.corp.local:8080/gitlab/");
  assert.deepEqual(selfHosted, {
    baseUrl: "http://git.corp.local:8080/gitlab",
    host: "git.corp.local",
    apiHost: "git.corp.local:8080",
    apiProtocol: "http",
    subfolder: "gitlab",
  });

  assert.throws(
    () => parseGitLabInstance("ftp://gitlab.com"),
    (err: any) => err?.code === "ERR_GITLAB_UNSUPPORTED_PROTOCOL",
  );
  assert.throws(
    () => parseGitLabInstance("https://gitlab.com?bad=1"),
    (err: any) => err?.code === "ERR_GITLAB_UNSUPPORTED_URL_PARTS",
  );
  assert.throws(
    () => sanitizePublicBaseUrl("https://user:pass@hook.example.com"),
    (err: any) => err?.code === "ERR_GITLAB_UNSUPPORTED_URL_PARTS",
  );
  assert.throws(
    () => sanitizePublicBaseUrl("https://hook.example.com?token=abc"),
    (err: any) => err?.code === "ERR_GITLAB_UNSUPPORTED_URL_PARTS",
  );
  assert.throws(
    () => validateWebhookPort(70000, 18765),
    (err: any) => err?.code === "ERR_GITLAB_INVALID_PORT",
  );
  assert.equal(validateWebhookPort(19000, 18765), 19000);

  const yaml = buildGlabConfigYaml({
    instanceUrl: "http://git.corp.local:8080/gitlab",
    token: 'glpat-"quoted":test',
    username: "looi-bot",
  });
  // Ports must be preserved in both host and hosts key to match glab splitHostnameAndSubfolder.
  assert.match(yaml, /^git_protocol: https/m);
  assert.match(yaml, /check_update: false/);
  assert.match(yaml, /^host: "git\.corp\.local:8080"$/m);
  assert.match(yaml, /^  "git\.corp\.local:8080":$/m);
  assert.match(yaml, /token: "glpat-\\"quoted\\":test"/);
  assert.match(yaml, /api_host: "git\.corp\.local:8080"/);
  assert.match(yaml, /api_protocol: "http"/);
  assert.match(yaml, /user: "looi-bot"/);
  assert.match(yaml, /subfolder: "gitlab"/);
});

test("syncGitLabCli rejects aborted signals and non-guest platforms cleanly", async () => {
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    () => syncGitLabCli("enable", undefined, aborted.signal),
    (err: any) => err?.code === "ERR_GITLAB_CLI_ABORTED",
  );
  await assert.rejects(
    () => syncGitLabCli("enable"),
    (err: any) => err?.code === "ERR_GITLAB_GUEST_REQUIRED",
  );
});

test("webhook normalization, note mention isolation, wildcard matching, and loop guards", () => {
  assert.equal(verifyGitLabWebhookToken("abc", "abc"), true);
  assert.equal(verifyGitLabWebhookToken("abc", "abcd"), false);
  assert.equal(verifyGitLabWebhookToken("", "abc"), false);

  assert.equal(matchWildcardPattern("*", "org/sub/repo"), true);
  assert.equal(matchWildcardPattern("org/*", "org/repo"), true);
  assert.equal(matchWildcardPattern("org/*", "org/sub/repo"), false);
  assert.equal(matchWildcardPattern("org/**", "org/sub/repo"), true);

  const mrEvent = normalizeGitLabWebhook(
    { "x-gitlab-event": "Merge Request Hook", "x-gitlab-event-uuid": "uuid-mr-1" },
    JSON.stringify({
      object_kind: "merge_request",
      project: { id: 7, path_with_namespace: "platform/core/api" },
      user: { id: 10, username: "alice", name: "Alice" },
      object_attributes: {
        iid: 42,
        title: "feat: /looi helper command",
        description: "Support streaming",
        action: "open",
        state: "opened",
        source_branch: "feat/stream",
        target_branch: "main",
        url: "https://gitlab.com/platform/core/api/-/merge_requests/42",
      },
    }),
  );

  // Parent MR title contains "/looi", but note body only says "LGTM" -> must NOT match mention/command note rule.
  const plainNoteUnderKeywordMr = normalizeGitLabWebhook(
    { "x-gitlab-event": "Note Hook", "x-gitlab-event-uuid": "uuid-note-plain" },
    JSON.stringify({
      object_kind: "note",
      project: { id: 7, path_with_namespace: "platform/core/api" },
      user: { id: 10, username: "alice", name: "Alice" },
      merge_request: { iid: 42, title: "feat: /looi helper command", target_branch: "main" },
      object_attributes: { id: 900, noteable_type: "MergeRequest", note: "LGTM", system: false },
    }),
  );

  const mentionNote = normalizeGitLabWebhook(
    { "x-gitlab-event": "Note Hook", "x-gitlab-event-uuid": "uuid-note-1" },
    JSON.stringify({
      object_kind: "note",
      project: { id: 7, path_with_namespace: "platform/core/api" },
      user: { id: 10, username: "alice", name: "Alice" },
      merge_request: { iid: 42, title: "feat: streaming", target_branch: "main" },
      object_attributes: {
        id: 901,
        noteable_type: "MergeRequest",
        note: "@looi-bot check edge cases",
        system: false,
        url: "https://gitlab.com/platform/core/api/-/merge_requests/42#note_901",
      },
    }),
  );

  assert.equal(mrEvent.sessionId, mentionNote.sessionId);

  const systemNote = normalizeGitLabWebhook(
    { "x-gitlab-event": "Note Hook" },
    JSON.stringify({
      object_kind: "note",
      project: { path_with_namespace: "platform/core/api" },
      user: { id: 99, username: "looi-bot" },
      object_attributes: { note: "assigned to @alice", system: true },
    }),
  );
  assert.ok(detectLoopOrSelfEvent(systemNote, { ignoreSelfActor: false }));

  const markedNote = normalizeGitLabWebhook(
    { "x-gitlab-event": "Note Hook" },
    JSON.stringify({
      object_kind: "note",
      project: { path_with_namespace: "platform/core/api" },
      user: { id: 10, username: "alice" },
      object_attributes: { note: `Review done ${AGENT_COMMENT_MARKER}`, system: false },
    }),
  );
  assert.ok(detectLoopOrSelfEvent(markedNote, { ignoreSelfActor: false }));

  const pipeline = normalizeGitLabWebhook(
    { "x-gitlab-event": "Pipeline Hook", "x-gitlab-event-uuid": "uuid-pipe-1" },
    JSON.stringify({
      object_kind: "pipeline",
      project: { id: 7, path_with_namespace: "platform/core/api" },
      user: { id: 12, username: "bob" },
      merge_request: { iid: 42 },
      object_attributes: { id: 555, status: "failed", ref: "main", duration: 92 },
      builds: [{ id: 88, name: "unit-tests", stage: "test", status: "failed", failure_reason: "script_failure" }],
    }),
  );
  assert.equal(pipeline.sessionId, mrEvent.sessionId);
  assert.match(pipeline.bodyText, /#88 unit-tests \(test\): script_failure/);

  const issue = normalizeGitLabWebhook(
    { "x-gitlab-event": "Issue Hook", "x-gitlab-event-uuid": "uuid-issue-1" },
    JSON.stringify({
      object_kind: "issue",
      project: { path_with_namespace: "platform/core/api" },
      user: { id: 12, username: "bob" },
      object_attributes: { iid: 9, title: "Bug", action: "open", description: "Crash" },
    }),
  );
  assert.equal(issue.objectLabel, "#9");

  const push = normalizeGitLabWebhook(
    { "x-gitlab-event": "Push Hook", "x-gitlab-event-uuid": "uuid-push-1" },
    JSON.stringify({
      object_kind: "push",
      ref: "refs/heads/release/v2",
      user_id: 12,
      user_username: "bob",
      project: { path_with_namespace: "platform/core/api" },
      commits: [{ id: "abcdef123456", title: "chore: bump" }],
    }),
  );
  assert.equal(push.branch, "release/v2");

  const rules: GitLabTriggerRule[] = [
    {
      id: "r1",
      name: "Pipeline fail",
      enabled: true,
      projectPattern: "platform/**",
      events: ["pipeline"],
      pipelineStatuses: ["failed"],
      branchPattern: "main",
    },
    {
      id: "r2",
      name: "Note mention",
      enabled: true,
      projectPattern: "*",
      events: ["note"],
      requireMentionOrCommand: true,
    },
  ];
  assert.equal(matchTriggerRule(plainNoteUnderKeywordMr, rules, "looi-bot"), undefined);
  assert.equal(matchTriggerRule(pipeline, rules, "looi-bot")?.id, "r1");
  assert.equal(matchTriggerRule(mentionNote, rules, "looi-bot")?.id, "r2");
  const prompt = buildTriggerPrompt(mentionNote, rules[1]!, "https://gitlab.com");
  assert.match(prompt, /glab --repo platform\/core\/api/);
  assert.match(prompt, /<!-- looi-agent -->/);
});
