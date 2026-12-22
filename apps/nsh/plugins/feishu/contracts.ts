import type { CliDownloadProgress, PluginFailure } from "../../runtime/plugins/shared-types.js";

export type FeishuDomain = "feishu" | "lark";
export type FeishuCliStatus = "pending" | "installing" | "ready" | "error";

export function resolveFeishuAppLinkDomain(domain: FeishuDomain): string {
  return domain === "lark" ? "https://applink.larksuite.com" : "https://applink.feishu.cn";
}

export function buildFeishuAppLinkUrl(targetUrl: string, domain: FeishuDomain): string {
  const trimmed = targetUrl.trim();
  if (!trimmed) return "";
  if (
    trimmed.startsWith("https://applink.feishu.cn/") ||
    trimmed.startsWith("https://applink.larksuite.com/")
  ) {
    return trimmed;
  }
  return `${resolveFeishuAppLinkDomain(domain)}/client/web_url/open?mode=window&url=${encodeURIComponent(trimmed)}`;
}

export type FeishuReceiveIdType = "chat_id" | "open_id" | "user_id" | "email";

export type FeishuTestTargetSource = "bound_user" | "recent_p2p";

export type FeishuConnectionState =
  | "unconfigured"
  | "configured_idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "stopped"
  | "error";

export type FeishuRegistrationStatus =
  | "idle"
  | "starting"
  | "pending"
  | "succeeded"
  | "expired"
  | "denied"
  | "error";

export interface FeishuRegistrationState {
  status: FeishuRegistrationStatus;
  domain: FeishuDomain;
  qrCodeUrl?: string;
  userCode?: string;
  expiresAt?: string;
  pollIntervalSec?: number;
  switchedDomain?: boolean;
  completedAt?: string;
  error?: {
    stage: string;
    code?: string | number;
    reason: string;
  };
}

export interface FeishuVoiceAlertConfig {
  enabled: boolean;
  prompt: string;
}

export interface FeishuVoiceAlertDecision {
  messageId: string;
  chatId: string;
  senderLabel: string;
  decidedAt: string;
  shouldNotify: boolean;
  spokenText?: string;
  reason: string;
  skippedReason?: "quiet_hours" | "disabled" | "parse_error" | "llm_error" | "speak_interrupted";
}

export interface FeishuRecentMessage {
  messageId: string;
  chatId: string;
  chatType: "p2p" | "group" | "unknown";
  chatName?: string;
  messageType: string;
  senderId: string;
  text: string;
  createdAt: string;
  direction: "inbound" | "outbound";
  mentionedBot?: boolean;
  handledByBot?: boolean;
  attachmentPaths?: string[];
}

export interface FeishuPluginState {
  domain: FeishuDomain;
  appId: string;
  hasAppSecret: boolean;
  receiveMessages: boolean;
  connectionState: FeishuConnectionState;
  botName?: string;
  botOpenId?: string;
  testTargetSource?: FeishuTestTargetSource;
  connectedAt?: string;
  lastEventAt?: string;
  pendingBotTasks: number;
  voiceAlert: FeishuVoiceAlertConfig;
  lastVoiceAlertDecision?: FeishuVoiceAlertDecision;
  recentMessages: FeishuRecentMessage[];
  lastTestResult?: {
    ok: boolean;
    at: string;
    message: string;
  };
  registration?: FeishuRegistrationState;
  cliStatus?: FeishuCliStatus;
  cliVersion?: string;
  cliProgress?: CliDownloadProgress;
  cliError?: PluginFailure;
}

export type FeishuPluginCommand =
  | { type: "check_group_message_permission" }
  | { type: "reinstall_cli" }
  | {
      type: "begin_registration";
      domain: FeishuDomain;
    }
  | {
      type: "cancel_registration";
    }
  | {
      type: "save_credentials";
      domain: FeishuDomain;
      appId: string;
      appSecret?: string;
    }
  | {
      type: "clear_credentials";
    }
  | {
      type: "test_connection";
    }
  | {
      type: "set_receive_messages";
      enabled: boolean;
    }
  | {
      type: "reconnect";
    }
  | {
      type: "save_voice_alert";
      enabled: boolean;
      prompt: string;
    }
  | {
      type: "reset_voice_alert_prompt";
    }
  | {
      type: "send_test_message";
      text?: string;
    };

export interface FeishuChatSummary {
  chatId: string;
  name: string;
  description?: string;
  chatMode?: string;
  chatType?: string;
  external?: boolean;
  ownerId?: string;
}

export interface FeishuUserOAuthTokenResult {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresAtMs: number;
  readonly refreshExpiresAtMs?: number;
  readonly scope?: string;
  readonly accountName?: string;
  readonly openId?: string;
}

export interface FeishuConnectorService {
  isConnected(): boolean;
  getAppIdentity?(): {
    readonly domain: FeishuDomain;
    readonly appId: string;
    readonly configured: boolean;
  };
  onAppIdentityChanged?(listener: () => void): () => void;
  exchangeUserOAuthCode?(input: {
    code: string;
    redirectUri: string;
    codeVerifier?: string;
  }): Promise<FeishuUserOAuthTokenResult>;
  refreshUserOAuthToken?(refreshToken: string): Promise<FeishuUserOAuthTokenResult>;
  listChats(options?: {
    pageSize?: number;
    pageToken?: string;
  }): Promise<{
    items: FeishuChatSummary[];
    pageToken?: string;
    hasMore: boolean;
  }>;
  sendMessage(input: {
    receiveId?: string;
    receiveIdType?: FeishuReceiveIdType;
    replyToMessageId?: string;
    text?: string;
    markdown?: string;
    imagePath?: string;
    filePath?: string;
    title?: string;
  }): Promise<{
    messageId: string;
    chatId?: string;
  }>;
}
