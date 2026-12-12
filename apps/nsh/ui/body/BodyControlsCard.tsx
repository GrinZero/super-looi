import { t } from "../../i18n";
import { Text, View, windowSize } from "nsh";
import { Button } from "nsh/base";
import { HorizontalValueSlider, VerticalPitchSlider } from "../Controls";
import { SteplessWheel } from "./SteplessWheel";

/** Right-side hardware control panel (360° stepless wheel, head pitch slider, and fill light) with concentric radii. */
export function BodyControlsCard(props: {
  connected: () => boolean;
  canControlMotion: () => boolean;
  canControlLight: () => boolean;
  headPose: () => string;
  headDegrees: () => number;
  wheelVectorLabel: () => string;
  wheelResetToken: () => number;
  effectiveLightOn: () => boolean;
  effectiveLightPercent: () => number;
  onEmergencyStop: () => void;
  onVectorChange: (speed: number, turn: number) => void;
  onWheelRelease: () => void;
  onHeadPreset: (action: "head_up" | "head_center" | "head_down") => void;
  onHeadChange: (degrees: number) => void;
  onHeadChangeEnd: (degrees: number) => void;
  onToggleLight: () => void;
  onLightChange: (percent: number) => void;
  onLightChangeEnd: (percent: number) => void;
}) {
  const wheelSize = () => Math.max(116, Math.min(136, windowSize().height - 268));

  return (
    <View class="flex-1 min-h-0 rounded-2xl border border-border bg-card p-2.5 gap-2">
      <If when={!props.connected()}>
        <View
          testID="body-controls-disconnected-banner"
          class="rounded-xl border border-border bg-muted px-3 py-1.5 flex-row items-center gap-2 shrink-0"
        >
          <View class="w-2 h-2 rounded-full bg-subtle-text shrink-0" />
          <Text class="text-muted-foreground text-xs font-medium flex-1" style={{ numberOfLines: 1 }}>
            {t("bodyControlsDisconnectedHint")}
          </Text>
        </View>
      </If>
      <View class="flex-1 min-h-0 flex-row gap-2.5">
      {/* Left Inner Sub-panel: 360° Stepless Analog Wheel */}
      <View class="flex-1 min-w-0 rounded-xl bg-background p-2.5 items-center justify-between gap-1">
        <View class="w-full flex-row items-center justify-between gap-1.5">
          <Text
            role="header"
            class="flex-1 text-foreground text-xs font-semibold"
            style={{ numberOfLines: 1 }}
          >
            {t("directionalWheel")}
          </Text>
          <Button
            testID="body-wheel-stop"
            accessibilityLabel={t("wheelStop")}
            disabled={!props.connected()}
            onPress={props.onEmergencyStop}
            class="min-w-11 min-h-11 px-2.5 rounded-full border border-border bg-card flex-row items-center justify-center gap-1.5 hover:bg-destructive-bg transition-colors duration-150 motion-reduce:transition-none active:opacity-75 disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <View class="w-2.5 h-2.5 rounded-xs bg-destructive" />
            <Text class="text-foreground text-xs font-semibold">{t("wheelStop")}</Text>
          </Button>
        </View>

        <View class="items-center justify-center">
          <SteplessWheel
            testID="body-wheel-joystick"
            accessibilityLabel={t("directionalWheel")}
            disabled={!props.canControlMotion()}
            resetToken={props.wheelResetToken()}
            size={wheelSize()}
            onVectorChange={props.onVectorChange}
            onRelease={props.onWheelRelease}
          />
        </View>

        <Text
          testID="body-wheel-vector"
          class="w-full text-muted-foreground text-xs font-medium text-center"
          style={{ fontVariant: ["tabular-nums"], numberOfLines: 1 }}
        >
          {props.wheelVectorLabel()}
        </Text>
      </View>

      {/* Right Inner Column: Head Pitch + Fill Light Brightness */}
      <View class="flex-1 min-w-0 justify-between gap-2">
        <View class="flex-1 min-h-0 rounded-xl bg-background px-2.5 py-1 flex-row items-center justify-between gap-2">
          <View class="flex-1 min-w-0 justify-between">
            <Button
              testID="body-head-up"
              disabled={!props.canControlMotion()}
              onPress={() => props.onHeadPreset("head_up")}
              class="min-h-11 px-1 rounded-lg justify-center hover:bg-accent transition-colors duration-150 motion-reduce:transition-none active:opacity-75 disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Text
                class={
                  props.headPose() === "up"
                    ? "text-foreground text-xs font-bold"
                    : "text-muted-foreground text-xs font-medium"
                }
              >
                {t("headUp")}
              </Text>
            </Button>

            <Button
              testID="body-head-center"
              disabled={!props.canControlMotion()}
              accessibilityLabel={`${t("headCenter")} · ${Math.round(props.headDegrees() * 10) / 10}°`}
              onPress={() => props.onHeadPreset("head_center")}
              class="min-h-12 px-2.5 py-1 rounded-xl bg-card border border-border items-center justify-center hover:bg-accent transition-colors duration-150 motion-reduce:transition-none active:opacity-75 disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Text
                testID="body-head-degrees"
                class="text-foreground text-xl font-bold"
                style={{ fontVariant: ["tabular-nums"] }}
              >
                {`${Math.round(props.headDegrees() * 10) / 10}°`}
              </Text>
            </Button>

            <Button
              testID="body-head-down"
              disabled={!props.canControlMotion()}
              onPress={() => props.onHeadPreset("head_down")}
              class="min-h-11 px-1 rounded-lg justify-center hover:bg-accent transition-colors duration-150 motion-reduce:transition-none active:opacity-75 disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Text
                class={
                  props.headPose() === "down"
                    ? "text-foreground text-xs font-bold"
                    : "text-muted-foreground text-xs font-medium"
                }
              >
                {t("headDown")}
              </Text>
            </Button>
          </View>

          <VerticalPitchSlider
            testID="body-head-slider"
            accessibilityLabel={t("headPitchSlider")}
            min={25}
            max={85}
            step={0}
            value={props.headDegrees()}
            disabled={!props.canControlMotion()}
            onChange={props.onHeadChange}
            onChangeEnd={props.onHeadChangeEnd}
          />
        </View>

        <View class="rounded-xl bg-background px-2.5 py-1.5 gap-0.5">
          <Button
            testID="body-light-toggle"
            selected={props.effectiveLightOn()}
            disabled={!props.canControlLight()}
            onPress={props.onToggleLight}
            class={
              props.effectiveLightOn()
                ? "min-h-11 w-full rounded-lg bg-lighting-bg border border-lighting-border px-3 flex-row items-center justify-between gap-2 transition-colors duration-150 motion-reduce:transition-none active:opacity-80 disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring"
                : "min-h-11 w-full rounded-lg bg-card border border-border px-3 flex-row items-center justify-between gap-2 hover:bg-accent transition-colors duration-150 motion-reduce:transition-none active:opacity-80 disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring"
            }
          >
            <View class="flex-row items-center gap-2 flex-1 min-w-0">
              <View
                class={
                  props.effectiveLightOn()
                    ? "w-2.5 h-2.5 rounded-full bg-lighting"
                    : "w-2.5 h-2.5 rounded-full border border-muted-foreground"
                }
              />
              <Text
                class={
                  props.effectiveLightOn()
                    ? "text-lighting text-xs font-semibold flex-1"
                    : "text-foreground text-xs font-medium flex-1"
                }
                style={{ numberOfLines: 1 }}
              >
                {props.effectiveLightOn() ? t("fillLightOn") : t("fillLightOff")}
              </Text>
            </View>
            <Text
              testID="body-light-brightness-value"
              class={
                props.effectiveLightOn()
                  ? "text-lighting text-xs font-semibold"
                  : "text-muted-foreground text-xs font-medium"
              }
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {`${props.effectiveLightPercent()}%`}
            </Text>
          </Button>

          <View class="px-1.5">
            <HorizontalValueSlider
              testID="body-light-slider"
              accessibilityLabel={t("fillLightBrightness")}
              min={0}
              max={100}
              step={1}
              value={props.effectiveLightPercent()}
              disabled={!props.canControlLight()}
              onChange={props.onLightChange}
              onChangeEnd={props.onLightChangeEnd}
            />
          </View>
        </View>
      </View>
      </View>
    </View>
  );
}
