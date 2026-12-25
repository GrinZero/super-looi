import type { PluginManifest } from "../../runtime/plugins/shared-types.js";

export default {
  id: "lan-robot",
  version: "0.1.0",
  minHostApiVersion: 9,
  category: "connectors",
  icon: "link",
  name: { "zh-CN": "局域网机器人", "en-US": "LAN Robot" },
  summary: {
    "zh-CN": "用 8 位 PIN 连接兼容 deepano.ws/1 的局域网网关，支持摇杆、户型图导航和语音急停。",
    "en-US": "Pair with a local deepano.ws/1 hub to drive, navigate a floor plan and stop by voice.",
  },
  author: { name: "Super LOOI · tassada400" },
  permissions: [
    "network.websocket",
    "storage.secrets",
    "body.motion",
    "ai.intercept",
    "ai.proactive",
    "ai.tools",
    "stage.ui",
  ],
  activation: "startup",
} satisfies PluginManifest;
