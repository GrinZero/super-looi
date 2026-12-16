import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  TITLE_LINT_MARKER,
  TRIAGE_MARKER,
  TriageStageError,
  buildDevinChildEnv,
  buildDevinPrompt,
  findTitleLintComments,
  formatInlineCode,
  hasExistingTriageComment,
  isExternalIssue,
  isValidIssueTitle,
  parseCliArgs,
  parseDevinAnalysis,
  renderTriageComment,
  resolveSafeRepoFilePath,
  runCommand,
  sanitizeLlmMarkdown,
} from "./issue-triage.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("isExternalIssue filters external users vs maintainers, bots, and PRs", () => {
  assert.equal(
    isExternalIssue(
      { user: { login: "krzysiek-sowa", type: "User" }, author_association: "NONE" },
      "GrinZero",
    ),
    true,
  );
  assert.equal(
    isExternalIssue(
      { user: { login: "contributor", type: "User" }, author_association: "CONTRIBUTOR" },
      "GrinZero",
    ),
    true,
  );
  assert.equal(
    isExternalIssue(
      { user: { login: "GrinZero", type: "User" }, author_association: "OWNER" },
      "GrinZero",
    ),
    false,
  );
  assert.equal(
    isExternalIssue(
      { user: { login: "team-member", type: "User" }, author_association: "COLLABORATOR" },
      "GrinZero",
    ),
    false,
  );
  assert.equal(
    isExternalIssue(
      { user: { login: "dependabot[bot]", type: "Bot" }, author_association: "NONE" },
      "GrinZero",
    ),
    false,
  );
  assert.equal(
    isExternalIssue(
      {
        user: { login: "someone", type: "User" },
        author_association: "NONE",
        pull_request: { url: "https://example.com" },
      },
      "GrinZero",
    ),
    false,
  );
});

test("isValidIssueTitle strictly enforces CONTRIBUTING.md convention without trimming", () => {
  assert.equal(
    isValidIssueTitle("bug(providers): iOS ChatGPT OAuth sign-in fails with invalid_grant"),
    true,
  );
  assert.equal(isValidIssueTitle("feat(feishu): 支持消息接收 Reaction 反馈"), true);
  assert.equal(
    isValidIssueTitle("[iOS] ChatGPT OAuth sign-in fails with invalid_grant (v0.2.10)"),
    false,
  );
  assert.equal(isValidIssueTitle("bug(scope): placeholder scope must fail"), false);
  assert.equal(isValidIssueTitle("fix(ios): fix is not an allowed type"), false);
  assert.equal(isValidIssueTitle(" bug(ios): leading space must fail"), false);
});

test("parseCliArgs validates CLI flags and environment defaults", () => {
  assert.deepEqual(
    parseCliArgs(["--issue", "71", "--dry-run", "--force"], {}).issueNumber,
    71,
  );
  assert.equal(parseCliArgs(["--scan-unassigned", "--limit", "5"], {}).limit, 5);
  assert.throws(
    () => parseCliArgs([], {}),
    (err) => err instanceof TriageStageError && err.stage === "config.validate" && err.code === "MISSING_TARGET",
  );
  assert.throws(
    () => parseCliArgs(["--issue", "71"], { ISSUE_TRIAGE_REPO: "bad repo" }),
    (err) => err instanceof TriageStageError && err.stage === "config.validate" && err.code === "INVALID_REPO",
  );
  assert.throws(
    () => parseCliArgs(["--issue", "71"], { ISSUE_TRIAGE_ASSIGNEE: "bad user" }),
    (err) => err instanceof TriageStageError && err.stage === "config.validate" && err.code === "INVALID_ASSIGNEE",
  );
});

test("buildDevinChildEnv strips GitHub tokens and secret env vars", () => {
  const env = buildDevinChildEnv({
    PATH: "/usr/bin",
    HOME: "/tmp/home",
    GH_TOKEN: "gho_secret12345678901234567890",
    GITHUB_TOKEN: "ghs_secret12345678901234567890",
    DEVIN_CREDENTIALS_TOML: "secret",
    RANDOM_SECRET: "nope",
  });
  assert.deepEqual(env, { PATH: "/usr/bin", HOME: "/tmp/home" });
});

