export interface ParsedGuestCommandInvocation {
  readonly executable: string;
  readonly operation: string;
  readonly dryRunOrHelp: boolean;
  readonly canClearOnZeroExit: boolean;
}

interface ShellSegment {
  readonly tokens: string[];
}

interface TokenizeResult {
  readonly segments: ShellSegment[];
  readonly pureAndChain: boolean;
}

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const EXEC_NAME_RE = /^[A-Za-z0-9._-]+$/;
const SUBCOMMAND_RE = /^[+A-Za-z0-9][A-Za-z0-9:._+-]*$/;
const REDIRECT_TOKEN_RE = /^(?:\d*(?:>>?|<<-?|<>|>&|&>>?|\d*>&\d+|\d*<&-?|\d*>&-))$/;
const REDIRECT_ONLY_OP_RE = /^(?:\d*(?:>>?|<<-?|<>|&>>?|<&|>&))$/;
const SHELL_PREFIX_KEYWORDS = new Set(["!", "then", "do", "else", "elif"]);
const ENV_VALUE_FLAGS = new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]);

/**
 * Quote-aware shell command splitter that isolates simple command segments,
 * strips comments and heredoc bodies, and records whether the whole command
 * is strictly a single command or a pure `&&` chain (the only forms where an
 * overall exit code of 0 proves every command segment exited with 0).
 */
