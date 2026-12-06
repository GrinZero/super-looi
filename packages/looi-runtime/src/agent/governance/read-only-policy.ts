export { isAllowedReadOnlySkillPath } from "./skill-path-policy.js";

const EXECUTABLE_NAME_RE = /^[a-z0-9._-]+$/;
const SAFE_BIN_PREFIXES = ["/bin/", "/usr/bin/", "/usr/local/bin/"] as const;

function tokenizeSimpleShellCommand(command: string): string[] | null {
  if (typeof command !== "string" || !command.trim() || /[\r\n\0]/.test(command)) {
    return null;
  }
  if (command.includes("`") || command.includes("$(") || command.includes("<(") || command.includes(">(")) {
    return null;
  }

  const tokens: string[] = [];
  let current = "";
  let hasToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === "$" || ch === "\\") return null;
      if (ch === '"') quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    if ("$<>|;&(){}\\".includes(ch)) return null;
    if (ch === "#" && !hasToken) return null;

    current += ch;
    hasToken = true;
  }

  if (quote !== null) return null;
  if (hasToken) tokens.push(current);
  if (tokens.length === 0 || tokens[0]!.includes("=")) return null;
  return tokens;
}

function normalizeExecutableName(rawExec: string): string | null {
  if (!rawExec) return null;
  if (!rawExec.includes("/")) {
    return EXECUTABLE_NAME_RE.test(rawExec) ? rawExec : null;
  }
  for (const prefix of SAFE_BIN_PREFIXES) {
    if (rawExec.startsWith(prefix)) {
      const base = rawExec.slice(prefix.length);
      return !base.includes("/") && EXECUTABLE_NAME_RE.test(base) ? base : null;
    }
  }
  return null;
}

const GLOBAL_FORBIDDEN_ARGS = new Set([
  "-exec", "-execdir", "-ok", "-okdir", "-delete", "--delete",
  "-fls", "-fprint", "-fprint0", "-fprintf",
  "--in-place", "--write", "--edit", "--force", "--clobber", "--download", "--yes", "-y",
]);

function hasForbiddenGlobalArg(execName: string, args: readonly string[]): boolean {
  for (const arg of args) {
    if (GLOBAL_FORBIDDEN_ARGS.has(arg)) return true;
    if (arg === "-i" && execName !== "grep" && execName !== "rg") return true;
    if (arg.startsWith("--in-place=") || arg.startsWith("--output=") || arg === "--output" || arg === "-o") {
      if (execName !== "grep" && execName !== "rg" && execName !== "find") return true;
      if ((arg === "--output" || arg.startsWith("--output=")) && (execName === "grep" || execName === "rg")) {
        return true;
      }
    }
  }
  return false;
}

function isShortFlagCluster(arg: string, allowedChars: string): boolean {
  if (!arg.startsWith("-") || arg.startsWith("--") || arg.length < 2) return false;
  for (let i = 1; i < arg.length; i++) {
    if (!allowedChars.includes(arg[i]!)) return false;
  }
  return true;
}

function validateSimpleFileReader(
  args: readonly string[],
  shortChars: string,
  longFlags: ReadonlySet<string>,
  options: { requirePath: boolean; allowDashNumeric?: boolean; valueFlags?: ReadonlySet<string> },
): boolean {
  let seenDoubleDash = false;
  let positionalCount = 0;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!seenDoubleDash && arg === "--") {
      seenDoubleDash = true;
      continue;
    }
    if (!seenDoubleDash && arg.startsWith("-") && arg !== "-") {
      if (options.valueFlags?.has(arg)) {
        if (i + 1 >= args.length) return false;
        i++;
        continue;
      }
      if (options.allowDashNumeric && /^(?:-\d+|-[nc]\d+)$/.test(arg)) continue;
      if (longFlags.has(arg)) continue;
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 2 && longFlags.has(`${arg.slice(0, eqIdx)}=`)) continue;
      if (isShortFlagCluster(arg, shortChars)) continue;
      return false;
    }
    positionalCount++;
  }

  return options.requirePath ? positionalCount >= 1 : true;
}

const FIND_NO_VALUE_FLAGS = new Set([
  "-print", "-print0", "-ls", "-prune", "-empty", "-not", "-and", "-or", "-a", "-o",
  "-L", "-H", "-P", "-xdev", "-mount",
]);
const FIND_WITH_VALUE_FLAGS = new Set([
  "-maxdepth", "-mindepth", "-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename",
  "-regex", "-iregex", "-type", "-size", "-mtime", "-mmin", "-ctime", "-atime", "-newer", "-perm",
]);

