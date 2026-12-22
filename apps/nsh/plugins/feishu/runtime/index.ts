import fs from "node:fs";
import path from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  compile,
  int,
  obj,
  oneOf,
  opt,
  str,
  type CoercingValidator,
  type Schema,
} from "@earendil-works/pi-schema";
import type {
  PluginContext,
  PluginDefinition,
  PluginRuntime,
  PluginStorage,
  PluginTraceContext,
} from "../../../runtime/plugins/contracts.js";
import { extractPluginFailure, PluginKernelError } from "../../../runtime/plugins/errors.js";
import type {
  FeishuConnectionState,
  FeishuConnectorService,
  FeishuDomain,
  FeishuPluginCommand,
  FeishuPluginState,
  FeishuReceiveIdType,
  FeishuRecentMessage,
  FeishuTestTargetSource,
  FeishuVoiceAlertConfig,
} from "../contracts.js";
import { FEISHU_CONNECTOR_SERVICE_ID, FEISHU_PLUGIN_ID, feishuManifest } from "../manifest.js";
import { feishuAppPermission, feishuPermissionRequest } from "./permissions.js";
import type { PluginPermissionRequest } from "../../../runtime/plugins/shared-types.js";
import {
  FeishuClient,
  resolveFeishuBaseUrl,
  type FeishuBotInfo,
  type FeishuRequestGuard,
} from "./client.js";
import { exchangeFeishuUserOAuthCode, refreshFeishuUserOAuthToken } from "./user-oauth.js";
import {
  buildMarkdownCardContent,
  chatIdToSessionId,
  downloadAndPersistAttachments,
  inferFeishuFileType,
  parseInboundFeishuEvent,
  sanitizeFsSegment,
  splitFeishuText,
  type ParsedInboundFeishuMessage,
} from "./message-codec.js";
import { DEFAULT_FEISHU_VOICE_ALERT_PROMPT, evaluateFeishuVoiceAlert } from "./voice-alert.js";
import { FeishuRegistrationRunner } from "./registration.js";
import { FeishuLongConnection } from "./ws-connection.js";
import {
  LARK_CLI_VERSION,
  syncFeishuCli,
  type FeishuCliAccount,
  type FeishuCliSyncOptions,
} from "./guest-cli.js";

const SKILL_MARKDOWN = `---
name: feishu
description: Read Feishu or Lark as the connected bot using lark-cli in the App Linux shell.
---
For background tasks, run \`lark-cli\` with the bash tool. The plugin configures bot identity automatically.
Use \`lark-cli im +chat-messages-list --as bot --chat-id CHAT_ID --page-size 50 --format json\` for history.
Use \`lark-cli im --help\` for chat and attachment commands, and \`lark-cli --help\` for other domains.
Save downloaded files under /workspace. For outbound messages use the plugin sender:
- \`feishu_send_message\`: Unified outbound sender. Supports \`receiveId\` (\`receiveIdType\` defaults to \`chat_id\`) or \`replyToMessageId\`, plus \`text\`, \`markdown\` (renders rich card), \`imagePath\` (auto-uploads local image), or \`filePath\` (auto-uploads local file).

Rules:
- Respect approval results cleanly: if \`feishu_send_message\` is blocked because the App's Task Approval Mode is \`ask\`, inform the user without retrying blindly.
- Never alter or fabricate \`chat_id\`, \`open_id\`, or \`message_id\`; always surface exact failure \`stage\`, \`code\`, and \`reason\` on errors.
`;

const STORAGE_KEYS = {
  domain: "domain",
  appId: "appId",
  botName: "botName",
  botOpenId: "botOpenId",
  installerOpenId: "installerOpenId",
  receiveMessagesConfig: "receiveMessagesConfig",
  voiceAlertEnabled: "voiceAlertEnabled",
  voiceAlertPrompt: "voiceAlertPrompt",
  chatSessionSeq: "chatSessionSeq",
  recentMessages: "recentMessages",
} as const;

interface StoredReceiveMessagesConfig {
  readonly domain: FeishuDomain;
  readonly appId: string;
  readonly enabled: boolean;
}

const SECRET_KEYS = {
  appSecret: "appSecret",
} as const;

const MAX_RECENT_MESSAGES = 30;
const MAX_BOT_QUEUE = 20;
const MAX_VOICE_ALERT_QUEUE = 10;
const CHAT_LIST_CACHE_TTL_MS = 60_000;
const DEFAULT_FEISHU_TEST_MESSAGE = "你好，这是来自 LOOI 的飞书测试消息";

const inboxSchema = obj({
  chatId: opt(str({ description: "只查看指定飞书会话的本地记录" })),
  pageSize: opt(int({ minimum: 1, maximum: MAX_RECENT_MESSAGES, description: "返回的最近记录数，默认 20 条" })),
});

const sendMessageSchema = obj({
  receiveId: opt(str({ description: "Target chat_id, open_id, user_id, or email (required unless replyToMessageId is set)" })),
  receiveIdType: opt({
    ...oneOf(["chat_id", "open_id", "user_id", "email"] as const, { description: "Type of receiveId (defaults to chat_id)" }),
    type: "string",
  } as Schema<"chat_id" | "open_id" | "user_id" | "email">),
  replyToMessageId: opt(str({ description: "Existing message_id to reply to instead of sending a new message" })),
  text: opt(str({ description: "Plain text body (auto-chunked if >3500 chars)" })),
  markdown: opt(str({ description: "Rich Markdown card body" })),
  title: opt(str({ description: "Optional card header title when markdown is used" })),
  imagePath: opt(str({ description: "Local file path of image to upload and send" })),
  filePath: opt(str({ description: "Local file path of file to upload and send" })),
});

const inboxValidator = compile(inboxSchema, { coerce: true });
const sendMessageValidator = compile(sendMessageSchema, { coerce: true });

function validateVoiceToolArgs<T>(
  validator: CoercingValidator<T>,
  params: unknown,
  stage: string,
): T {
  const res = validator.parse(params ?? {});
  if (!res.ok) {
    const detail = res.errors.map((e) => `${e.path || "<root>"}: ${e.message}`).join("; ");
    throw new PluginKernelError({
      stage,
      code: "ERR_FEISHU_INVALID_ARGUMENT",
      pluginId: FEISHU_PLUGIN_ID,
      reason: `Invalid tool arguments: ${detail}`,
    });
  }
  return res.value;
}

const jsonResult = (value: unknown, isError = false) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  details: value,
  isError,
});

function readStoredRecentMessages(storage: PluginStorage): FeishuRecentMessage[] {
  const raw = storage.get<unknown>(STORAGE_KEYS.recentMessages);
  if (!Array.isArray(raw)) return [];
  return raw.slice(-MAX_RECENT_MESSAGES) as FeishuRecentMessage[];
}

function readStoredDomain(storage: PluginStorage): FeishuDomain {
  return storage.get<string>(STORAGE_KEYS.domain) === "lark" ? "lark" : "feishu";
}

function readStoredReceiveMessagesConfig(
  storage: PluginStorage,
): StoredReceiveMessagesConfig | undefined | null {
  const raw = storage.get<unknown>(STORAGE_KEYS.receiveMessagesConfig);
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (
    typeof raw === "object" &&
    !Array.isArray(raw) &&
    ((raw as Record<string, unknown>).domain === "feishu" ||
      (raw as Record<string, unknown>).domain === "lark") &&
    typeof (raw as Record<string, unknown>).appId === "string" &&
    typeof (raw as Record<string, unknown>).enabled === "boolean"
  ) {
    const rec = raw as { domain: FeishuDomain; appId: string; enabled: boolean };
    return {
      domain: rec.domain,
      appId: rec.appId.trim(),
      enabled: rec.enabled,
    };
  }
  return null;
}

function readStoredVoiceAlert(storage: PluginStorage): FeishuVoiceAlertConfig {
  const enabledRaw = storage.get<unknown>(STORAGE_KEYS.voiceAlertEnabled);
  const promptRaw = storage.get<unknown>(STORAGE_KEYS.voiceAlertPrompt);
  return {
    enabled: typeof enabledRaw === "boolean" ? enabledRaw : true,
    prompt:
      typeof promptRaw === "string" && promptRaw.trim()
        ? promptRaw
        : DEFAULT_FEISHU_VOICE_ALERT_PROMPT,
  };
}

function readRecentP2pChatId(recentMessages: readonly FeishuRecentMessage[]): string | undefined {
  for (let i = recentMessages.length - 1; i >= 0; i--) {
    const msg = recentMessages[i];
    if (
      msg &&
      msg.direction === "inbound" &&
      msg.chatType === "p2p" &&
      msg.chatId &&
      msg.chatId !== "reply"
    ) {
      return msg.chatId;
    }
  }
  return undefined;
}

function resolveTestTargetSource(
  installerOpenId: string,
  recentMessages: readonly FeishuRecentMessage[],
): FeishuTestTargetSource | undefined {
  if (installerOpenId.trim()) {
    return "bound_user";
  }
  if (readRecentP2pChatId(recentMessages)) {
    return "recent_p2p";
  }
  return undefined;
}

