import { type PluginManifest } from "../../runtime/plugins/shared-types.js";

export const CALENDAR_PLUGIN_ID = "calendar";
export const CALENDAR_HUB_SERVICE_ID = "calendar.hub" as const;

export const calendarManifest: PluginManifest = {
  id: CALENDAR_PLUGIN_ID,
  version: "1.2.0",
  minHostApiVersion: 10,
  category: "productivity",
  icon: "calendar",
  name: {
    "zh-CN": "日历中心",
    "en-US": "Calendar Hub",
  },
  summary: {
    "zh-CN": "聚合系统、Google、飞书、CalDAV 与 ICS 订阅日历，支持语音读写、空闲检测、会前提醒与全屏舞台",
    "en-US": "Aggregate System, Google, Feishu, CalDAV & ICS calendars with voice CRUD, free/busy, reminders & stage view",
  },
  author: {
    name: "Super LOOI",
    verified: true,
  },
  permissions: [
    "calendar.system",
    "body.attention",
    "storage.secrets",
    "network.https",
    "network.lan_room",
    "ai.tools",
    "ai.context",
    "ai.intercept",
    "ai.proactive",
    "stage.ui",
  ],
  activation: "startup",
  provides: [
    {
      id: CALENDAR_HUB_SERVICE_ID,
      version: "1.0.0",
      summary: {
        "zh-CN": "多日历源聚合查询、空闲检测与写入服务",
        "en-US": "Multi-source calendar aggregation, free/busy, and write service",
      },
    },
  ],
  dependencies: [
    {
      service: "connector.feishu",
      versionRange: "^1.0.0",
      optional: true,
    },
  ],
};

export default calendarManifest;
