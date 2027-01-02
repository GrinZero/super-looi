import { build, context, type BuildOptions, type Plugin } from "esbuild";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { nshNodeCompatPlugin } from "../../../packages/nsh-node-compat/src/bundler.js";
import { nshCodemodePlugin } from "../../../packages/nsh-node-compat/src/codemode-bundler.js";
import { nshPiCodingToolsPlugin } from "../../../packages/nsh-node-compat/src/pi-coding-bundler.js";
import { nshPiSdkPlugin } from "../../../packages/nsh-node-compat/src/pi-sdk-bundler.js";
import { loadRuntimeVariables } from "./build-env.mjs";
import { resolveAppBuildMetadata } from "./sync-app-version.js";
import { writeGenerated } from "./write-generated.mjs";

/** Resolves `@super-looi/runtime` and its explicit subpaths directly to TypeScript sources. */
export function createLooiRuntimeSourcePlugin(runtimePackageRoot: string): Plugin {
  const runtimeExports = JSON.parse(
    readFileSync(resolve(runtimePackageRoot, "package.json"), "utf8"),
  ).exports as Record<string, { import?: string }>;
  return {
    name: "looi-runtime-source",
    setup(builder) {
      builder.onResolve({ filter: /^@super-looi\/runtime(\/.*)?$/ }, (args) => {
        const subpath =
          args.path === "@super-looi/runtime"
            ? "."
            : `./${args.path.slice("@super-looi/runtime/".length)}`;
        const target = runtimeExports[subpath]?.import;
        if (!target) {
          throw new Error(`Unexported @super-looi/runtime subpath: ${args.path}`);
        }
        return {
          path: resolve(
            runtimePackageRoot,
            "src",
            target.replace(/^\.\/dist\//, "").replace(/\.js$/, ".ts"),
          ),
        };
      });
    },
  };
}

/** Resolves portable workspace packages directly to TypeScript sources for clean-checkout bundles. */
export function createPortableSourcePlugin(root: string): Plugin {
  const packages: Record<string, string> = {
    "@super-looi/looi-driver": "../../packages/looi-driver/src/index.ts",
    "@super-looi/contracts": "../../packages/contracts/src/index.ts",
    "@super-looi/home-assistant": "../../packages/home-assistant/src/index.ts",
    "@super-looi/search": "../../packages/search/src/index.ts",
    "@super-looi/home-devices": "../../packages/home-devices/src/index.ts",
    "@super-looi/orca-bridge-protocol": "../../packages/orca-bridge-protocol/src/index.ts",
  };
  return {
    name: "looi-portable-source",
    setup(builder) {
      builder.onResolve({ filter: /^@super-looi\/[^/]+$/ }, (args) => {
        const rel = packages[args.path];
        return rel ? { path: resolve(root, rel) } : undefined;
      });
    },
  };
}

/** Separate from the test probe: no faux provider or acceptance fixtures ship. */
export async function buildRuntime(options: { release?: boolean; developmentHost?: boolean; debugTelemetry?: boolean; development?: boolean; simulator?: boolean } = {}) {
  const root = resolve(import.meta.dirname, "..");
  const runtimePackageRoot = resolve(root, "../../packages/looi-runtime");
  const variables = loadRuntimeVariables(options);
  const manifestConfig = JSON.parse(readFileSync(resolve(root, "nsh.json"), "utf8"));
  const appBuildMeta = resolveAppBuildMetadata(process.env, manifestConfig);
  await mkdir(resolve(root, "generated"), { recursive: true });
  const settings: BuildOptions = {
    write: false,
    stdin: {
      resolveDir: root,
      contents: `
    import {installNshNativeCompat} from "../../packages/nsh-node-compat/src/native-host.ts";
    export const developmentHost = ${options.developmentHost === true};
    export {utf8Tail} from "@super-looi/runtime/agent/shell-output";
    export {VoiceRuntime, VoiceTaskCoordinator, VoiceContextLedger, VoiceMemoryObserver, VoiceSocketPrewarmer, buildVoiceAmbientContext} from "./runtime/voice.ts";
    export {LocalTtsRuntime, LOCAL_TTS_LANGUAGES, LOCAL_TTS_PACKS, LOCAL_TTS_VOICES, LOCAL_TTS_SAMPLE_RATE, localTtsVoicesForLanguage, localTtsVoiceById, localTtsPackById, localTtsPreviewSample, detectLocalTtsLanguage, splitTtsSentences} from "./runtime/local-tts.ts";
    export {IntentRouter} from "./runtime/voice/intent-router.ts";
    export {MiotLoginFlow} from "./runtime/miot-login.ts";
    export {verifyOpenAiApiKey} from "./runtime/openai-setup.ts";
    export {resolveApplianceCardView, packBentoTiles} from "@super-looi/home-devices";
    export {RobotFaceController, FACE_EXPRESSION_IDS, AUTONOMOUS_VOICE_EXPRESSIONS, FACE_PRIORITY, isFaceExpression, isAutonomousVoiceExpression, getFaceExpressionBehavior} from "@super-looi/runtime/face";
    export {HOST_PLUGIN_API_VERSION} from "./runtime/plugins/shared-types.ts";
    export {verifyEd25519Signature, verifyNshPackage} from "./runtime/plugins/package-loader.ts";
    export {parseCron, previewCronOccurrences, isWithinQuietHours} from "@super-looi/runtime/schedule";
    export {allowedWorkItemStates} from "@super-looi/runtime/work-items";
    export {RuntimeClient, connectRuntimeClient} from "./runtime/client/runtime-client.ts";
    export async function openRuntime(host,vault,options) {
      const release=installNshNativeCompat(host);
      try {
        const {MobileRuntime}=await import("./runtime/application.ts");
        const bundledCatalog=host.bundledDevelopmentPluginCatalog?.();
        const developmentPackages=host.hasDevelopmentPlugins?.() ? {
          bundledCatalog: bundledCatalog ? JSON.parse(bundledCatalog) : undefined,
          catalog: async () => JSON.parse(await host.developmentPluginCatalog()),
          stage: (digest,tool) => host.stageDevelopmentPlugin(digest,tool)
        } : undefined;
        const runtime=new MobileRuntime(vault,release,{...options,developmentPackages});
        await runtime.plugins.restorePackages();
        return runtime;
      }
      catch(error){release();throw error;}
    }
  `,
    },
    tsconfig: resolve(root, "../../packages/nsh-node-compat/tsconfig.json"),
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2022",
    minify: true,
    keepNames: true,
    define: {
      "import.meta.url": JSON.stringify("file:///app/looi-runtime.mjs"),
      "process.env.LOOI_IOS_SIMULATOR": JSON.stringify(options.simulator ? "1" : "0"),
      "process.env.LOOI_APP_VERSION": JSON.stringify(appBuildMeta.version),
      "process.env.LOOI_APP_BUILD": JSON.stringify(String(appBuildMeta.build)),
      ...Object.fromEntries(Object.entries(variables).map(([key, value]) => [`process.env.${key}`, JSON.stringify(value)])),
    },
    plugins: [
      createLooiRuntimeSourcePlugin(runtimePackageRoot),
      createPortableSourcePlugin(root),
      nshPiSdkPlugin(),
      nshCodemodePlugin(),
      nshPiCodingToolsPlugin(),
      nshNodeCompatPlugin(),
      {
        name: "write-runtime-output",
        setup(builder) {
          builder.onEnd(async result => {
            for (const output of result.outputFiles || []) await writeGenerated(output.path, output.contents);
          });
        },
      },
    ],
    outfile: resolve(root, options.developmentHost ? "generated/looi-runtime.dev.js" : "generated/looi-runtime.js"),
  };
  const workerSettings: BuildOptions = {
    write: false,
    stdin: {
      resolveDir: root,
      contents: `
    import { installNodeCompatGlobals } from "../../packages/nsh-node-compat/src/polyfills.ts";
    installNodeCompatGlobals();
    const { bootRuntimeWorker } = await import("./runtime/worker/entry.ts");
    await bootRuntimeWorker();
  `,
    },
    tsconfig: resolve(root, "../../packages/nsh-node-compat/tsconfig.json"),
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2022",
    minify: true,
    keepNames: true,
    define: {
      "import.meta.url": JSON.stringify("file:///app/looi-runtime-worker.mjs"),
      "process.env.LOOI_IOS_SIMULATOR": JSON.stringify(options.simulator ? "1" : "0"),
      "process.env.LOOI_APP_VERSION": JSON.stringify(appBuildMeta.version),
      "process.env.LOOI_APP_BUILD": JSON.stringify(String(appBuildMeta.build)),
      ...Object.fromEntries(Object.entries(variables).map(([key, value]) => [`process.env.${key}`, JSON.stringify(value)])),
    },
    plugins: [
      createLooiRuntimeSourcePlugin(runtimePackageRoot),
      createPortableSourcePlugin(root),
      nshPiSdkPlugin(),
      nshCodemodePlugin(),
      nshPiCodingToolsPlugin(),
      nshNodeCompatPlugin(),
      {
        name: "write-worker-output",
        setup(builder) {
          builder.onEnd(async result => {
            for (const output of result.outputFiles || []) {
              await writeGenerated(output.path, output.contents);
              if (options.development) {
                const digest = createHash("sha256").update(output.contents).digest("hex").slice(0, 12);
                await writeGenerated(
                  resolve(root, "generated/looi-worker-rev.dev.js"),
                  `export const workerRevision = ${JSON.stringify(digest)};\n`,
                );
              }
            }
          });
        },
      },
    ],
    outfile: resolve(
      root,
      options.developmentHost
        ? "generated/looi-runtime-worker.dev.js"
        : "generated/looi-runtime-worker.js",
    ),
  };
  const uiSharedSettings: BuildOptions = {
    write: false,
    stdin: {
      resolveDir: root,
      contents: `
    export const developmentHost = ${options.developmentHost === true};
    export function utf8Tail(text, maxBytes) {
      const bytes = new TextEncoder().encode(text);
      if (bytes.byteLength <= maxBytes) return text;
      let start = bytes.byteLength - maxBytes;
      while (start < bytes.byteLength && (bytes[start] & 0xc0) === 0x80) start++;
      return new TextDecoder().decode(bytes.subarray(start));
    }
    export {resolveApplianceCardView, packBentoTiles} from "@super-looi/home-devices";
    export {RobotFaceController, FACE_EXPRESSION_IDS, AUTONOMOUS_VOICE_EXPRESSIONS, FACE_PRIORITY, isFaceExpression, isAutonomousVoiceExpression, getFaceExpressionBehavior} from "../../packages/looi-runtime/src/face/index.ts";
    export {HOST_PLUGIN_API_VERSION} from "./runtime/plugins/shared-types.ts";
    export {parseCron, previewCronOccurrences, isWithinQuietHours} from "../../packages/looi-runtime/src/schedule/cron.ts";
    export {allowedWorkItemStates} from "../../packages/looi-runtime/src/work-items/state-machine.ts";
    export {MiotLoginFlow} from "./runtime/miot-login.ts";
    export {LOCAL_TTS_LANGUAGES, LOCAL_TTS_PACKS, LOCAL_TTS_VOICES, LOCAL_TTS_SAMPLE_RATE, localTtsVoicesForLanguage, localTtsVoiceById, localTtsPackById, localTtsPreviewSample} from "./runtime/local-tts.ts";
    export {RuntimeClient, connectRuntimeClient} from "./runtime/client/runtime-client.ts";
    export {createRemoteRuntimeBridge} from "./runtime/client/remote-runtime-adapter.ts";
    ${options.development ? 'export {workerRevision} from "./generated/looi-worker-rev.dev.js";' : ""}
  `,
    },
    tsconfig: resolve(root, "tsconfig.runtime.json"),
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2022",
    minify: true,
    keepNames: true,
    plugins: [
      createLooiRuntimeSourcePlugin(runtimePackageRoot),
      createPortableSourcePlugin(root),
      {
        name: "write-ui-shared-output",
        setup(builder) {
          builder.onEnd(async result => {
            for (const output of result.outputFiles || []) await writeGenerated(output.path, output.contents);
          });
        },
      },
    ],
    outfile: resolve(
      root,
      options.developmentHost ? "generated/looi-ui-shared.dev.js" : "generated/looi-ui-shared.js",
    ),
  };
  const compiler = options.development ? await context(settings) : undefined;
  const workerCompiler = options.development ? await context(workerSettings) : undefined;
  const uiSharedCompiler = options.development ? await context(uiSharedSettings) : undefined;
  if (compiler && workerCompiler && uiSharedCompiler) {
    // Build worker first so `generated/looi-worker-rev.dev.js` exists before `uiSharedCompiler` resolves it.
    await workerCompiler.rebuild();
    await Promise.all([compiler.rebuild(), uiSharedCompiler.rebuild()]);
  } else {
    await Promise.all([build(settings), build(workerSettings), build(uiSharedSettings)]);
  }
  await writeGenerated(
    resolve(root, "generated/looi-runtime.d.ts"),
    `
export declare const developmentHost: boolean;
export interface VoiceState {phase:"idle"|"standby"|"permission"|"connecting"|"listening"|"speaking"|"error";muted:boolean;wakeEnabled:boolean;wakeAutoTurnEnabled?:boolean;wakeAckMode?:"voice"|"chime"|"off";wakeNeedsConfiguration?:boolean;transcript:string;userTranscript?:string;purpose?:"conversation"|"preview";broadcast?:boolean;activeVoiceId?:string;error:string}
export interface VoiceConversationMessage {role:"user"|"assistant";content:string}
export interface VoiceConversationSnapshot {readonly conversationId:string;readonly messages:readonly VoiceConversationMessage[]}
export type CascadedAsrMode = "local" | "cloud";
export type CascadedTtsSource = "auto" | "local" | "mimo" | "minimax" | "openai" | "custom" | "system";
export type CascadedPausePreset = "fast" | "balanced" | "patient";
export interface CascadedLlmOverride {providerId:string;modelId:string}
export interface CascadedVoiceConfig {asrMode:CascadedAsrMode;localAsrModel:CascadedLocalAsrModelId;cloudAsrBaseUrl:string;cloudAsrApiKey:string;cloudAsrModel:string;llmOverride:CascadedLlmOverride|null;ttsSource:CascadedTtsSource;ttsVoiceId:string;ttsCustomBaseUrl:string;ttsCustomApiKey:string;ttsCustomModel:string;pausePreset:CascadedPausePreset;streamingSubtitleEnabled:boolean}
export interface CascadedVoiceConfigurationSnapshot {asrMode:CascadedAsrMode;localAsrModel:CascadedLocalAsrModelId;cloudAsrBaseUrl:string;hasCloudAsrApiKey:boolean;cloudAsrKeyHint?:string;cloudAsrModel:string;llmOverride:CascadedLlmOverride|null;ttsSource:CascadedTtsSource;ttsVoiceId:string;ttsCustomBaseUrl:string;hasTtsCustomApiKey:boolean;ttsCustomKeyHint?:string;ttsCustomModel:string;pausePreset:CascadedPausePreset;streamingSubtitleEnabled:boolean}
export interface VoiceConfigurationSnapshot {hasKey:boolean;keyHint?:string;providerId:string;providerLabel:string;voiceId:string;configuredProviders:Record<string,boolean>;cascaded?:CascadedVoiceConfigurationSnapshot}
export type CascadedLocalAsrModelId = "sensevoice" | "whisper-small" | "whisper-turbo";
export type CascadedModelId = CascadedLocalAsrModelId | "zipformer";
export type ModelErrorStage = "model.disk_space" | "model.download" | "model.verify";
export type ModelInstallState = "not_installed" | "partial" | "downloading" | "verifying" | "ready";
export interface ModelDownloadProgress {readonly modelId:CascadedModelId;readonly state?:"downloading"|"verifying";readonly file:string;readonly fileIndex:number;readonly fileCount:number;readonly downloadedBytes:number;readonly totalBytes:number;readonly percent:number}
export interface ModelCardStatus {readonly modelId:CascadedModelId;readonly label:string;readonly state:ModelInstallState;readonly dir:string;readonly installedBytes:number;readonly totalBytes:number;readonly missingBytes:number;readonly files:ReadonlyArray<{readonly filename:string;readonly bytes:number;readonly ready:boolean;readonly partBytes:number}>;readonly lastError?:{readonly stage:ModelErrorStage;readonly code:string;readonly statusCode?:number;readonly message:string}}
export interface CascadedModelCardSnapshot extends ModelCardStatus {readonly progress?:ModelDownloadProgress}
export type CascadedModelsSnapshot = Record<CascadedModelId, CascadedModelCardSnapshot>;
export interface CascadedStageState {readonly activity:"idle"|"listening"|"thinking"|"speaking";readonly ducking:boolean;readonly interrupted:boolean;readonly gateDegradedReason?:string}
export type FastPathAudioEventKind = "fastpath_hit" | "fastpath_enrich" | "fastpath_miss" | "emergency_stop";
export interface FastPathAudioEvent {kind:FastPathAudioEventKind|string;utteranceId:string;actionKind:string;entityId:string;controlId:string;valueJson:string;topKJson:string;confidence:number;earlyExit:boolean;rewindFromSample16k:number;generation:number;reason:string}
export interface VoiceProactiveNotice {id:string;taskId?:string;traceContext?:TraceContext;spokenText:string;contextNote?:string;delivery?:"when_idle"|"interrupt";verbatim?:boolean;respectQuietHours?:boolean;onResult?:(result:{readonly completed:boolean;readonly interruptedReason?:string})=>void}
export type VoiceTaskSubmissionResult = {status:"completed";taskId:string;answer:string}|{status:"running_in_background";taskId:string;latestSummary:string}|{status:"queued";taskId:string;position:number;latestSummary:string}|{status:"waiting_user_confirmation";taskId:string;interactionKind:"approval"|"question";latestSummary:string}|{status:"busy";taskId:string;latestSummary:string}|{status:"failed";taskId?:string;error:string};
export interface VoiceTaskStatusSnapshot {taskId:string;prompt:string;state:"running"|"queued"|"waiting_user"|"completed"|"failed"|"cancelled";latestSummary:string;queuePosition?:number;answer?:string;error?:string}
export interface VoiceTaskBridge {submit(prompt:string,traceContext?:TraceContext):Promise<VoiceTaskSubmissionResult>;inspect(taskId?:string):VoiceTaskStatusSnapshot|null;recentTasks?():VoiceTaskStatusSnapshot[];cancel(taskId?:string,reason?:string):Promise<{cancelled:boolean;taskId?:string}>;sendMessage?(message:string,behavior:"steer"|"followUp",taskId?:string):Promise<{status:"queued"|"handled";taskId:string}>}
export class VoiceTaskCoordinator implements VoiceTaskBridge {
 constructor(options:{defaultLanguage?:()=>"zh-CN"|"en-US";isExternalBusy?:()=>boolean;maxConcurrentTasks?:number;maxQueuedTasks?:number;runTask:(prompt:string,hooks:{onStep:(event:NativeStep)=>void},traceContext?:TraceContext)=>Promise<{answer:string;taskId?:string}>;cancelRunningTask:(taskId?:string,reason?:string)=>Promise<boolean>;sendRunningTaskMessage?:(taskId:string,message:string,behavior:"steer"|"followUp")=>Promise<"queued"|"handled">;onNotice?:(notice:VoiceProactiveNotice)=>void;onContextNote?:(note:string)=>void;onTasksChanged?:()=>void});
 readonly hasActiveTask:boolean;
 submit(prompt:string,traceContext?:TraceContext):Promise<VoiceTaskSubmissionResult>;
 inspect(taskId?:string):VoiceTaskStatusSnapshot|null;
 recentTasks():VoiceTaskStatusSnapshot[];
 cancel(taskId?:string,reason?:string):Promise<{cancelled:boolean;taskId?:string}>;
 cancelAll(reason?:string):Promise<{cancelled:boolean;taskId?:string}>;
 sendMessage(message:string,behavior:"steer"|"followUp",taskId?:string):Promise<{status:"queued"|"handled";taskId:string}>;
 markExternallyCancelled():void;
 notifyExternalIdle():void;
}
export type VoiceExpressionIntent = "explicit" | "autonomous";
export interface VoiceExpressionRequest {readonly expression:CanonicalFaceExpression;readonly intent:VoiceExpressionIntent;readonly durationMs:number}
export interface VoiceExpressionResult {readonly applied:boolean;readonly expression:CanonicalFaceExpression;readonly intent:VoiceExpressionIntent;readonly durationMs:number;readonly reason?:string}
export type VoiceExpressionHandler = (request:VoiceExpressionRequest)=>VoiceExpressionResult|Promise<VoiceExpressionResult>;
export interface VoiceExpressionResolver {resolveWithDecision?:(input:{readonly mood:string;readonly criteria:Record<string,string>;readonly signal?:AbortSignal})=>Promise<string|undefined>;resolveWithSmallLlm?:(input:{readonly systemPrompt:string;readonly prompt:string;readonly maxTokens?:number;readonly signal?:AbortSignal})=>Promise<string>}
export class VoiceContextLedger {
 constructor(maxEntries?:number,maxChars?:number);
 record(note:string):string;
 clear():void;
 size():number;
 render():string;
}
export function buildVoiceAmbientContext(snapshot:{readonly now?:Date;readonly isQuietHours?:boolean;readonly bodyConnected?:boolean;readonly memoryBody?:string;readonly tasks?:readonly VoiceTaskStatusSnapshot[];readonly schedules?:readonly Array<{readonly title:string;readonly when?:string}>;readonly homeDevices?:readonly Array<{readonly name:string;readonly room?:string;readonly simulation?:boolean}>}):string;
export class VoiceMemoryObserver {
 constructor(options:{readonly stateDirectory:string;readonly completeSmallLlm:(request:{readonly systemPrompt:string;readonly prompt:string;readonly maxTokens?:number;readonly signal?:AbortSignal})=>Promise<string>;readonly onMemoryUpdated?:(result:{readonly added:string[];readonly replaced:Array<{readonly index:number;readonly previous:string;readonly next:string}>;readonly removed:string[];readonly totalEntries:number;readonly changed:boolean})=>void;readonly onError?:(error:{readonly stage:string;readonly code?:string;readonly reason:string})=>void;readonly debounceMs?:number;readonly minNewMessages?:number;readonly now?:()=>Date});
 observe(conversationId:string,messages:ReadonlyArray<{role:"user"|"assistant";content:string}>):void;
 flush():Promise<void>;
 close():void;
}
export type SemanticTier = "L1" | "L2" | "L3";
export type RiskTier = "safe_fast" | "guard_cloud" | "forbidden";
export interface IndexedControlEntry {readonly applianceId:string;readonly controlId:string;readonly entityId:string;readonly domain:string;readonly kind:ApplianceControlPrimitive["kind"];readonly label:string;readonly tier:SemanticTier;readonly riskTier:RiskTier;readonly riskReasons:readonly string[];readonly primitive:ApplianceControlPrimitive}
export interface IndexedApplianceEntry {readonly applianceId:string;readonly name:string;readonly coreName:string;readonly assignedRoom:string;readonly inferredRoom?:string;readonly roomAliases:readonly string[];readonly aliases:readonly string[];readonly phonemeKeys:readonly string[];readonly semanticCategory:string;readonly riskTier:RiskTier;readonly riskReasons:readonly string[];readonly online:boolean;readonly controls:readonly IndexedControlEntry[]}
export interface HomeSemanticIndex {readonly version:1;readonly builtAt:number;readonly entries:readonly IndexedApplianceEntry[];readonly byApplianceId:ReadonlyMap<string,IndexedApplianceEntry>;readonly byEntityId:ReadonlyMap<string,IndexedApplianceEntry>;readonly byRoomAlias:ReadonlyMap<string,readonly IndexedApplianceEntry[]>;readonly roomGroups:readonly string[]}
export interface HomeAction {requestId:string;connectionId:string;signal?:AbortSignal;canDispatch?:()=>boolean;confirmGuarded?:boolean}
export interface HomeControlResult {receipt:import("@super-looi/contracts").ActionReceipt;simulation:boolean;connectionId:string;instruction:string}
export interface HomeApplianceControlSummary {readonly id:string;readonly entityId:string;readonly domain:string;readonly kind:ApplianceControlPrimitive["kind"];readonly label:string;readonly tier:SemanticTier;readonly riskTier:RiskTier;readonly controllable:boolean;readonly value?:boolean|number|string;readonly unit?:string;readonly min?:number;readonly max?:number;readonly step?:number;readonly options?:readonly ModeOption[]}
export interface HomeApplianceSummary {readonly applianceId:string;readonly name:string;readonly room:string;readonly inferredRoom?:string;readonly roomAliases:readonly string[];readonly source:HomeSourceId;readonly online:boolean;readonly riskTier:RiskTier;readonly semanticCategory:string;readonly controls:readonly HomeApplianceControlSummary[]}
export interface HomeAppliancesPage {readonly appliances:readonly HomeApplianceSummary[];readonly total:number;readonly offset:number;readonly limit:number;readonly next_offset:number|null;readonly connectionId:string|null;readonly simulation:boolean;readonly instruction:string}
export interface HomeControlPrimitiveResult extends HomeControlResult {readonly actualTargetValue:boolean|number|string|null;readonly applianceId:string;readonly controlId:string}
export interface RoomBatchControlOptions {readonly category?:"light"|"switch"|"all";readonly value?:boolean}
export interface RoomBatchDeviceReceipt {readonly applianceId:string;readonly applianceName:string;readonly entityId:string;readonly status:"applied"|"noop"|"failed"|"skipped_high_risk";readonly receipt?:import("@super-looi/contracts").ActionReceipt;readonly reason?:string;readonly stage?:string;readonly code?:string;readonly riskReasons?:readonly string[]}
export interface RoomBatchControlResult {readonly room:string;readonly value:boolean;readonly totalMatched:number;readonly executedCount:number;readonly skippedCount:number;readonly results:readonly RoomBatchDeviceReceipt[]}
export interface VoiceHome {
 list(query?:string,offset?:number):Promise<unknown>;
 control(command:import("@super-looi/contracts").HomeControlCommand,action:HomeAction):Promise<HomeControlResult>;
 controlByName(target:{name:string;room?:string},operation:Pick<import("@super-looi/contracts").HomeControlCommand,"service"|"service_data">,requestId:string,actionOptions?:Pick<HomeAction,"canDispatch"|"confirmGuarded">):Promise<unknown>;
 listAppliances?(query?:string,offset?:number):Promise<HomeAppliancesPage>;
 controlPrimitive?(target:string,controlId:string,value:unknown,action:HomeAction):Promise<HomeControlPrimitiveResult>;
 controlRoomBatch?(room:string,options:RoomBatchControlOptions,actionFactory:(entityId:string,index:number)=>HomeAction):Promise<RoomBatchControlResult>;
 getSemanticIndex?():HomeSemanticIndex;
}
export interface HomeRuntime extends Required<VoiceHome> {
 configuration():HomeConfiguration;
 connection():HomeConnection;
 cachedDashboard(lang?:"zh-CN"|"en-US"):HomeDashboardModel|null;
 dashboard(lang?:"zh-CN"|"en-US"):Promise<HomeDashboardModel>;
 warmUp():Promise<void>;
 connect():Promise<HomeConnection>;
 configure(input:{mode:HomeConfiguration["mode"];haUrl?:string;haToken?:string;region?:HomeConfiguration["region"];enabledSources?:Partial<Record<HomeSourceId,boolean>>}):Promise<HomeConfiguration>;
 setSourceEnabled(source:HomeSourceId,enabled:boolean):Promise<HomeConnection>;
 setApplianceLayout(applianceId:string,patch:{span?:TileSpan;order?:number}):HomeLayoutPreferences;
 suspend():void;
 close():void;
}
export interface VoiceSchedule {
 createRule(input:CreateScheduleRuleInput):{rule:ScheduleRule;merged:boolean};
 listRules(filter?:{state?:ScheduleRuleState;origin?:ScheduleOrigin}):ScheduleRule[];
 updateRule(id:string,patch:UpdateScheduleRuleInput):ScheduleRule;
 cancelRule(id:string):Promise<ScheduleRule>;
 runNow(id:string):Promise<ScheduleRunRecord>;
 getSettings():ScheduleSettings;
 addQuietHoursWindow(input:Omit<QuietHoursWindow,"id">&{id?:string}):ScheduleSettings;
 updateQuietHoursWindow(id:string,patch:Partial<Omit<QuietHoursWindow,"id">>):ScheduleSettings;
 removeQuietHoursWindow(id:string):ScheduleSettings;
 setQuietHoursEnabled(enabled:boolean):ScheduleSettings;
 isQuietHoursNow():boolean;
}
export type LocalTtsPackId = "zh-vits-theresa"|"supertonic-3-int8"|"looi-vits-zh";
export type LocalTtsLanguageCode = "zh"|"en"|"de"|"fr"|"ja"|"it"|"ko";
export type LocalTtsVoiceGender = "female"|"male"|"custom";
export interface LocalTtsFailure {readonly stage:string;readonly code:string;readonly reason:string}
export interface LocalTtsPackStatus {readonly id:string;readonly family:string;readonly installed:boolean;readonly complete:boolean;readonly missingFiles:string[];readonly bytesOnDisk:number;readonly manifestSid?:number|null;readonly manifestSampleRate?:number|null;readonly manifestName?:string|null;readonly manifestVersion?:string|null;readonly manifestLanguages?:readonly string[]|null;readonly manifestError?:string|null}
export interface LocalTtsDownloadStatus {readonly active:boolean;readonly packId:string;readonly stage:string;readonly downloadedBytes:number;readonly totalBytes:number;readonly errorCode:string;readonly errorReason:string}
export interface LocalTtsOpResult {readonly ok:boolean;readonly failure?:LocalTtsFailure|null}
export interface LocalTtsModelStatus {readonly loaded:boolean;readonly packId:string;readonly family:string;readonly sampleRate:number;readonly numSpeakers:number;readonly speaking:boolean}
export interface LocalTtsLoadResult {readonly ok:boolean;readonly packId:string;readonly family:string;readonly sampleRate:number;readonly numSpeakers:number;readonly manifestSid?:number|null;readonly manifestSampleRate?:number|null;readonly failure?:LocalTtsFailure|null}
export interface LocalTtsSynthResult {readonly ok:boolean;readonly cancelled:boolean;readonly pcm24k:Uint8Array;readonly sampleRate:number;readonly nativeSampleRate:number;readonly durationMs:number;readonly synthMs:number;readonly rtf:number;readonly failure?:LocalTtsFailure|null}
export interface LocalTtsNativePort {supported():boolean;storageDir():string;listPacks():LocalTtsPackStatus[];downloadStatus():LocalTtsDownloadStatus;cancelDownload():void;installPack(packId:string,url:string,expectedSha256?:string|null,bearerToken?:string|null):Promise<LocalTtsOpResult>;removePack(packId:string):Promise<LocalTtsOpResult>;modelStatus():LocalTtsModelStatus;loadModel(packId:string):Promise<LocalTtsLoadResult>;unloadModel():Promise<LocalTtsModelStatus>;cancel():number;synthesize(text:string,sid:number,speed:number,lang?:string|null,numSteps?:number|null,silenceScale?:number|null):Promise<LocalTtsSynthResult>}
export interface LocalTtsAudioPort {start(capture:boolean):void;enqueue(pcm:Uint8Array,sampleRate:number):void;clearPlayback():void;stop():void;status():{readonly state:string;readonly queuedPlaybackMs:number;readonly error:string}}
export interface LocalTtsStoragePort {get(key:string):string|null|undefined;set(key:string,value:string):void}
export interface LocalTtsSecretPort {get(key:string):string|null|undefined;set(key:string,value:string):void;remove(key:string):void}
export interface LocalTtsPackSpec {readonly id:LocalTtsPackId;readonly family:"vits"|"supertonic";readonly languages:readonly LocalTtsLanguageCode[];readonly downloadUrl?:string;readonly expectedSha256?:string;readonly approxBytes:number;readonly externalOnly?:boolean}
export interface LocalTtsLanguageSpec {readonly code:LocalTtsLanguageCode;readonly nativeLabel:string;readonly defaultPackId:LocalTtsPackId;readonly previewSample:string}
export interface LocalTtsVoicePreset {readonly id:string;readonly language:LocalTtsLanguageCode;readonly packId:LocalTtsPackId;readonly sid:number;readonly gender:LocalTtsVoiceGender;readonly label:string;readonly supertonicLang?:Exclude<LocalTtsLanguageCode,"zh">}
export interface LocalTtsPreferences {readonly readRepliesAloud:boolean;readonly autoLanguage:boolean;readonly language:LocalTtsLanguageCode;readonly voiceId:string;readonly customZhSid:number|null;readonly speed:number;readonly studentPackUrl?:string}
export type LocalTtsPhase = "idle"|"loading"|"speaking"|"error";
export interface LocalTtsSnapshot {readonly supported:boolean;readonly ready:boolean;readonly storageDir:string;readonly phase:LocalTtsPhase;readonly speakingText:string;readonly preferences:LocalTtsPreferences;readonly packs:readonly LocalTtsPackStatus[];readonly download:LocalTtsDownloadStatus;readonly model:LocalTtsModelStatus;readonly studentPackHasToken?:boolean;readonly lastFirstChunkMs:number|null;readonly lastSynthMs:number|null;readonly lastRtf:number|null;readonly error:LocalTtsFailure|null}
export interface LocalTtsSpeakOptions {readonly voiceId?:string;readonly language?:LocalTtsLanguageCode;readonly speed?:number;readonly customZhSid?:number|null}
export interface LocalTtsSpeakResult {readonly completed:boolean;readonly cancelled:boolean;readonly sentencesSpoken:number;readonly firstChunkMs:number|null;readonly synthMs:number;readonly rtf:number|null;readonly failure?:LocalTtsFailure}
export const LOCAL_TTS_SAMPLE_RATE: 24000;
export const LOCAL_TTS_PACKS: readonly LocalTtsPackSpec[];
export const LOCAL_TTS_LANGUAGES: readonly LocalTtsLanguageSpec[];
export const LOCAL_TTS_VOICES: readonly LocalTtsVoicePreset[];
export function localTtsVoicesForLanguage(language:LocalTtsLanguageCode):readonly LocalTtsVoicePreset[];
export function localTtsVoiceById(voiceId:string):LocalTtsVoicePreset|undefined;
export function localTtsPackById(packId:string):LocalTtsPackSpec|undefined;
export function localTtsPreviewSample(language:LocalTtsLanguageCode):string;
export function detectLocalTtsLanguage(rawText:string,fallback?:LocalTtsLanguageCode):LocalTtsLanguageCode;
export interface ToolDetails { name:string; description:string; inputSchema:string; source?:string; exposure?:string }
export interface ToolInventory { source:"session"|"configured"; tools:ToolDetails[] }
export type VoiceConnectionTestInput = {providerId?:string;apiKey?:string};
export type VoiceConnectionTestResult = {readonly ok:true;readonly providerId:string}|{readonly ok:false;readonly providerId:string;readonly stage:string;readonly code:string|number;readonly reason:string};
export class VoiceRuntime {
 toolInventory():ToolInventory;
 constructor(options:{home?:()=>VoiceHome|undefined;schedule?:()=>VoiceSchedule|undefined;isQuietHoursNow?:()=>boolean;ambientContext?:()=>string;setExpression?:VoiceExpressionHandler;expressionResolver?:VoiceExpressionResolver;onUserSpeechStarted?:(info:{readonly interruptedSpeaking:boolean})=>void;onWakeDetected?:(event:{readonly wakeWord:string;readonly wakeDoa?:{readonly status:string;readonly azimuthDeg:number;readonly confidence:number;readonly snrDb:number;readonly psr:number;readonly inlierRatio:number;readonly computeMs:number;readonly micGeometrySource:string;readonly degradeCode:string;readonly degradeReason:string}|null;readonly detectedAtMs?:number})=>void;onConversationUpdated?:(conversationId:string,messages:ReadonlyArray<{role:"user"|"assistant";content:string}>)=>void;idleSleepMs?:number;previewInput?:()=>Promise<Uint8Array>;canAutoStandby?:()=>boolean;conversationId?:()=>string;defaultLanguage?:()=>"zh-CN"|"en-US";vault:{get(key:string):string;set(key:string,value:string):void;remove(key:string):void};audio:{requestPermission():string;start(capture:boolean):void;beginWake():number;startWake(ticket:number,resumeFocus?:boolean):Promise<boolean>;stop():void;setCaptureMode(mode:string):void;playReadyCue():void;playWakeSoftCue?():void;playWakeAckPcm?(pcm:Uint8Array,rate:number):void;playDockCue?(docked:boolean):void;setCascadedConfig?(configJson:string):void;setWakeDoaEnabled?(enabled:boolean):void;setPlaybackGain?(gainLinear:number,rampMs?:number):void;drainCascadedEvents?():Array<{kind:string;pcm:Uint8Array;durationMs:number;rms:number;text:string;isEndpoint:boolean;stage:string;reason:string;utteranceId:string;charOffset:number;charLength:number;cancelled:boolean}>;prewarmLocalAsr?():void;releaseCascadedModelMemory?():Promise<void>;transcribeLocal?(wavOrPcm:Uint8Array,sampleRate:number):Promise<string>;takeLocalAsrMetrics?():string;speakSystemTts?(utteranceId:string,text:string,lang:string):void;stopSystemTts?():void;startModelDownload?(requestJson:string):void;pollModelDownload?(modelId:string):string;cancelModelDownload?(modelId:string):void;inspectModelDir?(requestJson:string):string;deleteModelDir?(virtualDir:string):void;setFastpathModel?(bytesOrBase64:Uint8Array|string):{ok:boolean;reason?:string}|void;pushFastpathIndex?(indexJson:string):{ok:boolean;reason?:string}|void;setFastpathHold?(enabled:boolean):void;drainFastpathEvents?():FastPathAudioEvent[];takeWakeRewindPackets?(fromSample16k:number):Array<{pcm:Uint8Array;timestampMs:number;sampleRate:number}>;enqueue(pcm:Uint8Array,rate:number):void;clearPlayback():void;setMuted(muted:boolean):void;drainCapture():Array<{pcm:Uint8Array;timestampMs:number;sampleRate:number}>;status():{state:string;permission:string;error:string;queuedPlaybackMs:number;captureMode:string;wakeWord:string;kwsReady:boolean;wakeDoa?:{status:string;azimuthDeg:number;confidence:number;snrDb:number;psr:number;inlierRatio:number;computeMs:number;micGeometrySource:string;degradeCode:string;degradeReason:string}|null}};connect:(url:string,options:{headers:Record<string,string>})=>Promise<{read():Promise<string|Uint8Array|null>;write(value:string|Uint8Array):Promise<void>;close():Promise<void>}>;onState:(state:VoiceState)=>void;onAudioLevel?:(level:number)=>void;onConversationActivity?:()=>void;requestTask?:(prompt:string,traceContext?:TraceContext)=>Promise<string>;taskBridge?:VoiceTaskBridge;controlBody?:(action:string,durationMs?:number,options?:{headDegrees?:number;brightness?:number;speed?:number;turn?:number})=>Promise<unknown>;stopVoiceMotion?:()=>Promise<unknown>;emergencyStopBody?:()=>Promise<void>|void;redactSecrets?:(text:string)=>string;onSessionEnd?:()=>void;cancelTask?:()=>void;tracer?:unknown;llmModelManager?:()=>NativeAgentModels|undefined;cascadedModelsDir?:string;wakeAckCacheDir?:string;wakeAckObserveWindowMs?:number;initialPluginContext?:()=>string;pluginVoiceTools?:()=>readonly PluginVoiceTool[];evaluateVoiceToolCall?:(call:{toolName:string;arguments:Record<string,unknown>})=>Promise<(Exclude<ToolCallBailResult,undefined>&{readonly pluginId?:string})|undefined>;evaluateVoiceUserTurn?:(text:string)=>Promise<(Exclude<UserTurnBailResult,undefined>&{readonly pluginId?:string})|undefined>;assembleVoiceTurn?:(text:string)=>Promise<AiTurnDraft>;intentRouter?:import("../runtime/voice/intent-router.js").IntentRouter});
 configuration():VoiceConfigurationSnapshot;selectProvider(providerId:string):VoiceConfigurationSnapshot;refreshCredentials(autoStandby?:boolean,modelProviderId?:string):VoiceConfigurationSnapshot;cascadedConfig():CascadedVoiceConfig;cascadedConfigSnapshot():CascadedVoiceConfigurationSnapshot;setCascadedConfig(patch:Partial<CascadedVoiceConfig>):VoiceConfigurationSnapshot;cascadedModelsStatus():Promise<CascadedModelsSnapshot>;downloadCascadedModel(id:CascadedModelId):Promise<CascadedModelsSnapshot>;cancelCascadedModelDownload(id:CascadedModelId):Promise<CascadedModelsSnapshot>;deleteCascadedModel(id:CascadedModelId):Promise<CascadedModelsSnapshot>;releaseCascadedModelMemory():Promise<void>;subscribeCascadedModels(listener:(snapshot:CascadedModelsSnapshot)=>void):()=>void;cascadedStageState():CascadedStageState;subscribeCascadedStageState(listener:(state:CascadedStageState)=>void):()=>void;configure(value:string):void;testConnection(input?:VoiceConnectionTestInput,options?:{signal?:AbortSignal;timeoutMs?:number}):Promise<VoiceConnectionTestResult>;configureVoiceId(value:string):void;clearCredentials():void;preview(options?:{voiceId?:string;sampleText?:string}):Promise<void>;restartSession():Promise<void>;setWakeEnabled(enabled:boolean,options?:{autoStandby?:boolean}):void;setWakeAutoTurnEnabled(enabled:boolean):void;setWakeAckMode(mode:"voice"|"chime"|"off"):void;refreshWakeAck():void;snapshot():VoiceState;conversationSnapshot():VoiceConversationSnapshot;enqueueNotice(notice:VoiceProactiveNotice):void;setContextNote(note:string,syncActiveSession?:boolean):void;prewarm():void;refreshAmbientContext(syncActiveSession?:boolean):void;setPluginContext(note:string,syncActiveSession?:boolean):void;refreshPluginVoiceTools():void;prepareBroadcast(pluginId:string,options?:{readonly holdAliveMs?:number}):Promise<boolean>;releaseBroadcast(pluginId:string):void;listenUntil(deadlineMs:number,signal:AbortSignal,onTranscript?:(text:string)=>boolean,pluginId?:string):Promise<void>;speak(options:{pluginId?:string;spokenText:string;contextNote?:string;delivery?:"when_idle"|"interrupt";capturePolicy?:"inherit"|"duplex"|"muted_broadcast";verbatim?:boolean;respectQuietHours?:boolean;holdAliveMs?:number;closeToStandbyOnComplete?:boolean;signal?:AbortSignal}):Promise<{readonly completed:boolean;readonly interruptedReason?:string}>;announceProactive(request:import("@super-looi/runtime/proactive").ProactiveSpeakRequest):Promise<import("@super-looi/runtime/proactive").ProactiveSpeakOutcome>;enterStandby():Promise<void>;start(options?:{fromWakeWord?:boolean}):Promise<void>;endSession():void;mute(value:boolean):void;interrupt():void;playDockCue(docked:boolean):void;stopIdleCue():void;stopStandby():void;stop():void;close():void;
}
export type TraceContext = {traceId:string;parentSpanId?:string;traceName:string;sessionId?:string};
export interface UiAction {event_id:string;ui_session_id:string;kind:"tap"|"gesture"|"voice_command";captured_at:string;expires_at:string}
export function utf8Tail(text:string,limit:number):string;
export interface NativeShellOutput {taskId:string;callId:string;command:string;stream:"stdout"|"stderr"|"status";chunk:string}
export interface NativeStep {step:number;phase:string;summary:string;taskId?:string;interaction?:{id:string;kind:"approval"|"question";details:Record<string,unknown>;expiresAt:string}}
export interface NativeTaskSummary {id:string;prompt:string;state:string;updatedAt:string;lane?:"foreground"|"voice"|"plugin"|"schedule";voiceToolName?:string}
export interface NativeObservation {traceId:string;spanId:string;parentSpanId?:string;name:string;type:"span"|"agent"|"generation"|"tool";startedAt:number;endedAt?:number;attributes:Record<string,unknown>}
export interface NativeTask extends NativeTaskSummary {trace?:{traceId:string;spanId:string};observations?:NativeObservation[];voiceToolCall?:{input:unknown;output:unknown};homeActions:Array<{requestId:string;connectionId:string;command:Record<string,unknown>;simulation:boolean;recordedAt:string;status:string;receipt:unknown}>;bodyActions?:Array<{requestId:string;command:{action:string;durationMs?:number;headDegrees?:number;brightness?:number;speed?:number;turn?:number};simulation:boolean;recordedAt:string;status:string;receipt:unknown}>;sessionId:string;createdAt:string;error?:string;runtimeExited?:boolean;steps:NativeStep[];modelUsage?:TaskModelUsageSummary;result?:{answer:string;modelUsage?:TaskModelUsageSummary;executions?:Array<{callId:string;stdout?:string;stderr?:string;command:string;exitCode:number|null;signal:string|null;timedOut:boolean;aborted:boolean}>;artifacts?:Array<{path:string;sha256:string;size:number}>}}
export interface NativeTaskPage {total:number;offset:number;items:NativeTaskSummary[]}
export type HomeSourceId = "direct_miot" | "external_ha" | "simulation";
export type TileSpan = "1x1" | "2x1" | "1x2" | "2x2";
export type ApplianceArchetype = "vision_security" | "cycle_appliance" | "climate" | "lighting_power" | "media" | "sensor_pet";
export type ApplianceIconKind = "camera" | "lock" | "bell" | "cooker" | "washer" | "dishwasher" | "microwave" | "vacuum" | "kettle" | "ac" | "fan" | "purifier" | "dehumidifier" | "blanket" | "light" | "desk_lamp" | "switch_gang" | "plug" | "tv" | "speaker" | "feeder" | "waterer" | "sensor" | "router";
export interface HomeSourceStatus {enabled:boolean;configured:boolean;healthy:boolean;entityCount:number;error:string|null;diagnostics?:import("@super-looi/contracts").JsonObject}
export interface HomeLayoutPreferences {version:1;appliances:Record<string,{span?:TileSpan;order?:number}>}
export interface HomeConfiguration {mode:"disabled"|"simulation"|"external_ha"|"direct_miot";haUrl:string;region:"cn"|"de"|"i2"|"ru"|"sg"|"us";hasToken:boolean;hasMiotAccount:boolean;enabledSources?:Record<HomeSourceId,boolean>;layout?:HomeLayoutPreferences}
export interface HomeConnection {mode:HomeConfiguration["mode"];simulation:boolean;configured:boolean;healthy:boolean;connectionId:string|null;lastVerifiedAt:string|null;error:string|null;diagnostics?:import("@super-looi/contracts").JsonObject;entityCount:number;sources?:Record<HomeSourceId,HomeSourceStatus>}
export interface MultiGangChannel {id:string;label:string;entityId:string;domain:string;isOn:boolean;controllable:boolean}
export interface ModeOption {value:string;label:string}
export interface ModeBarCapability {entityId:string;domain:string;service:string;parameterKey:string;currentMode:string;currentLabel:string;options:ModeOption[];controllable:boolean}
export interface ApplianceActionTrigger {id:string;label:string;entityId:string;domain:string;service:string;serviceData?:Record<string,unknown>;tone?:"primary"|"default"|"destructive";iconKey?:"play"|"pause"|"stop"|"dock"|"dust"|"wash"|"dry"|"locate"|"dispense"|"refresh"|"power"}
export interface VacuumConsumableMetric {id:string;label:string;percent:number;remainingHours?:number;resetAction?:ApplianceActionTrigger}
export type VacuumStatusCode = "cleaning"|"returning"|"charging"|"docked"|"paused"|"drying"|"washing"|"dust_collecting"|"error"|"idle";
export interface VacuumCapability {statusCode:VacuumStatusCode;statusLabel:string;chargingLabel?:string;batteryPercent?:number;cleaningAreaSqm?:number;cleaningMinutes?:number;totalCleanCount?:number;totalCleanAreaSqm?:number;totalCleanHours?:number;waterBoxInstalled?:boolean;mopModeBar?:ModeBarCapability;consumables:VacuumConsumableMetric[]}
export type ApplianceControlPrimitive =
  | {kind:"toggle";id:string;label:string;entityId:string;domain:string;serviceOn?:string;serviceOff?:string;serviceDataOn?:Record<string,unknown>;serviceDataOff?:Record<string,unknown>;isOn:boolean;controllable:boolean;role?:"primary_power"|"channel"|"swing"|"feature"}
  | {kind:"range";id:string;label:string;entityId:string;domain:string;service:string;parameterKey:string;value:number;min:number;max:number;step:number;unit?:string;controllable:boolean}
  | {kind:"choice";id:string;label:string;entityId:string;domain:string;service:string;parameterKey:string;currentValue:string;currentLabel:string;options:ModeOption[];controllable:boolean}
  | {kind:"action";id:string;label:string;entityId:string;domain:string;service:string;serviceData?:Record<string,unknown>;tone?:"primary"|"default"|"destructive";iconKey?:ApplianceActionTrigger["iconKey"]}
  | {kind:"metric";id:string;label:string;value:string;numericValue?:number;unit?:string;badge?:string};
export interface HomeAppliance {id:string;deviceId:string;source:HomeSourceId;sourceLabel:string;name:string;displayName?:string;room:string;homeName?:string;model?:string;archetype:ApplianceArchetype;icon:ApplianceIconKind;defaultSpan:TileSpan;span:TileSpan;order:number;online:boolean;isActive:boolean;statusBadge:string;conciseSubtitle:string;entityIds:string[];capabilities:{power?:{entityId:string;domain:string;isOn:boolean;controllable:boolean};multiGang?:{channels:MultiGangChannel[]};thermostat?:{entityId:string;domain:string;currentTemp?:number;targetTemp:number;minTemp:number;maxTemp:number;step:number;unit:string;controllable:boolean};modeBar?:ModeBarCapability;fanLevel?:ModeBarCapability;cycleTask?:{stageLabel:string;stages:string[];activeStageIndex:number;remainingMinutes?:number;keepWarmMinutes?:number;progressPercent?:number;temperatureCelsius?:number;targetTempCelsius?:number;recipeLabel?:string;isRunning:boolean;subStatus?:string};vacuum?:VacuumCapability;actions?:ApplianceActionTrigger[];visionStream?:{playbackKind?:"native"|"hls"|"p2p_pending"|"unsupported";cameraOn?:boolean;supportsPtz?:boolean;streamActive:boolean;statusText:string;resolutionBadge?:string;lastMotionText?:string;storageStatusText?:string;storageUsedPercent?:number;streamEntityId?:string;stopEntityId?:string;ptzActions:ApplianceActionTrigger[];featureToggles:Array<{id:string;label:string;entityId:string;domain:string;isOn:boolean;controllable:boolean}>;modeSelectors?:Array<{id:string;label:string;capability:ModeBarCapability}>};securityEvents?:{readOnly:boolean;lockState?:string;doorState?:string;batteryPercent?:number;events:Array<{time:string;label:string}>};dimmer?:{entityId:string;brightnessPercent?:number;colorTempKelvin?:number;colorTempRange?:[number,number];controllable:boolean};auxiliaryToggles?:Array<{id:string;label:string;entityId:string;domain:string;isOn:boolean;controllable:boolean}>;telemetry:Array<{key:string;label:string;value:string;numericValue?:number;unit?:string;badge?:string;sourceDeviceId?:string}>;controls?:ApplianceControlPrimitive[]}}
export interface HomeRoomSection {id:string;name:string;totalCount:number;activeCount:number;navSummary:string;environment:Array<{key:"temperature"|"humidity"|"co2"|"pm25"|"tvoc"|"occupancy"|"power";label:string;value:string;numericValue?:number;badge?:string;sourceDeviceId?:string}>;appliances:HomeAppliance[];roomPowerEntities:{turnOnIds:string[];turnOffIds:string[]}}
export interface HomeDashboardModel {homeName:string;totalAppliances:number;activeAppliances:number;rooms:HomeRoomSection[];allAppliances:HomeAppliance[]}
export interface PackedBentoTile {id:string;colStart:number;colSpan:1|2;rowStart:number;rowSpan:1|2}
export function packBentoTiles(items:ReadonlyArray<{id:string;span:TileSpan}>,columns:number):PackedBentoTile[];
export type CardHeaderTrailing = {kind:"power";entityId:string;domain:string;isOn:boolean;controllable:boolean}|{kind:"badge";label:string;tone:"warning"|"muted"|"offline"}|{kind:"none"};
export interface CycleStageStepView {label:string;state:"completed"|"current"|"upcoming"}
export interface ResolvedCycleCardBody {primaryReadout?:{value:string;caption:string};stages:CycleStageStepView[];actions:ApplianceActionTrigger[]}
export interface ResolvedClimateCardBody {thermostat?:{entityId:string;domain:string;targetTemp:number;minTemp:number;maxTemp:number;step:number;unit:string;controllable:boolean;readoutText:string};modeBar?:ModeBarCapability;fanControl?:Extract<ApplianceControlPrimitive,{kind:"choice"}>;swingToggle?:Extract<ApplianceControlPrimitive,{kind:"toggle"}>;showModeBar:boolean;showFanLevel:boolean;showSwingToggle:boolean}
export interface ResolvedVacuumCardBody {actions:ApplianceActionTrigger[];consumables:VacuumConsumableMetric[];fallbackStages?:CycleStageStepView[]}
export interface ResolvedCameraCardBody {statusPillText:string;resolutionBadge?:string;footnoteText:string;storageBadge?:string;featureToggles:Array<{id:string;label:string;entityId:string;domain:string;isOn:boolean;controllable:boolean}>}
export interface ResolvedLightCardBody {brightnessPercent:number;controllable:boolean;entityId:string;colorTempPresets:number[];activeColorTempKelvin?:number}
export interface ResolvedOfflineCardBody {title:string;subtitle:string;footnote?:string}
export interface ResolvedApplianceCardView {span:TileSpan;isExpanded:boolean;header:{title:string;subtitle:string;trailing:CardHeaderTrailing};offlineBody?:ResolvedOfflineCardBody;cycleBody?:ResolvedCycleCardBody;vacuumBody?:ResolvedVacuumCardBody;climateBody?:ResolvedClimateCardBody;cameraBody?:ResolvedCameraCardBody;lightBody?:ResolvedLightCardBody;multiGangChannels?:MultiGangChannel[];quickActions?:ApplianceActionTrigger[]}
export function resolveApplianceCardView(appliance:HomeAppliance,span?:TileSpan):ResolvedApplianceCardView;
export type BodyConnectionMode = "disabled" | "real_ble" | "simulation";
export interface BodyConfiguration {mode:BodyConnectionMode;savedDeviceId:string;savedDeviceName:string;autoConnect:boolean}
export interface BodyCandidate {id:string;name:string;rssi:number|null}
export interface BodyPowerStatus {batteryPercent:number;externalPower:boolean}
export interface BodyMotionVector {speed:number;turn:number}
export interface BodyStatusSnapshot {mode:BodyConnectionMode;simulation:boolean;permission:"granted"|"denied"|"undetermined"|"unavailable";supervisorState:string;connected:boolean;isDocked:boolean;lightOn:boolean;lightBrightness:number;powerStatus:BodyPowerStatus|null;powerReading:boolean;motion:BodyMotionVector;headPose:"up"|"center"|"down"|"custom";headDegrees:number;deviceId:string|null;deviceName:string;autoConnect:boolean;scanning:boolean;scanCompleted:boolean;connecting:boolean;candidates:BodyCandidate[];lastVerifiedAt:string|null;error:string|null}
export type BodyControlAction = "head_up" | "head_center" | "head_down" | "head_set" | "forward" | "backward" | "turn_left" | "turn_right" | "move" | "light_on" | "light_off" | "light_set" | "read_power" | "stop";
export interface BodyActionReceipt {action:BodyControlAction;status:"verified"|"sent"|"rejected"|"failed";simulation:boolean;isDocked:boolean;headDegrees:number;lightOn:boolean;lightBrightness:number;powerStatus:BodyPowerStatus|null;speed?:number;turn?:number;durationMs:number|null;stopCommandAt:string|null;recordedAt:string;reason?:string}
export interface NativeBlePort {permission():string;requestPermission():string;startScan():void;stopScan():void;scannedDevices():Array<{id:string;name:string;rssi:number}>;connect(deviceId:string):void;disconnect():void;subscribe(characteristic:string):void;write(characteristic:string,hexPayload:string,withResponse:boolean):void;read(characteristic:string):void;drainEvents():Array<{kind:string;characteristic:string;payload:string}>;status():{state:string;permission:string;deviceId:string;deviceName:string;error:string}}
export class MiotLoginFlow {
 constructor(options:{runtime:Pick<NativeHomeController,"beginMiotLogin"|"finishMiotLogin"|"cancelMiotLogin">;browser:()=>{open(authorization:string,redirect:string):void;status():string;takeCallback():string;cancel():void};active:()=>boolean;onRunning:(value:boolean)=>void});
 start(region:HomeConfiguration["region"],action:UiAction):Promise<HomeConnection>;
 cancel():void;
}
export type LlmBrandId = string;
export type CompatibleApiProtocol = "openai-completions" | "openai-responses" | "anthropic-messages";
export type AgentModelTier = "main" | "subagent" | "small";
export type ModelRoutingSource = "auto-tier" | "provider-recommended" | "manual-override" | "explicit-fallback" | "explicit-escalation" | "auto-fallback";
export type AuthMethodKind = "api_key" | "oauth" | "custom";
export type EffectiveTierSource = "explicit" | "recommended" | "fallback";
export interface TierModelBinding {providerId:string;modelId:string;authType?:AuthMethodKind}
export interface TierFallbackPolicy {candidates:TierModelBinding[];autoFallback?:boolean;escalateToMain?:boolean}
export interface TieredModelBindings {main?:TierModelBinding;subagent?:TierModelBinding;small?:TierModelBinding;fallbackPolicies?:Partial<Record<AgentModelTier,TierFallbackPolicy>>}
export interface ResolvedTierSlot {tier:AgentModelTier;binding?:TierModelBinding;source?:EffectiveTierSource;explicitUnavailable?:boolean;unavailableDetail?:{stage:string;code:string;reason:string;providerId?:string;modelId?:string;authType?:AuthMethodKind};recommendedPreview?:{providerId:string;brandLabel:string;modelId:string}}
export interface TaskModelCallUsage {inputTokens?:number;outputTokens?:number;cacheReadTokens?:number;cacheWriteTokens?:number;totalTokens?:number}
export interface TaskModelCallRecord {id:string;tier:AgentModelTier;providerId:string;modelId:string;routingSource:ModelRoutingSource;usageReported:boolean;usage?:TaskModelCallUsage;timestamp:string;label?:string}
export interface TierUsageSubtotal {tier:AgentModelTier;calls:number;reportedCalls:number;primaryProviderId?:string;primaryModelId?:string;inputTokens:number;outputTokens:number;cacheReadTokens:number;cacheWriteTokens:number;totalTokens:number}
export interface TaskModelUsageSummary {calls:TaskModelCallRecord[];byTier:Record<AgentModelTier,TierUsageSubtotal>;totalCalls:number;reportedCalls:number;inputTokens:number;outputTokens:number;cacheReadTokens:number;cacheWriteTokens:number;totalTokens:number}
export interface CustomEndpointConfig {api:CompatibleApiProtocol;baseUrl:string;modelId:string}
export interface LlmModelItem {id:string;name:string;reasoning:boolean;contextWindow:number;isCustom:boolean}
export interface LlmChannelStatus {providerId:string;label:string;baseUrl:string;protocolLabel:string;authTypes:Array<"api_key"|"oauth">;defaultModelId:string;recommendedModels?:Partial<Record<AgentModelTier,string[]>>;onlineModelListOnly?:boolean;hasApiKey:boolean;hasOAuth:boolean;oauthExpiresAt:number|null;oauthAutoRefresh?:boolean;models:LlmModelItem[];modelsFetched?:boolean;modelsError?:string;pluginId?:string}
export interface LlmBrandStatus {brandId:LlmBrandId;label:string;shortLabel:string;configured:boolean;channels:LlmChannelStatus[];pluginId?:string}
export interface LlmCatalogSnapshot {brands:LlmBrandStatus[];active:{brandId:LlmBrandId;providerId:string;modelId:string;authType:"api_key"|"oauth"}|null;tiers:TieredModelBindings;resolvedTiers:Record<AgentModelTier,ResolvedTierSlot>;custom:CustomEndpointConfig}
export type LlmOAuthUiEvent =
 | {kind:"device_code";userCode:string;verificationUri:string;expiresInSeconds?:number}
 | {kind:"auth_url";url:string;instructions?:string}
 | {kind:"awaiting_callback";message:string;placeholder:string}
 | {kind:"progress";message:string};
export interface ScheduleFailure {stage:string;code?:string|number;reason:string}
export interface ScheduleToolFailure {callId:string;toolName:string;stage:string;code?:string|number;reason:string}
export type ScheduleTrigger = {kind:"once";runAt:string}|{kind:"interval";everySeconds:number}|{kind:"cron";expr:string};
export type ScheduleOrigin = "user"|"agent_inferred";
export type ScheduleExecutionPolicy = "check_only"|"authorized_action";
export type SchedulePrecheckRuntime = "python3"|"sh";
export type SchedulePrecheckOutcome = "matched"|"unmatched"|"error";
export interface SchedulePrecheck {kind:"script";entry:string;runtime?:SchedulePrecheckRuntime;timeoutSeconds?:number;description?:string}
export interface SchedulePrecheckRuntimeState {lastCheckedAt?:string;lastTriggeredAt?:string;lastOutcome?:SchedulePrecheckOutcome;lastSummary?:string;consecutiveUnmatched:number;consecutiveErrors:number;lastError?:ScheduleFailure}
export interface SchedulePrecheckRunMeta {outcome:SchedulePrecheckOutcome;entry:string;runtime:SchedulePrecheckRuntime;durationMs:number;summary?:string;context?:unknown}
export type SchedulePrecheckResult = {outcome:"matched";entry:string;runtime:SchedulePrecheckRuntime;durationMs:number;summary?:string;context?:unknown}|{outcome:"unmatched";entry:string;runtime:SchedulePrecheckRuntime;durationMs:number;summary?:string}|{outcome:"error";entry:string;runtime:SchedulePrecheckRuntime;durationMs:number;error:ScheduleFailure};
export interface ScheduleManifestError {ruleId:string;dirPath:string;error:ScheduleFailure}
export type ScheduleRuleState = "active"|"running"|"paused"|"completed"|"expired"|"cancelled"|"unconfirmed";
export type ScheduleRunTriggerReason = "scheduled"|"misfire_catchup"|"manual_now";
export type ScheduleRunStatus = "running"|"succeeded"|"failed"|"awaiting_user"|"result_unconfirmed"|"missed"|"skipped"|"precheck_unmatched";
export type ScheduleReportSource = "schedule_report"|"fallback_answer";
export type ScheduleImportance = "silent"|"notify";
export interface ScheduleChain {rootRuleId:string;followUpCount:number;maxFollowUps:number}
export interface ScheduleRule {id:string;title:string;prompt:string;origin:ScheduleOrigin;dedupeKey?:string;trigger:ScheduleTrigger;executionPolicy:ScheduleExecutionPolicy;enabled:boolean;state:ScheduleRuleState;activeRunId?:string;nextRunAt:string|null;lastRunAt?:string;lastRunId?:string;sourceSessionId?:string;sourceTaskId?:string;chain:ScheduleChain;misfireGraceSeconds:number;expiresAt?:string;precheck?:SchedulePrecheck;stopOnMatch?:boolean;precheckState?:SchedulePrecheckRuntimeState;definitionHash?:string;createdAt:string;updatedAt:string}
export interface ScheduleRunRecord {id:string;ruleId:string;ruleTitle:string;taskId?:string;sessionId?:string;triggerReason:ScheduleRunTriggerReason;scheduledFor:string;startedAt:string;finishedAt?:string;status:ScheduleRunStatus;sideEffectDispatched:boolean;reportSource?:ScheduleReportSource;importance?:ScheduleImportance;summary?:string;error?:ScheduleFailure;toolFailures?:ScheduleToolFailure[];followUpRuleId?:string;precheck?:SchedulePrecheckRunMeta}
export interface QuietHoursWindow {id:string;label?:string;startMinute:number;endMinute:number;daysOfWeek?:number[];enabled:boolean}
export interface ScheduleSettings {autoFollowUpEnabled:boolean;maxActiveInferredRules:number;quietHoursEnabled:boolean;quietHours:QuietHoursWindow[]}
export interface CreateScheduleRuleInput {id?:string;title:string;prompt:string;origin?:ScheduleOrigin;dedupeKey?:string;trigger:ScheduleTrigger;executionPolicy?:ScheduleExecutionPolicy;enabled?:boolean;sourceSessionId?:string;sourceTaskId?:string;misfireGraceSeconds?:number;maxFollowUps?:number;followUpCount?:number;rootRuleId?:string;expiresAt?:string;precheck?:SchedulePrecheck;precheckScript?:string;stopOnMatch?:boolean}
export interface UpdateScheduleRuleInput {title?:string;prompt?:string;trigger?:ScheduleTrigger;executionPolicy?:ScheduleExecutionPolicy;enabled?:boolean;dedupeKey?:string|null;misfireGraceSeconds?:number;maxFollowUps?:number;expiresAt?:string|null;precheck?:SchedulePrecheck|null;precheckScript?:string;stopOnMatch?:boolean}
export type NativeNotificationPermissionStatus = "granted"|"denied"|"undetermined"|"unavailable";
export interface NativePermissionStatusResult {notification:NativeNotificationPermissionStatus;exactAlarmAllowed?:boolean;exactAlarmDegraded?:boolean}
export interface NativeUpcomingAlarm {ruleId:string;title:string;body:string;triggerAtMs:number;silent:boolean}
export interface NativeQuietHoursWindowSnapshot {id:string;startMinute:number;endMinute:number;daysOfWeek?:number[];enabled:boolean}
export interface NativeQuietHoursSnapshot {quietHoursEnabled:boolean;windows:NativeQuietHoursWindowSnapshot[]}
export interface NativeScheduleNotification {id:string;ruleId:string;runId?:string;sessionId?:string;title:string;body:string;silent:boolean}
export type NativeScheduleEvent = {kind:"notification_tapped";ruleId:string;runId?:string;sessionId?:string;timestampMs?:number}|{kind:"alarm_fired";ruleId:string;timestampMs?:number}|{kind:"ios_grace_expiring";handle?:string;timestampMs?:number}|{kind:"keepalive_timeout";timestampMs?:number}|{kind:"permission_changed";status?:NativePermissionStatusResult;timestampMs?:number};
export interface NativeSchedulePort {permissionStatus():Promise<NativePermissionStatusResult>|NativePermissionStatusResult;requestPermission():Promise<NativePermissionStatusResult>|NativePermissionStatusResult;syncUpcomingAlarms(alarms:readonly NativeUpcomingAlarm[]):Promise<void>|void;cancelAlarm(ruleId:string):Promise<void>|void;syncQuietHours(snapshot:NativeQuietHoursSnapshot):Promise<void>|void;postNotification(notification:NativeScheduleNotification):Promise<void>|void;setAndroidKeepAlive(input:{active:boolean;hasRunningCheck:boolean;nextTriggerAtMs:number|null}):Promise<void>|void;beginIosBackgroundGrace(label:string):Promise<string|null>|string|null;endIosBackgroundGrace(handle:string):Promise<void>|void;drainEvents():Promise<NativeScheduleEvent[]>|NativeScheduleEvent[];openExactAlarmSettings?():Promise<void>|void}
export interface NativeScheduleExactAlarmStatus {mode:string;degraded:boolean;canOpenSettings:boolean;reason:string}
export interface NativeScheduleAlarmSyncResult {syncedCount:number;cancelledCount:number;exactAlarmDegraded:boolean;exactAlarmMode:string}
export interface NativeScheduleKeepAliveState {active:boolean;hasRunningCheck:boolean;quotaExhausted:boolean;dailyUsedMs:number;dailyCapMs:number;sessionUsedMs:number;sessionCapMs:number;reason:string}
export interface RawScheduleNativeEvent {kind:string;ruleId:string;notificationId:string;handle:string;payloadJson:string;occurredAtMs:number}
export interface NativeScheduleHost {permissionStatus():string;requestPermission():Promise<string>;exactAlarmStatus():NativeScheduleExactAlarmStatus;openExactAlarmSettings():boolean;syncUpcomingAlarms(alarmsJson:string):NativeScheduleAlarmSyncResult;cancelAlarm(ruleId:string):boolean;syncQuietHours(quietSnapshotJson:string):void;postNotification(payloadJson:string):string;setAndroidKeepAlive(active:boolean,hasRunningCheck:boolean,nextTriggerAtMs?:number|null):NativeScheduleKeepAliveState;beginIosBackgroundGrace(label:string):string;endIosBackgroundGrace(handle:string):void;drainEvents():RawScheduleNativeEvent[];setForeground(active:boolean):void;dispose?():void}
export interface ScheduleSnapshot {rules:ScheduleRule[];recentRuns:ScheduleRunRecord[];settings:ScheduleSettings;isQuietNow:boolean;permissionStatus?:NativePermissionStatusResult;loadErrors?:ScheduleManifestError[];schedulesDir?:string}
export interface ScheduleActivityEvent {kind:"rule_created"|"rule_updated"|"rule_deleted"|"run_started"|"run_settled"|"settings_updated";ruleId?:string;runId?:string}
export type ScheduleActivityNotification = ScheduleActivityEvent & {rule?:ScheduleRule;run?:ScheduleRunRecord;merged?:boolean;isQuietHours?:boolean;foregroundActive?:boolean;notificationPosted?:boolean;notificationError?:ScheduleFailure;spokenSummary?:string;followUpExpected?:boolean};
export type ScheduleInteractionEvent = {type:"requested";taskId:string;ruleId?:string;ruleTitle?:string;runId?:string;interaction:{id:string;kind:"approval"|"question";details:Record<string,unknown>;expiresAt:string}}|{type:"cleared";taskId:string;interactionId:string;taskState:string};
export interface GitHubFailure {stage:string;code?:string|number;reason:string}
export interface GitHubCredentialStatus {configured:boolean;tokenHint?:string}
export interface GitHubTokenVerificationResult {valid:boolean;configured:boolean;tokenHint?:string;rateLimit?:{limit:number;remaining:number;resetAt:string};failure?:GitHubFailure}
export interface ParsedCronField {readonly values:readonly number[];readonly set:ReadonlySet<number>;readonly restricted:boolean}
export interface ParsedCron {readonly expr:string;readonly minute:ParsedCronField;readonly hour:ParsedCronField;readonly dom:ParsedCronField;readonly month:ParsedCronField;readonly dow:ParsedCronField}
export function parseCron(expr:string):ParsedCron;
export function previewCronOccurrences(expr:string,count?:number,after?:Date,options?:{maxYears?:number}):Date[];
export function isWithinQuietHours(now:Date,settings:Pick<ScheduleSettings,"quietHoursEnabled"|"quietHours">):boolean;
import type {PluginSnapshot,PluginFailure,PluginEvent,PluginCategory,PluginManifest,PluginDependencyStatus,PluginStagePresentation,ResumableStageView,FaceStagePosture,StageDrawerDetent,PluginVoiceTool,PluginWebSocketConnection,ToolCallBailResult,UserTurnBailResult,AiTurnDraft,PluginTurnContextBlock,FastPathControlOption,FastPathControlSpec,FastPathActionKind,FastPathEntitySpec,FastPathIntentRule,FastPathExecutionMatch,FastPathExecutionResult,FastPathDomainPack,DetectedCameraFace,NativeDeviceCameraFrame,NativeDeviceCameraFacesFrame,NativeCroppedPortrait,NativeDeviceCameraPort,VisionBrokerAttachOptions,NativeDeviceMotionSample,NativeDeviceMotionPort,MotionBrokerAttachOptions,BodyCliffState,BodySensorPacket,LanHttpRequest,LanHttpResponse,LanRoomSession,NativeLanRoomInfo,NativeLanHttpRequest,NativeLanRoomPort,PluginUpdateStatus,PluginUpdateInfo,PluginBatchUpdateResult,PluginBatchUpdateFailure} from "../runtime/plugins/shared-types.js";
export type {PluginSnapshot,PluginFailure,PluginEvent,PluginCategory,PluginManifest,PluginDependencyStatus,PluginStagePresentation,ResumableStageView,FaceStagePosture,StageDrawerDetent,PluginVoiceTool,PluginWebSocketConnection,ToolCallBailResult,UserTurnBailResult,AiTurnDraft,PluginTurnContextBlock,FastPathControlOption,FastPathControlSpec,FastPathActionKind,FastPathEntitySpec,FastPathIntentRule,FastPathExecutionMatch,FastPathExecutionResult,FastPathDomainPack,DetectedCameraFace,NativeDeviceCameraFrame,NativeDeviceCameraFacesFrame,NativeCroppedPortrait,NativeDeviceCameraPort,VisionBrokerAttachOptions,NativeDeviceMotionSample,NativeDeviceMotionPort,MotionBrokerAttachOptions,BodyCliffState,BodySensorPacket,LanHttpRequest,LanHttpResponse,LanRoomSession,NativeLanRoomInfo,NativeLanHttpRequest,NativeLanRoomPort,PluginUpdateStatus,PluginUpdateInfo,PluginBatchUpdateResult,PluginBatchUpdateFailure} from "../runtime/plugins/shared-types.js";
export type {FastPathDomainPackHandle,PluginAiCapability} from "../runtime/plugins/contracts.js";
export {IntentRouter, type IntentRouterRouteInput, type NativeFastPathMatch, type NativeEnrichCandidateInput, type EnrichCandidateSummary, type IntentRouterDecision, type FastPathNativeIndexControl, type FastPathNativeIndexEntity, type FastPathNativeIndexDocument} from "../runtime/voice/intent-router.js";
export declare const HOST_PLUGIN_API_VERSION: number;
export interface LlmConnectionTestInput {providerId:string;apiKey?:string;modelId?:string;custom?:CustomEndpointConfig}
export type LlmConnectionTestResult = {readonly ok:true;readonly providerId:string;readonly models:ReadonlyArray<{readonly id:string;readonly name:string}>}|{readonly ok:false;readonly providerId:string;readonly stage:string;readonly code:string|number;readonly reason:string};
export interface NativeAgentModels {
 snapshot():LlmCatalogSnapshot;
 subscribeCatalog(listener:(snapshot:LlmCatalogSnapshot)=>void):()=>void;
 refreshModels(providerId:string,signal?:AbortSignal):Promise<LlmCatalogSnapshot>;
 testConnection(input:LlmConnectionTestInput,options?:{signal?:AbortSignal}):Promise<LlmConnectionTestResult>;
 saveApiKey(input:{providerId:string;apiKey?:string;modelId?:string;custom?:CustomEndpointConfig;setActive?:boolean},action:UiAction):Promise<LlmCatalogSnapshot>;
 selectActive(input:{providerId:string;modelId:string;addCustomModel?:boolean},action:UiAction):Promise<LlmCatalogSnapshot>;
 setTierModel(input:{tier:AgentModelTier;binding:TierModelBinding},action:UiAction):Promise<LlmCatalogSnapshot>;
 clearTierModel(tier:AgentModelTier,action:UiAction):Promise<LlmCatalogSnapshot>;
 setTierFallbackPolicy(input:{tier:AgentModelTier;policy?:TierFallbackPolicy},action:UiAction):Promise<LlmCatalogSnapshot>;
 getAffectedTiersForPlugin(pluginId:string):{pluginId:string;providerIds:string[];affectedTiers:AgentModelTier[]};
 removeCredential(providerId:string,action:UiAction):Promise<LlmCatalogSnapshot>;
 startOAuth(providerId:string,action:UiAction,onEvent:(event:LlmOAuthUiEvent)=>void):Promise<LlmCatalogSnapshot>;
 submitOAuthCallback(callbackUrl:string):void;
 cancelOAuth():void;
}
export interface NativeActiveTaskSummary {
 readonly id:string;
 readonly sessionId:string;
 readonly lane:"foreground"|"voice"|"plugin"|"schedule";
 readonly state:"queued"|"running"|"awaiting_approval"|"awaiting_input"|"cancelling";
 readonly prompt:string;
 readonly createdAt:string;
 readonly updatedAt:string;
 readonly stepCount:number;
 readonly latestStep?:{
  readonly step:number;
  readonly phase:"thinking"|"tool_start"|"tool_end"|"awaiting_approval"|"awaiting_input"|"done"|"error";
  readonly toolName?:string;
  readonly summary:string;
 };
}
export interface NativeTaskHistoryFilter {query?:string;status?:string}
export interface NativeAgentHistory {
 page(offset?:number,limit?:number,filter?:NativeTaskHistoryFilter):NativeTaskPage;
 fetchPage?(offset?:number,limit?:number,filter?:NativeTaskHistoryFilter,options?:{force?:boolean}):Promise<NativeTaskPage>;
 details(id:string):NativeTask;
 subscribe(listener:(historyChanged:boolean)=>void):()=>void;
}
export interface MemoryDreamSettingsSnapshot {enabled:boolean;hour:number;minute:number;lastDreamDate?:string;lastRunAt?:string;lastTaskId?:string;lastStatus?:"succeeded"|"failed"|"cancelled"|"skipped_unchanged"|"skipped_empty";lastError?:string}
export interface NativeAgentRuntime {
 taskToolInventory(isForegroundTask:boolean):ToolInventory;
 activeTasks():NativeActiveTaskSummary[];
 subscribeShellOutput(listener:(event:NativeShellOutput)=>void):()=>void;
 readonly models:NativeAgentModels;
 readonly history:NativeAgentHistory;
 defaultApprovalMode():"ask"|"local_auto"|"yolo";
 setDefaultApprovalMode(mode:"ask"|"local_auto"|"yolo"):void;
 memoryDreamSettings():MemoryDreamSettingsSnapshot;
 setMemoryDreamEnabled(enabled:boolean,action:UiAction):MemoryDreamSettingsSnapshot;
 newConversation(action:UiAction):void;
 activeConversationId():string;
 adoptConversationSession(sessionId:string,action:UiAction):{conversationId:string};
 voiceConversationId():string;
 touchVoiceConversation():void;
 run(prompt:string,action:UiAction,onStep:(event:NativeStep)=>void,options?:{onShellOutput?:(event:NativeShellOutput)=>void;agentOnly?:boolean;mode?:"text"|"voice";approvalMode?:"ask"|"local_auto"|"yolo";defaultLanguage?:"zh-CN"|"en-US";modelTier?:AgentModelTier;modelOverride?:TierModelBinding;traceContext?:TraceContext}):Promise<{answer:string;taskId:string;runtimeExited:boolean}>;
 respond(taskId:string,requestId:string,answer:{outcome:"allowed-once"|"rejected"|"cancelled";userAction?:UiAction}|{answers:Array<{id:string;selected:string[];custom?:string}>}|{cancelled:true}):void;
 sendMessage(taskId:string,message:string,behavior:"steer"|"followUp",action:UiAction):Promise<"queued"|"handled">;
 cancelTask(taskId:string,reason?:string):Promise<{state:string;runtimeExited:boolean;confirmed:boolean}>;
 cancelForeground(taskId?:string,reason?:string):Promise<{state:string;runtimeExited:boolean;confirmed:boolean}>;
}
export interface NativeScheduleRuntime {
 readonly schedulesDir:string|undefined;
 syncFromDisk():{synced:number;removed:number;errors:ScheduleManifestError[]};
 testPrecheck(input:{ruleId?:string;precheck?:SchedulePrecheck;precheckScript?:string;title?:string;signal?:AbortSignal}):Promise<SchedulePrecheckResult>;
 attachNative(hostOrPort:NativeScheduleHost|NativeSchedulePort|null,options?:{foregroundActive?:boolean}):Promise<void>;
 setForegroundActive(active:boolean):Promise<void>;
 syncKeepAlive():Promise<void>;
 handleNativeEvents(events?:readonly NativeScheduleEvent[]):Promise<{tappedRule?:ScheduleRule;tappedRun?:ScheduleRunRecord}>;
 reconcileDueRules():Promise<ScheduleRunRecord[]>;
 exactAlarmStatus():NativeScheduleExactAlarmStatus|null;
 openExactAlarmSettings():Promise<boolean>;
 requestPermission(action?:UiAction):Promise<NativePermissionStatusResult>;
 snapshot():Promise<ScheduleSnapshot>;
 snapshotSync():Omit<ScheduleSnapshot,"permissionStatus">;
 subscribeActivity(listener:(event:ScheduleActivityNotification)=>void):()=>void;
 subscribeInteractions(listener:(event:ScheduleInteractionEvent)=>void):()=>void;
 pendingInteractions():Array<ScheduleInteractionEvent&{type:"requested"}>;
 listRules(filter?:{state?:ScheduleRuleState;origin?:ScheduleOrigin}):ScheduleRule[];
 listRuns(ruleId?:string,limit?:number):ScheduleRunRecord[];
 createRule(input:CreateScheduleRuleInput,action?:UiAction):{rule:ScheduleRule;merged:boolean};
 updateRule(id:string,patch:UpdateScheduleRuleInput,action?:UiAction):ScheduleRule;
 setRuleEnabled(id:string,enabled:boolean,action?:UiAction):ScheduleRule;
 cancelRule(id:string,action?:UiAction):Promise<ScheduleRule>;
 deleteRule(id:string,action?:UiAction):Promise<boolean>;
 runRuleNow(id:string,action?:UiAction):Promise<ScheduleRunRecord>;
 updateSettings(patch:Partial<ScheduleSettings>,action?:UiAction):ScheduleSettings;
 addQuietHoursWindow(input:Omit<QuietHoursWindow,"id">&{id?:string},action?:UiAction):ScheduleSettings;
 updateQuietHoursWindow(id:string,patch:Partial<Omit<QuietHoursWindow,"id">>,action?:UiAction):ScheduleSettings;
 removeQuietHoursWindow(id:string,action?:UiAction):ScheduleSettings;
 setQuietHoursEnabled(enabled:boolean,action?:UiAction):ScheduleSettings;
 isQuietHoursNow():boolean;
 voiceSchedule():VoiceSchedule;
}
export interface NativeHomeController {
 configuration():HomeConfiguration;
 connection():HomeConnection;
 voiceHome():VoiceHome|undefined;
 configure(input:{mode:HomeConfiguration["mode"];haUrl?:string;haToken?:string;region?:HomeConfiguration["region"];enabledSources?:Partial<Record<HomeSourceId,boolean>>},action:UiAction):Promise<HomeConfiguration>;
 connect():Promise<HomeConnection>;
 beginMiotLogin(region:HomeConfiguration["region"],action:UiAction):Promise<{authorizationUrl:string;redirectUri:string;expiresAt:number;attempt:number}>;
 finishMiotLogin(attempt:number,callback:string,isCurrent:()=>boolean):Promise<HomeConnection>;
 cancelMiotLogin():void;
 logoutMiot(action:UiAction):Promise<void>;
 list(query?:string,offset?:number):Promise<Record<string,unknown>>;
 dashboard(lang?:"zh-CN"|"en-US"):Promise<HomeDashboardModel>;
 cachedDashboard(lang?:"zh-CN"|"en-US"):HomeDashboardModel|null;
 setSourceEnabled(source:HomeSourceId,enabled:boolean,action:UiAction):Promise<HomeConnection>;
 setApplianceLayout(applianceId:string,patch:{span?:TileSpan;order?:number}):HomeLayoutPreferences;
 attachCamera(camera: import("../runtime/camera.js").NativeCamera):void;
 startCamera(did:string):Promise<{sessionId:string;protocol:"native"}>;
 stopCamera():Promise<void>;
 panTiltCamera(did:string,direction:"left"|"right"|"up"|"down",action:UiAction):Promise<void>;
 controlAppliance(command:{entity_id:string;domain:string;service:string;service_data?:Record<string,unknown>;timeout_ms?:number},action:UiAction):Promise<{receipt:{status:string;outcome?:string;reason_code?:string|null};simulation:boolean;connectionId:string;instruction:string}>;
}
export interface NativeBodyRuntime {
 configuration():BodyConfiguration;
 status():BodyStatusSnapshot;
 attachNativeBle(port:NativeBlePort|null):BodyStatusSnapshot;
 setForegroundActive(active:boolean):BodyStatusSnapshot;
 configure(input:Partial<BodyConfiguration>,action:UiAction):Promise<BodyStatusSnapshot>;
 scan(timeoutMs?:number):Promise<BodyStatusSnapshot>;
 connect(target?:{deviceId?:string;deviceName?:string}):Promise<BodyStatusSnapshot>;
 disconnect():Promise<BodyStatusSnapshot>;
 forgetSavedDock():Promise<BodyStatusSnapshot>;
 setSimulatedDock(docked:boolean):BodyStatusSnapshot;
 control(input:{action:BodyControlAction;durationMs?:number;headDegrees?:number;brightness?:number;speed?:number;turn?:number},holder?:string):Promise<BodyActionReceipt>;
 stop(reason?:import("@super-looi/contracts").BodyStopRequest["reason"]):Promise<BodyStatusSnapshot>;
 stopNonPluginMotion():Promise<BodyStatusSnapshot>;
 startDrive(action:"forward"|"backward"|"turn_left"|"turn_right"):Promise<BodyStatusSnapshot>;
 renewDrive():boolean;
 setDriveVector(speed:number,turn:number):Promise<BodyStatusSnapshot>;
 readPowerStatus():Promise<BodyStatusSnapshot>;
}
export interface NativePluginController {
 readonly watchesDevelopmentPackages:boolean;
 lastCatalogCheckedAt():string|undefined;
 refreshCatalog(options?:{readonly manual?:boolean}):Promise<void>;
 changePackage(id:string,operation:"install"|"update"|"uninstall",action:UiAction):Promise<void>;
 updateAllPackages(action:UiAction):Promise<import("../runtime/plugins/shared-types.js").PluginBatchUpdateResult>;
 snapshots():PluginSnapshot[];
 startStartupPlugins():Promise<void>;
 activeStagePresentation():{pluginId:string;revision:number;presentation:PluginStagePresentation}|null;
 resumableStage():ResumableStageView|null;
 resumeStage(id?:string):Promise<void>;
 setForegroundActive(active:boolean):void;
 exitStage(id:string):void;
 reportStageCrash(id:string,slot:"StageCanvas"|"StageCompanion"|"StageCapsule"|"StageDrawer"|"FloatingBanner",error:unknown):PluginFailure;
 installMarketplacePackage(rawArchive:string|Uint8Array|{readonly format:"nshpkg-v1";readonly manifest:PluginManifest;readonly runtimeEntry:string;readonly uiEntry?:string;readonly sha256:string;readonly keyId:string;readonly signature:string},verifyOptions:{readonly trustedKeys:Readonly<Record<string,string|Uint8Array>>;readonly hostApiVersion?:number},createDefinition:(verified:{readonly manifest:PluginManifest;readonly runtimeEntry:string;readonly uiEntry?:string;readonly sha256:string;readonly keyId:string})=>import("../runtime/plugins/contracts.js").PluginDefinition<any,any>,action:UiAction):Promise<PluginSnapshot>;
 attachFaceController(controller:RobotFaceController|undefined):void;
 attachNativeDeviceCamera(port:NativeDeviceCameraPort|null,options?:VisionBrokerAttachOptions):void;
 setDeviceCameraForegroundActive(active:boolean):void;
 attachNativeEmbodiedWebRtc(port:import("../runtime/embodied-webrtc.js").NativeEmbodiedWebRtcPort|null):void;
 setEmbodiedWebRtcForegroundActive(active:boolean):void;
 attachNativeDeviceMotion(port:NativeDeviceMotionPort|null,options?:MotionBrokerAttachOptions):void;
 setDeviceMotionForegroundActive(active:boolean):void;
 attachNativeLanRoom(port:NativeLanRoomPort|null):void;
 setLanRoomForegroundActive(active:boolean):void;
 dispatchMediaControl(action:import("../runtime/plugins/contracts.js").MediaPlayerControlAction):Promise<void>;
 attachNativeSystemCalendar(port:import("../runtime/plugins/shared-types.js").NativeSystemCalendarPort|null):void;
 attachNativeSystemCalendarHost(host:import("../runtime/system-calendar.js").NativeSystemCalendarHost|null):void;
 setAiBridge(bridge:{speak?:(options:{pluginId:string;spokenText:string;contextNote?:string;delivery:"when_idle"|"interrupt";capturePolicy?:"inherit"|"duplex"|"muted_broadcast";verbatim?:boolean;respectQuietHours?:boolean;holdAliveMs?:number;closeToStandbyOnComplete?:boolean;signal?:AbortSignal})=>Promise<{readonly completed:boolean;readonly interruptedReason?:string}>;prepareBroadcast?:(pluginId:string,options?:{readonly holdAliveMs?:number})=>Promise<boolean|void>;releaseBroadcast?:(pluginId:string)=>void;listenUntil?:(deadlineMs:number,signal:AbortSignal,onTranscript?:(text:string)=>boolean,pluginId?:string)=>Promise<void>;isQuietHoursNow?:()=>boolean;runBackgroundTask?:(options:{pluginId:string;prompt:string})=>Promise<{readonly taskId?:string;readonly sessionId?:string;readonly answer:string}>;onVoiceContextUpdated?:(summaryPrompt:string)=>void;onVoiceToolsUpdated?:()=>void;onFastPathPacksChanged?:()=>void}):void;
 ambientVoiceContext():string;
 voiceTools():readonly PluginVoiceTool[];
 fastPathDomainPacks():readonly{readonly pluginId:string;readonly pack:FastPathDomainPack;readonly revision:number}[];
 evaluateVoiceToolCall(call:{toolName:string;arguments:Record<string,unknown>}):Promise<(Exclude<ToolCallBailResult,undefined>&{readonly pluginId:string})|undefined>;
 evaluateVoiceUserTurn(text:string):Promise<(Exclude<UserTurnBailResult,undefined>&{readonly pluginId:string})|undefined>;
 assembleVoiceTurn(text:string):Promise<AiTurnDraft>;
 subscribe(listener:(event:PluginEvent)=>void):()=>void;
 refresh(id:string):Promise<PluginSnapshot[]>;
 setEnabled(id:string,enabled:boolean,action:UiAction):Promise<PluginSnapshot>;
 configure(id:string,enabled:boolean,values:Record<string,string>,action:UiAction):Promise<PluginSnapshot>;
 sendCommand<TCommand=unknown,TResult=unknown>(id:string,command:TCommand,action:UiAction):Promise<TResult>;
 beginLogin(id:string,action:UiAction):Promise<{sessionId:string}>;
 cancelLogin(id:string):Promise<void>;
 logout(id:string,action:UiAction):Promise<void>;
}
export interface NativeGitHubCredentials {
 status():GitHubCredentialStatus;
 save(token:string,action:UiAction):GitHubCredentialStatus;
 verify(action:UiAction):Promise<GitHubTokenVerificationResult>;
 clear(action:UiAction):GitHubCredentialStatus;
}
export type WorkItemState = "todo" | "in_progress" | "waiting_cloud" | "needs_user" | "done" | "cancelled";
export type WorkItemFilter = "all" | "active" | "needs_user" | "done";
export interface WorkItemCriterion { id:string; text:string; done:boolean; evidence?:string }
export type WorkItemSessionKind = "main_chat" | "agent_run" | "codex_cloud" | "agy_cloud" | "codex_local" | "schedule_rule";
export interface WorkItemSessionRef { kind:WorkItemSessionKind; id:string; label?:string; provider?:string; environmentId?:string; environmentName?:string; url?:string; linkedAt:string }
export type WorkItemActivityKind = "created" | "state_changed" | "agent_action" | "cloud_turn" | "user_note" | "verification";
export interface WorkItemActivity { id:string; workItemId:string; kind:WorkItemActivityKind; summary:string; detail?:string; sessionRef?:Pick<WorkItemSessionRef,"kind"|"id"|"label">; createdAt:string }
export interface WorkItem { id:string; title:string; state:WorkItemState; acceptanceCriteria:WorkItemCriterion[]; sessions:WorkItemSessionRef[]; activities:WorkItemActivity[]; summary?:string; nextAction?:string; blocker?:string; createdAt:string; updatedAt:string; completedAt?:string }
export interface WorkItemSummary { id:string; title:string; state:WorkItemState; criteriaDone:number; criteriaTotal:number; acceptanceCriteria:WorkItemCriterion[]; sessions:WorkItemSessionRef[]; latestActivitySummary?:string; summary?:string; nextAction?:string; blocker?:string; createdAt:string; updatedAt:string; completedAt?:string }
export interface WorkItemChangeEvent { kind:"created"|"updated"|"deleted"|"activity_added"; workItemId:string }
export function allowedWorkItemStates(current:WorkItemState):WorkItemState[];
export type CreateWorkItemInput = { id?:string; title:string; state?:WorkItemState; acceptanceCriteria?:Array<string|{id?:string;text:string;done?:boolean;evidence?:string}>; sessions?:Array<Omit<WorkItemSessionRef,"linkedAt">&{linkedAt?:string}>; summary?:string; nextAction?:string; blocker?:string; initialActivitySummary?:string };
export type UpdateWorkItemInput = { title?:string; state?:WorkItemState; acceptanceCriteria?:Array<string|{id?:string;text:string;done?:boolean;evidence?:string}>; summary?:string|null; nextAction?:string|null; blocker?:string|null; activitySummary?:string; activityDetail?:string; activityKind?:WorkItemActivityKind; stateReason?:string };
export interface NativeWorkItems {
 list(filter?:WorkItemFilter):WorkItemSummary[];
 get(id:string):WorkItem|undefined;
 subscribe(listener:(event:WorkItemChangeEvent)=>void):()=>void;
 create(input:CreateWorkItemInput,action:UiAction):WorkItem;
 update(id:string,patch:UpdateWorkItemInput,action:UiAction):WorkItem;
 toggleCriterion(id:string,criterionId:string,done:boolean,action:UiAction,evidence?:string):WorkItem;
 addCriterion(id:string,text:string,action:UiAction):WorkItem;
 addNote(id:string,text:string,action:UiAction):WorkItem;
 delete(id:string,action:UiAction):boolean;
 refreshCloudStatus(id:string,action:UiAction):Promise<WorkItem>;
}
export type OpenAiKeyVerificationStage = "openai.key.validate" | "openai.key.request" | "openai.key.response" | "openai.key.save_voice" | "openai.key.save_decision";
export interface OpenAiKeyVerificationFailure { readonly stage: OpenAiKeyVerificationStage; readonly code: string | number; readonly reason: string }
export type OpenAiKeyVerificationResult = { readonly ok: true } | { readonly ok: false; readonly failure: OpenAiKeyVerificationFailure };
export function verifyOpenAiApiKey(rawKey: string, options?: { fetcher?: typeof fetch; signal?: AbortSignal; timeoutMs?: number; baseUrl?: string }): Promise<OpenAiKeyVerificationResult>;
export type AppBuildInfo = import("../runtime/updates/types.js").AppBuildInfo;
export type AppReleaseInfo = import("../runtime/updates/types.js").AppReleaseInfo;
export type AppUpdateStatus = import("../runtime/updates/types.js").AppUpdateStatus;
export type AppDownloadProgress = import("../runtime/updates/types.js").AppDownloadProgress;
export type AppUpdateFailure = import("../runtime/updates/types.js").AppUpdateFailure;
export type AppUpdateSnapshot = import("../runtime/updates/types.js").AppUpdateSnapshot;
export type NativeAppInstallerPort = import("../runtime/updates/types.js").NativeAppInstallerPort;
export interface NativeAppUpdates {
 snapshot():AppUpdateSnapshot;
 subscribe(listener:(snapshot:AppUpdateSnapshot)=>void):()=>void;
 updateBuildInfo(info:Partial<AppBuildInfo>):AppUpdateSnapshot;
 attachNativeInstaller(installer:NativeAppInstallerPort|null):void;
 checkForUpdate(options?:{readonly manual?:boolean}):Promise<AppUpdateSnapshot>;
 skipVersion(version:string):AppUpdateSnapshot;
 unskipVersion():AppUpdateSnapshot;
 downloadApk():Promise<AppUpdateSnapshot>;
 cancelDownload():void;
 installDownloadedApk():Promise<AppUpdateSnapshot>;
 openInstallPermissionSettings():Promise<boolean>;
 onForegroundResumed():Promise<void>;
}
export interface TraceExportMeta {readonly exportedAt:string;readonly version:string;readonly build:number;readonly platform:string;readonly taskId:string;readonly traceId?:string;readonly sessionId?:string}
export interface TraceExportSessionTranscript {readonly status:"available"|"missing"|"unavailable";readonly sessionId?:string;readonly sourcePath?:string;readonly entries:readonly unknown[];readonly parseErrors?:ReadonlyArray<{readonly line:number;readonly reason:string}>;readonly stage?:string;readonly code?:string;readonly reason?:string}
export interface TraceExportPluginSummary {readonly id:string;readonly name:string;readonly version:string;readonly category:string;readonly builtinCore:boolean;readonly installed:boolean;readonly enabled:boolean;readonly lifecycle:string;readonly ready:boolean;readonly authState?:string;readonly dependencies:ReadonlyArray<{readonly service:string;readonly satisfied:boolean;readonly optional:boolean;readonly providerPluginId?:string;readonly reason?:string}>;readonly lastError?:{readonly stage:string;readonly code?:string|number;readonly reason:string}}
export interface MobileTaskTraceExport {readonly schemaVersion:1;readonly meta:TraceExportMeta;readonly task:Record<string,unknown>;readonly observations:ReadonlyArray<Record<string,unknown>>;readonly sessionTranscript:TraceExportSessionTranscript;readonly plugins:readonly TraceExportPluginSummary[]}
export type TraceClipboardExportResult = {readonly ok:true;readonly json:string;readonly byteLength:number;readonly bundle:MobileTaskTraceExport}|{readonly ok:false;readonly stage:string;readonly code:string;readonly reason:string;readonly byteLength?:number;readonly maxBytes?:number};
export type TraceWorkspaceExportResult = {readonly ok:true;readonly relativePath:string;readonly absolutePath:string;readonly byteLength:number;readonly exportedAt:string;readonly observationsCount:number;readonly transcriptStatus:TraceExportSessionTranscript["status"]}|{readonly ok:false;readonly stage:string;readonly code:string;readonly reason:string};
export interface NativeTraceExporter {
 buildBundle(taskId:string):MobileTaskTraceExport;
 prepareClipboardExport(taskId:string,options?:{readonly maxBytes?:number}):TraceClipboardExportResult;
 writeWorkspaceExport(taskId:string):TraceWorkspaceExportResult;
}
export interface NativeProactiveForegroundBridge {
 readonly isForegroundActive:()=>boolean;
 readonly voicePhase:()=>"idle"|"standby"|"permission"|"connecting"|"listening"|"speaking"|"error";
 readonly voicePurpose?:()=>"conversation"|"preview"|undefined;
 readonly exclusiveStagePluginId:()=>string|null;
 readonly announceProactive:(request:import("@super-looi/runtime/proactive").ProactiveSpeakRequest)=>Promise<import("@super-looi/runtime/proactive").ProactiveSpeakOutcome>;
 readonly recordContext:(note:string,syncActiveSession?:boolean)=>void;
 readonly showVisual:(input:{readonly title:string;readonly body:string;readonly expressionHint?:string;readonly isWarning?:boolean})=>void;
}
export interface NativeProactiveRuntime {
 attachForegroundBridge(bridge:NativeProactiveForegroundBridge|null):void;
 submit(event:import("@super-looi/runtime/proactive").ProactiveEvent):Promise<import("@super-looi/runtime/proactive").ProactiveDecisionResult>;
 recentHistory(limit?:number):import("@super-looi/runtime/proactive").ProactiveDecisionResult[];
 subscribe(listener:(record:import("@super-looi/runtime/proactive").ProactiveDecisionResult)=>void):()=>void;
 flushPendingCoalesced():Promise<void>;
}
export interface NativeRuntime {
 readonly decision: Pick<import("../runtime/decision.js").DecisionModels,"snapshot"|"save">;
 readonly uiSessionId:string;
 readonly tracer:{start(name:string,type:"span"|"agent"|"generation"|"tool",context?:TraceContext,attributes?:Record<string,unknown>):{end(attributes?:Record<string,unknown>):void}};
 readonly agent:NativeAgentRuntime;
 readonly schedule:NativeScheduleRuntime;
 readonly proactive:NativeProactiveRuntime;
 readonly home:NativeHomeController;
 readonly body:NativeBodyRuntime;
 readonly wakeOrientation:{setEnabled(enabled:boolean):void;isEnabled():boolean;isTurning():boolean;onWakeDetected(event:{readonly wakeWord:string;readonly wakeDoa?:unknown;readonly detectedAtMs?:number}):void;preempt(reason?:string):Promise<void>};
 readonly plugins:NativePluginController;
 readonly github:NativeGitHubCredentials;
 readonly workItems:NativeWorkItems;
 readonly updates:NativeAppUpdates;
 readonly traceExport:NativeTraceExporter;
 readonly memoryStateDirectory:string;
 voiceAmbientContext(tasks?:readonly VoiceTaskStatusSnapshot[]):string;
 decideVoiceExpressionWithJev(input:{readonly mood:string;readonly criteria:Record<string,string>}):Promise<string|undefined>;
 completeSidecarSmallLlm(request:{readonly systemPrompt:string;readonly prompt:string;readonly maxTokens?:number;readonly signal?:AbortSignal}):Promise<string>;
 checkAllUpdates(options?:{readonly manual?:boolean}):Promise<{readonly app:AppUpdateSnapshot;readonly pluginError?:PluginFailure}>;
 redactSecrets(text:string):string;
 emergencyStop(reason?:"user_stop"|"undocked"|"lease_expired"):Promise<void>;
 cancelForeground(taskId?:string,reason?:string):Promise<{state:string;runtimeExited:boolean;confirmed:boolean}>;
 close():Promise<void>;
}
export const FACE_EXPRESSION_IDS: readonly ["neutral","listening","thinking","speaking","curious","sleeping","alarmed","wake_spark","aha_eureka","confused","interrupted","wave_bye","happy_squint","laughing","wink","love_eyes","shy_blush","starry_eyed","smug_proud","kitty_playful","touched_warm","kissy","excited_bounce","zen_content","pouty","sad_droop","teary_cry","grumpy_puff","angry_glare","speechless","side_eye","shocked","dizzy_spiral","nervous_sweat","mischievous","relieved_sigh","sleepy_drowsy","yawning","deep_snore","coffee_sip","munching","sipping_straw","music_vibe","focus_glasses","reading_scan","pomodoro_timer","celebrate_party","bored_sigh","coding_terminal","searching_radar","approval_ask","task_verified","task_warning","memory_recall","memory_saved","sync_pulse","privacy_shield","rate_limited","offline_lost","night_watch","dock_snap","undock_float","drive_forward","turn_peek","head_up_sky","head_down_floor","charging_pulse","low_battery","fill_light_glow","home_command","weather_sunny","weather_rain_chill"];
export type CanonicalFaceExpression = (typeof FACE_EXPRESSION_IDS)[number];
export const AUTONOMOUS_VOICE_EXPRESSIONS: readonly CanonicalFaceExpression[];
export function isAutonomousVoiceExpression(value:unknown):value is CanonicalFaceExpression;
export type PluginFaceExpressionId = \`plugin:\${string}:\${string}\`;
export type FaceExpression = CanonicalFaceExpression | PluginFaceExpressionId;
export const FACE_PRIORITY: {readonly SYSTEM_CRITICAL:0;readonly DOCK_TRANSIENT:1;readonly PLUGIN_FOREGROUND:2;readonly CONVERSATIONAL:3;readonly PLUGIN_BACKGROUND:4;readonly DEFAULT_IDLE:5};
export type FacePriorityLevel = 0|1|2|3|4|5;
export interface FaceLayerLease {setExpression(expression:FaceExpression|null):void;setGaze(gaze:{x:number;y:number}|null):void;triggerBlink():void;release():void}
export function isFaceExpression(value:unknown):value is FaceExpression;
export function getFaceExpressionBehavior(expression:FaceExpression):{closedRest:boolean;allowsBlink:boolean;allowsAudioResonance:boolean};
export interface FaceState {expression:FaceExpression;gaze:{x:number;y:number};blinkProgress:number;waveformBars:number[]}
export class RobotFaceController {
 constructor(options?:{onStateChange?:()=>void;onPluginLayersChange?:()=>void});getState():FaceState;getPluginLayerSummary():{foreground:{expression:FaceExpression|null;gaze:{x:number;y:number}|null};background:{expression:FaceExpression|null;gaze:{x:number;y:number}|null}};attachRecipeSyncBridge(bridge:((id:PluginFaceExpressionId,recipe:Record<string,unknown>|null)=>void)|undefined):void;registerDynamicExpression(id:PluginFaceExpressionId,recipe:Record<string,unknown>,behavior?:Partial<{closedRest:boolean;allowsBlink:boolean;allowsAudioResonance:boolean}>):()=>void;acquireLayerLease(priority:FacePriorityLevel,initial?:{expression?:FaceExpression|null;gaze?:{x:number;y:number}|null}):FaceLayerLease;setHostPresence(presence:{systemCritical?:FaceExpression|null;dockTransient?:FaceExpression|null;conversational?:FaceExpression|null;idle?:FaceExpression}):void;setExpression(value:FaceExpression):void;setGaze(x:number,y:number):void;updateAudioLevel(rms:number):void;triggerBlink():void;dispose():void;
}
export function verifyEd25519Signature(message:Uint8Array,signature:Uint8Array,publicKey32:Uint8Array):boolean;
export function verifyNshPackage(rawArchive:string|Uint8Array|{readonly format:"nshpkg-v1";readonly manifest:PluginManifest;readonly runtimeEntry:string;readonly uiEntry?:string;readonly sha256:string;readonly keyId:string;readonly signature:string},options:{readonly trustedKeys:Readonly<Record<string,string|Uint8Array>>;readonly hostApiVersion?:number}):{readonly manifest:PluginManifest;readonly runtimeEntry:string;readonly uiEntry?:string;readonly sha256:string;readonly keyId:string};
export { RuntimeClient, connectRuntimeClient, type NativeRuntimeHostPort, type RuntimeClientUiHandlers } from "../runtime/client/runtime-client.js";
export { createRemoteRuntimeBridge, type RemoteRuntimeBridge, type RemoteProjectionState } from "../runtime/client/remote-runtime-adapter.js";
export type { RuntimeDeltaEvent, RuntimeHealthSnapshot, RuntimeHydrationPayload, RuntimeUiRequest, InstalledPluginUiEntry } from "../runtime/rpc/protocol.js";
export function openRuntime(host:{hasDevelopmentPlugins?():boolean;bundledDevelopmentPluginCatalog?():string|null|undefined;developmentPluginCatalog?():Promise<string>;stageDevelopmentPlugin?(digest:string,tool:boolean):Promise<void>;request(raw:string):string;begin(kind:string,raw:string):string;wait(ticket:string):Promise<string>;close():void},vault:{get(key:string):string;set(key:string,value:string):void;remove(key:string):void},options?:{preparePluginUi?:(id:string,factory?:(translations:object)=>{readonly pluginId:string})=>()=>void;connect?:(url:string,options?:{headers?:Record<string,string>})=>Promise<PluginWebSocketConnection>;platform?:string}):Promise<NativeRuntime>;
`,
  );
  await writeGenerated(
    resolve(root, "generated/looi-ui-shared.d.ts"),
    `export * from "./looi-runtime.js";\n`,
  );
  if (compiler && workerCompiler && uiSharedCompiler) {
    await Promise.all([compiler.watch(), workerCompiler.watch(), uiSharedCompiler.watch()]);
    return {
      async dispose() {
        await Promise.all([compiler.dispose(), workerCompiler.dispose(), uiSharedCompiler.dispose()]);
      },
    };
  }
  return compiler;
}