function readInitialFeishuState(storage: PluginStorage): FeishuPluginState {
  const appId = storage.get<string>(STORAGE_KEYS.appId) ?? "";
  const botName = storage.get<string>(STORAGE_KEYS.botName);
  const botOpenId = storage.get<string>(STORAGE_KEYS.botOpenId);
  const installerOpenId = (storage.get<string>(STORAGE_KEYS.installerOpenId) ?? "").trim();
  const recentMessages = readStoredRecentMessages(storage);
  const testTargetSource = resolveTestTargetSource(installerOpenId, recentMessages);
  return {
    domain: readStoredDomain(storage),
    appId,
    hasAppSecret: false,
    receiveMessages: false,
    connectionState: "unconfigured",
    ...(botName ? { botName } : {}),
    ...(botOpenId ? { botOpenId } : {}),
    ...(testTargetSource ? { testTargetSource } : {}),
    pendingBotTasks: 0,
    voiceAlert: readStoredVoiceAlert(storage),
    recentMessages,
  };
}

export interface FeishuPluginOptions {
  syncCli?: typeof syncFeishuCli;
  fetcher?: typeof fetch;
  now?: () => number;
  registrationPollDelayMs?: (intervalSec: number) => number;
}

export function feishuDefinition(
  options: FeishuPluginOptions = {},
): PluginDefinition<FeishuPluginState, FeishuPluginCommand> {
  return {
    manifest: feishuManifest,
    uninstall: async () => {
      await (options.syncCli ?? syncFeishuCli)("disable");
    },
    initialState: (storage) => readInitialFeishuState(storage),
    create: (context) => new FeishuPlugin(context, options),
  };
}

export class FeishuPlugin implements PluginRuntime<FeishuPluginCommand, FeishuPluginState> {
  private readonly permissionStages = new Set<string>();
  private readonly now: () => number;
  private readonly skillPath: string;
  private activeBotTurn?: { sessionId: string; message: ParsedInboundFeishuMessage };
  private readonly activeAbortControllers = new Set<AbortController>();
  private readonly chatSessionSeq: Record<string, number>;
  private readonly chatNameCache = new Map<string, string>();
  private readonly identityListeners = new Set<() => void>();

  private client?: FeishuClient;
  private ws?: FeishuLongConnection;
  private readonly registrationRunner: FeishuRegistrationRunner;
  private cliAbortController?: AbortController;
  private stopped = false;
  private connectEpoch = 0;
  private inboundEpoch = 0;
  private lastChatListFetchMs = 0;
  private lifecycleQueue: Promise<void> = Promise.resolve();

  private botQueueChain: Promise<void> = Promise.resolve();
  private botQueueDepth = 0;

  private voiceAlertChain: Promise<void> = Promise.resolve();
  private voiceAlertQueueDepth = 0;

  constructor(
    private readonly ctx: PluginContext<FeishuPluginState>,
    private readonly options: FeishuPluginOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());

    const storedSeq = ctx.storage.get<Record<string, number>>(STORAGE_KEYS.chatSessionSeq);
    this.chatSessionSeq = storedSeq && typeof storedSeq === "object" ? { ...storedSeq } : {};

    const skillDir = path.join(ctx.paths.dataDir, "skill");
    fs.mkdirSync(skillDir, { recursive: true });
    this.skillPath = path.join(skillDir, "SKILL.md");
    fs.writeFileSync(this.skillPath, SKILL_MARKDOWN);

    let hasAppSecret = false;
    try {
      hasAppSecret = Boolean(this.readAppSecret());
    } catch {
      hasAppSecret = false;
    }
    // Migrate legacy complete bindings once before any new credential write can overwrite identity.
    const receiveMessages = hasAppSecret
      ? this.resolveReceiveMessagesOnStartup(readStoredDomain(ctx.storage), this.readAppId(), hasAppSecret)
      : false;
    this.updateState((prev) => ({
      ...prev,
      hasAppSecret,
      receiveMessages,
    }));

    this.registrationRunner = new FeishuRegistrationRunner({
      scope: this.ctx.scope,
      fetcher: this.options.fetcher,
      now: this.now,
      pollDelayMsOverride: this.options.registrationPollDelayMs,
      onStateChange: (registration) => {
        if (this.stopped && registration !== undefined) {
          return;
        }
        this.updateState((prev) => ({
          ...prev,
          registration,
        }));
        if (
          registration?.status === "starting" ||
          registration?.status === "pending" ||
          registration?.status === "succeeded"
        ) {
          this.ctx.setLastError(undefined);
        } else if (registration?.error) {
          this.ctx.setLastError(registration.error);
        }
      },
      onAuthorized: async ({ domain, appId, appSecret, installerOpenId }, isCurrent) => {
        await this.enqueueLifecycle(async () => {
          if (!isCurrent() || this.stopped || !this.ctx.scope.active) {
            return;
          }
          if (!this.ctx.secrets) {
            const failure = new PluginKernelError({
              stage: "feishu.registration.save",
              code: "ERR_FEISHU_SECRETS_UNAVAILABLE",
              pluginId: FEISHU_PLUGIN_ID,
              reason: "Host credential vault capability (storage.secrets) is unavailable",
            }).toFailure();
            this.ctx.setLastError(failure);
            this.updateState((prev) => ({
              ...prev,
              registration: {
                status: "error",
                domain,
                error: failure,
              },
            }));
            return;
          }
          // Write the new secret BEFORE invalidating the running connection so a vault error leaves it intact.
          this.ctx.secrets.set(SECRET_KEYS.appSecret, appSecret);
          this.clearPermissionPrompts();
          this.invalidateInboundPipeline("Credentials rebound via QR");
          this.connectEpoch += 1;
          if (this.ws) {
            await this.ws.stop("configured_idle");
            this.ws = undefined;
          }
          const previousAppId = this.readAppId();
          if (previousAppId) await (this.options.syncCli ?? syncFeishuCli)("clear");
          const appChanged = Boolean(previousAppId && previousAppId !== appId);
          const normalizedInstallerOpenId = installerOpenId?.trim() ?? "";
          this.ctx.storage.set(STORAGE_KEYS.domain, domain);
          this.ctx.storage.set(STORAGE_KEYS.appId, appId);
          this.writeReceiveMessagesConfig(domain, appId, false);
          this.ctx.storage.delete(STORAGE_KEYS.botName);
          this.ctx.storage.delete(STORAGE_KEYS.botOpenId);
          if (appChanged) {
            for (const key of Object.keys(this.chatSessionSeq)) {
              delete this.chatSessionSeq[key];
            }
            this.ctx.storage.delete(STORAGE_KEYS.chatSessionSeq);
            this.ctx.storage.delete(STORAGE_KEYS.recentMessages);
          }
          if (normalizedInstallerOpenId) {
            this.ctx.storage.set(STORAGE_KEYS.installerOpenId, normalizedInstallerOpenId);
          } else {
            this.ctx.storage.delete(STORAGE_KEYS.installerOpenId);
          }
          this.client = undefined;
          this.chatNameCache.clear();
          this.lastChatListFetchMs = 0;
          this.ctx.setLastError(undefined);
          this.updateState((prev) => {
            const nextRecent = appChanged ? [] : prev.recentMessages;
            return {
              ...prev,
              domain,
              appId,
              hasAppSecret: true,
              receiveMessages: false,
              connectedAt: undefined,
              pendingBotTasks: 0,
              botName: undefined,
              botOpenId: undefined,
              recentMessages: nextRecent,
              testTargetSource: resolveTestTargetSource(normalizedInstallerOpenId, nextRecent),
              lastTestResult: undefined,
              registration: {
                status: "succeeded",
                domain,
                completedAt: new Date(this.now()).toISOString(),
              },
            };
          });
          await this.connectConfigured();
        });
      },
    });

