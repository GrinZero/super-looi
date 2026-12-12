import type { PluginManifest } from "../../runtime/plugins/shared-types.js";
import { PERSON_TRACKER_SERVICE_ID } from "./contracts.js";

export const visionPersonTrackerManifest: PluginManifest = {
  id: "vision-person-tracker",
  version: "1.1.0",
  minHostApiVersion: 2,
  builtinCore: true,
  category: "vision_motion",
  icon: "eye",
  name: {
    "zh-CN": "视觉座位追踪",
    "en-US": "Vision Person Tracker",
  },
  summary: {
    "zh-CN": "实时人脸方位追踪与桌面座位抓拍，支持唤醒转向与桌游伴随",
    "en-US": "Real-time face orientation tracking and seat capture for wake-turn and tabletop play",
  },
  author: {
    name: "Super LOOI",
    verified: true,
  },
  permissions: ["camera.front", "sensor.motion", "face.control", "body.motion"],
  activation: "startup",
  provides: [
    {
      id: PERSON_TRACKER_SERVICE_ID,
      version: "1.0.0",
      summary: {
        "zh-CN": "前置摄像头实时人脸偏移量滤波与座位缩略图采样",
        "en-US": "Front-camera real-time face offset smoothing & seat portrait sampling",
      },
    },
  ],
};