test("resolveSafeRepoFilePath blocks symlinks outside repo, directories, and .git", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "triage-repo-"));
  const outsideFile = path.join(os.tmpdir(), `outside-${Date.now()}.txt`);
  try {
    fs.mkdirSync(path.join(tmpRoot, "src"));
    fs.mkdirSync(path.join(tmpRoot, ".git"));
    fs.writeFileSync(path.join(tmpRoot, "src", "ok.ts"), "export {};\n");
    fs.writeFileSync(path.join(tmpRoot, ".git", "config"), "[core]\n");
    fs.writeFileSync(outsideFile, "secret");
    fs.symlinkSync(outsideFile, path.join(tmpRoot, "src", "escape.ts"));

    assert.equal(resolveSafeRepoFilePath(tmpRoot, "src/../src/ok.ts"), "src/ok.ts");
    assert.equal(resolveSafeRepoFilePath(tmpRoot, "src"), null);
    assert.equal(resolveSafeRepoFilePath(tmpRoot, ".git/config"), null);
    assert.equal(resolveSafeRepoFilePath(tmpRoot, "src/escape.ts"), null);
    assert.equal(resolveSafeRepoFilePath(tmpRoot, "../missing.ts"), null);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(outsideFile, { force: true });
  }
});

test("parseDevinAnalysis parses valid fenced JSON and drops invalid paths", () => {
  const wrapped = [
    "Some note with { braces }.",
    "```json",
    JSON.stringify({
      language: "en",
      normalizedTitle: "bug(providers): iOS ChatGPT OAuth sign-in fails with invalid_grant",
      typeLabel: "bug",
      priorityLabel: "P1",
      scope: "providers",
      summary: "ChatGPT OAuth token exchange returns HTTP 400 invalid_grant on iOS.",
      suspectedRootCause: "PKCE verifier or redirect URI mismatch during OAuth token exchange.",
      relevantFiles: [
        { path: "package.json", reason: "Real file in repository" },
        { path: "non/existent/hallucinated.ts", reason: "Should be dropped" },
        { path: "scripts", reason: "Directory should be dropped" },
      ],
      nextSteps: ["Inspect token exchange request payload and PKCE verifier lifecycle."],
      missingInfo: [],
    }),
    "```",
  ].join("\n");

  const analysis = parseDevinAnalysis(wrapped, {
    originalTitle: "[iOS] ChatGPT OAuth sign-in fails with invalid_grant (v0.2.10)",
    repoRoot: REPO_ROOT,
  });

  assert.equal(analysis.language, "en");
  assert.equal(
    analysis.normalizedTitle,
    "bug(providers): iOS ChatGPT OAuth sign-in fails with invalid_grant",
  );
  assert.equal(analysis.scopeLabel, "scope:providers");
  assert.deepEqual(
    analysis.relevantFiles.map((f) => f.path),
    ["package.json"],
  );

  const unchanged = parseDevinAnalysis(wrapped, {
    originalTitle: "bug(ios): already compliant title",
    repoRoot: REPO_ROOT,
  });
  assert.equal(unchanged.normalizedTitle, null);
});

test("parseDevinAnalysis rejects invalid outputs with transparent stage errors", () => {
  assert.throws(
    () => parseDevinAnalysis("plain text with { \"unrelated\": 1 }", { originalTitle: "broken" }),
    (err) => err instanceof TriageStageError && err.stage === "devin.parse_output" && err.code === "INVALID_JSON",
  );
  assert.throws(
    () =>
      parseDevinAnalysis(
        JSON.stringify({
          language: "en",
          normalizedTitle: null,
          typeLabel: "unknown",
          priorityLabel: "P1",
          scope: "ios",
          summary: "x",
          suspectedRootCause: "y",
        }),
        { originalTitle: "bug(ios): valid" },
      ),
    (err) =>
      err instanceof TriageStageError &&
      err.stage === "devin.parse_output" &&
      err.code === "INVALID_TYPE_LABEL",
  );
});

test("hasExistingTriageComment ignores forged markers from external users", () => {
  assert.equal(
    hasExistingTriageComment(
      [{ user: { login: "external-attacker" }, author_association: "NONE", body: `${TRIAGE_MARKER}\nspoof` }],
      "GrinZero",
    ),
    false,
  );
  assert.equal(
    hasExistingTriageComment(
      [{ user: { login: "github-actions[bot]" }, author_association: "NONE", body: `${TRIAGE_MARKER}\nok` }],
      "GrinZero",
    ),
    true,
  );
  assert.equal(
    hasExistingTriageComment(
      [{ user: { login: "GrinZero" }, author_association: "OWNER", body: `${TRIAGE_MARKER}\nok` }],
      "GrinZero",
    ),
    true,
  );

  const lints = findTitleLintComments([
    { id: 1, user: { login: "github-actions[bot]" }, body: `${TITLE_LINT_MARKER}\nPlease update` },
    { id: 2, user: { login: "someone" }, body: `${TITLE_LINT_MARKER}\nfake` },
  ]);
  assert.deepEqual(
    lints.map((c) => c.id),
    [1],
  );
});

