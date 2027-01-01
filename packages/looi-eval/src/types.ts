import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model, Models, StopReason } from "@earendil-works/pi-ai";
import type { AgentModelTier } from "@super-looi/runtime/agent/tiered-models";
import type { LangfuseTracer, TraceContext } from "@super-looi/runtime/telemetry";

export interface EvalFailure {
  readonly stage: string;
  readonly code?: string | number;
  readonly reason: string;
}

export interface EvalUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly calls: number;
}

export interface GraderCheck {
  readonly id: string;
  readonly category: string;
  readonly label: string;
  readonly weight: number;
  readonly passed: boolean;
  readonly score: number;
  readonly critical?: boolean;
  readonly detail?: string;
}

export interface EvalRubricSpec {
  readonly criteria: string;
  readonly anchors?: {
    readonly zero: string;
    readonly half: string;
    readonly one: string;
  };
}

export interface EvalSourceTraceRef {
  readonly traceId?: string;
  readonly taskId?: string;
  readonly appVersion?: string;
  readonly distilledAt?: string;
}

export interface EvalCaseBase<TInput = unknown, TExpected = unknown> {
  readonly id: string;
  readonly suite: string;
  readonly title: string;
  readonly description?: string;
  readonly tags: readonly string[];
  readonly priority?: "p0" | "p1" | "p2";
  readonly input: TInput;
  readonly expected: TExpected;
  readonly sourceTrace?: EvalSourceTraceRef;
  readonly rubric?: EvalRubricSpec;
}

export type EvalModelMode = "live" | "replay" | "mock";

export interface EvalModelTarget {
  readonly providerId?: string;
  readonly model: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly tier?: AgentModelTier;
}

export interface RecordedAssistantPayload {
  readonly content: unknown[];
  readonly stopReason: StopReason;
  readonly errorMessage?: string;
  readonly usage?: {
    readonly input?: number;
    readonly output?: number;
    readonly cacheRead?: number;
    readonly cacheWrite?: number;
    readonly totalTokens?: number;
  };
}

export interface CassetteEntry {
  readonly key: string;
  readonly suite: string;
  readonly caseId: string;
  readonly callLabel: string;
  readonly callIndex: number;
  readonly model: string;
  readonly recordedAt: string;
  readonly requestDigest: string;
  readonly assistant: RecordedAssistantPayload;
}

export interface CassetteFile {
  readonly schemaVersion: 1;
  readonly updatedAt: string;
  readonly entries: Record<string, CassetteEntry>;
}

export interface EvalClassificationCounts {
  readonly tp: number;
  readonly fp: number;
  readonly tn: number;
  readonly fn: number;
}

export type EvalDatasetSplit = "dev" | "holdout";

export interface EvalTrialResult {
  readonly caseId: string;
  readonly suite: string;
  readonly trialIndex: number;
  readonly passed: boolean;
  readonly score: number;
  readonly criticalFailed: boolean;
  readonly checks: readonly GraderCheck[];
  readonly latencyMs: number;
  readonly usage: EvalUsage;
  readonly traceId?: string;
  readonly rootSpanId?: string;
  readonly error?: EvalFailure;
  readonly output?: unknown;
  readonly classification?: "tp" | "fp" | "tn" | "fn";
  readonly funnelScores?: Readonly<Record<string, number>>;
  readonly categoricalScores?: Readonly<Record<string, string>>;
  readonly failureStage?: string;
  readonly correlation?: Readonly<Record<string, string>>;
  readonly experimentLinkedInOtel?: boolean;
}

export interface ConfidenceInterval {
  readonly low: number;
  readonly high: number;
}

export interface LatencyDistribution {
  readonly min: number;
  readonly mean: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
}

