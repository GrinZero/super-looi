#!/usr/bin/env python3
"""Antigravity PreToolUse hook that hard-blocks recursive grep invocations."""

import json
import os
import re
import shlex
import sys

DENY_REASON = (
    "禁止使用递归 grep（-r / -R / --recursive / -d recurse），"
    "因为传统 grep 不遵循 .gitignore，容易扫描数百 GB 的 target/.nsh 等构建产物导致卡死。"
    "请改用 `rg`（ripgrep）或 `git grep`；若仅过滤单个文件或管道输出，请去掉递归参数。"
)

SEPARATORS = {";", "&&", "||", "|", "|&", "&", "\n"}

SHELL_KEYWORDS = {
    "if",
    "then",
    "else",
    "elif",
    "fi",
    "do",
    "done",
    "while",
    "until",
    "for",
    "in",
    "!",
    "{",
    "}",
    "(",
    ")",
}

ENV_ASSIGN_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")

GREP_NAMES = {"grep", "egrep", "fgrep"}
SHELL_NAMES = {"sh", "bash", "zsh"}

SHORT_OPTS_WITH_ARG = {"e", "f", "m", "A", "B", "C", "D"}
LONG_OPTS_WITH_ARG = {
    "--regexp",
    "--file",
    "--max-count",
    "--after-context",
    "--before-context",
    "--context",
    "--devices",
    "--include",
    "--exclude",
    "--exclude-from",
    "--exclude-dir",
    "--label",
    "--binary-files",
    "--color",
    "--colour",
}

ENV_OPTS_WITH_ARG = {"-u", "--unset", "-C", "--chdir", "-S", "--split-string", "-P"}
SUDO_OPTS_WITH_ARG = {"-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-U"}
TIMEOUT_OPTS_WITH_ARG = {"-s", "--signal", "-k", "--kill-after"}


def split_segments(cmd: str) -> list[list[str]]:
    """Split a shell command string into unquoted command segments."""
    lexer = shlex.shlex(cmd, posix=True, punctuation_chars=";&|\n")
    lexer.whitespace = " \t\r"
    lexer.whitespace_split = True
    tokens = list(lexer)

    segments: list[list[str]] = []
    current: list[str] = []
    for tok in tokens:
        if tok in SEPARATORS:
            if current:
                segments.append(current)
                current = []
        else:
            current.append(tok)
    if current:
        segments.append(current)
    return segments


def unwrap_prefix(tokens: list[str]) -> list[str]:
    """Strip shell keywords, env assignments, and common wrapper commands."""
    idx = 0
    n = len(tokens)

    while idx < n:
        tok = tokens[idx]
        if tok in SHELL_KEYWORDS or ENV_ASSIGN_RE.match(tok):
            idx += 1
            continue

        base = os.path.basename(tok)

        if base == "command":
            idx += 1
            inspect_only = False
            while idx < n:
                arg = tokens[idx]
                if arg == "--":
                    idx += 1
                    break
                if arg.startswith("-") and len(arg) > 1:
                    if "v" in arg[1:] or "V" in arg[1:]:
                        inspect_only = True
                    idx += 1
                    continue
                break
            if inspect_only:
                return []
            continue

        if base == "builtin":
            idx += 1
            if idx < n and tokens[idx] == "--":
                idx += 1
            continue

        if base == "nohup":
            idx += 1
            if idx < n and tokens[idx] == "--":
                idx += 1
            continue

        if base == "time":
            idx += 1
            while idx < n and tokens[idx] in {"-p", "--"}:
                if tokens[idx] == "--":
                    idx += 1
                    break
                idx += 1
            continue

        if base == "nice":
            idx += 1
            while idx < n:
                arg = tokens[idx]
                if arg == "--":
                    idx += 1
                    break
                if arg in {"-n", "--adjustment"}:
                    idx += 2
                    continue
                if (
                    arg.startswith("--adjustment=")
                    or (arg.startswith("-") and arg[1:].isdigit())
                    or (arg.startswith("-n") and len(arg) > 2)
                ):
                    idx += 1
                    continue
                break
            continue

        if base == "env":
            idx += 1
            while idx < n:
                arg = tokens[idx]
                if arg == "--":
                    idx += 1
                    break
                if arg in ENV_OPTS_WITH_ARG:
                    idx += 2
                    continue
                if arg.startswith("-") or ENV_ASSIGN_RE.match(arg):
                    idx += 1
                    continue
                break
            continue

        if base == "sudo":
            idx += 1
            while idx < n:
                arg = tokens[idx]
                if arg == "--":
                    idx += 1
                    break
                if arg in SUDO_OPTS_WITH_ARG:
                    idx += 2
                    continue
                if arg.startswith("-") or ENV_ASSIGN_RE.match(arg):
                    idx += 1
                    continue
                break
            continue

        if base == "timeout":
            idx += 1
            while idx < n:
                arg = tokens[idx]
                if arg == "--":
                    idx += 1
                    break
                if arg in TIMEOUT_OPTS_WITH_ARG:
                    idx += 2
                    continue
                if arg.startswith("-"):
                    idx += 1
                    continue
                break
            # Positional duration argument before the wrapped command
            if idx < n:
                idx += 1
            continue

        break

    return tokens[idx:]


