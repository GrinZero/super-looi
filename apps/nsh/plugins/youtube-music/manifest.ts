import { type PluginManifest } from "../../runtime/plugins/shared-types.js";

export const YOUTUBE_MUSIC_PLUGIN_ID = "youtube-music";

export const youtubeMusicManifest: PluginManifest = {
  id: YOUTUBE_MUSIC_PLUGIN_ID,
  version: "1.1.1",
  minHostApiVersion: 9,
  category: "utilities",
  icon: "music",
  name: {
    "zh-CN": "YouTube 音乐",
    "en-US": "YouTube Music",
  },
  summary: {
    "zh-CN": "应用内后台播放 YouTube / YouTube Music，支持 YouTube Premium 登录、队列切歌与语音唤醒降音",
    "en-US": "In-app background YouTube / YouTube Music player with YouTube Premium sign-in, queue controls, and voice-wake ducking",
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