export interface EvalCaseAggregate {
  readonly caseId: string;
  readonly suite: string;
  readonly title: string;
  readonly tags: readonly string[];
  readonly priority?: "p0" | "p1" | "p2";
  readonly trials: number;
  readonly passes: number;
  readonly criticalFailures: number;
  readonly passRate: number;
  readonly passAt1: number;
  readonly passAtK: number;
  readonly passPowK: number;
  readonly wilson95: ConfidenceInterval;
  readonly meanScore: number;
  readonly latency: LatencyDistribution;
  readonly usage: EvalUsage;
  readonly trialResults: readonly EvalTrialResult[];
}

export interface EvalSliceMetrics {
  readonly tag: string;
  readonly cases: number;
  readonly trials: number;
  readonly passRate: number;
  readonly passAtK: number;
  readonly passPowK: number;
  readonly wilson95: ConfidenceInterval;
  readonly meanScore: number;
  readonly p95LatencyMs: number;
}

export interface EvalClassificationMetrics {
  readonly counts: EvalClassificationCounts;
  readonly precision: number;
  readonly recall: number;
  readonly f1: number;
  readonly falsePositiveRate: number;
}

export interface EvalSuiteSummary {
  readonly suite: string;
  readonly title: string;
  readonly cases: number;
  readonly trialsPerCase: number;
  readonly totalTrials: number;
  readonly totalPasses: number;
  readonly criticalFailures: number;
  readonly passRate: number;
  readonly passAt1: number;
  readonly passAtK: number;
  readonly passPowK: number;
  readonly wilson95: ConfidenceInterval;
  readonly meanScore: number;
  readonly latency: LatencyDistribution;
  readonly usage: EvalUsage;
  readonly classification?: EvalClassificationMetrics;
  readonly slices: readonly EvalSliceMetrics[];
  readonly caseAggregates: readonly EvalCaseAggregate[];
}

export interface EvalRunReport {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly label?: string;
  readonly datasetSplit?: EvalDatasetSplit;
  readonly datasetVersion?: string;
  readonly createdAt: string;
  readonly mode: EvalModelMode;
  readonly model: string;
  readonly judgeModel?: string;
  readonly trialsPerCase: number;
  readonly durationMs: number;
  readonly overall: {
    readonly suites: number;
    readonly cases: number;
    readonly totalTrials: number;
    readonly totalPasses: number;
    readonly criticalFailures: number;
    readonly passRate: number;
    readonly passAt1: number;
    readonly passAtK: number;
    readonly passPowK: number;
    readonly wilson95: ConfidenceInterval;
    readonly meanScore: number;
    readonly latency: LatencyDistribution;
    readonly usage: EvalUsage;
  };
  readonly suites: readonly EvalSuiteSummary[];
  readonly langfuseSync?: LangfuseSyncSummary;
}

export interface RegressionGateConfig {
  readonly maxPassRateDrop?: number;
  readonly maxScoreDrop?: number;
  readonly maxCriticalFailures?: number;
  readonly maxMcnemarPValueForRegression?: number;
}

export interface RegressionGateViolation {
  readonly gate: string;
  readonly actual: number;
  readonly limit: number;
  readonly message: string;
}

export interface SuiteComparisonDelta {
  readonly suite: string;
  readonly matchedCases: number;
  readonly baselinePassRate: number;
  readonly candidatePassRate: number;
  readonly passRateDelta: number;
  readonly baselineScore: number;
  readonly candidateScore: number;
  readonly scoreDelta: number;
  readonly discordantB: number;
  readonly discordantC: number;
  readonly mcnemarPValue: number;
  readonly bootstrapScoreDelta95: ConfidenceInterval & { readonly meanDelta: number };
  readonly p95LatencyDeltaMs: number;
  readonly costDeltaUsd: number;
}

export interface CaseComparisonDelta {
  readonly suite: string;
  readonly caseId: string;
  readonly title: string;
  readonly baselinePassRate: number;
  readonly candidatePassRate: number;
  readonly passRateDelta: number;
  readonly baselineScore: number;
  readonly candidateScore: number;
  readonly scoreDelta: number;
  readonly status: "improved" | "regressed" | "unchanged";
}

