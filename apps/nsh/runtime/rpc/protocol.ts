/**
 * Strongly-typed RPC and frame-coalesced event protocol between UI VM #1 (`RuntimeClient`)
 * and the isolated process-global Runtime VM #2 (`WorkerRuntimeServer`).
 */

import type { RobotFaceController, PluginFaceExpressionId, FaceExpressionBehavior } from "@super-looi/runtime/face";
import type { MediaPlaybackPresence } from "../plugins/contracts.js";
import type { IuiAvailableEvent } from "../intelligent-ui/protocol.js";
import type { VoiceConversationMessage, VoiceConversationSnapshot } from "../voice/types.js";

export type PluginFaceLease = ReturnType<RobotFaceController["getPluginLayerSummary"]>;
export interface PluginFaceRecipe {
  readonly id: PluginFaceExpressionId;
  readonly recipe: Record<string, unknown>;
  readonly behavior: FaceExpressionBehavior;
}

export interface RuntimeUiRequest {
  readonly id: string;
  readonly method:
    | "ui.openUrl"
    | "ui.oauthSafari.open"
    | "ui.oauthSafari.close"
    | "ui.miotBrowser.open"
    | "ui.miotBrowser.status"
    | "ui.miotBrowser.isPresented"
    | "ui.miotBrowser.takeCallback"
    | "ui.miotBrowser.cancel";
  readonly payload: Record<string, unknown>;
}

export interface RuntimeHealthSnapshot {
  readonly status: "idle" | "starting" | "running" | "stopping" | "stopped" | "crashed";
  readonly alive: boolean;
  readonly restarts: number;
  readonly subscribers: number;
  readonly lastError?: string | null;
}

export interface InstalledPluginUiEntry {
  readonly id: string;
  readonly digest: string;
}

export type RuntimeDeltaEvent =
  | { readonly type: "runtime.ready"; readonly uiSessionId: string; readonly installedPluginUis: InstalledPluginUiEntry[] }
  | { readonly type: "runtime.crashed"; readonly reason: string; readonly restarts: number }
  | { readonly type: "runtime.events_lagged"; readonly skipped: number }
  | { readonly type: "tasks.activity"; readonly historyChanged: boolean; readonly activeTasks: unknown[]; readonly page?: unknown; readonly selectedTask?: unknown }
  | { readonly type: "tasks.shell"; readonly event: unknown }
  | { readonly type: "tasks.step"; readonly taskId: string; readonly event: unknown }
  | { readonly type: "tasks.interaction"; readonly source: "foreground" | "schedule"; readonly taskId: string; readonly interaction: unknown; readonly ruleId?: string; readonly ruleTitle?: string; readonly runId?: string }
  | { readonly type: "tasks.interaction_resolved"; readonly taskId: string; readonly requestId: string }
  | { readonly type: "plugins.state_changed"; readonly snapshots: unknown[]; readonly permissions: unknown[]; readonly activeStage: unknown; readonly resumableStage: unknown }
  | { readonly type: "plugins.ui_mounted"; readonly pluginId: string; readonly digest: string }
  | { readonly type: "plugins.ui_unmounted"; readonly pluginId: string }
  | { readonly type: "workItems.changed"; readonly items: unknown[]; readonly selected?: unknown }
  | { readonly type: "schedule.changed"; readonly snapshot: unknown; readonly exactAlarm: unknown }
  | { readonly type: "schedule.toast"; readonly message: string }
  | { readonly type: "home.changed"; readonly configuration: unknown; readonly connection: unknown; readonly dashboard?: unknown }
  | { readonly type: "body.changed"; readonly configuration: unknown; readonly status: unknown }
  | { readonly type: "body.dock_changed"; readonly docked: boolean }
  | { readonly type: "voice.state"; readonly state: unknown; readonly config?: unknown }
  | { readonly type: "voice.conversation"; readonly conversationId: string; readonly messages: readonly VoiceConversationMessage[] }
  | { readonly type: "voice.audio_level"; readonly level: number }
  | { readonly type: "voice.cascaded_models"; readonly snapshot: unknown; readonly config: unknown }
  | { readonly type: "voice.cascaded_stage"; readonly stage: unknown }
  | { readonly type: "voice.expression"; readonly request: unknown }
  | { readonly type: "voice.user_speech_started"; readonly interruptedSpeaking: boolean }
  | { readonly type: "voice.session_ended" }
  | { readonly type: "llm.catalog"; readonly snapshot: unknown }
  | { readonly type: "llm.oauth_event"; readonly event: unknown }
  | { readonly type: "decision.changed"; readonly snapshot: unknown }
  | { readonly type: "updates.changed"; readonly snapshot: unknown }
  | { readonly type: "video.changed"; readonly login: unknown; readonly auth: unknown }
  | { readonly type: "face.recipe_register"; readonly pluginId: string; readonly recipe: PluginFaceRecipe }
  | { readonly type: "face.recipe_clear"; readonly pluginId: string; readonly expressionId?: string }
  | { readonly type: "media.presence"; readonly presence: MediaPlaybackPresence | null }
  | { readonly type: "face.plugin_lease"; readonly lease: PluginFaceLease }
  | { readonly type: "proactive.visual"; readonly title: string; readonly body: string }
  | { readonly type: "localTts.changed"; readonly snapshot: unknown }
  | { readonly type: "ui.notify"; readonly message: string }
  | { readonly type: "ui.open_url"; readonly url: string }
  | IuiAvailableEvent;

export interface RuntimeHydrationPayload {
  readonly uiSessionId: string;
  readonly watchesDevelopmentPackages: boolean;
  readonly installedPluginUis: InstalledPluginUiEntry[];
  readonly plugins: unknown[];
  readonly pluginPermissions?: unknown[];
  readonly activeStage: unknown;
  readonly resumableStage: unknown;
  readonly llmCatalog: unknown;
  readonly decision: unknown;
  readonly memoryDream: unknown;
  readonly activeTasks: unknown[];
  readonly taskPage: unknown;
  readonly workItems: unknown[];
  readonly schedule: unknown;
  readonly scheduleExactAlarm: unknown;
  readonly pendingInteractions: unknown[];
  readonly homeConfiguration: unknown;
  readonly homeConnection: unknown;
  readonly homeDashboard: unknown;
  readonly bodyConfiguration: unknown;
  readonly bodyStatus: unknown;
  readonly voiceState: unknown;
  readonly voiceConversation?: VoiceConversationSnapshot;
  readonly voiceConfig: unknown;
  readonly localTts?: unknown;
  readonly cascadedConfig: unknown;
  readonly cascadedModels: unknown;
  readonly mediaPlayback?: MediaPlaybackPresence | null;
  readonly appUpdate: unknown;
  readonly pluginFaceLease?: PluginFaceLease;
  readonly pluginFaceRecipes?: readonly PluginFaceRecipe[];
  readonly videoLogin: unknown;
  readonly videoAuth: unknown;
  readonly systemPermissions: {
    readonly calendar: string;
    readonly notification: string;
    readonly camera: string;
  };
  readonly toolInventory: {
    readonly voice: unknown[];
    readonly foreground: unknown[];
    readonly background: unknown[];
  };
}