function tokenizeShellSegments(command: string): TokenizeResult {
  const segments: ShellSegment[] = [];
  let current: string[] = [];
  let token = "";
  let inToken = false;
  let quote: "none" | "single" | "double" = "none";
  let pureAndChain = true;
  let pendingHeredocDelimiter: string | null = null;
  let pendingHeredocStripTabs = false;

  const flushToken = () => {
    if (inToken) {
      current.push(token);
      token = "";
      inToken = false;
    }
  };

  const flushSegment = () => {
    flushToken();
    if (current.length > 0) {
      segments.push({ tokens: current });
      current = [];
    }
  };

  let i = 0;
  const len = command.length;
  while (i < len) {
    const ch = command[i]!;

    if (quote === "single") {
      if (ch === "'") {
        quote = "none";
      } else {
        token += ch;
      }
      i += 1;
      continue;
    }

    if (quote === "double") {
      if (ch === "\\" && i + 1 < len) {
        token += command[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '"') {
        quote = "none";
        i += 1;
        continue;
      }
      // Track backticks or $(...) inside double quotes as non-pure control flow.
      if (ch === "`" || (ch === "$" && command[i + 1] === "(")) {
        pureAndChain = false;
      }
      token += ch;
      i += 1;
      continue;
    }

    // Outside quotes.
    if (ch === "\r") {
      i += 1;
      continue;
    }

    if (ch === "\n") {
      flushSegment();
      i += 1;
      // Skip heredoc body lines until the matching delimiter line.
      if (pendingHeredocDelimiter !== null) {
        const delim = pendingHeredocDelimiter;
        const stripTabs = pendingHeredocStripTabs;
        pendingHeredocDelimiter = null;
        pendingHeredocStripTabs = false;
        while (i < len) {
          const lineEnd = command.indexOf("\n", i);
          const rawLine = lineEnd === -1 ? command.slice(i) : command.slice(i, lineEnd);
          const cleaned = (stripTabs ? rawLine.replace(/^\t+/, "") : rawLine).replace(/\r$/, "");
          i = lineEnd === -1 ? len : lineEnd + 1;
          if (cleaned === delim) break;
        }
        continue;
      }
      // Trailing newline after a single command should not disqualify pureAndChain;
      // only a newline separating multiple segments does.
      const rest = command.slice(i).trim();
      if (rest.length > 0 && segments.length > 0) {
        pureAndChain = false;
      }
      continue;
    }

    if (ch === " " || ch === "\t") {
      flushToken();
      i += 1;
      continue;
    }

    if (ch === "#" && !inToken) {
      // Shell comment runs to end of line.
      const nl = command.indexOf("\n", i);
      i = nl === -1 ? len : nl;
      continue;
    }

    if (ch === "'") {
      quote = "single";
      inToken = true;
      i += 1;
      continue;
    }

    if (ch === '"') {
      quote = "double";
      inToken = true;
      i += 1;
      continue;
    }

    if (ch === "\\" && i + 1 < len) {
      if (command[i + 1] === "\n") {
        // Line continuation.
        i += 2;
        continue;
      }
      token += command[i + 1]!;
      inToken = true;
      i += 2;
      continue;
    }

    // Heredoc operator `<<` or `<<-` (but not here-string `<<<`).
    if (ch === "<" && command[i + 1] === "<" && command[i + 2] !== "<") {
      flushToken();
      let j = i + 2;
      let stripTabs = false;
      if (command[j] === "-") {
        stripTabs = true;
        j += 1;
      }
      while (j < len && (command[j] === " " || command[j] === "\t")) j += 1;
      let delim = "";
      let delimQuote: "none" | "single" | "double" = "none";
      while (j < len) {
        const dc = command[j]!;
        if (delimQuote === "none") {
          if (dc === "'" || dc === '"') {
            delimQuote = dc === "'" ? "single" : "double";
            j += 1;
            continue;
          }
          if (dc === " " || dc === "\t" || dc === "\n" || dc === "\r" || dc === ";" || dc === "|" || dc === "&") {
            break;
          }
          if (dc === "\\" && j + 1 < len) {
            delim += command[j + 1]!;
            j += 2;
            continue;
          }
          delim += dc;
          j += 1;
        } else {
          if ((delimQuote === "single" && dc === "'") || (delimQuote === "double" && dc === '"')) {
            delimQuote = "none";
            j += 1;
            continue;
          }
          delim += dc;
          j += 1;
        }
      }
      if (delim.length > 0) {
        pendingHeredocDelimiter = delim;
        pendingHeredocStripTabs = stripTabs;
      }
      i = j;
      continue;
    }

    // Command substitution `$(` or backtick: split as separate segment boundary so inner commands are seen.
    if (ch === "$" && command[i + 1] === "(") {
      flushSegment();
      pureAndChain = false;
      i += 2;
      continue;
    }
    if (ch === "`") {
      flushSegment();
      pureAndChain = false;
      i += 1;
      continue;
    }

    // Subshell / grouping delimiters.
    if (ch === "(" || ch === ")") {
      flushSegment();
      pureAndChain = false;
      i += 1;
      continue;
    }
    if ((ch === "{" || ch === "}") && !inToken && (i + 1 === len || /[\s;\n]/.test(command[i + 1]!))) {
      flushSegment();
      pureAndChain = false;
      i += 1;
      continue;
    }

    // Control operators.
    if (ch === "&" && command[i + 1] === "&") {
      flushSegment();
      i += 2;
      continue;
    }
    if (ch === "|" && command[i + 1] === "|") {
      flushSegment();
      pureAndChain = false;
      i += 2;
      continue;
    }
    if (ch === "|" && command[i + 1] === "&") {
      flushSegment();
      pureAndChain = false;
      i += 2;
      continue;
    }
    if (ch === "|" || ch === ";") {
      flushSegment();
      pureAndChain = false;
      i += 1;
      continue;
    }
    // Standalone background `&` (not part of `>&`, `<&`, `&>`).
    if (ch === "&") {
      const prev = i > 0 ? command[i - 1] : "";
      const next = i + 1 < len ? command[i + 1] : "";
      if (prev !== ">" && prev !== "<" && next !== ">") {
        flushSegment();
        pureAndChain = false;
        i += 1;
        continue;
      }
    }

    token += ch;
    inToken = true;
    i += 1;
  }

  flushSegment();
  return { segments, pureAndChain };
}

function stripRedirections(tokens: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (REDIRECT_ONLY_OP_RE.test(tok)) {
      // Skip operator and its target filename token.
      i += 1;
      continue;
    }
    if (REDIRECT_TOKEN_RE.test(tok)) {
      continue;
    }
    // Inline attached redirection like `2>/dev/null` or `>/tmp/out`.
    if (/^\d*(?:>>?|<>|&>>?|<<<)/.test(tok)) {
      continue;
    }
    out.push(tok);
  }
  return out;
}

function basenameOfExecutable(raw: string): string {
  const slash = raw.lastIndexOf("/");
  return slash >= 0 ? raw.slice(slash + 1) : raw;
}

