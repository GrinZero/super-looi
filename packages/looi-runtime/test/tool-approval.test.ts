import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createToolApprovalPolicy,
  isAllowedReadOnlySkillPath,
  isSafeReadOnlyBashCommand,
  type ToolApprovalContext,
} from "../src/agent/governance/index.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "looi-approval-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot);
  const context: ToolApprovalContext = {
    callId: "call-1", toolName: "write_file", arguments: { path: "new.txt", content: "hello" },
    sessionId: "session-1", workspaceRoot, approvalMode: "ask",
  };
  return { root, context, close: () => rmSync(root, { recursive: true, force: true }) };
}

test("built-in aliases preserve ask, local_auto and yolo decisions", () => {
  const f = fixture();
  const policy = createToolApprovalPolicy({ requireApprovalForAllWrites: true });
  try {
    for (const toolName of ["read", "read_file", "write", "write_file"]) {
      for (const approvalMode of ["ask", "local_auto", "yolo"] as const) {
        for (const outside of [false, true]) {
          const path = outside ? join(f.root, "outside.txt") : "new.txt";
          const details = policy({ ...f.context, toolName, approvalMode, arguments: { path, content: "hello" } });
          const writing = toolName.startsWith("write");
          const expected = approvalMode === "ask" ? writing || outside :
            approvalMode === "local_auto" && writing && outside;
          assert.equal(!!details, expected, `${toolName}/${approvalMode}/${outside}`);
          if (details) {
            assert.equal(details.operation, writing ? "write" : "read");
            assert.equal(details.path, path);
          }
        }
      }
    }
    for (const approvalMode of ["ask", "local_auto", "yolo"] as const) {
      assert.equal(!!policy({ ...f.context, toolName: "bash", approvalMode, arguments: { command: "printf hello" } }), approvalMode === "ask");
    }
    assert.equal(createToolApprovalPolicy()({ ...f.context }), undefined);
  } finally { f.close(); }
});

test("write details resolve external symlinks and describe overwrites", () => {
  const f = fixture();
  const policy = createToolApprovalPolicy();
  try {
    const outside = join(f.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "existing.txt"), "old");
    symlinkSync(outside, join(f.context.workspaceRoot, "linked"));
    for (const [path, willOverwrite] of [["linked/existing.txt", true], ["linked/new.txt", false]] as const) {
      assert.deepEqual(policy({ ...f.context, arguments: { path, content: "hello" } }), {
        callId: "call-1", toolName: "write_file", sessionId: "session-1",
        operation: "write", path, content: "hello", willOverwrite,
      });
    }
  } finally { f.close(); }
});

test("registered rules add tools and replace individual defaults while retaining required approvals", () => {
  const f = fixture();
  let evaluations = 0;
  const policy = createToolApprovalPolicy({
    approvalRequiredTools: ["control_home_device"],
    toolApprovalRules: {
      move_body(context) {
        evaluations++;
        assert.equal(context.workspaceRoot, f.context.workspaceRoot);
        return context.arguments.speed === 10 ? { operation: "move", speed: 10 } : undefined;
      },
      bash: () => undefined,
      control_home_device: () => undefined,
    },
  });
  try {
    assert.deepEqual(policy({ ...f.context, toolName: "move_body", arguments: { speed: 10 } }), {
      callId: "call-1", toolName: "move_body", sessionId: "session-1", operation: "move", speed: 10,
    });
    assert.equal(policy({ ...f.context, toolName: "move_body", arguments: { speed: 1 } }), undefined);
    assert.equal(policy({ ...f.context, toolName: "move_body", approvalMode: "yolo" }), undefined);
    assert.equal(evaluations, 2);
    assert.equal(policy({ ...f.context, toolName: "bash", arguments: { command: "sudo echo hello" } }), undefined);
    const required = policy({ ...f.context, toolName: "control_home_device", approvalMode: "local_auto" });
    assert.deepEqual(required?.arguments, f.context.arguments);
    assert.equal(policy({ ...f.context, toolName: "unregistered" }), undefined);
  } finally { f.close(); }
});

