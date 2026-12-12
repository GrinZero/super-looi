import { t } from "../../i18n";
import type { ActionIconName } from "./home-icon-tone";
import type {
  HomeAppliance,
  HomeConfiguration,
  TileSpan,
} from "../../generated/looi-ui-shared.js";

export const BASE_ROW_HEIGHT = 116;
export const GRID_GAP = 12;

export const HOME_REGIONS = (): Array<{
  value: HomeConfiguration["region"];
  title: string;
}> => [
  { value: "cn", title: t("mainlandChina") },
  { value: "de", title: t("europe") },
  { value: "i2", title: t("india") },
  { value: "ru", title: t("russia") },
  { value: "sg", title: t("singapore") },
  { value: "us", title: t("unitedStates") },
];

export function resolveActionIconName(trigger: {
  iconKey?: ActionIconName;
  label: string;
}): ActionIconName {
  if (trigger.iconKey) return trigger.iconKey;
  const label = trigger.label;
  if (/左转|rotate.?left|turn.?left/i.test(label)) return "rotate_left";
  if (/右转|rotate.?right|turn.?right/i.test(label)) return "rotate_right";
  if (/清扫|开始|启动|加热|连接|播放|开机|唤醒|start|clean|play|heat|wake/i.test(label)) return "play";
  if (/暂停|pause/i.test(label)) return "pause";
  if (/停止|取消|关机|stop|cancel|power.?off/i.test(label)) return "stop";
  if (/回充|出仓|dock|charge|return/i.test(label)) return "dock";
  if (/集尘|dust|empty/i.test(label)) return "dust";
  if (/洗拖布|清洗|wash|mop/i.test(label)) return "wash";
  if (/烘干|dry/i.test(label)) return "dry";
  if (/定位|locate|find/i.test(label)) return "locate";
  if (/出粮|喂食|feed|dispense/i.test(label)) return "dispense";
  return "refresh";
}

export function parseSpanDims(span: TileSpan): { cols: 1 | 2; rows: 1 | 2 } {
  return {
    cols: span === "2x1" || span === "2x2" ? 2 : 1,
    rows: span === "1x2" || span === "2x2" ? 2 : 1,
  };
}

export function formatSpanDims(cols: 1 | 2, rows: 1 | 2): TileSpan {
  return `${cols}x${rows}` as TileSpan;
}

export function shortRoomLabel(name: string): string {
  const trimmed = name.trim();
  return /^[\x20-\x7e]+$/.test(trimmed) ? trimmed.slice(0, 3) : trimmed.slice(0, 2);
}

/** Whether a camera appliance actually has a live video stream ready (not merely powered on). */
export function isCameraStreamLive(appliance: HomeAppliance): boolean {
  if (!appliance.online || !appliance.isActive) return false;
  return Boolean(appliance.capabilities.visionStream?.streamActive);
}