def extract_shell_c_script(args: list[str]) -> str | None:
    """Return the inline script passed via -c (or combined flags like -lc) to sh/bash/zsh."""
    i = 0
    n = len(args)
    found_c = False
    while i < n:
        arg = args[i]
        if arg == "--":
            i += 1
            break
        if arg in {"-o", "+o"}:
            i += 2
            continue
        if arg.startswith("-") and not arg.startswith("--") and len(arg) > 1:
            if "c" in arg[1:]:
                found_c = True
            i += 1
            continue
        if arg.startswith("-") or arg.startswith("+"):
            i += 1
            continue
        break

    if found_c and i < n:
        return args[i]
    return None


def is_recursive_grep_args(args: list[str]) -> bool:
    """Inspect grep/egrep/fgrep arguments and return True if recursive mode is enabled."""
    i = 0
    n = len(args)
    while i < n:
        arg = args[i]
        if arg == "--":
            break
        if not arg.startswith("-") or arg == "-":
            i += 1
            continue

        if arg.startswith("--"):
            if arg == "--recursive" or arg == "--directories=recurse":
                return True
            if arg == "--directories":
                if i + 1 < n and args[i + 1] == "recurse":
                    return True
                i += 2
                continue
            if "=" not in arg and arg in LONG_OPTS_WITH_ARG:
                i += 2
                continue
            i += 1
            continue

        cluster = arg[1:]
        consume_next = False
        for idx, ch in enumerate(cluster):
            if ch in SHORT_OPTS_WITH_ARG:
                if idx == len(cluster) - 1:
                    consume_next = True
                break
            if ch == "d":
                rest = cluster[idx + 1 :]
                if rest:
                    if rest == "recurse":
                        return True
                    break
                if i + 1 < n and args[i + 1] == "recurse":
                    return True
                consume_next = True
                break
            if ch in {"r", "R"}:
                return True

        i += 2 if consume_next else 1

    return False


def has_recursive_grep(cmd: str, depth: int = 0) -> bool:
    """Return True if the command string invokes grep/egrep/fgrep recursively."""
    if depth > 5 or not cmd.strip():
        return False

    try:
        segments = split_segments(cmd)
    except ValueError:
        # Fail open on unusual quoting/heredocs rather than false-triggering on quoted text.
        return False

    for seg in segments:
        tokens = unwrap_prefix(seg)
        if not tokens:
            continue

        exe = os.path.basename(tokens[0])
        args = tokens[1:]

        if exe in GREP_NAMES:
            if is_recursive_grep_args(args):
                return True
        elif exe in SHELL_NAMES:
            nested = extract_shell_c_script(args)
            if nested and has_recursive_grep(nested, depth + 1):
                return True

    return False


def extract_command(payload: dict) -> str:
    """Extract the CommandLine argument from an Antigravity PreToolUse payload."""
    tool_call = payload.get("toolCall")
    if not isinstance(tool_call, dict):
        return ""
    args = tool_call.get("args")
    if not isinstance(args, dict):
        return ""
    for key in ("CommandLine", "commandLine", "command"):
        val = args.get(key)
        if isinstance(val, str):
            return val
    return ""


def main() -> int:
    try:
        raw = sys.stdin.read()
        if not raw.strip():
            return 0
        payload = json.loads(raw)
        if not isinstance(payload, dict):
            return 0
        cmd = extract_command(payload)
        if cmd and has_recursive_grep(cmd):
            sys.stdout.write(
                json.dumps(
                    {"decision": "deny", "reason": DENY_REASON},
                    ensure_ascii=False,
                )
                + "\n"
            )
    except Exception:
        # Fail open on unexpected errors and never auto-allow unrelated commands.
        return 0
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