function validateFind(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "!" || arg === "(" || arg === ")" || FIND_NO_VALUE_FLAGS.has(arg)) continue;
    if (FIND_WITH_VALUE_FLAGS.has(arg)) {
      if (i + 1 >= args.length) return false;
      i++;
      continue;
    }
    if (arg.startsWith("-")) return false;
  }
  return true;
}

const SEARCH_LONG_FLAGS = new Set([
  "--ignore-case", "--smart-case", "--case-sensitive", "--line-number", "--files",
  "--files-with-matches", "--files-without-match", "--count", "--fixed-strings",
  "--extended-regexp", "--basic-regexp", "--perl-regexp", "--recursive", "--hidden",
  "--no-ignore", "--no-heading", "--heading", "--json", "--word-regexp", "--line-regexp",
  "--only-matching", "--quiet", "--invert-match", "--color", "--color=", "--glob=",
  "--iglob=", "--type=", "--type-not=", "--include=", "--exclude=", "--exclude-dir=",
  "--max-depth=", "--max-count=", "--after-context=", "--before-context=", "--context=",
]);
const SEARCH_VALUE_FLAGS = new Set([
  "-e", "-m", "-A", "-B", "-C", "-g", "-t", "-T", "--glob", "--iglob", "--type", "--type-not",
  "--max-depth", "--max-count", "--after-context", "--before-context", "--context",
]);

function validateSearch(args: readonly string[]): boolean {
  let seenDoubleDash = false;
  let positionalCount = 0;
  let hasExplicitPattern = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!seenDoubleDash && arg === "--") {
      seenDoubleDash = true;
      continue;
    }
    if (!seenDoubleDash && arg.startsWith("-") && arg !== "-") {
      if (arg === "-e") hasExplicitPattern = true;
      if (SEARCH_VALUE_FLAGS.has(arg)) {
        if (i + 1 >= args.length) return false;
        i++;
        continue;
      }
      if (/^-[mABC]\d+$/.test(arg) || SEARCH_LONG_FLAGS.has(arg)) continue;
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 2 && SEARCH_LONG_FLAGS.has(arg.slice(0, eqIdx + 1))) continue;
      if (isShortFlagCluster(arg, "inrRlcvwxoqsFEGPHhSuL")) continue;
      return false;
    }
    positionalCount++;
  }

  return hasExplicitPattern || positionalCount >= 1;
}

const GIT_READONLY_SUBCOMMANDS = new Set(["status", "log", "diff", "show", "branch", "rev-parse"]);
const GIT_FORBIDDEN_FLAGS = new Set([
  "--output", "--ext-diff", "--no-index", "--textconv", "--delete",
  "-d", "-D", "-m", "-M", "-c", "-C", "-f", "--force", "--move", "--copy",
  "--set-upstream-to", "--unset-upstream", "--edit-description", "--track", "--no-track",
]);
const GIT_BRANCH_ALLOWED_FLAGS = new Set([
  "-l", "--list", "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose",
  "--show-current", "--no-color", "--color",
]);
const GIT_BRANCH_VALUE_FLAGS = new Set([
  "--merged", "--no-merged", "--contains", "--no-contains", "--sort", "--format", "--color",
]);

function validateGit(args: readonly string[]): boolean {
  let idx = 0;
  while (idx < args.length) {
    const arg = args[idx]!;
    if (arg === "--no-pager") {
      idx++;
      continue;
    }
    if (arg === "-C") {
      if (idx + 1 >= args.length) return false;
      idx += 2;
      continue;
    }
    if (arg.startsWith("-")) return false;
    break;
  }

  const subcommand = args[idx];
  if (!subcommand || !GIT_READONLY_SUBCOMMANDS.has(subcommand)) return false;

  const rest = args.slice(idx + 1);
  for (const arg of rest) {
    if (GIT_FORBIDDEN_FLAGS.has(arg)) return false;
    if (arg.startsWith("--output=") || arg.startsWith("--set-upstream-to=")) return false;
  }

  if (subcommand === "branch") {
    let hasListFlag = false;
    let positional = 0;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (arg === "--list" || arg === "-l") {
        hasListFlag = true;
        continue;
      }
      if (GIT_BRANCH_ALLOWED_FLAGS.has(arg)) continue;
      if (GIT_BRANCH_VALUE_FLAGS.has(arg)) {
        if (i + 1 >= rest.length) return false;
        i++;
        continue;
      }
      if (
        arg.startsWith("--sort=") || arg.startsWith("--format=") || arg.startsWith("--color=") ||
        arg.startsWith("--merged=") || arg.startsWith("--no-merged=") ||
        arg.startsWith("--contains=") || arg.startsWith("--no-contains=")
      ) {
        continue;
      }
      if (arg.startsWith("-")) return false;
      positional++;
    }
    return hasListFlag || positional === 0;
  }

  return true;
}

