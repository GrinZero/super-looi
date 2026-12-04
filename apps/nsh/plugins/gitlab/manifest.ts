import { type PluginManifest } from "../../runtime/plugins/shared-types.js";

export const GITLAB_PLUGIN_ID = "gitlab";
export const GITLAB_CONNECTOR_SERVICE_ID = "connector.gitlab" as const;

export const gitlabManifest: PluginManifest = {
  id: GITLAB_PLUGIN_ID,
  version: "1.0.0",
  minHostApiVersion: 4,
  category: "connectors",
  icon: "code",
  name: {
    "zh-CN": "GitLab 连接器",
    "en-US": "GitLab Connector",
  },
  summary: {
    "zh-CN": "接收 GitLab Webhook 事件主动触发 Agent，自动安装 glab CLI 与官方 SKILL",
    "en-US": "Receive GitLab webhook events to trigger Agent proactively with built-in glab CLI & SKILL",
  },
  author: {
    name: "Super LOOI",
    verified: true,
  },
  permissions: [
    "storage.secrets",
    "network.https",
    "network.lan_room",
    "linux.exec",
    "ai.tools",
    "ai.proactive",
  ],
  activation: "startup",
  provides: [
    {
      id: GITLAB_CONNECTOR_SERVICE_ID,
      version: "1.0.0",
      summary: {
        "zh-CN": "GitLab Webhook 连接状态、端点与触发日志服务",
        "en-US": "GitLab webhook listener status, endpoint, and trigger log service",
      },
    },
  ],
};

export default gitlabManifest;