export interface EvalComparisonReport {
  readonly schemaVersion: 1;
  readonly createdAt: string;
  readonly baselineRunId: string;
  readonly candidateRunId: string;
  readonly baselineModel: string;
  readonly candidateModel: string;
  readonly overall: {
    readonly matchedCases: number;
    readonly passRateDelta: number;
    readonly scoreDelta: number;
    readonly discordantB: number;
    readonly discordantC: number;
    readonly mcnemarPValue: number;
    readonly bootstrapScoreDelta95: ConfidenceInterval & { readonly meanDelta: number };
    readonly costDeltaUsd: number;
    readonly latencyP95DeltaMs: number;
  };
  readonly suites: readonly SuiteComparisonDelta[];
  readonly regressedCases: readonly CaseComparisonDelta[];
  readonly improvedCases: readonly CaseComparisonDelta[];
  readonly gatePassed: boolean;
  readonly gateViolations: readonly RegressionGateViolation[];
}

export interface LangfuseSyncSummary {
  readonly enabled: boolean;
  readonly apiVersion?: "v4";
  readonly runName?: string;
  readonly datasetIds?: Readonly<Record<string, string>>;
  readonly experimentIds?: Readonly<Record<string, string>>;
  readonly exportPath?: string;
  readonly syncedDatasets: number;
  readonly syncedItems: number;
  readonly syncedRunItems: number;
  readonly syncedScores: number;
  readonly errors: readonly EvalFailure[];
}

export interface SuiteTrialContext<TInput = unknown, TExpected = unknown> {
  readonly evalCase: EvalCaseBase<TInput, TExpected>;
  readonly trialIndex: number;
  readonly gateway: EvalGatewayHandle;
  readonly tracer: LangfuseTracer;
  readonly traceContext?: TraceContext;
}

export interface SuiteTrialExecution {
  readonly checks: readonly GraderCheck[];
  readonly output?: unknown;
  readonly error?: EvalFailure;
  readonly classification?: "tp" | "fp" | "tn" | "fn";
  readonly funnelScores?: Readonly<Record<string, number>>;
  readonly categoricalScores?: Readonly<Record<string, string>>;
  readonly failureStage?: string;
  readonly correlation?: Readonly<Record<string, string>>;
  readonly passThreshold?: number;
  readonly latencyOverrideMs?: number;
}

export interface EvalSuiteAdapter<TInput = unknown, TExpected = unknown> {
  readonly id: string;
  readonly title: string;
  readonly defaultDatasetPath: string;
  readonly defaultPassThreshold?: number;
  validateCase?(raw: EvalCaseBase<TInput, TExpected>, index: number): string[];
  runTrial(ctx: SuiteTrialContext<TInput, TExpected>): Promise<SuiteTrialExecution>;
}

/** Minimal interface exposed by `EvalModelGateway` to suite adapters without leaking internals. */
export interface EvalGatewayHandle {
  readonly mode: EvalModelMode;
  readonly model: string;
  readonly providerId: string;
  completeText(request: {
    readonly systemPrompt?: string;
    readonly prompt: string;
    readonly maxTokens?: number;
    readonly signal?: AbortSignal;
    readonly label?: string;
    readonly mockResponseText?: string;
  }): Promise<{ readonly text: string; readonly usage: EvalUsage; readonly latencyMs: number }>;
  createStreamFn(options?: {
    readonly label?: string;
    readonly tracer?: LangfuseTracer;
    readonly getTraceContext?: () => TraceContext | undefined;
    readonly tier?: AgentModelTier;
    readonly mockResponder?: (context: unknown, callIndex: number) => RecordedAssistantPayload | Promise<RecordedAssistantPayload>;
  }): StreamFn;
  resolveModelSpec(): Model<Api>;
  resolveModelsRegistry(): Models;
  peekAccumulatedUsage(): EvalUsage;
  consumeAccumulatedUsage(): EvalUsage;
}
