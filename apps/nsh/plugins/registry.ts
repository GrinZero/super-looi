import type { PluginDefinition } from "../runtime/plugins/contracts.js";
import { codexDefinition, type CodexPluginOptions } from "./codex/runtime/index.js";
import { feishuDefinition, type FeishuPluginOptions } from "./feishu/runtime/index.js";
import {
  visionPersonTrackerDefinition,
  type VisionPersonTrackerPluginOptions,
} from "./vision-person-tracker/runtime/index.js";
import {
  werewolfJudgeDefinition,
  type WerewolfJudgePluginOptions,
} from "./werewolf-judge/runtime/index.js";

export function createBuiltinPluginDefinitions(options: {
  codex?: CodexPluginOptions;
  feishu?: FeishuPluginOptions;
  visionPersonTracker?: VisionPersonTrackerPluginOptions;
  werewolfJudge?: WerewolfJudgePluginOptions;
} = {}): PluginDefinition<any, any>[] {
  return [
    codexDefinition(options.codex),
    feishuDefinition(options.feishu),
    visionPersonTrackerDefinition(options.visionPersonTracker),
    werewolfJudgeDefinition(options.werewolfJudge),
  ];
}
