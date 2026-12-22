import {
  type PluginManifest,
} from "../../runtime/plugins/shared-types.js";

export const FEISHU_PLUGIN_ID = "feishu";
export const FEISHU_CONNECTOR_SERVICE_ID = "connector.feishu" as const;

export const feishuManifest: PluginManifest = {
  id: FEISHU_PLUGIN_ID,
  version: "1.3.0",
  minHostApiVersion: 9,
  category: "connectors",
  icon: "message",
  name: {
    "zh-CN": "飞书连接器",
    "en-US": "Feishu Connector",
  },
  summary: {
    "zh-CN": "飞书机器人凭据绑定、主动多模态发送与按需开启的长连接监听及语音提醒",
    "en-US": "Feishu bot binding, outbound multimodal messaging, optional long-connection listening & smart voice alerts",
  },
  author: {
    name: "Super LOOI",
    verified: true,
  },
  permissions: [
    "storage.secrets",
    "network.https",
    "network.websocket",
    "ai.tools",
    "ai.intercept",
    "ai.llm",
    "ai.proactive",
  ],
  activation: "startup",
  provides: [
    {
      id: FEISHU_CONNECTOR_SERVICE_ID,
      version: "1.1.0",
      summary: {
        "zh-CN": "飞书会话查询、消息收发与用户态 OAuth 委托服务",
        "en-US": "Feishu chat listing, messaging, and secret-safe user OAuth service",
      },
    },
  ],
};

export default feishuManifest;