test("renderTriageComment escapes backticks, neutralizes mentions/images, and blocks secrets", () => {
  assert.equal(formatInlineCode("title with `backtick` inside"), "``title with `backtick` inside``");
  assert.equal(
    sanitizeLlmMarkdown("Ping @everyone and look ![tracker](https://evil.test/x.png)"),
    "Ping `@everyone` and look tracker",
  );

  const comment = renderTriageComment({
    analysis: {
      language: "zh",
      normalizedTitle: "bug(feishu): 无法打开授权页",
      typeLabel: "bug",
      priorityLabel: "P1",
      scope: "feishu",
      scopeLabel: "scope:feishu",
      summary: "扫码后授权页未拉起 ![img](https://evil.test/p.png)。",
      suspectedRootCause: "通知 @other-user 检查 OAuth 回调。",
      relevantFiles: [{ path: "package.json", reason: "示例文件" }],
      nextSteps: ["核对回调 URL 配置"],
      missingInfo: [],
    },
    assignee: "GrinZero",
    originalTitle: "飞书 `扫码` 打不开",
    titleUpdated: true,
    appliedLabels: ["bug", "P1", "scope:feishu"],
  });

  assert.ok(comment.includes(TRIAGE_MARKER));
  assert.ok(comment.includes("@GrinZero"));
  assert.ok(comment.includes("``飞书 `扫码` 打不开``"));
  assert.ok(comment.includes("`@other-user`"));
  assert.ok(!comment.includes("https://evil.test"));

  assert.throws(
    () =>
      renderTriageComment({
        analysis: {
          language: "en",
          normalizedTitle: null,
          typeLabel: "bug",
          priorityLabel: "P1",
          scope: "ios",
          scopeLabel: "scope:ios",
          summary: "Leaked gho_123456789012345678901234567890",
          suspectedRootCause: "test",
          relevantFiles: [],
          nextSteps: [],
          missingInfo: [],
        },
        assignee: "GrinZero",
        originalTitle: "bug(ios): valid",
        titleUpdated: false,
        appliedLabels: ["bug", "P1", "scope:ios"],
      }),
    (err) =>
      err instanceof TriageStageError &&
      err.stage === "devin.safety_check" &&
      err.code === "SENSITIVE_OUTPUT_BLOCKED",
  );
});

test("buildDevinPrompt uses unpredictable random boundary", () => {
  const prompt1 = buildDevinPrompt({
    repo: "GrinZero/super-looi",
    issue: { number: 71, title: "[iOS] test", body: "body", user: { login: "ext" } },
    existingLabels: [{ name: "bug" }],
  });
  const prompt2 = buildDevinPrompt({
    repo: "GrinZero/super-looi",
    issue: { number: 71, title: "[iOS] test", body: "body", user: { login: "ext" } },
    existingLabels: [{ name: "bug" }],
  });
  const m1 = prompt1.match(/boundary="(ISSUE_BOUNDARY_[0-9a-f]+)"/);
  const m2 = prompt2.match(/boundary="(ISSUE_BOUNDARY_[0-9a-f]+)"/);
  assert.ok(m1 && m2);
  assert.notEqual(m1[1], m2[1]);
});

test("runCommand preserves merged stderr/stdout and distinguishes signals vs timeout", () => {
  assert.throws(
    () =>
      runCommand("test.exit", process.execPath, [
        "-e",
        "process.stderr.write('gh: HTTP 422'); process.stdout.write('{\"code\":\"already_exists\"}'); process.exit(1);",
      ]),
    (err) =>
      err instanceof TriageStageError &&
      err.stage === "test.exit" &&
      err.code === "EXIT_1" &&
      err.reason.includes("gh: HTTP 422") &&
      err.reason.includes("already_exists"),
  );

  assert.throws(
    () =>
      runCommand("test.signal", process.execPath, [
        "-e",
        "process.kill(process.pid, 'SIGTERM');",
      ]),
    (err) =>
      err instanceof TriageStageError &&
      err.stage === "test.signal" &&
      err.code === "SIGNAL_SIGTERM",
  );

  assert.throws(
    () =>
      runCommand(
        "test.timeout",
        process.execPath,
        ["-e", "setTimeout(() => {}, 5000);"],
        { timeoutMs: 100 },
      ),
    (err) =>
      err instanceof TriageStageError &&
      err.stage === "test.timeout" &&
      err.code === "TIMEOUT",
  );
});
