import { type PluginManifest } from "../../runtime/plugins/shared-types.js";

export const YOUTUBE_MUSIC_PLUGIN_ID = "youtube-music";

export const youtubeMusicManifest: PluginManifest = {
  id: YOUTUBE_MUSIC_PLUGIN_ID,
  version: "1.1.2",
  minHostApiVersion: 12,
  category: "utilities",
  icon: "music",
  name: {
    "zh-CN": "YouTube 音乐",
    "en-US": "YouTube Music",
  },
  summary: {
    "zh-CN": "应用内后台播放 YouTube / YouTube Music，支持队列切歌、语音唤醒降音与 YouTube 账号登录",
    "en-US": "In-app background YouTube / YouTube Music player with queue controls, voice-wake ducking and YouTube sign-in",
  },
  author: {
    name: "Super LOOI",
    verified: true,
  },
  permissions: [
    "ai.tools",
    "ai.context",
    "face.control",
    "network.https",
    "media.web_player",
  ],
  activation: "startup",
};

export default youtubeMusicManifest;
