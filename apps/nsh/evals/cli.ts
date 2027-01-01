#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import {
  compareEvalRuns,
  createSecretRedactor,
  distillTraceBundle,
  formatMarkdownReport,
  formatTerminalScorecard,
  renderHtmlDashboard,
  replayLangfuseExperimentBundle,
  runEvalSession,
  validateSuitesDatasets,
  type EvalDatasetSplit,
  type EvalModelMode,
  type EvalRunReport,
  type RegressionGateConfig,
} from "@super-looi/eval";
import { ALL_EVAL_SUITES, resolveRepoPath, resolveSuites } from "./registry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

interface ParsedArgs {
  readonly positionals: string[];
  readonly flags: Map<string, string | boolean>;
}

function parseCliArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    if (eq > 2) {
      flags.set(token.slice(2, eq), token.slice(eq + 1));
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      flags.set(key, next);
      i++;
    } else {
      flags.set(key, true);
    }
  }
  return { positionals, flags };
}

function getStr(flags: Map<string, string | boolean>, key: string): string | undefined {
  const v = flags.get(key);
  return typeof v === "string" ? v : undefined;
}

function getNum(flags: Map<string, string | boolean>, key: string): number | undefined {
  const v = getStr(flags, key);
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function loadRepoEnv(explicitEnvFile?: string): Record<string, string | undefined> {
  const envPath = explicitEnvFile
    ? resolveRepoPath(REPO_ROOT, explicitEnvFile)
    : path.join(REPO_ROOT, ".env");
  const fileEnv = fs.existsSync(envPath)
    ? (parseEnv(fs.readFileSync(envPath, "utf8")) as Record<string, string | undefined>)
    : {};
  return { ...fileEnv, ...process.env };
}

function buildGates(flags: Map<string, string | boolean>): RegressionGateConfig {
  return {
    maxPassRateDrop: getNum(flags, "gate-max-pass-drop") ?? 0.02,
    maxScoreDrop: getNum(flags, "gate-max-score-drop") ?? 0.03,
    maxCriticalFailures: getNum(flags, "gate-max-critical") ?? 0,
    maxMcnemarPValueForRegression: getNum(flags, "gate-mcnemar-p") ?? 0.05,
  };
}

function writeArtifact(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function printHelp(): void {
  console.log(`Super-LOOI Offline Eval CLI

Usage:
  pnpm eval list
  pnpm eval validate [--suite a,b]
  pnpm eval run [--mode replay|live|mock] [--suite a,b] [--split dev|holdout]
                [--dataset-dir /path/to/datasets] [--dataset-version v1]
                [--tags t1,t2] [--cases id1,id2] [--trials 1] [--concurrency 4]
                [--model gpt-4o] [--base-url ...] [--env-file /path/to/.env]
                [--cassette evals/cassettes/golden-replay.json] [--record path.json]
                [--baseline run.json] [--judge] [--judge-model ...] [--langfuse]
                [--export-langfuse out.langfuse.json] [--json out.json] [--md out.md]
  pnpm eval sync-langfuse --bundle out.langfuse.json [--env-file /path/to/.env]
  pnpm eval compare --baseline a.json --candidate b.json [--md diff.md]
  pnpm eval distill --trace path/to/trace.json [--suite agent-trajectory] [--out draft.jsonl]
  pnpm eval perf
`);
}

async function handleRun(flags: Map<string, string | boolean>): Promise<number> {
  const modeRaw = (getStr(flags, "mode") ?? "replay") as EvalModelMode;
  if (!["live", "replay", "mock"].includes(modeRaw)) {
    console.error(`Invalid --mode "${modeRaw}". Expected replay | live | mock.`);
    return 2;
  }

  const suiteArg = getStr(flags, "suite");
  const suites = resolveSuites(suiteArg ? suiteArg.split(",").map((s) => s.trim()).filter(Boolean) : undefined);
  const tagsArg = getStr(flags, "tags");
  const casesArg = getStr(flags, "cases");
  const trials = getNum(flags, "trials") ?? 1;
  const concurrency = getNum(flags, "concurrency") ?? (modeRaw === "live" ? 3 : 4);
  const limitPerSuite = getNum(flags, "limit");
  const splitRaw = getStr(flags, "split");
  if (splitRaw && splitRaw !== "dev" && splitRaw !== "holdout") {
    console.error(`Invalid --split "${splitRaw}". Expected dev | holdout.`);
    return 2;
  }
  const datasetSplit = splitRaw as EvalDatasetSplit | undefined;
  const datasetDir = getStr(flags, "dataset-dir");
  if (datasetSplit === "holdout") {
    if (!datasetDir) {
      console.error("--split holdout requires an explicit external --dataset-dir outside the repository.");
      return 2;
    }
    const resolvedDir = path.resolve(datasetDir);
    const rel = path.relative(REPO_ROOT, resolvedDir);
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
      console.error(`--split holdout --dataset-dir must be outside the repository root (got "${resolvedDir}").`);
      return 2;
    }
  }
  const datasetVersion = getStr(flags, "dataset-version");
  const exportLangfusePathRaw = getStr(flags, "export-langfuse");
  const exportLangfusePath = exportLangfusePathRaw
    ? resolveRepoPath(REPO_ROOT, exportLangfusePathRaw)
    : undefined;
  const envFile = getStr(flags, "env-file");

  const useLangfuse = Boolean(flags.get("langfuse"));
  const useJudge = Boolean(flags.get("judge"));

  const env = modeRaw === "live" || useLangfuse || envFile ? loadRepoEnv(envFile) : {};
  const model = getStr(flags, "model") ?? env.LLM_MODEL ?? (modeRaw === "replay" ? "golden-replay-v1" : "mock-model");
  const baseUrl = getStr(flags, "base-url") ?? env.LLM_BASE_URL;
  const apiKeyEnvName = getStr(flags, "api-key-env");
  const inferredMiniMax = Boolean(baseUrl && /minimax(?:i)?\.(?:com|io)/i.test(baseUrl));
  const apiKey =
    (apiKeyEnvName ? env[apiKeyEnvName] : undefined) ??
    (inferredMiniMax ? env.MINIMAX_API_KEY : undefined) ??
    env.LLM_API_KEY;

  const voiceProviderArg = getStr(flags, "voice-provider");
  if (voiceProviderArg) {
    process.env.LOOI_EVAL_VOICE_PROVIDER = voiceProviderArg;
  }
  if (!process.env.DOUBAO_API_KEY && env.DOUBAO_API_KEY) {
    process.env.DOUBAO_API_KEY = env.DOUBAO_API_KEY;
  }

  if (modeRaw === "live" && (!baseUrl || !apiKey || !model)) {
    console.error("Live mode requires LLM_BASE_URL, LLM_API_KEY, and LLM_MODEL (via .env or CLI flags).");
    return 2;
  }

  const cassettePath = resolveRepoPath(
    REPO_ROOT,
    getStr(flags, "cassette") ?? "evals/cassettes/golden-replay.json",
  );
  const recordPathRaw = getStr(flags, "record");
  const recordCassettePath = recordPathRaw ? resolveRepoPath(REPO_ROOT, recordPathRaw) : undefined;

  const langfuseConfig =
    useLangfuse && env.LANGFUSE_BASE_URL && env.LANGFUSE_PUBLIC_KEY && env.LANGFUSE_SECRET_KEY
      ? {
          baseUrl: env.LANGFUSE_BASE_URL,
          publicKey: env.LANGFUSE_PUBLIC_KEY,
          secretKey: env.LANGFUSE_SECRET_KEY,
        }
      : undefined;

  if (useLangfuse && !langfuseConfig) {
    console.error("--langfuse specified, but LANGFUSE_BASE_URL / LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY are incomplete.");
    return 2;
  }

  const secrets = [apiKey, env.MINIMAX_API_KEY, env.LANGFUSE_SECRET_KEY, env.DOUBAO_API_KEY, process.env.DOUBAO_API_KEY].filter(
    (s): s is string => Boolean(s && s.trim().length >= 4),
  );

  const report = await runEvalSession({
    label: getStr(flags, "label"),
    datasetSplit,
    datasetVersion,
    suites,
    resolveDatasetPath: (adapter) => {
      if (datasetDir) {
        const splitName = datasetSplit === "holdout" ? `${adapter.id}.holdout.jsonl` : `${adapter.id}.jsonl`;
        const candidate = path.resolve(datasetDir, splitName);
        if (fs.existsSync(candidate)) return candidate;
        return path.resolve(datasetDir, `${adapter.id}.jsonl`);
      }
      return resolveRepoPath(REPO_ROOT, adapter.defaultDatasetPath);
    },
    caseIds: casesArg ? casesArg.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
    tags: tagsArg ? tagsArg.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
    limitPerSuite,
    mode: modeRaw,
    target: { model, baseUrl, apiKey, providerId: getStr(flags, "provider") ?? "looi" },
    ...(useJudge
      ? {
          judgeTarget: {
            model: getStr(flags, "judge-model") ?? model,
            baseUrl,
            apiKey,
          },
        }
      : {}),
    trials,
    concurrency,
    cassettePath,
    recordCassettePath,
    strictDigest: Boolean(flags.get("strict-digest")),
    secrets,
    langfuse: langfuseConfig,
    exportLangfusePath,
  });

  const baselineArg = getStr(flags, "baseline");
  const comparison = baselineArg
    ? compareEvalRuns(
        JSON.parse(fs.readFileSync(resolveRepoPath(REPO_ROOT, baselineArg), "utf8")) as EvalRunReport,
        report,
        buildGates(flags),
      )
    : undefined;

  console.log(formatTerminalScorecard(report, comparison));

  const outJson = getStr(flags, "json");
  const outMd = getStr(flags, "md");
  const outHtml = getStr(flags, "html");
  if (outJson) writeArtifact(resolveRepoPath(REPO_ROOT, outJson), JSON.stringify(report, null, 2) + "\n");
  if (outMd) writeArtifact(resolveRepoPath(REPO_ROOT, outMd), formatMarkdownReport(report, comparison));
  if (outHtml) writeArtifact(resolveRepoPath(REPO_ROOT, outHtml), renderHtmlDashboard(report, comparison));

  if (comparison && !comparison.gatePassed) return 1;
  if (report.overall.criticalFailures > 0 || report.overall.totalPasses < report.overall.totalTrials) {
    return 1;
  }
  return 0;
}

function handleCompare(flags: Map<string, string | boolean>): number {
  const baseArg = getStr(flags, "baseline");
  const candArg = getStr(flags, "candidate");
  if (!baseArg || !candArg) {
    console.error("compare requires --baseline <file.json> and --candidate <file.json>");
    return 2;
  }
  const baseline = JSON.parse(fs.readFileSync(resolveRepoPath(REPO_ROOT, baseArg), "utf8")) as EvalRunReport;
  const candidate = JSON.parse(fs.readFileSync(resolveRepoPath(REPO_ROOT, candArg), "utf8")) as EvalRunReport;
  const comparison = compareEvalRuns(baseline, candidate, buildGates(flags));
  console.log(formatTerminalScorecard(candidate, comparison));
  const outMd = getStr(flags, "md");
  const outHtml = getStr(flags, "html");
  if (outMd) writeArtifact(resolveRepoPath(REPO_ROOT, outMd), formatMarkdownReport(candidate, comparison));
  if (outHtml) writeArtifact(resolveRepoPath(REPO_ROOT, outHtml), renderHtmlDashboard(candidate, comparison));
  return comparison.gatePassed ? 0 : 1;
}

function handleValidate(flags: Map<string, string | boolean>): number {
  const suiteArg = getStr(flags, "suite");
  const suites = resolveSuites(suiteArg ? suiteArg.split(",").map((s) => s.trim()).filter(Boolean) : undefined);
  const results = validateSuitesDatasets(suites, (p) => resolveRepoPath(REPO_ROOT, p));
  let totalCases = 0;
  let totalErrors = 0;
  let totalWarnings = 0;

  for (const r of results) {
    totalCases += r.count;
    totalErrors += r.errors.length;
    totalWarnings += r.privacyWarnings.length;
    console.log(
      `[validate] ${r.suite.padEnd(20)} | cases=${String(r.count).padStart(3)} | errors=${r.errors.length} | privacy_warnings=${r.privacyWarnings.length}`,
    );
    for (const err of r.errors) console.error(`  ERROR: ${err}`);
    for (const warn of r.privacyWarnings) {
      console.warn(`  PRIVACY [${warn.kind}] at ${warn.path}: ${warn.sample}`);
    }
  }
  console.log(`Validated ${totalCases} case(s) across ${results.length} suite(s).`);
  return totalErrors > 0 || totalWarnings > 0 ? 1 : 0;
}

function handleDistill(flags: Map<string, string | boolean>): number {
  const traceArg = getStr(flags, "trace");
  if (!traceArg) {
    console.error("distill requires --trace <trace-bundle.json>");
    return 2;
  }
  const tracePath = resolveRepoPath(REPO_ROOT, traceArg);
  const bundle = JSON.parse(fs.readFileSync(tracePath, "utf8")) as unknown;
  const result = distillTraceBundle(bundle, { suite: getStr(flags, "suite") });

  for (const warn of result.warnings) {
    console.warn(`PRIVACY WARNING [${warn.kind}] at ${warn.path}: ${warn.sample}`);
  }
  const jsonl = result.cases.map((c) => JSON.stringify(c)).join("\n") + (result.cases.length ? "\n" : "");
  const outArg = getStr(flags, "out");
  if (outArg) {
    writeArtifact(resolveRepoPath(REPO_ROOT, outArg), jsonl);
    console.log(`Distilled ${result.cases.length} case(s) -> ${outArg}`);
  } else {
    process.stdout.write(jsonl);
  }
  return result.cases.length === 0 ? 1 : 0;
}

async function handleSyncLangfuse(flags: Map<string, string | boolean>): Promise<number> {
  const bundleArg = getStr(flags, "bundle");
  if (!bundleArg) {
    console.error("sync-langfuse requires --bundle <path/to/export.langfuse.json>");
    return 2;
  }
  const env = loadRepoEnv(getStr(flags, "env-file"));
  if (!env.LANGFUSE_BASE_URL || !env.LANGFUSE_PUBLIC_KEY || !env.LANGFUSE_SECRET_KEY) {
    console.error(
      "sync-langfuse requires LANGFUSE_BASE_URL, LANGFUSE_PUBLIC_KEY, and LANGFUSE_SECRET_KEY.",
    );
    return 2;
  }
  const summary = await replayLangfuseExperimentBundle(resolveRepoPath(REPO_ROOT, bundleArg), {
    baseUrl: env.LANGFUSE_BASE_URL,
    publicKey: env.LANGFUSE_PUBLIC_KEY,
    secretKey: env.LANGFUSE_SECRET_KEY,
    ...(getStr(flags, "experiment-name") ? { experimentName: getStr(flags, "experiment-name") } : {}),
  });
  console.log(
    `Langfuse v4 Replay Sync: run="${summary.runName}" datasets=${summary.syncedDatasets} items=${summary.syncedItems} runItems=${summary.syncedRunItems} scores=${summary.syncedScores} errors=${summary.errors.length}`,
  );
  for (const err of summary.errors) {
    console.error(`  ERROR [${err.stage}:${String(err.code ?? "")}] ${err.reason}`);
  }
  return summary.errors.length > 0 ? 1 : 0;
}

async function main(): Promise<void> {
  const { positionals, flags } = parseCliArgs(process.argv.slice(2));
  const cmd = positionals[0] ?? "help";

  if (cmd === "help" || flags.get("help")) {
    printHelp();
    process.exitCode = 0;
    return;
  }
  if (cmd === "list") {
    for (const s of ALL_EVAL_SUITES) {
      console.log(`${s.id.padEnd(20)} | ${s.defaultDatasetPath.padEnd(38)} | ${s.title}`);
    }
    process.exitCode = 0;
    return;
  }
  if (cmd === "validate") {
    process.exitCode = handleValidate(flags);
    return;
  }
  if (cmd === "distill") {
    process.exitCode = handleDistill(flags);
    return;
  }
  if (cmd === "compare") {
    process.exitCode = handleCompare(flags);
    return;
  }
  if (cmd === "run") {
    process.exitCode = await handleRun(flags);
    return;
  }
  if (cmd === "sync-langfuse") {
    process.exitCode = await handleSyncLangfuse(flags);
    return;
  }
  if (cmd === "perf") {
    const res = spawnSync("node", ["scripts/run-perf-evals.mjs"], {
      cwd: REPO_ROOT,
      stdio: "inherit",
    });
    process.exitCode = res.status ?? 1;
    return;
  }

  console.error(`Unknown subcommand "${cmd}".`);
  printHelp();
  process.exitCode = 2;
}

void main().catch((error) => {
  const env = loadRepoEnv();
  const redact = createSecretRedactor(
    [env.LLM_API_KEY, env.LANGFUSE_SECRET_KEY, env.DOUBAO_API_KEY].filter(
      (s): s is string => Boolean(s && s.trim().length >= 4),
    ),
  );
  console.error("Eval CLI failed:", redact(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