const CLI_DANGEROUS_FLAGS = new Set([
  "--web", "-w", "--output", "-o", "--download", "--show-token",
  "--body", "--body-file", "--comment", "--approve", "--request-changes",
  "--merge", "--squash", "--rebase", "--edit", "--delete", "--force", "--yes",
]);

function hasDangerousCliFlag(args: readonly string[]): boolean {
  return args.some(
    (arg) =>
      CLI_DANGEROUS_FLAGS.has(arg) ||
      arg.startsWith("--output=") ||
      arg.startsWith("--body=") ||
      arg.startsWith("--body-file=") ||
      arg.startsWith("--show-token="),
  );
}

function hasShortTFlagOrShowToken(args: readonly string[]): boolean {
  return args.some(
    (arg) =>
      arg === "--show-token" ||
      arg.startsWith("--show-token=") ||
      (arg.startsWith("-") && !arg.startsWith("--") && arg.includes("t")),
  );
}

function parseSubcommandAfterLeadingFlags(
  args: readonly string[],
  leadingValueFlags: ReadonlySet<string>,
  leadingBooleanFlags: ReadonlySet<string>,
): { positionals: string[]; restArgs: string[] } | null {
  let idx = 0;
  while (idx < args.length) {
    const arg = args[idx]!;
    if (arg === "--") return null;
    if (!arg.startsWith("-")) break;
    if (leadingValueFlags.has(arg)) {
      if (idx + 1 >= args.length) return null;
      idx += 2;
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq > 0 && leadingValueFlags.has(arg.slice(0, eq))) {
      idx++;
      continue;
    }
    if (leadingBooleanFlags.has(arg)) {
      idx++;
      continue;
    }
    return null;
  }
  const restArgs = args.slice(idx);
  const positionals: string[] = [];
  for (const arg of restArgs) {
    if (arg === "--" || arg.startsWith("-")) break;
    positionals.push(arg);
  }
  return positionals.length > 0 ? { positionals, restArgs } : null;
}

const GH_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  auth: new Set(["status"]),
  repo: new Set(["view", "list"]),
  issue: new Set(["list", "view", "status"]),
  pr: new Set(["list", "view", "status", "checks", "diff"]),
  run: new Set(["list", "view"]),
  workflow: new Set(["list", "view"]),
  release: new Set(["list", "view"]),
  search: new Set(["repos", "issues", "prs", "commits", "code"]),
};

function validateGh(args: readonly string[]): boolean {
  if (hasDangerousCliFlag(args)) return false;
  if (args.length === 1 && args[0] === "--version") return true;

  const parsed = parseSubcommandAfterLeadingFlags(
    args,
    new Set(["-R", "--repo"]),
    new Set(),
  );
  if (!parsed) return false;
  const [group, action] = parsed.positionals;
  if (group === "version" || group === "status") return true;
  if (group === "auth" && hasShortTFlagOrShowToken(parsed.restArgs)) return false;
  return Boolean(group && action && GH_SUBCOMMANDS[group]?.has(action));
}

const GLAB_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  auth: new Set(["status"]),
  repo: new Set(["view", "list", "search"]),
  issue: new Set(["list", "view"]),
  mr: new Set(["list", "view", "diff", "issues"]),
  ci: new Set(["status", "list", "view", "get", "trace"]),
  release: new Set(["list", "view"]),
};

function validateGlab(args: readonly string[]): boolean {
  if (hasDangerousCliFlag(args)) return false;
  if (args.length === 1 && args[0] === "--version") return true;

  const parsed = parseSubcommandAfterLeadingFlags(
    args,
    new Set(["-R", "--repo"]),
    new Set(),
  );
  if (!parsed) return false;
  const [group, action] = parsed.positionals;
  if (group === "version") return true;
  if (group === "auth" && hasShortTFlagOrShowToken(parsed.restArgs)) return false;
  return Boolean(group && action && GLAB_SUBCOMMANDS[group]?.has(action));
}

