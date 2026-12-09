#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SUITES = [
  {
    id: "navigation",
    title: "Page Switching, Retained Shell & i18n",
    command: "node",
    args: ["--import", "tsx", "--test", "apps/nsh/tests/perf-navigation.eval.node.ts"],
  },
  {
    id: "voice-coldstart",
    title: "MOSS & OpenAI Cold-Start + Realtime Audio Hot Path",
    command: "node",
    args: ["--import", "tsx", "--test", "apps/nsh/tests/perf-voice-coldstart.eval.node.ts"],
  },
  {
    id: "asr-cascaded",
    title: "ASR Cascaded Speculative Turn & Audio Flush",
    command: "node",
    args: ["--import", "tsx", "--test", "apps/nsh/tests/perf-asr-cascaded.eval.node.ts"],
  },
  {
    id: "intent-tools-runtime",
    title: "PiTaskRunner Zero-Pre-Filter Setup & Tool Prefix Stability",
    command: "node",
    args: ["--import", "tsx", "--test", "packages/looi-runtime/test/eval-intent-tools.test.ts"],
  },
  {
    id: "voice-intent-behavior",
    title: "Bilingual Voice Intent -> Tool Call -> Behavior E2E",
    command: "node",
    args: ["--import", "tsx", "--test", "apps/nsh/tests/eval-voice-intent-behavior.node.ts"],
  },
];

const results = [];

for (const suite of SUITES) {
  process.stdout.write(`\n=== [${suite.id}] ${suite.title} ===\n`);
  const startedAt = performance.now();
  const run = spawnSync(suite.command, suite.args, {
    cwd: ROOT,
    stdio: "inherit",
    env: process.env,
  });
  const elapsedMs = Math.round((performance.now() - startedAt) * 10) / 10;
  const passed = run.status === 0 && !run.error;
  results.push({
    id: suite.id,
    title: suite.title,
    passed,
    exitCode: run.status ?? -1,
    elapsedMs,
  });
}

process.stdout.write("\n================ Perf & Eval Scorecard ================\n");
for (const entry of results) {
  const status = entry.passed ? "PASS" : `FAIL (exit=${entry.exitCode})`;
  process.stdout.write(
    `${entry.id.padEnd(22)} | ${status.padEnd(14)} | ${String(entry.elapsedMs).padStart(7)} ms | ${entry.title}\n`,
  );
}
process.stdout.write("=======================================================\n");

if (results.some((entry) => !entry.passed)) {
  process.exit(1);
}
