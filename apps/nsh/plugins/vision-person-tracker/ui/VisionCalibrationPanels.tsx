import { Image, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../../i18n";
import { ActionButton, SwitchRow } from "../../../ui/Controls";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type {
  CompanionActuatorMode,
  CompanionTrackingStatus,
  SmoothedPersonTarget,
  VisionPersonTrackerCommand,
  VisionPersonTrackerState,
} from "../contracts";

interface PresetOption {
  readonly value: number;
  readonly id: string;
  readonly zhLabel: string;
  readonly enLabel: string;
}

const ALPHA_PRESETS: ReadonlyArray<PresetOption> = [
  { value: 0.25, id: "vision-alpha-025", zhLabel: "0.25 稳重", enLabel: "0.25 Steady" },
  { value: 0.45, id: "vision-alpha-045", zhLabel: "0.45 均衡", enLabel: "0.45 Balanced" },
  { value: 0.75, id: "vision-alpha-075", zhLabel: "0.75 灵敏", enLabel: "0.75 Fast" },
];

const FPS_PRESETS: ReadonlyArray<PresetOption> = [
  { value: 4, id: "vision-fps-4", zhLabel: "4 FPS 省电", enLabel: "4 FPS Eco" },
  { value: 6, id: "vision-fps-6", zhLabel: "6 FPS 标准", enLabel: "6 FPS Normal" },
  { value: 10, id: "vision-fps-10", zhLabel: "10 FPS 高刷", enLabel: "10 FPS Smooth" },
];

function PresetButtonRow(props: {
  options: ReadonlyArray<PresetOption>;
  zh: () => boolean;
  disabled: () => boolean;
  isSelected: (value: number) => boolean;
  onSelect: (value: number) => void;
}) {
  return (
    <View class="flex-row gap-2">
      <Each of={props.options} key={(item) => item.id}>
        {(item) => {
          const selected = () => props.isSelected(item().value);
          return (
            <Button
              testID={item().id}
              hitSlop={{ top: 2, bottom: 2 }}
              selected={selected()}
              accessibilityLabel={props.zh() ? item().zhLabel : item().enLabel}
              disabled={props.disabled()}
              onPress={() => props.onSelect(item().value)}
              class={
                selected()
                  ? "flex-1 min-h-10 rounded-xl bg-accent border border-ring px-2.5 items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35 transition-colors duration-150 motion-reduce:transition-none"
                  : "flex-1 min-h-10 rounded-xl bg-muted border border-transparent px-2.5 items-center justify-center hover:bg-accent/60 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35 transition-colors duration-150 motion-reduce:transition-none"
              }
            >
              <Text
                class={
                  selected()
                    ? "text-foreground text-xs font-semibold"
                    : "text-muted-foreground text-xs font-medium"
                }
              >
                {props.zh() ? item().zhLabel : item().enLabel}
              </Text>
            </Button>
          );
        }}
      </Each>
    </View>
  );
}

function formatSignedOffset(value: number | undefined | null): string {
  if (value === undefined || value === null || !Number.isFinite(value)) return "—";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(2)}`;
}

function formatActuatorMode(mode: CompanionActuatorMode | undefined, zh: boolean): string {
  switch (mode) {
    case "servo_and_gaze":
      return zh ? "眼神+底座" : "Gaze+Servo";
    case "gaze_only":
      return zh ? "纯眼神跟随" : "Gaze Only";
    case "yielded_to_consumer":
      return zh ? "已让渡上层" : "Yielded";
    case "preempted":
      return zh ? "抢占暂停" : "Preempted";
    default:
      return zh ? "待机" : "Idle";
  }
}

function formatTrackingStatus(status: CompanionTrackingStatus | undefined, zh: boolean): string {
  switch (status) {
    case "searching":
      return zh ? "搜寻人脸" : "Searching";
    case "centered":
      return zh ? "居中锁定" : "Centered";
    case "turning_left":
      return zh ? "左转对准" : "Turn Left";
    case "turning_right":
      return zh ? "右转对准" : "Turn Right";
    case "yielded_to_consumer":
      return zh ? "上层接管中" : "External Ctrl";
    case "preempted":
      return zh ? "手动抢占" : "Preempted";
    default:
      return zh ? "已停止" : "Stopped";
  }
}

/** Right-column companion follow controls, smoothing presets, and progressively disclosed live telemetry. */
export function VisionCalibrationPanels(props: {
  ctx: PluginViewContext<VisionPersonTrackerState, VisionPersonTrackerCommand>;
  zh: () => boolean;
  enabled: () => boolean;
  busy: () => boolean;
  errorText: () => string;
}) {
  const showAdvanced = signal(false);
  const st = () => props.ctx.state();
  const companionFollowEnabled = () => Boolean(st()?.companionFollowEnabled);
  const trackingStatus = () => st()?.trackingStatus ?? "idle";
  const actuatorMode = () => st()?.actuatorMode ?? "idle";
  const commandedTurn = () => st()?.commandedTurn ?? 0;
  const commandedPitchDegrees = () => st()?.commandedPitchDegrees ?? null;
  const lastPortrait = () => st()?.lastPortrait ?? null;
  const smoothingAlpha = () => st()?.smoothingAlpha ?? 0.45;
  const maxFps = () => st()?.maxFps ?? 6;
  const faceCount = () => st()?.faceCount ?? 0;
  const primaryTarget = (): SmoothedPersonTarget | null => st()?.primaryTarget ?? null;

  return (
    <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
      <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
        <View class="gap-2">
          <SwitchRow
            testID="vision-companion-follow"
            label={props.zh() ? "常驻跟脸伴随" : "Companion Face Follow"}
            checked={companionFollowEnabled()}
            disabled={!props.enabled() || props.busy()}
            onChange={(next) => {
              void props.ctx.sendCommand({ type: "set_companion_follow", enabled: next });
            }}
          />

          <View class="flex-row gap-2">
            <View class="flex-1 rounded-xl bg-background px-2.5 py-2 gap-0.5">
              <Text class="text-muted-foreground text-xs">
                {props.zh() ? "执行模式" : "Actuator"}
              </Text>
              <Text
                testID="vision-actuator-mode"
                class="text-foreground text-xs font-semibold"
                style={{ numberOfLines: 1 }}
              >
                {formatActuatorMode(actuatorMode(), props.zh())}
              </Text>
            </View>
            <View class="flex-1 rounded-xl bg-background px-2.5 py-2 gap-0.5">
              <Text class="text-muted-foreground text-xs">
                {props.zh() ? "伴随动作" : "Motion"}
              </Text>
              <Text
                testID="vision-tracking-status"
                class="text-foreground text-xs font-semibold"
                style={{ numberOfLines: 1 }}
              >
                {formatTrackingStatus(trackingStatus(), props.zh())}
              </Text>
            </View>
            <View class="flex-1 rounded-xl bg-background px-2.5 py-2 gap-0.5">
              <Text class="text-muted-foreground text-xs">
                {props.zh() ? "转向 / 俯仰" : "Turn / Pitch"}
              </Text>
              <View class="flex-row items-center gap-1">
                <Text
                  testID="vision-commanded-turn"
                  class="text-foreground text-xs font-bold font-mono tabular-nums"
                >
                  {commandedTurn() > 0 ? `+${commandedTurn()}` : String(commandedTurn())}
                </Text>
                <Text class="text-muted-foreground text-xs">/</Text>
                <Text
                  testID="vision-commanded-pitch"
                  class="text-foreground text-xs font-bold font-mono tabular-nums"
                >
                  {commandedPitchDegrees() !== null ? `${commandedPitchDegrees()}°` : "—"}
                </Text>
              </View>
            </View>
          </View>

          <If when={Boolean(lastPortrait())}>
            <View class="flex-row items-center gap-2.5 rounded-xl bg-muted border border-border p-2">
              <Image
                testID="vision-captured-portrait"
                accessibilityLabel={
                  props.zh() ? "最近抓拍座位头像缩略图" : "Captured seat portrait thumbnail"
                }
                src={lastPortrait()?.dataUri ?? ""}
                class="w-16 h-9 rounded-lg border border-border bg-secondary shrink-0"
              />
              <View class="flex-1 min-w-0 gap-0.5">
                <Text class="text-foreground text-xs font-semibold" style={{ numberOfLines: 1 }}>
                  {props.zh() ? "最近抓拍座位头像（内存态）" : "Captured Seat Portrait (Memory)"}
                </Text>
                <Text class="text-muted-foreground text-xs font-mono" style={{ numberOfLines: 1 }}>
                  {`${lastPortrait()?.width ?? 0}×${lastPortrait()?.height ?? 0} · ${
                    lastPortrait()?.primaryTarget
                      ? props.zh()
                        ? "已锁定主目标"
                        : "Target locked"
                      : props.zh()
                        ? "未检测到人脸"
                        : "No face"
                  }`}
                </Text>
              </View>
            </View>
          </If>
        </View>

        <View class="gap-2">
          <Text class="text-muted-foreground text-xs font-semibold" role="header">
            {props.zh() ? "跟随平滑度" : "Follow Smoothness"}
          </Text>
          <PresetButtonRow
            options={ALPHA_PRESETS}
            zh={props.zh}
            disabled={() => !props.enabled() || props.busy()}
            isSelected={(value) => Math.abs(smoothingAlpha() - value) < 0.05}
            onSelect={(value) => {
              void props.ctx.sendCommand({ type: "update_settings", smoothingAlpha: value });
            }}
          />
        </View>

        {/* Progressive Disclosure: Live DSP Coordinates & Sampling Rate */}
        <View class="gap-2 border-t border-border pt-2">
          <View class="flex-row">
            <ActionButton
              testID="vision-advanced-calibration-toggle"
              compact
              kind="quiet"
              label={
                showAdvanced()
                  ? t("visionAdvancedCalibrationHide")
                  : t("visionAdvancedCalibrationShow")
              }
              onPress={() => showAdvanced.update((v) => !v)}
            />
          </View>

          <If when={showAdvanced()}>
            <View class="gap-3">
              <View class="gap-2">
                <Text class="text-foreground text-xs font-semibold" role="header">
                  {props.zh() ? "主目标实时坐标读数" : "Primary Target Telemetry"}
                </Text>
                <View class="flex-row gap-2">
                  <View class="flex-1 rounded-xl bg-muted border border-border p-2.5 gap-1">
                    <Text class="text-muted-foreground text-xs">
                      {props.zh() ? "画面人数" : "Faces"}
                    </Text>
                    <Text
                      testID="vision-face-count"
                      class="text-foreground text-base font-bold font-mono tabular-nums"
                    >
                      {String(faceCount())}
                    </Text>
                  </View>
                  <View class="flex-1 rounded-xl bg-muted border border-border p-2.5 gap-1">
                    <Text class="text-muted-foreground text-xs">
                      {props.zh() ? "水平偏移 X" : "Offset X"}
                    </Text>
                    <Text
                      testID="vision-offset-x"
                      class="text-foreground text-base font-bold font-mono tabular-nums"
                    >
                      {formatSignedOffset(primaryTarget()?.offsetX)}
                    </Text>
                  </View>
                  <View class="flex-1 rounded-xl bg-muted border border-border p-2.5 gap-1">
                    <Text class="text-muted-foreground text-xs">
                      {props.zh() ? "垂直偏移 Y" : "Offset Y"}
                    </Text>
                    <Text
                      testID="vision-offset-y"
                      class="text-foreground text-base font-bold font-mono tabular-nums"
                    >
                      {formatSignedOffset(primaryTarget()?.offsetY)}
                    </Text>
                  </View>
                </View>
              </View>

              <View class="gap-2">
                <Text class="text-foreground text-xs font-semibold" role="header">
                  {props.zh() ? "默认追踪采样帧率" : "Default Tracking Frame Rate"}
                </Text>
                <PresetButtonRow
                  options={FPS_PRESETS}
                  zh={props.zh}
                  disabled={() => !props.enabled() || props.busy()}
                  isSelected={(value) => maxFps() === value}
                  onSelect={(value) => {
                    void props.ctx.sendCommand({ type: "update_settings", maxFps: value });
                  }}
                />
              </View>
            </View>
          </If>
        </View>

        <If when={Boolean(props.errorText())}>
          <View
            testID="vision-error-banner"
            class="rounded-xl border border-destructive bg-muted p-2.5 gap-1"
          >
            <Text class="text-destructive text-xs font-semibold">
              {props.zh() ? "最近执行异常" : "Last Error"}
            </Text>
            <Text role="alert" class="text-destructive text-xs font-mono">
              {props.errorText()}
            </Text>
          </View>
        </If>
      </Scroll>
    </View>
  );
}