function parseSegmentForExecutables(
  rawTokens: readonly string[],
  knownExecutables: ReadonlySet<string>,
  pureAndChain: boolean,
): ParsedGuestCommandInvocation | null {
  const tokens = stripRedirections(rawTokens);
  let idx = 0;

  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (SHELL_PREFIX_KEYWORDS.has(tok) || ENV_ASSIGN_RE.test(tok)) {
      idx += 1;
      continue;
    }
    break;
  }
  if (idx >= tokens.length) return null;

  // Handle `env [opts] [VAR=VAL ...] <cmd> ...` and `command [--] <cmd> ...`.
  let cmdBasename = basenameOfExecutable(tokens[idx]!);
  if (cmdBasename === "env") {
    idx += 1;
    while (idx < tokens.length) {
      const tok = tokens[idx]!;
      if (tok === "--") {
        idx += 1;
        break;
      }
      if (ENV_ASSIGN_RE.test(tok)) {
        idx += 1;
        continue;
      }
      if (ENV_VALUE_FLAGS.has(tok)) {
        idx += 2;
        continue;
      }
      if (tok.startsWith("-")) {
        idx += 1;
        continue;
      }
      break;
    }
    if (idx >= tokens.length) return null;
    cmdBasename = basenameOfExecutable(tokens[idx]!);
  } else if (cmdBasename === "command" || cmdBasename === "exec") {
    idx += 1;
    while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
      const tok = tokens[idx]!;
      idx += 1;
      if (tok === "--") break;
    }
    if (idx >= tokens.length) return null;
    cmdBasename = basenameOfExecutable(tokens[idx]!);
  }

  if (!EXEC_NAME_RE.test(cmdBasename) || !knownExecutables.has(cmdBasename)) {
    return null;
  }

  const args = tokens.slice(idx + 1);
  const dryRunOrHelp = args.some((arg) => arg === "--dry-run" || arg === "--help" || arg === "-h");

  // Collect up to 2 leading subcommand tokens (skipping `--key=value` global flags before them).
  const subcommands: string[] = [];
  for (const arg of args) {
    if (arg.startsWith("-")) {
      if (subcommands.length === 0 && arg.includes("=")) {
        continue;
      }
      break;
    }
    if (!SUBCOMMAND_RE.test(arg)) break;
    subcommands.push(arg);
    if (subcommands.length >= 2) break;
  }

  if (subcommands.length === 0) return null;

  return {
    executable: cmdBasename,
    operation: subcommands.join("."),
    dryRunOrHelp,
    canClearOnZeroExit: pureAndChain && !dryRunOrHelp,
  };
}

/**
 * Parse a bash command string and return all matched plugin CLI invocations
 * for the registered executable names.
 */
export function parseGuestCommandInvocations(
  command: string,
  knownExecutables: ReadonlySet<string>,
): ParsedGuestCommandInvocation[] {
  if (!command.trim() || knownExecutables.size === 0) return [];
  const { segments, pureAndChain } = tokenizeShellSegments(command);
  const matched: ParsedGuestCommandInvocation[] = [];
  for (const segment of segments) {
    const parsed = parseSegmentForExecutables(segment.tokens, knownExecutables, pureAndChain);
    if (parsed) matched.push(parsed);
  }
  return matched;
}

function isAuthErrorEnvelope(envelope: unknown): envelope is { ok: false; error: Record<string, unknown> } {
  if (!envelope || typeof envelope !== "object") return false;
  const rec = envelope as { ok?: unknown; error?: unknown };
  if (rec.ok !== false || !rec.error || typeof rec.error !== "object" || Array.isArray(rec.error)) {
    return false;
  }
  const err = rec.error as Record<string, unknown>;
  return err.type === "authorization" || err.subtype === "challenge_required";
}

/**
 * Extract a structured authorization error object from guest CLI stderr even
 * when preceded or followed by plain-text diagnostics or braces.
 */
export function extractGuestCommandAuthError(stderr: string): Record<string, unknown> | undefined {
  const trimmed = stderr.trim();
  if (!trimmed) return undefined;

  const firstBrace = trimmed.indexOf("{");
  if (firstBrace === -1) return undefined;

  // Fast path: clean JSON from first `{` to end.
  try {
    const parsed: unknown = JSON.parse(trimmed.slice(firstBrace));
    if (isAuthErrorEnvelope(parsed)) return parsed.error;
  } catch {
    // Fall through to balanced JSON object scan.
  }

  for (let start = firstBrace; start < trimmed.length; start += 1) {
    if (trimmed[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let end = start; end < trimmed.length; end += 1) {
      const ch = trimmed[end]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          try {
            const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1));
            if (isAuthErrorEnvelope(parsed)) return parsed.error;
          } catch {
            // Not valid JSON; keep scanning.
          }
          break;
        }
      }
    }
  }

  return undefined;
}
