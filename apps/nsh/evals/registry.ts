import path from "node:path";
import {
  agentTrajectorySuite,
  postTurnFollowupSuite,
  type EvalSuiteAdapter,
} from "@super-looi/eval";
import { fastpathVoiceSuite } from "./suites/fastpath-voice.js";
import { genUiLiveE2eSuite } from "./suites/genui-live-e2e.js";
import { homeSemanticSuite } from "./suites/home-semantic.js";
import { memoryDreamSuite } from "./suites/memory-dream.js";
import { voiceDelegationE2eSuite } from "./suites/voice-delegation-e2e.js";
import { voiceIntentSuite } from "./suites/voice-intent.js";
import { voiceMemorySuite } from "./suites/voice-memory.js";

export const REPLAY_EVAL_SUITES: readonly EvalSuiteAdapter<any, any>[] = [
  voiceMemorySuite,
  postTurnFollowupSuite,
  memoryDreamSuite,
  agentTrajectorySuite,
  voiceIntentSuite,
  homeSemanticSuite,
  fastpathVoiceSuite,
];

export const LIVE_CORE_FUNNEL_SUITES: readonly EvalSuiteAdapter<any, any>[] = [
  voiceDelegationE2eSuite,
  genUiLiveE2eSuite,
];

export const ALL_EVAL_SUITES: readonly EvalSuiteAdapter<any, any>[] = [
  ...REPLAY_EVAL_SUITES,
  ...LIVE_CORE_FUNNEL_SUITES,
];

export function resolveSuites(requested?: readonly string[]): EvalSuiteAdapter<any, any>[] {
  if (!requested || requested.length === 0 || requested.includes("all")) {
    return [...ALL_EVAL_SUITES];
  }
  const byId = new Map(ALL_EVAL_SUITES.map((s) => [s.id, s]));
  const selected: EvalSuiteAdapter<any, any>[] = [];
  for (const id of requested) {
    const found = byId.get(id);
    if (!found) {
      throw new Error(
        `Unknown suite "${id}". Available suites: ${ALL_EVAL_SUITES.map((s) => s.id).join(", ")}`,
      );
    }
    selected.push(found);
  }
  return selected;
}

export function resolveRepoPath(repoRoot: string, relOrAbs: string): string {
  return path.isAbsolute(relOrAbs) ? relOrAbs : path.resolve(repoRoot, relOrAbs);
}