test("plugin SKILL.md read-only allowlist approves valid skills and rejects traversal, symlinks, and non-skill files", () => {
  const f = fixture();
  const pluginsRoot = join(f.root, "agent", "plugins");
  const githubSkillDir = join(pluginsRoot, "github", "skills", "github-connector");
  const feishuSkillDir = join(pluginsRoot, "feishu", "skill");
  const cacheDir = join(pluginsRoot, "github", "cache");
  mkdirSync(githubSkillDir, { recursive: true });
  mkdirSync(feishuSkillDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });

  const githubSkillFile = join(githubSkillDir, "SKILL.md");
  const feishuSkillFile = join(feishuSkillDir, "SKILL.md");
  const sqliteFile = join(f.root, "looi.sqlite");
  const cacheSecret = join(cacheDir, "secret.json");
  const skillSecret = join(githubSkillDir, "secret.txt");
  const cacheSkill = join(cacheDir, "SKILL.md");
  writeFileSync(githubSkillFile, "---\nname: github-connector\ndescription: gh\n---\n");
  writeFileSync(feishuSkillFile, "---\nname: feishu\ndescription: lark\n---\n");
  writeFileSync(sqliteFile, "sqlite");
  writeFileSync(cacheSecret, '{"token":"secret"}');
  writeFileSync(skillSecret, "not-a-skill");
  writeFileSync(cacheSkill, "wrong-subdir");

  symlinkSync(sqliteFile, join(githubSkillDir, "evil-db-link.md"));
  symlinkSync(sqliteFile, join(feishuSkillDir, "SKILL.md.evil"));
  symlinkSync(cacheSecret, join(githubSkillDir, "symlink-dir-escape"));
  const escapedSubdir = join(pluginsRoot, "evil", "skills", "escape");
  mkdirSync(escapedSubdir, { recursive: true });
  symlinkSync(sqliteFile, join(escapedSubdir, "SKILL.md"));
  symlinkSync(join(f.root, "missing-target.md"), join(escapedSubdir, "dangling-dir"));
  const danglingSkillDir = join(pluginsRoot, "dangling", "skills", "sub");
  mkdirSync(danglingSkillDir, { recursive: true });
  symlinkSync(join(f.root, "does-not-exist"), join(danglingSkillDir, "SKILL.md"));

  const policy = createToolApprovalPolicy({
    requireApprovalForAllWrites: true,
    readonlySkillRoots: [pluginsRoot],
  });

  try {
    // Allowed: valid plugin SKILL.md under skill/ or skills/ for read / read_file (including @ prefix)
    for (const toolName of ["read", "read_file"] as const) {
      assert.equal(policy({ ...f.context, toolName, arguments: { path: githubSkillFile } }), undefined);
      assert.equal(policy({ ...f.context, toolName, arguments: { path: `@${feishuSkillFile}` } }), undefined);
    }
    assert.equal(isAllowedReadOnlySkillPath(githubSkillFile, [pluginsRoot]), true);
    assert.equal(isAllowedReadOnlySkillPath(feishuSkillFile, [pluginsRoot]), true);

    // Rejected: write/edit/ls/find/grep on plugin SKILL.md still require approval
    for (const toolName of ["write", "edit", "ls", "find", "grep"] as const) {
      assert.ok(policy({ ...f.context, toolName, arguments: { path: githubSkillFile, content: "x" } }), toolName);
    }

    // Rejected: outside DB, traversal, non-SKILL.md, cache/SKILL.md, symlink escapes, dangling symlinks
    const blockedPaths = [
      sqliteFile,
      cacheSecret,
      skillSecret,
      cacheSkill,
      join(githubSkillDir, "..", "..", "..", "looi.sqlite"),
      "../agent/plugins/github/skills/github-connector/SKILL.md",
      join(githubSkillDir, "evil-db-link.md"),
      join(feishuSkillDir, "SKILL.md.evil"),
      join(escapedSubdir, "SKILL.md"),
      join(danglingSkillDir, "SKILL.md"),
      `${pluginsRoot}/github/skills/github-connector/SKILL.md\0`,
      join(pluginsRoot, "github", "skills"),
    ];
    for (const blockedPath of blockedPaths) {
      assert.equal(isAllowedReadOnlySkillPath(blockedPath, [pluginsRoot]), false, blockedPath);
      assert.ok(
        policy({ ...f.context, toolName: "read", arguments: { path: blockedPath } }),
        `Expected ask approval for blocked read path: ${blockedPath}`,
      );
    }
  } finally {
    f.close();
  }
});

