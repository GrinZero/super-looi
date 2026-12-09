import { type PluginManifest } from "../../runtime/plugins/shared-types.js";

export const GITHUB_PLUGIN_ID = "github";
export const GITHUB_CONNECTOR_SERVICE_ID = "connector.github" as const;

export const githubManifest: PluginManifest = {
  id: GITHUB_PLUGIN_ID,
  version: "1.2.1",
  minHostApiVersion: 9,
  category: "connectors",
  icon: "code",
  name: {
    "zh-CN": "GitHub 连接器",
    "en-US": "GitHub Connector",
  },
  summary: {
    "zh-CN": "支持 PAT / OAuth 登录、接收 GitHub Webhook 主动触发 Agent 并内置 gh CLI",
    "en-US": "PAT & OAuth sign-in, GitHub webhook triggers for proactive Agent tasks, and built-in gh CLI",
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
    "ai.context",
    "ai.proactive",
  ],
  activation: "startup",
  provides: [
    {
      id: GITHUB_CONNECTOR_SERVICE_ID,
      version: "1.0.0",
      summary: {
        "zh-CN": "GitHub Webhook 连接状态、端点与触发日志服务",
        "en-US": "GitHub webhook listener status, endpoint, and trigger log service",
      },
    },
  ],
};

export default githubManifest;
