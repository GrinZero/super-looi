import { MAIL_READER_SERVICE_ID } from "../../runtime/plugins/mail-contracts.js";
import type { PluginManifest } from "../../runtime/plugins/shared-types.js";

export const MAIL_PLUGIN_ID = "mail";
export { MAIL_READER_SERVICE_ID };

export const mailManifest: PluginManifest = {
  id: MAIL_PLUGIN_ID,
  version: "1.1.0",
  minHostApiVersion: 4,
  category: "connectors",
  icon: "mail",
  name: {
    "zh-CN": "邮件连接器",
    "en-US": "Mail Connector",
  },
  summary: {
    "zh-CN": "支持 Google Gmail（OAuth）与自定义 IMAP/SMTP 邮箱检索、读线程与原邮件定位，内置 himalaya CLI",
    "en-US": "Connect Google Gmail (OAuth) and custom IMAP/SMTP mailboxes for search, threads, original locators, and himalaya CLI",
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
  ],
  activation: "startup",
  provides: [
    {
      id: MAIL_READER_SERVICE_ID,
      version: "1.0.0",
      summary: {
        "zh-CN": "统一邮件与线程读取及原邮件定位服务",
        "en-US": "Unified mail message, thread reading, and original email locator service",
      },
    },
  ],
};

export default mailManifest;