function validateHimalaya(args: readonly string[]): boolean {
  if (hasDangerousCliFlag(args)) return false;
  if (args.some((arg) => arg === "-c" || arg === "--config" || arg.startsWith("--config="))) {
    return false;
  }
  if (args.length === 1 && args[0] === "--version") return true;

  const parsed = parseSubcommandAfterLeadingFlags(
    args,
    new Set(["-a", "--account", "-f", "--folder"]),
    new Set(["--json"]),
  );
  if (!parsed) return false;
  const [p0, p1, p2] = parsed.positionals;
  if (p0 === "account" && (p1 === "list" || p1 === "check")) return true;
  if (p0 === "folder" && p1 === "list") return true;
  if (p0 === "envelope" && (p1 === "list" || p1 === "search")) return true;
  if (p0 === "message" && p1 === "read") return true;
  if (p0 === "gmail" && p1 === "threads" && (p2 === "get" || p2 === "list")) return true;
  return false;
}

const LARK_READONLY_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  auth: new Set(["status"]),
  im: new Set(["+chat-messages-list", "+messages-search"]),
  docs: new Set(["+search"]),
  calendar: new Set(["+agenda"]),
  task: new Set(["+get-my-tasks"]),
};

function validateLarkCli(args: readonly string[]): boolean {
  if (hasDangerousCliFlag(args)) return false;
  if (args.length === 1 && args[0] === "--version") return true;
  const parsed = parseSubcommandAfterLeadingFlags(args, new Set(), new Set());
  if (!parsed || parsed.positionals.length < 2) return false;
  const [group, action] = parsed.positionals;
  return Boolean(group && action && LARK_READONLY_SUBCOMMANDS[group]?.has(action));
}

const LS_LONG_FLAGS = new Set([
  "--all", "--almost-all", "--human-readable", "--recursive", "--reverse", "--directory",
  "--classify", "--color", "--color=", "--full-time", "--time-style=", "--group-directories-first",
]);
const CAT_LONG_FLAGS = new Set([
  "--number", "--number-nonblank", "--squeeze-blank", "--show-all", "--show-ends", "--show-tabs",
]);
const HEAD_TAIL_LONG_FLAGS = new Set([
  "--lines", "--lines=", "--bytes", "--bytes=", "--quiet", "--silent", "--verbose",
]);
const HEAD_TAIL_VALUE_FLAGS = new Set(["-n", "-c", "--lines", "--bytes"]);
const WC_LONG_FLAGS = new Set(["--lines", "--words", "--bytes", "--chars", "--max-line-length"]);

/**
 * Conservative allowlist for pure read-only shell commands that do not mutate files,
 * credentials, git state, or external services and contain no shell chaining/expansion.
 */
export function isSafeReadOnlyBashCommand(command: string): boolean {
  const tokens = tokenizeSimpleShellCommand(command);
  if (!tokens) return false;

  const execName = normalizeExecutableName(tokens[0]!);
  if (!execName) return false;

  const args = tokens.slice(1);
  if (hasForbiddenGlobalArg(execName, args)) return false;

  switch (execName) {
    case "pwd":
      return args.every((arg) => arg === "-L" || arg === "-P");
    case "which": {
      let hasTarget = false;
      for (const arg of args) {
        if (arg === "-a") continue;
        if (arg.startsWith("-")) return false;
        hasTarget = true;
      }
      return hasTarget;
    }
    case "ls":
      return validateSimpleFileReader(args, "aAlh1RrtSdFp", LS_LONG_FLAGS, { requirePath: false });
    case "cat":
      return validateSimpleFileReader(args, "nbsETAv", CAT_LONG_FLAGS, { requirePath: true });
    case "head":
    case "tail":
      return validateSimpleFileReader(args, "ncqv", HEAD_TAIL_LONG_FLAGS, {
        requirePath: true,
        allowDashNumeric: true,
        valueFlags: HEAD_TAIL_VALUE_FLAGS,
      });
    case "wc":
      return validateSimpleFileReader(args, "lwcmL", WC_LONG_FLAGS, { requirePath: true });
    case "find":
      return validateFind(args);
    case "grep":
    case "rg":
      return validateSearch(args);
    case "git":
      return validateGit(args);
    case "gh":
      return validateGh(args);
    case "glab":
      return validateGlab(args);
    case "himalaya":
      return validateHimalaya(args);
    case "lark-cli":
      return validateLarkCli(args);
    default:
      return false;
  }
}