    this.registerAiAndServices();
    this.ctx.onAppForegroundChange((active) => {
      this.ws?.notifyForegroundActive(active);
      this.registrationRunner.notifyForegroundActive(active);
    }, this.ctx.scope);
  }

  private readAppId(): string {
    return (this.ctx.storage.get<string>(STORAGE_KEYS.appId) ?? "").trim();
  }

  private readAppSecret(): string {
    return (this.ctx.secrets?.get(SECRET_KEYS.appSecret) ?? "").trim();
  }

  private readInstallerOpenId(): string {
    return (this.ctx.storage.get<string>(STORAGE_KEYS.installerOpenId) ?? "").trim();
  }

  private writeReceiveMessagesConfig(domain: FeishuDomain, appId: string, enabled: boolean): void {
    this.ctx.storage.set(STORAGE_KEYS.receiveMessagesConfig, {
      domain,
      appId: appId.trim(),
      enabled,
    } satisfies StoredReceiveMessagesConfig);
  }

  private resolveReceiveMessagesOnStartup(
    domain: FeishuDomain,
    appId: string,
    hasAppSecret: boolean,
  ): boolean {
    const trimmedAppId = appId.trim();
    const stored = readStoredReceiveMessagesConfig(this.ctx.storage);
    if (stored === undefined) {
      if (trimmedAppId && hasAppSecret) {
        this.writeReceiveMessagesConfig(domain, trimmedAppId, true);
        return true;
      }
      return false;
    }
    if (stored === null) {
      return false;
    }
    return stored.domain === domain && stored.appId === trimmedAppId && stored.enabled;
  }

  private isInboundEpochCurrent(inboundEpoch: number): boolean {
    return (
      !this.stopped &&
      this.ctx.scope.active &&
      inboundEpoch === this.inboundEpoch &&
      this.ctx.getState().receiveMessages
    );
  }

  private createInboundGuard(inboundEpoch: number, signal?: AbortSignal): FeishuRequestGuard {
    return {
      ...(signal ? { signal } : {}),
      shouldContinue: () => this.isInboundEpochCurrent(inboundEpoch),
    };
  }

  private assertGuardAllowed(stage: string, guard?: FeishuRequestGuard): void {
    if (guard?.signal?.aborted || (guard?.shouldContinue && !guard.shouldContinue())) {
      throw new PluginKernelError({
        stage,
        code: "ERR_FEISHU_REQUEST_ABORTED",
        pluginId: FEISHU_PLUGIN_ID,
        reason: "Feishu inbound request cancelled before dispatch",
      });
    }
  }

  private invalidateInboundPipeline(reason: string): void {
    this.inboundEpoch += 1;
    this.activeBotTurn = undefined;
    for (const controller of this.activeAbortControllers) {
      controller.abort(new Error(reason));
    }
    this.activeAbortControllers.clear();
  }

  private resolveTestTarget():
    | { receiveId: string; receiveIdType: FeishuReceiveIdType; source: FeishuTestTargetSource }
    | undefined {
    const installerOpenId = this.readInstallerOpenId();
    if (installerOpenId) {
      return {
        receiveId: installerOpenId,
        receiveIdType: "open_id",
        source: "bound_user",
      };
    }
    const recentChatId = readRecentP2pChatId(this.ctx.getState().recentMessages);
    if (recentChatId) {
      return {
        receiveId: recentChatId,
        receiveIdType: "chat_id",
        source: "recent_p2p",
      };
    }
    return undefined;
  }

  private async refreshChatNamesIfNeeded(
    client: FeishuClient,
    requiredChatId?: string,
  ): Promise<void> {
    if (this.stopped || !this.ctx.scope.active || this.client !== client) return;
    if (requiredChatId && this.chatNameCache.has(requiredChatId)) return;
    const nowMs = this.now();
    if (this.lastChatListFetchMs > 0 && nowMs - this.lastChatListFetchMs < CHAT_LIST_CACHE_TTL_MS) {
      return;
    }
    this.lastChatListFetchMs = nowMs;

    try {
      const page = await client.listChats({ pageSize: 100 });
      if (this.stopped || !this.ctx.scope.active || this.client !== client) return;
      let updatedCache = false;
      for (const item of page.items) {
        const trimmedName = item.name?.trim();
        if (item.chatId && trimmedName && trimmedName !== item.chatId) {
          this.chatNameCache.set(item.chatId, trimmedName);
          updatedCache = true;
        }
      }
      if (!updatedCache) return;

      const currentRecent = this.ctx.getState().recentMessages;
      let changed = false;
      const patchedRecent = currentRecent.map((msg) => {
        if (msg.chatName || !msg.chatId) return msg;
        const resolvedName = this.chatNameCache.get(msg.chatId);
        if (!resolvedName) return msg;
        changed = true;
        return { ...msg, chatName: resolvedName };
      });
      if (changed) {
        this.ctx.storage.set(STORAGE_KEYS.recentMessages, patchedRecent);
        this.updateState((prev) => ({
          ...prev,
          recentMessages: patchedRecent,
        }));
      }
    } catch (error) {
      const failure = extractPluginFailure(error, "feishu.api.list_chats", "ERR_FEISHU_LIST_CHATS");
      console.error("Feishu chat name refresh failed", failure);
    }
  }

  private updateState(updater: (prev: FeishuPluginState) => FeishuPluginState): FeishuPluginState {
    let nextState!: FeishuPluginState;
    this.ctx.setState((prev) => {
      nextState = updater(prev);
      return nextState;
    });
    return nextState;
  }

  private recordMessage(msg: FeishuRecentMessage): void {
    const nextList = [...this.ctx.getState().recentMessages, msg].slice(-MAX_RECENT_MESSAGES);
    this.ctx.storage.set(STORAGE_KEYS.recentMessages, nextList);
    const testTargetSource = resolveTestTargetSource(this.readInstallerOpenId(), nextList);
    this.updateState((prev) => ({
      ...prev,
      recentMessages: nextList,
      testTargetSource,
    }));
  }

  readonly guestCommand = {
    executable: "lark-cli",
    onResult: (command: string, error?: Record<string, unknown>) => {
      const stage = `feishu.cli.${command}`;
      if (!error) {
        this.reportPermission(stage);
        return;
      }
      const code = typeof error.code === "number" ? error.code : undefined;
      const msg = typeof error.message === "string" ? error.message : undefined;
      const scopes: string[] = Array.isArray(error.missing_scopes)
        ? error.missing_scopes.filter((item): item is string => typeof item === "string" && item.length > 0)
        : [];
      const appId = this.readAppId();
      const baseUrl = resolveFeishuBaseUrl(readStoredDomain(this.ctx.storage));
      const missingBotScopes = error.subtype === "missing_scope" && error.identity === "bot" && scopes.length > 0;
      const request = missingBotScopes
        ? feishuAppPermission(appId, baseUrl, stage, [...new Set(scopes)].sort(), msg)
        : feishuPermissionRequest(appId, baseUrl, stage, {
          code, msg, data: { challenge_url: error.challenge_url }, error: { permission_violations: scopes.map(subject => ({ subject })) },
        });
      if (request) {
        this.ctx.setLastError({ stage, code: code ?? String(error.subtype), reason: msg || stage });
        this.reportPermission(stage, request);
      }
    },
  };

  private reportPermission(operation: string, request?: PluginPermissionRequest): void {
    if (this.stopped || !this.ctx.scope.active) return;
    if (request) this.permissionStages.add(operation);
    else if (!this.permissionStages.delete(operation)) return;
    this.ctx.publish({ type: "permission_changed", pluginId: FEISHU_PLUGIN_ID, operation, request });
  }

  private clearPermissionPrompts(): void {
    for (const operation of this.permissionStages) {
      this.ctx.publish({ type: "permission_changed", pluginId: FEISHU_PLUGIN_ID, operation });
    }
    this.permissionStages.clear();
  }

  private createClient(appId: string, appSecret: string, domain: FeishuDomain): FeishuClient {
    return new FeishuClient({
      appId,
      appSecret,
      domain,
      fetcher: this.options.fetcher,
      now: this.now,
      onPermission: (operation, request) => {
        if (this.stopped || !this.ctx.scope.active || appId !== this.readAppId() || domain !== readStoredDomain(this.ctx.storage)) return;
        this.reportPermission(operation, request);
      },
    });
  }

  private requireConfiguredClient(stage: string): FeishuClient {
    if (this.client) return this.client;
    const appId = this.readAppId();
    const appSecret = this.readAppSecret();
    if (!appId || !appSecret) {
      throw new PluginKernelError({
        stage,
        code: "ERR_FEISHU_UNCONFIGURED",
        pluginId: FEISHU_PLUGIN_ID,
        reason: "Feishu App ID and App Secret are not configured yet",
      });
    }
    const client = this.createClient(appId, appSecret, readStoredDomain(this.ctx.storage));
    this.client = client;
    return client;
  }

  private registerAiAndServices(): void {
    const requireOAuthCreds = (stage: string) => {
      const appId = this.readAppId();
      const appSecret = this.readAppSecret();
      if (!appId || !appSecret) {
        throw new PluginKernelError({
          stage,
          code: "ERR_FEISHU_UNCONFIGURED",
          pluginId: FEISHU_PLUGIN_ID,
          reason: "Feishu App ID and App Secret are not configured yet",
        });
      }
      return {
        domain: readStoredDomain(this.ctx.storage),
        appId,
        appSecret,
        fetcher: this.options.fetcher,
        now: this.now,
      };
    };

    const service: FeishuConnectorService = {
      isConnected: () => this.ctx.getState().connectionState === "connected",
      getAppIdentity: () => {
        const appId = this.readAppId();
        const appSecret = this.readAppSecret();
        return {
          domain: readStoredDomain(this.ctx.storage),
          appId,
          configured: Boolean(appId && appSecret),
        };
      },
      onAppIdentityChanged: (listener) => {
        this.identityListeners.add(listener);
        return () => {
          this.identityListeners.delete(listener);
        };
      },
      exchangeUserOAuthCode: (input) =>
        exchangeFeishuUserOAuthCode(requireOAuthCreds("feishu.oauth.exchange_code"), input),
      refreshUserOAuthToken: (refreshToken) =>
        refreshFeishuUserOAuthToken(requireOAuthCreds("feishu.oauth.refresh_token"), refreshToken),
      listChats: (opts) => this.executeListChats(opts),
      sendMessage: (input) => this.executeSendMessage(input),
    };
    this.ctx.services.provide(FEISHU_CONNECTOR_SERVICE_ID, service, this.ctx.scope);

    this.ctx.ai?.useContribution(
      {
        skillPaths: [this.skillPath],
        taskTools: () => this.buildTaskTools(),
      },
      this.ctx.scope,
    );

    this.ctx.ai?.interceptToolCall(({ sessionId, toolName, approvalMode, arguments: args, scheduleExecutionPolicy }) => {
      if (toolName === "feishu_read_inbox") {
        return { decision: "allow" };
      }
      if (toolName === "feishu_send_message") {
        if (scheduleExecutionPolicy === "check_only") {
          return {
            decision: "deny",
            stage: "feishu.policy",
            code: "ERR_FEISHU_CHECK_ONLY_DENIED",
            reason: "feishu_send_message is denied under check_only schedule policy",
          };
        }
        const turn = this.activeBotTurn;
        if (turn && turn.sessionId === sessionId && !args.imagePath && !args.filePath) {
          const source = turn.message;
          const replyId = typeof args.replyToMessageId === "string" && args.replyToMessageId.trim();
          const recipient = typeof args.receiveId === "string" && args.receiveId.trim();
          const targetsSource = replyId
            ? replyId === source.messageId
            : recipient === source.chatId || (source.chatType === "p2p" && recipient === source.senderId);
          if (targetsSource) {
            return {
              decision: "deny",
              stage: "feishu.tool.send_message",
              code: "ERR_FEISHU_USE_TURN_REPLY",
              reason: "Return the reply text as your final answer. The connector delivers it to this chat.",
            };
          }
        }
        if (approvalMode === "ask") {
          return {
            decision: "ask",
            promptPayload: { operation: "feishu_send_message", ...args },
          };
        }
      }
      return undefined;
    }, this.ctx.scope);
  }

  private async runToolAction<T>(
    stage: string,
    defaultCode: string,
    fn: () => Promise<T>,
  ) {
    try {
      const value = await fn();
      return jsonResult(value, false);
    } catch (error) {
      const failure = extractPluginFailure(error, stage, defaultCode);
      this.ctx.setLastError(failure);
      return jsonResult(
        {
          error: failure.reason,
          stage: failure.stage,
          ...(failure.code !== undefined ? { code: failure.code } : {}),
        },
        true,
      );
    }
  }

  private buildTaskTools(): readonly AgentTool<any>[] {
    return [
      {
        name: "feishu_read_inbox",
        label: "Feishu Read Inbox",
        description:
          "Read recent Feishu messages cached locally in the App. For cloud history or attachments, use lark-cli via bash.",
        parameters: inboxSchema,
        execute: async (_id, params) =>
          this.runToolAction("feishu.tool.read_inbox", "ERR_FEISHU_READ_INBOX", async () => {
            const { chatId, pageSize = 20 } = validateVoiceToolArgs(
              inboxValidator,
              params,
              "feishu.tool.read_inbox",
            );
            const messages = this.ctx.getState().recentMessages;
            const items = chatId
              ? messages.filter((message) => message.chatId === chatId)
              : messages;
            return {
              source: "inbox",
              items: items.slice(-pageSize),
              hasMore: items.length > pageSize,
            };
          }),
      },
      {
        name: "feishu_send_message",
        label: "Feishu Send Message",
        description: "Send or reply to a Feishu message with text, Markdown card, uploaded image, or uploaded file.",
        parameters: sendMessageSchema,
        execute: async (_id, params) =>
          this.runToolAction("feishu.tool.send_message", "ERR_FEISHU_SEND_MESSAGE", () =>
            this.executeSendMessage(params),
          ),
      },
    ];
  }

  private async executeListChats(options?: { pageSize?: number; pageToken?: string }) {
    const client = this.requireConfiguredClient("feishu.tool.list_chats");
    return client.listChats(options);
  }

  private async dispatchSingleOutboundPayload(
    client: FeishuClient,
    target: { receiveId?: string; receiveIdType?: FeishuReceiveIdType; replyToMessageId?: string },
    msgType: string,
    content: string,
    guard?: FeishuRequestGuard,
  ): Promise<{ messageId: string; chatId?: string }> {
    this.assertGuardAllowed("feishu.tool.send_message", guard);
    if (target.replyToMessageId) {
      return client.replyMessage(
        {
          messageId: target.replyToMessageId,
          msgType,
          content,
        },
        guard,
      );
    }
    return client.sendMessage(
      {
        receiveId: target.receiveId!,
        receiveIdType: target.receiveIdType ?? "chat_id",
        msgType,
        content,
      },
      guard,
    );
  }

  private async executeSendMessage(
    input: {
      receiveId?: string;
      receiveIdType?: FeishuReceiveIdType;
      replyToMessageId?: string;
      text?: string;
      markdown?: string;
      imagePath?: string;
      filePath?: string;
      title?: string;
    },
    guard?: FeishuRequestGuard,
  ): Promise<{ messageId: string; chatId?: string }> {
    this.assertGuardAllowed("feishu.tool.send_message", guard);
    const client = this.requireConfiguredClient("feishu.tool.send_message");
    const epoch = this.connectEpoch;
    if (!input.receiveId?.trim() && !input.replyToMessageId?.trim()) {
      throw new PluginKernelError({
        stage: "feishu.tool.send_message",
        code: "ERR_FEISHU_MISSING_TARGET",
        pluginId: FEISHU_PLUGIN_ID,
        reason: "Either receiveId or replyToMessageId is required",
      });
    }
    if (!input.text && !input.markdown && !input.imagePath && !input.filePath) {
      throw new PluginKernelError({
        stage: "feishu.tool.send_message",
        code: "ERR_FEISHU_EMPTY_MESSAGE",
        pluginId: FEISHU_PLUGIN_ID,
        reason: "Provide at least one of text, markdown, imagePath, or filePath",
      });
    }

    const target = {
      ...(input.receiveId?.trim() ? { receiveId: input.receiveId.trim() } : {}),
      ...(input.receiveIdType ? { receiveIdType: input.receiveIdType } : {}),
      ...(input.replyToMessageId?.trim() ? { replyToMessageId: input.replyToMessageId.trim() } : {}),
    };

    let lastReceipt: { messageId: string; chatId?: string } | undefined;
    const summaryParts: string[] = [];

    if (input.markdown) {
      lastReceipt = await this.dispatchSingleOutboundPayload(
        client,
        target,
        "interactive",
        buildMarkdownCardContent(input.markdown, input.title),
        guard,
      );
      summaryParts.push(input.markdown);
    } else if (input.text) {
      const chunks = splitFeishuText(input.text);
      for (const chunk of chunks) {
        this.assertGuardAllowed("feishu.tool.send_message", guard);
        lastReceipt = await this.dispatchSingleOutboundPayload(
          client,
          target,
          "text",
          JSON.stringify({ text: chunk }),
          guard,
        );
      }
      summaryParts.push(input.text);
    }

    if (input.imagePath) {
      this.assertGuardAllowed("feishu.tool.send_message", guard);
      const bytes = new Uint8Array(fs.readFileSync(input.imagePath));
      const imageKey = await client.uploadImage(bytes, path.basename(input.imagePath));
      lastReceipt = await this.dispatchSingleOutboundPayload(
        client,
        target,
        "image",
        JSON.stringify({ image_key: imageKey }),
        guard,
      );
      summaryParts.push(`[图片 ${path.basename(input.imagePath)}]`);
    }

    if (input.filePath) {
      this.assertGuardAllowed("feishu.tool.send_message", guard);
      const fileName = path.basename(input.filePath);
      const bytes = new Uint8Array(fs.readFileSync(input.filePath));
      const fileKey = await client.uploadFile(bytes, fileName, inferFeishuFileType(fileName));
      lastReceipt = await this.dispatchSingleOutboundPayload(
        client,
        target,
        "file",
        JSON.stringify({ file_key: fileKey }),
        guard,
      );
      summaryParts.push(`[文件 ${fileName}]`);
    }

    const receipt = lastReceipt!;
    if (epoch !== this.connectEpoch) return receipt;
    const resolvedChatId =
      receipt.chatId ??
      (target.receiveIdType === "chat_id" || target.receiveIdType === undefined
        ? target.receiveId
        : undefined) ??
      "reply";
    const recentList = this.ctx.getState().recentMessages;
    let existingChat: FeishuRecentMessage | undefined;
    for (let i = recentList.length - 1; i >= 0; i--) {
      const m = recentList[i];
      if (m && (m.chatId === resolvedChatId || (target.replyToMessageId && m.messageId === target.replyToMessageId))) {
        existingChat = m;
        break;
      }
    }
    const inferredChatType: FeishuRecentMessage["chatType"] =
      target.receiveIdType === "open_id" || target.receiveIdType === "user_id"
        ? "p2p"
        : existingChat?.chatType ?? "unknown";
    const resolvedChatName =
      existingChat?.chatName ??
      (resolvedChatId && resolvedChatId !== "reply" ? this.chatNameCache.get(resolvedChatId) : undefined);

    this.recordMessage({
      messageId: receipt.messageId,
      chatId: resolvedChatId,
      chatType: inferredChatType,
      ...(resolvedChatName ? { chatName: resolvedChatName } : {}),
      messageType: input.markdown ? "interactive" : input.imagePath ? "image" : input.filePath ? "file" : "text",
      senderId: this.ctx.getState().botOpenId || "bot",
      text: summaryParts.join("\n").slice(0, 500),
      createdAt: new Date(this.now()).toISOString(),
      direction: "outbound",
    });

    return receipt;
  }

  private enqueueLifecycle<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lifecycleQueue.then(fn);
    this.lifecycleQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async syncCliWithGuard(account?: FeishuCliAccount): Promise<void> {
    if (this.stopped || !this.ctx.scope.active) return;
    this.cliAbortController?.abort();
    const controller = new AbortController();
    this.cliAbortController = controller;
    this.updateState((prev) => ({
      ...prev,
      cliStatus: "installing",
      cliProgress: undefined,
      cliError: undefined,
    }));
    try {
      const options: FeishuCliSyncOptions = {
        signal: controller.signal,
        onProgress: (cliProgress) => {
          if (this.stopped || controller.signal.aborted || this.cliAbortController !== controller) return;
          this.updateState((prev) => ({ ...prev, cliStatus: "installing", cliProgress, cliError: undefined }));
        },
      };
      const res = await (this.options.syncCli ?? syncFeishuCli)("enable", account, options);
      if (this.stopped || !this.ctx.scope.active || controller.signal.aborted) return;
      this.updateState((prev) => ({
        ...prev,
        cliStatus: "ready",
        cliVersion: res?.version ?? LARK_CLI_VERSION,
        cliProgress: undefined,
        cliError: undefined,
      }));
    } catch (error) {
      if (this.stopped || !this.ctx.scope.active || controller.signal.aborted) return;
      const failure = extractPluginFailure(error, "feishu.cli.enable", "ERR_FEISHU_CLI_INSTALL");
      this.updateState((prev) => ({
        ...prev,
        cliStatus: "error",
        cliProgress: undefined,
        cliError: failure,
      }));
    } finally {
      if (this.cliAbortController === controller) {
        this.cliAbortController = undefined;
      }
    }
  }

  private async connectConfigured(): Promise<void> {
    const epoch = ++this.connectEpoch;
    this.invalidateInboundPipeline("Feishu connection reconfigured");

    const appId = this.readAppId();
    const appSecret = this.readAppSecret();
    const domain = readStoredDomain(this.ctx.storage);
    const hasCreds = Boolean(appId && appSecret);
    const receiveMessages = hasCreds
      ? this.resolveReceiveMessagesOnStartup(domain, appId, hasCreds)
      : false;

    if (this.ws) {
      await this.ws.stop(!hasCreds ? "unconfigured" : receiveMessages ? "connecting" : "configured_idle");
      this.ws = undefined;
    }

    if (this.stopped || !this.ctx.scope.active || epoch !== this.connectEpoch) {
      return;
    }

    await this.syncCliWithGuard(hasCreds
      ? { appId, appSecret, brand: domain }
      : undefined);

    if (this.stopped || !this.ctx.scope.active || epoch !== this.connectEpoch) {
      return;
    }

    if (!hasCreds) {
      this.client = undefined;
      this.ctx.setLastError(undefined);
      this.updateState((prev) => ({
        ...prev,
        appId,
        hasAppSecret: Boolean(appSecret),
        receiveMessages: false,
        connectedAt: undefined,
        pendingBotTasks: 0,
        connectionState: "unconfigured",
      }));
      return;
    }

    const client = this.createClient(appId, appSecret, domain);
    this.client = client;
    this.ctx.setLastError(undefined);
    this.updateState((prev) => ({
      ...prev,
      domain,
      appId,
      hasAppSecret: true,
      receiveMessages,
      pendingBotTasks: 0,
      ...(receiveMessages ? {} : { connectedAt: undefined }),
      connectionState: receiveMessages ? "connecting" : "configured_idle",
    }));

    let botInfo: FeishuBotInfo | undefined;
    try {
      botInfo = await client.getBotInfo();
      if (this.stopped || !this.ctx.scope.active || epoch !== this.connectEpoch) {
        return;
      }
      this.ctx.storage.set(STORAGE_KEYS.botName, botInfo.appName);
      this.ctx.storage.set(STORAGE_KEYS.botOpenId, botInfo.openId);
      this.updateState((prev) => ({
        ...prev,
        botName: botInfo!.appName,
        botOpenId: botInfo!.openId,
      }));
      void this.refreshChatNamesIfNeeded(client);
    } catch (error) {
      if (this.stopped || !this.ctx.scope.active || epoch !== this.connectEpoch) {
        return;
      }
      const failure = extractPluginFailure(error, "feishu.startup.bot_info", "ERR_FEISHU_BOT_INFO");
      this.ctx.setLastError(failure);
      this.updateState((prev) => ({
        ...prev,
        connectionState: "error",
      }));
      return;
    }

    if (this.stopped || !this.ctx.scope.active || epoch !== this.connectEpoch) return;

    if (!receiveMessages) {
      this.updateState((prev) => ({
        ...prev,
        receiveMessages: false,
        connectedAt: undefined,
        connectionState: "configured_idle",
      }));
      return;
    }

    const connectWebSocket = this.ctx.network?.connectWebSocket;
    if (!connectWebSocket) {
      const failure: ReturnType<typeof extractPluginFailure> = {
        stage: "feishu.startup.websocket",
        code: "ERR_FEISHU_WEBSOCKET_UNAVAILABLE",
        reason: "Host network.websocket capability is unavailable",
      };
      this.ctx.setLastError(failure);
      this.updateState((prev) => ({
        ...prev,
        connectionState: "error",
      }));
      return;
    }

    const inboundEpoch = this.inboundEpoch;
    this.ws = new FeishuLongConnection({
      client,
      connectWebSocket,
      scope: this.ctx.scope,
      now: this.now,
      onStateChange: (nextConnState: FeishuConnectionState) => {
        if (this.stopped || epoch !== this.connectEpoch) return;
        this.updateState((prev) => ({
          ...prev,
          connectionState: nextConnState,
          ...(nextConnState === "connected"
            ? { connectedAt: new Date(this.now()).toISOString() }
            : {}),
        }));
        if (nextConnState === "connected") {
          this.ctx.setLastError(undefined);
        }
      },
      onEvent: (event) => this.handleIncomingEvent(event, client, inboundEpoch),
      onError: (stage, code, reason) => {
        if (epoch !== this.connectEpoch) return;
        this.ctx.setLastError({ stage, ...(code !== undefined ? { code } : {}), reason });
      },
    });
    this.ws.start();
  }

  async start(): Promise<void> {
    await this.enqueueLifecycle(async () => {
      this.stopped = false;
      await this.connectConfigured();
    });
  }

  async stop(reason: "disabled" | "dependency_lost" | "app_shutdown"): Promise<void> {
    this.stopped = true;
    this.identityListeners.clear();
    this.clearPermissionPrompts();
    this.connectEpoch += 1;
    this.invalidateInboundPipeline(`Plugin stopped: ${reason}`);
    this.registrationRunner.cancel(false);
    this.cliAbortController?.abort(new Error(`Plugin stopped: ${reason}`));

    await this.enqueueLifecycle(async () => {
      if (this.ws) {
        await this.ws.stop("stopped");
        this.ws = undefined;
      }
      if (reason !== "app_shutdown") {
        await (this.options.syncCli ?? syncFeishuCli)("disable").catch((err) => {
          console.error("Feishu CLI disable cleanup failed", err);
        });
      }
      this.updateState((prev) => ({
        ...prev,
        connectionState: prev.appId && prev.hasAppSecret ? "stopped" : "unconfigured",
        pendingBotTasks: 0,
        ...(reason !== "app_shutdown"
          ? { cliStatus: "pending", cliVersion: undefined, cliProgress: undefined, cliError: undefined }
          : {}),
        ...(prev.registration?.status === "starting" || prev.registration?.status === "pending"
          ? { registration: undefined }
          : {}),
      }));
    });
  }

  private async handleIncomingEvent(
    payload: Record<string, unknown>,
    client: FeishuClient,
    inboundEpoch: number,
  ): Promise<void> {
    if (!this.isInboundEpochCurrent(inboundEpoch)) return;

    const stateSnapshot = this.ctx.getState();
    const parsed = parseInboundFeishuEvent(payload, {
      botOpenId: stateSnapshot.botOpenId,
      botName: stateSnapshot.botName,
      nowMs: this.now(),
    });
    if (!parsed) return;
    if (!this.isInboundEpochCurrent(inboundEpoch)) return;

    const shouldDriveBot =
      parsed.chatType === "p2p" || (parsed.chatType === "group" && parsed.mentionedBot);
    const voiceAlertEnabled = this.ctx.getState().voiceAlert.enabled;
    const eventSpan =
      shouldDriveBot || voiceAlertEnabled
        ? this.ctx.telemetry.startSpan("plugin.feishu.event", {
            type: "event",
            input: {
              messageId: parsed.messageId,
              chatId: parsed.chatId,
              chatType: parsed.chatType,
              messageType: parsed.messageType,
              mentionedBot: parsed.mentionedBot,
            },
            metadata: { shouldDriveBot, voiceAlertEnabled },
          })
        : undefined;
    eventSpan?.end();

    const cachedChatName =
      parsed.chatType === "group" ? this.chatNameCache.get(parsed.chatId) : undefined;

    this.updateState((prev) => ({
      ...prev,
      lastEventAt: new Date(this.now()).toISOString(),
    }));
    this.recordMessage({
      messageId: parsed.messageId,
      chatId: parsed.chatId,
      chatType: parsed.chatType,
      ...(cachedChatName ? { chatName: cachedChatName } : {}),
      messageType: parsed.messageType,
      senderId: parsed.senderId,
      text: parsed.text,
      createdAt: parsed.createdAt,
      direction: "inbound",
      mentionedBot: parsed.mentionedBot,
      handledByBot: shouldDriveBot,
    });

    if (parsed.chatType === "group" && !cachedChatName && this.client) {
      void this.refreshChatNamesIfNeeded(this.client, parsed.chatId);
    }

    if (shouldDriveBot) {
      this.enqueueBotTurn(parsed, client, inboundEpoch, eventSpan?.context);
    }

    if (voiceAlertEnabled) {
      this.enqueueVoiceAlert(parsed, inboundEpoch, eventSpan?.context);
    }
  }

  private enqueueBotTurn(
    message: ParsedInboundFeishuMessage,
    client: FeishuClient,
    inboundEpoch: number,
    traceContext?: PluginTraceContext,
  ): void {
    if (!this.isInboundEpochCurrent(inboundEpoch)) return;
    const trimmed = message.text.trim();
    const reset = trimmed === "/new" || trimmed === "/reset";
    if (!reset && this.botQueueDepth >= MAX_BOT_QUEUE) {
      void this.replySafely(
        message.messageId,
        message.chatId,
        `当前飞书待处理任务队列已满（${MAX_BOT_QUEUE} 条），请稍后再试。`,
        inboundEpoch,
      );
      return;
    }

    const inboundGuard = this.createInboundGuard(inboundEpoch);
    const reactionController = new AbortController();
    this.activeAbortControllers.add(reactionController);
    const reactionGuard = this.createInboundGuard(inboundEpoch, reactionController.signal);
    const reaction = client
      .addProcessingReaction(message.messageId, reactionGuard)
      .catch((error) => {
        if (!this.isInboundEpochCurrent(inboundEpoch) || reactionController.signal.aborted) {
          return undefined;
        }
        console.error(
          "Feishu processing reaction failed", message.messageId,
          extractPluginFailure(error, "feishu.api.add_reaction", "ERR_FEISHU_ADD_REACTION"),
        );
        return undefined;
      })
      .finally(() => {
        this.activeAbortControllers.delete(reactionController);
      });
    const afterReply = (sent: boolean) => {
      if (!sent || !this.isInboundEpochCurrent(inboundEpoch)) return;
      void reaction.then((reactionId) => {
        if (reactionId && this.isInboundEpochCurrent(inboundEpoch)) {
          return client.removeReaction(message.messageId, reactionId, inboundGuard);
        }
      }).catch((error) => {
        if (!this.isInboundEpochCurrent(inboundEpoch)) return;
        console.error(
          "Feishu processing reaction cleanup failed", message.messageId,
          extractPluginFailure(error, "feishu.api.remove_reaction", "ERR_FEISHU_REMOVE_REACTION"),
        );
      });
    };

    if (reset) {
      this.botQueueChain = this.botQueueChain
        .then(async () => {
          if (!this.isInboundEpochCurrent(inboundEpoch)) return;
          const nextSeq = (this.chatSessionSeq[message.chatId] ?? 1) + 1;
          this.chatSessionSeq[message.chatId] = nextSeq;
          this.ctx.storage.set(STORAGE_KEYS.chatSessionSeq, { ...this.chatSessionSeq });
          afterReply(
            await this.replySafely(
              message.messageId,
              message.chatId,
              "已开启新对话，之前的上下文已重置。",
              inboundEpoch,
            ),
          );
        })
        .catch((error) => {
          if (!this.isInboundEpochCurrent(inboundEpoch)) return;
          const failure = extractPluginFailure(error, "feishu.bot.reset", "ERR_FEISHU_BOT_RESET");
          this.ctx.setLastError(failure);
        });
      return;
    }

    this.botQueueDepth += 1;
    this.updateState((prev) => ({ ...prev, pendingBotTasks: this.botQueueDepth }));

    this.botQueueChain = this.botQueueChain
      .then(() =>
        this.ctx.telemetry.withSpan(
          "plugin.feishu.bot_turn",
          { type: "span", parent: traceContext, metadata: { chatId: message.chatId, messageId: message.messageId } },
          (span) => this.processBotTurn(message, inboundEpoch, span.context),
        ),
      )
      .then(afterReply)
      .catch((error) => {
        if (!this.isInboundEpochCurrent(inboundEpoch)) return;
        const failure = extractPluginFailure(error, "feishu.bot.queue", "ERR_FEISHU_BOT_QUEUE");
        this.ctx.setLastError(failure);
      })
      .finally(() => {
        this.botQueueDepth = Math.max(0, this.botQueueDepth - 1);
        this.updateState((prev) => ({ ...prev, pendingBotTasks: this.botQueueDepth }));
      });
  }

  private async processBotTurn(
    message: ParsedInboundFeishuMessage,
    inboundEpoch: number,
    traceContext?: PluginTraceContext,
  ): Promise<boolean> {
    if (!this.isInboundEpochCurrent(inboundEpoch)) return false;
    if (!this.ctx.ai) {
      return await this.replySafely(
        message.messageId,
        message.chatId,
        "当前宿主未提供 AI 执行能力，无法处理消息。",
        inboundEpoch,
      );
    }

    const controller = new AbortController();
    this.activeAbortControllers.add(controller);
    let activeSessionId: string | undefined;

    try {
      const client = this.requireConfiguredClient("feishu.bot.download");
      const attachments = await downloadAndPersistAttachments(
        client,
        message.attachments,
        this.ctx.paths.cacheDir,
      );
      if (!this.isInboundEpochCurrent(inboundEpoch) || controller.signal.aborted) return false;
      if (attachments.length > 0) {
        const localPaths = attachments.map((a) => a.localPath);
        this.updateState((prev) => ({
          ...prev,
          recentMessages: prev.recentMessages.map((m) =>
            m.messageId === message.messageId ? { ...m, attachmentPaths: localPaths } : m,
          ),
        }));
      }

      const images = attachments
        .map((a) => a.imageBlock)
        .filter((img): img is NonNullable<typeof img> => Boolean(img));

      const attachmentLines = attachments.map(
        (a) => `- [${a.kind}] 已保存到本地: ${a.localPath} (${a.mimeType}, ${a.byteLength} bytes)`,
      );

      const promptParts = [
        "请直接回答下面的飞书用户。你的最终回答会自动回复到原消息。仅在用户要求代发消息或发送附件时调用 feishu_send_message。",
        `来自飞书${message.chatType === "p2p" ? "私聊" : "群聊"}的消息（chat_id: ${message.chatId}, sender_id: ${message.senderId}）：`,
        message.text || "(无文字内容)",
      ];
      if (attachmentLines.length > 0) {
        promptParts.push("", "已下载附件：", ...attachmentLines);
      }

      const seq = this.chatSessionSeq[message.chatId] ?? 1;
      const sessionId = chatIdToSessionId(message.chatId, seq);
      activeSessionId = sessionId;

      if (!this.isInboundEpochCurrent(inboundEpoch) || controller.signal.aborted) return false;
      this.activeBotTurn = { sessionId, message };
      // Omit approvalMode so the host inherits global Settings -> Task Approval Mode.
      const runResult = await this.ctx.ai.runBackgroundTask(promptParts.join("\n"), {
        sessionId,
        ...(images.length > 0 ? { images } : {}),
        signal: controller.signal,
        traceContext,
      });
      if (!this.isInboundEpochCurrent(inboundEpoch) || controller.signal.aborted) return false;

      const sections: string[] = [];
      if (runResult.answer.trim()) {
        sections.push(runResult.answer.trim());
      }
      if (runResult.blockedApprovals && runResult.blockedApprovals.length > 0) {
        const ops = [
          ...new Set(runResult.blockedApprovals.map((b) => b.operation ?? b.toolName ?? "unknown")),
        ]
          .map((name) => `\`${name}\``)
          .join("、");
        sections.push(
          `> 以上任务中有需要写入/外部权限的操作（${ops}）被全局审批模式 \`ask\` 拦截。如需后台自动放行，请在 App「设置 → 任务审批模式」切换为 \`local_auto\` 或 \`yolo\`。`,
        );
      }

      const replyBody = sections.join("\n\n").trim() || "任务已执行完成，但未生成文本回复。";
      return await this.replyFormatted(
        message.messageId,
        message.chatId,
        replyBody,
        inboundEpoch,
        controller.signal,
      );
    } catch (error) {
      if (!this.isInboundEpochCurrent(inboundEpoch) || controller.signal.aborted) return false;
      const failure = extractPluginFailure(error, "feishu.bot.turn", "ERR_FEISHU_BOT_FAILED");
      this.ctx.setLastError(failure);
      const codePart = failure.code !== undefined ? ` code=${failure.code}` : "";
      return await this.replySafely(
        message.messageId,
        message.chatId,
        `处理消息失败 [stage=${failure.stage}${codePart}]：${failure.reason}`,
        inboundEpoch,
        controller.signal,
      );
    } finally {
      if (
        this.activeBotTurn?.message.messageId === message.messageId &&
        (!activeSessionId || this.activeBotTurn.sessionId === activeSessionId)
      ) {
        this.activeBotTurn = undefined;
      }
      this.activeAbortControllers.delete(controller);
    }
  }

  private async replyFormatted(
    replyToMessageId: string,
    chatId: string,
    markdownOrText: string,
    inboundEpoch: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!this.isInboundEpochCurrent(inboundEpoch) || signal?.aborted) return false;
    const guard = this.createInboundGuard(inboundEpoch, signal);
    try {
      await this.executeSendMessage(
        {
          replyToMessageId,
          markdown: markdownOrText,
        },
        guard,
      );
      return true;
    } catch (error) {
      if (!this.isInboundEpochCurrent(inboundEpoch) || signal?.aborted) return false;
      const failure = extractPluginFailure(error, "feishu.bot.reply_card", "ERR_FEISHU_REPLY_CARD");
      this.ctx.setLastError(failure);
      // Surface the real failure stage/code and still fall back cleanly only if sending card failed.
      return await this.replySafely(
        replyToMessageId,
        chatId,
        `${markdownOrText}\n\n[卡片发送失败 stage=${failure.stage}${failure.code !== undefined ? ` code=${failure.code}` : ""}]`,
        inboundEpoch,
        signal,
      );
    }
  }

  private async replySafely(
    replyToMessageId: string,
    chatId: string,
    text: string,
    inboundEpoch: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!this.isInboundEpochCurrent(inboundEpoch) || signal?.aborted) return false;
    const guard = this.createInboundGuard(inboundEpoch, signal);
    try {
      await this.executeSendMessage(
        {
          replyToMessageId,
          text,
        },
        guard,
      );
      return true;
    } catch {
      if (!this.isInboundEpochCurrent(inboundEpoch) || signal?.aborted) return false;
      try {
        await this.executeSendMessage(
          {
            receiveId: chatId,
            receiveIdType: "chat_id",
            text,
          },
          guard,
        );
        return true;
      } catch (error) {
        if (!this.isInboundEpochCurrent(inboundEpoch) || signal?.aborted) return false;
        const failure = extractPluginFailure(error, "feishu.bot.reply", "ERR_FEISHU_REPLY_FAILED");
        this.ctx.setLastError(failure);
        return false;
      }
    }
  }

  private enqueueVoiceAlert(
    message: ParsedInboundFeishuMessage,
    inboundEpoch: number,
    traceContext?: PluginTraceContext,
  ): void {
    if (!this.ctx.ai || !this.isInboundEpochCurrent(inboundEpoch)) return;
    if (this.voiceAlertQueueDepth >= MAX_VOICE_ALERT_QUEUE) return;

    this.voiceAlertQueueDepth += 1;
    const ai = this.ctx.ai;
    this.voiceAlertChain = this.voiceAlertChain
      .then(() =>
        this.ctx.telemetry.withSpan(
          "plugin.feishu.voice_alert",
          { type: "span", parent: traceContext, metadata: { chatId: message.chatId, messageId: message.messageId } },
          async (span) => {
            if (!this.isInboundEpochCurrent(inboundEpoch)) return;
            const config = this.ctx.getState().voiceAlert;
            const decision = await evaluateFeishuVoiceAlert({
              ai,
              config,
              message,
              now: this.now,
              traceContext: span.context,
            });
            if (!this.isInboundEpochCurrent(inboundEpoch)) return;
            this.updateState((prev) => ({
              ...prev,
              lastVoiceAlertDecision: decision,
            }));
          },
        ),
      )
      .catch((error) => {
        if (!this.isInboundEpochCurrent(inboundEpoch)) return;
        const failure = extractPluginFailure(error, "feishu.voice_alert", "ERR_FEISHU_VOICE_ALERT");
        this.ctx.setLastError(failure);
      })
      .finally(() => {
        this.voiceAlertQueueDepth = Math.max(0, this.voiceAlertQueueDepth - 1);
      });
  }

  async handleCommand(command: FeishuPluginCommand): Promise<FeishuPluginState> {
    switch (command.type) {
      case "begin_registration": {
        if (this.stopped || !this.ctx.scope.active) {
          throw new PluginKernelError({
            stage: "feishu.registration.begin",
            code: "ERR_PLUGIN_SCOPE_DISPOSED",
            pluginId: FEISHU_PLUGIN_ID,
            reason: "Feishu plugin is stopped",
          });
        }
        const domain: FeishuDomain = command.domain === "lark" ? "lark" : "feishu";
        await this.registrationRunner.start(domain, { namePreset: "LOOI" });
        return this.ctx.getState();
      }

      case "cancel_registration": {
        this.registrationRunner.cancel(true);
        const lastError = this.ctx.getLastError();
        if (lastError?.stage.startsWith("feishu.registration")) {
          this.ctx.setLastError(undefined);
        }
        return this.ctx.getState();
      }

      case "save_credentials": {
        return this.enqueueLifecycle(async () => {
          const domain: FeishuDomain = command.domain === "lark" ? "lark" : "feishu";
          const appId = command.appId.trim();
          const providedSecret = command.appSecret?.trim() ?? "";
          const existingSecret = this.readAppSecret();
          const effectiveSecret = providedSecret || existingSecret;

          if (!appId) {
            throw new PluginKernelError({
              stage: "feishu.command.save_credentials",
              code: "ERR_FEISHU_INVALID_APP_ID",
              pluginId: FEISHU_PLUGIN_ID,
              reason: "App ID cannot be empty",
            });
          }
          if (!effectiveSecret) {
            throw new PluginKernelError({
              stage: "feishu.command.save_credentials",
              code: "ERR_FEISHU_INVALID_APP_SECRET",
              pluginId: FEISHU_PLUGIN_ID,
              reason: "App Secret cannot be empty",
            });
          }
          if (!this.ctx.secrets) {
            throw new PluginKernelError({
              stage: "feishu.command.save_credentials",
              code: "ERR_FEISHU_SECRETS_UNAVAILABLE",
              pluginId: FEISHU_PLUGIN_ID,
              reason: "Host credential vault capability (storage.secrets) is unavailable",
            });
          }

          const previousDomain = readStoredDomain(this.ctx.storage);
          const previousAppId = this.readAppId();
          const previousHasSecret = Boolean(existingSecret);
          const previousConfigured = Boolean(previousAppId && previousHasSecret);
          const identityChanged =
            previousConfigured && (previousDomain !== domain || previousAppId !== appId);
          const nextReceiveMessages =
            previousConfigured && !identityChanged
              ? this.resolveReceiveMessagesOnStartup(previousDomain, previousAppId, true)
              : false;
          const appChanged = Boolean(previousAppId && previousAppId !== appId);
          // Write the new secret BEFORE invalidating the running connection so a vault error leaves it intact.
          if (providedSecret) {
            this.ctx.secrets.set(SECRET_KEYS.appSecret, providedSecret);
          }
          this.clearPermissionPrompts();
          this.invalidateInboundPipeline("Credentials updated");
          this.connectEpoch += 1;
          if (this.ws) {
            await this.ws.stop(nextReceiveMessages ? "connecting" : "configured_idle");
            this.ws = undefined;
          }
          if (previousAppId) await (this.options.syncCli ?? syncFeishuCli)("clear");
          if (appChanged) {
            this.ctx.storage.delete(STORAGE_KEYS.installerOpenId);
            this.ctx.storage.delete(STORAGE_KEYS.botName);
            this.ctx.storage.delete(STORAGE_KEYS.botOpenId);
            this.ctx.storage.delete(STORAGE_KEYS.chatSessionSeq);
            this.ctx.storage.delete(STORAGE_KEYS.recentMessages);
            for (const key of Object.keys(this.chatSessionSeq)) {
              delete this.chatSessionSeq[key];
            }
            this.chatNameCache.clear();
            this.lastChatListFetchMs = 0;
          }
          this.ctx.storage.set(STORAGE_KEYS.domain, domain);
          this.ctx.storage.set(STORAGE_KEYS.appId, appId);
          this.writeReceiveMessagesConfig(domain, appId, nextReceiveMessages);
          this.registrationRunner.cancel(false);
          const installerOpenId = this.readInstallerOpenId();
          this.updateState((prev) => {
            const nextRecent = appChanged ? [] : prev.recentMessages;
            return {
              ...prev,
              domain,
              appId,
              hasAppSecret: true,
              receiveMessages: nextReceiveMessages,
              ...(nextReceiveMessages ? {} : { connectedAt: undefined }),
              ...(appChanged || identityChanged
                ? {
                    botName: undefined,
                    botOpenId: undefined,
                    lastTestResult: undefined,
                  }
                : {}),
              recentMessages: nextRecent,
              testTargetSource: resolveTestTargetSource(installerOpenId, nextRecent),
              registration: undefined,
            };
          });
          await this.connectConfigured();
          for (const listener of this.identityListeners) {
            try { listener(); } catch {}
          }
          return this.ctx.getState();
        });
      }

      case "clear_credentials": {
        this.clearPermissionPrompts();
        this.registrationRunner.cancel(false);
        this.connectEpoch += 1;
        this.invalidateInboundPipeline("Credentials cleared");
        return this.enqueueLifecycle(async () => {
          this.connectEpoch += 1;
          this.invalidateInboundPipeline("Credentials cleared");
          if (this.ws) {
            await this.ws.stop("unconfigured");
            this.ws = undefined;
          }
          this.client = undefined;
          this.chatNameCache.clear();
          this.lastChatListFetchMs = 0;
          for (const key of Object.keys(this.chatSessionSeq)) {
            delete this.chatSessionSeq[key];
          }
          await (this.options.syncCli ?? syncFeishuCli)("clear");
          this.ctx.storage.delete(STORAGE_KEYS.appId);
          this.ctx.storage.delete(STORAGE_KEYS.botName);
          this.ctx.storage.delete(STORAGE_KEYS.botOpenId);
          this.ctx.storage.delete(STORAGE_KEYS.installerOpenId);
          this.ctx.storage.delete(STORAGE_KEYS.receiveMessagesConfig);
          this.ctx.storage.delete(STORAGE_KEYS.chatSessionSeq);
          this.ctx.storage.delete(STORAGE_KEYS.recentMessages);
          this.ctx.secrets?.delete(SECRET_KEYS.appSecret);
          this.ctx.setLastError(undefined);
          const clearedState = this.updateState((prev) => ({
            ...prev,
            appId: "",
            hasAppSecret: false,
            receiveMessages: false,
            botName: undefined,
            botOpenId: undefined,
            recentMessages: [],
            testTargetSource: undefined,
            connectedAt: undefined,
            pendingBotTasks: 0,
            connectionState: "unconfigured",
            lastTestResult: undefined,
            registration: undefined,
          }));
          for (const listener of this.identityListeners) {
            try { listener(); } catch {}
          }
          return clearedState;
        });
      }

      case "set_receive_messages": {
        const nextEnabled = Boolean(command.enabled);
        if (!nextEnabled) {
          this.connectEpoch += 1;
          this.invalidateInboundPipeline("Inbound message listening disabled");
        }
        return this.enqueueLifecycle(async () => {
          if (this.stopped || !this.ctx.scope.active) {
            return this.ctx.getState();
          }
          const curAppId = this.readAppId();
          const curAppSecret = this.readAppSecret();
          const curDomain = readStoredDomain(this.ctx.storage);
          const hasCreds = Boolean(curAppId && curAppSecret);
          const effectiveEnabled = hasCreds && nextEnabled;
          if (hasCreds) {
            this.writeReceiveMessagesConfig(curDomain, curAppId, effectiveEnabled);
          } else {
            this.ctx.storage.delete(STORAGE_KEYS.receiveMessagesConfig);
          }
          if (!effectiveEnabled) {
            this.connectEpoch += 1;
            this.invalidateInboundPipeline("Inbound message listening disabled");
            if (this.ws) {
              await this.ws.stop(hasCreds ? "configured_idle" : "unconfigured");
              this.ws = undefined;
            }
            this.ctx.setLastError(undefined);
            return this.updateState((prev) => ({
              ...prev,
              receiveMessages: false,
              connectedAt: undefined,
              pendingBotTasks: 0,
              connectionState: hasCreds ? "configured_idle" : "unconfigured",
            }));
          }
          this.updateState((prev) => ({
            ...prev,
            receiveMessages: true,
          }));
          await this.connectConfigured();
          return this.ctx.getState();
        });
      }

      case "check_group_message_permission": {
        const stage = "feishu.permissions.group_messages";
        try {
          await this.requireConfiguredClient(stage).checkGroupMessagePermission();
        } catch (error) {
          this.ctx.setLastError(extractPluginFailure(error, stage, "ERR_FEISHU_PERMISSION_CHECK"));
          throw error;
        }
        if (this.ctx.getLastError()?.stage === stage || this.ctx.getLastError()?.stage === "feishu.api.read_app_scopes") {
          this.ctx.setLastError(undefined);
        }
        return this.ctx.getState();
      }

      case "test_connection": {
        const at = new Date(this.now()).toISOString();
        try {
          const appId = this.readAppId();
          const appSecret = this.readAppSecret();
          if (!appId || !appSecret) {
            throw new PluginKernelError({
              stage: "feishu.command.test_connection",
              code: "ERR_FEISHU_UNCONFIGURED",
              pluginId: FEISHU_PLUGIN_ID,
              reason: "Please save App ID and App Secret first",
            });
          }
          const client = this.createClient(appId, appSecret, readStoredDomain(this.ctx.storage));
          const botInfo = await client.getBotInfo();
          this.ctx.setLastError(undefined);
          this.ctx.storage.set(STORAGE_KEYS.botName, botInfo.appName);
          this.ctx.storage.set(STORAGE_KEYS.botOpenId, botInfo.openId);
          return this.updateState((prev) => ({
            ...prev,
            botName: botInfo.appName,
            botOpenId: botInfo.openId,
            lastTestResult: {
              ok: true,
              at,
              message: `Connected to ${botInfo.appName}${botInfo.openId ? ` (${botInfo.openId})` : ""}`,
            },
          }));
        } catch (error) {
          const failure = extractPluginFailure(
            error,
            "feishu.command.test_connection",
            "ERR_FEISHU_TEST_FAILED",
          );
          this.ctx.setLastError(failure);
          this.updateState((prev) => ({
            ...prev,
            lastTestResult: {
              ok: false,
              at,
              message: `[stage=${failure.stage}${failure.code !== undefined ? ` code=${failure.code}` : ""}] ${failure.reason}`,
            },
          }));
          throw error;
        }
      }

      case "reconnect": {
        return this.enqueueLifecycle(async () => {
          await this.connectConfigured();
          return this.ctx.getState();
        });
      }

      case "reinstall_cli": {
        return this.enqueueLifecycle(async () => {
          const appId = this.readAppId();
          const appSecret = this.readAppSecret();
          await this.syncCliWithGuard(appId && appSecret
            ? { appId, appSecret, brand: readStoredDomain(this.ctx.storage) }
            : undefined);
          return this.ctx.getState();
        });
      }

      case "save_voice_alert": {
        const prompt = command.prompt.trim() || DEFAULT_FEISHU_VOICE_ALERT_PROMPT;
        this.ctx.storage.set(STORAGE_KEYS.voiceAlertEnabled, command.enabled);
        this.ctx.storage.set(STORAGE_KEYS.voiceAlertPrompt, prompt);
        return this.updateState((prev) => ({
          ...prev,
          voiceAlert: {
            enabled: command.enabled,
            prompt,
          },
        }));
      }

      case "reset_voice_alert_prompt": {
        this.ctx.storage.set(STORAGE_KEYS.voiceAlertPrompt, DEFAULT_FEISHU_VOICE_ALERT_PROMPT);
        return this.updateState((prev) => ({
          ...prev,
          voiceAlert: {
            ...prev.voiceAlert,
            prompt: DEFAULT_FEISHU_VOICE_ALERT_PROMPT,
          },
        }));
      }

      case "send_test_message": {
        const epoch = this.connectEpoch;
        const at = new Date(this.now()).toISOString();
        try {
          const target = this.resolveTestTarget();
          if (!target) {
            throw new PluginKernelError({
              stage: "feishu.command.send_test_message",
              code: "ERR_FEISHU_NO_TEST_TARGET",
              pluginId: FEISHU_PLUGIN_ID,
              reason:
                "No Feishu test recipient available yet. Bind via QR code or send a direct message to the bot first.",
            });
          }
          const text = command.text?.trim() || DEFAULT_FEISHU_TEST_MESSAGE;
          const receipt = await this.executeSendMessage({
            receiveId: target.receiveId,
            receiveIdType: target.receiveIdType,
            text,
          });
          if (epoch !== this.connectEpoch) return this.ctx.getState();
          this.ctx.setLastError(undefined);
          return this.updateState((prev) => ({
            ...prev,
            lastTestResult: {
              ok: true,
              at,
              message: `Message sent (${receipt.messageId})`,
            },
          }));
        } catch (error) {
          if (epoch !== this.connectEpoch) throw error;
          const failure = extractPluginFailure(
            error,
            "feishu.command.send_test_message",
            "ERR_FEISHU_SEND_TEST_FAILED",
          );
          this.ctx.setLastError(failure);
          this.updateState((prev) => ({
            ...prev,
            lastTestResult: {
              ok: false,
              at,
              message: `[stage=${failure.stage}${failure.code !== undefined ? ` code=${failure.code}` : ""}] ${failure.reason}`,
            },
          }));
          throw error;
        }
      }
    }
  }
}

export { sanitizeFsSegment };

export default feishuDefinition;