test("ask-mode bash auto-approves verified read-only queries and blocks writes, injections, and mutations", () => {
  const f = fixture();
  const policy = createToolApprovalPolicy({ requireApprovalForAllWrites: true });
  try {
    const allowedCommands = [
      "pwd",
      "ls -la",
      "cat README.md",
      "head -n 20 README.md",
      "tail -n10 README.md",
      "wc -l README.md",
      "which gh",
      'find . -name "*.ts" -maxdepth 3',
      'grep -rn "foo" src',
      'rg -i "bar" src',
      "git status",
      "git log --oneline -n 5",
      "git diff --stat",
      "git show HEAD --stat",
      "git branch --list",
      "git branch --show-current",
      "git branch",
      "git rev-parse HEAD",
      "gh auth status",
      "gh repo view GrinZero/super-looi",
      "gh repo list",
      "gh issue list --repo GrinZero/super-looi",
      "gh issue view 60 --repo GrinZero/super-looi",
      "gh issue status",
      "gh pr list --repo GrinZero/super-looi",
      "gh pr view 42 --repo GrinZero/super-looi",
      "gh pr view https://github.com/GrinZero/super-looi/pull/42",
      "gh pr status",
      "gh pr checks 42 --repo GrinZero/super-looi",
      "gh pr diff 42 --repo GrinZero/super-looi",
      "gh run list --repo GrinZero/super-looi",
      "gh run view 12345 --repo GrinZero/super-looi",
      "gh release list --repo GrinZero/super-looi",
      "gh release view v0.2.3 --repo GrinZero/super-looi",
      "/usr/local/bin/gh pr list",
      "glab mr list",
      "himalaya --json account check",
      "himalaya --json -a work message read 42",
      "lark-cli auth status",
    ];
    for (const command of allowedCommands) {
      assert.equal(isSafeReadOnlyBashCommand(command), true, `Allowlist rejected: ${command}`);
      assert.equal(
        policy({ ...f.context, toolName: "bash", approvalMode: "ask", arguments: { command } }),
        undefined,
        `Policy unexpectedly asked for: ${command}`,
      );
    }

    const blockedCommands = [
      "ls > out.txt",
      "ls >> out.txt",
      "ls | cat",
      "ls; pwd",
      "ls && pwd",
      "ls || pwd",
      "ls &",
      "ls `whoami`",
      "ls $(whoami)",
      "ls\npwd",
      'cat "$HOME/.ssh/id_rsa"',
      "eval ls",
      "exec ls",
      "xargs ls",
      "find . -exec rm {} \\;",
      "find . -delete",
      "sed -i 's/a/b/' README.md",
      "tail -f app.log",
      "git branch new-branch",
      "git branch -D old-branch",
      "git commit -m test",
      "git push origin main",
      "git -c core.pager=sh log",
      "GIT_PAGER=sh git log",
      "rg --pre sh foo .",
      "gh auth token",
      "gh auth status --show-token",
      "gh auth status -t",
      "gh auth login",
      "gh --unknown view pr merge 42",
      "gh pr comment 42 --body hi",
      "gh pr merge 42",
      "gh pr create --title x",
      "gh issue close 1",
      "gh repo delete org/repo",
      "gh api repos/org/repo",
      "glab mr merge 12",
      "himalaya message send",
      "himalaya -c evil.toml account check",
      "lark-cli im +messages-send",
      "cat /etc/passwd",
      "cat ../outside.txt",
      "rm README.md",
      "printf hello",
    ];
    for (const command of blockedCommands) {
      assert.ok(
        policy({ ...f.context, toolName: "bash", approvalMode: "ask", arguments: { command } }),
        `Policy failed to require approval for: ${command}`,
      );
    }
  } finally {
    f.close();
  }
});
