import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";
import type { HomeAppliance } from "../../generated/looi-ui-shared.js";
import { CameraMonitor } from "../CameraMonitor";
import { ActionButton } from "../Controls";
import { ActionIcon } from "./HomeActionIcons";
import type { HomeController } from "./home-actions";

export function HomeCameraFullPage(props: {
  ctrl: HomeController;
  appliance: () => HomeAppliance;
}) {
  const vs = () => props.appliance().capabilities.visionStream;
  const ptzBusy = () => props.ctrl.store.homeCameraPtzBusy();
  const isPtzDisabled = () =>
    ptzBusy() !== null || props.appliance().capabilities.power?.isOn === false;

  const ptzButtonClass = (dir: "left" | "right" | "up" | "down") =>
    ptzBusy() === dir
      ? "w-10 h-10 rounded-full bg-primary items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-45"
      : "w-10 h-10 rounded-full bg-card border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-45";

  return (
    <View class={props.ctrl.isWide() ? "flex-row items-start gap-4" : "gap-4"}>
      <View class={props.ctrl.isWide() ? "flex-1 gap-4" : "w-full gap-4"} style={{ minWidth: 0 }}>
        <CameraMonitor
          store={props.ctrl.store}
          cameraName={props.appliance().name}
          deviceId={props.appliance().deviceId}
          statusText={vs()?.statusText}
          resolutionBadge={vs()?.resolutionBadge}
          supportsPtz={Boolean(vs()?.supportsPtz)}
          ptzDisabled={isPtzDisabled()}
        />
        <If when={(vs()?.ptzActions.length ?? 0) > 0}>
          <View class="flex-row flex-wrap items-center gap-2">
            <Each of={vs()?.ptzActions ?? []} key={(action) => action.id}>
              {(action) => (
                <ActionButton
                  label={action().label}
                  kind="quiet"
                  onPress={() => props.ctrl.triggerAction(action())}
                />
              )}
            </Each>
          </View>
        </If>

        <If when={(vs()?.featureToggles.length ?? 0) > 0}>
          <View class="rounded-2xl border border-border bg-card p-3.5 gap-2.5">
            <Text class="text-foreground text-sm font-semibold">{t("primaryControls")}</Text>
            <View class="flex-row items-center gap-2 flex-wrap">
              <Each of={vs()?.featureToggles ?? []} key={(tog) => tog.id}>
                {(tog) => (
                  <Button
                    testID={`detail-cam-tog-${tog().id}`}
                    disabled={!tog().controllable}
                    selected={tog().isOn}
                    onPress={() => props.ctrl.togglePower(tog().entityId, tog().domain, tog().isOn)}
                    class={
                      tog().isOn
                        ? "flex-1 min-w-28 min-h-11 px-3 rounded-xl bg-verified-bg border border-verified-border flex-row items-center justify-between gap-2 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                        : "flex-1 min-w-28 min-h-11 px-3 rounded-xl bg-muted border border-border flex-row items-center justify-between gap-2 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                    }
                  >
                    <Text
                      class={
                        tog().isOn
                          ? "text-verified text-xs font-semibold"
                          : "text-foreground text-xs font-medium"
                      }
                    >
                      {tog().label}
                    </Text>
                    <ActionIcon
                      name={tog().isOn ? "check" : "power"}
                      tone={tog().isOn ? "verified" : "muted"}
                      size={15}
                    />
                  </Button>
                )}
              </Each>
            </View>
          </View>
        </If>
      </View>

      <View class={props.ctrl.isWide() ? "w-80 gap-3" : "w-full gap-3"}>
        <If when={Boolean(vs()?.supportsPtz)}>
          <View class="rounded-2xl border border-border bg-card p-3.5 gap-2.5">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-foreground text-sm font-semibold">{t("homePtzControlTitle")}</Text>
              <View
                class={
                  ptzBusy()
                    ? "px-2.5 py-0.5 rounded-full bg-verified-bg border border-verified-border"
                    : "px-2.5 py-0.5 rounded-full bg-muted border border-border"
                }
              >
                <Text
                  class={
                    ptzBusy() ? "text-verified text-xs font-semibold" : "text-muted-foreground text-xs"
                  }
                >
                  {props.appliance().capabilities.power?.isOn === false
                    ? t("homeCameraOffPtzHint")
                    : ptzBusy()
                      ? t("homePtzTurning")
                      : t("homePtzTapHint")}
                </Text>
              </View>
            </View>

            <View
              style={{ width: 136, height: 136 }}
              class="self-center rounded-full bg-muted border border-border p-1.5 items-center justify-between"
            >
              <Button
                testID="detail-cam-ptz-up"
                accessibilityLabel={t("homePtzUpA11y")}
                hitSlop={4}
                disabled={isPtzDisabled()}
                selected={ptzBusy() === "up"}
                onPress={() => void props.ctrl.store.panTiltHomeCamera(props.appliance().deviceId, "up")}
                class={ptzButtonClass("up")}
              >
                <ActionIcon
                  name="move_up"
                  tone={ptzBusy() === "up" ? "primaryFg" : "foreground"}
                  size={17}
                />
              </Button>

              <View class="w-full flex-row items-center justify-between">
                <Button
                  testID="detail-cam-ptz-left"
                  accessibilityLabel={t("homePtzLeftA11y")}
                  hitSlop={4}
                  disabled={isPtzDisabled()}
                  selected={ptzBusy() === "left"}
                  onPress={() => void props.ctrl.store.panTiltHomeCamera(props.appliance().deviceId, "left")}
                  class={ptzButtonClass("left")}
                >
                  <ActionIcon
                    name="move_left"
                    tone={ptzBusy() === "left" ? "primaryFg" : "foreground"}
                    size={17}
                  />
                </Button>

                <View class="w-9 h-9 rounded-full bg-card border border-border items-center justify-center">
                  <View
                    class={
                      ptzBusy()
                        ? "w-2.5 h-2.5 rounded-full bg-verified"
                        : "w-2 h-2 rounded-full bg-muted-foreground"
                    }
                  />
                </View>

                <Button
                  testID="detail-cam-ptz-right"
                  accessibilityLabel={t("homePtzRightA11y")}
                  hitSlop={4}
                  disabled={isPtzDisabled()}
                  selected={ptzBusy() === "right"}
                  onPress={() => void props.ctrl.store.panTiltHomeCamera(props.appliance().deviceId, "right")}
                  class={ptzButtonClass("right")}
                >
                  <ActionIcon
                    name="move_right"
                    tone={ptzBusy() === "right" ? "primaryFg" : "foreground"}
                    size={17}
                  />
                </Button>
              </View>

              <Button
                testID="detail-cam-ptz-down"
                accessibilityLabel={t("homePtzDownA11y")}
                hitSlop={4}
                disabled={isPtzDisabled()}
                selected={ptzBusy() === "down"}
                onPress={() => void props.ctrl.store.panTiltHomeCamera(props.appliance().deviceId, "down")}
                class={ptzButtonClass("down")}
              >
                <ActionIcon
                  name="move_down"
                  tone={ptzBusy() === "down" ? "primaryFg" : "foreground"}
                  size={17}
                />
              </Button>
            </View>
          </View>
        </If>

        <If when={(vs()?.modeSelectors?.length ?? 0) > 0}>
          <View class="rounded-2xl border border-border bg-card p-4 gap-3">
            <Text class="text-foreground text-sm font-semibold">
              {t("cameraStorageAndSettings")}
            </Text>
            <Each of={vs()?.modeSelectors ?? []} key={(sel) => sel.id}>
              {(sel) => (
                <View class="gap-1.5">
                  <Text class="text-muted-foreground text-xs font-medium">{sel().label}</Text>
                  <View class="flex-row items-center gap-1.5 flex-wrap">
                    <Each of={sel().capability.options} key={(opt) => opt.value}>
                      {(opt) => (
                        <Button
                          testID={`detail-cam-mode-${sel().id}-${opt().value}`}
                          disabled={!sel().capability.controllable}
                          selected={sel().capability.currentMode === opt().value}
                          onPress={() => props.ctrl.selectMode(sel().capability, opt().value)}
                          class={
                            sel().capability.currentMode === opt().value
                              ? "flex-1 min-h-10 px-2.5 rounded-xl bg-accent border border-ring items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                              : "flex-1 min-h-10 px-2.5 rounded-xl bg-muted border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                          }
                        >
                          <Text
                            class={
                              sel().capability.currentMode === opt().value
                                ? "text-foreground text-xs font-semibold"
                                : "text-muted-foreground text-xs font-medium"
                            }
                          >
                            {opt().label}
                          </Text>
                        </Button>
                      )}
                    </Each>
                  </View>
                </View>
              )}
            </Each>
          </View>
        </If>

        <If when={vs()?.storageStatusText !== undefined}>
          <View class="rounded-2xl border border-border bg-card p-4 gap-2">
            <View class="flex-row items-center justify-between">
              <Text class="text-foreground text-sm font-semibold">{t("homeStorageCardStatus")}</Text>
              <Text class="text-verified text-xs font-semibold">
                {vs()?.storageUsedPercent !== undefined
                  ? t("homeStorageUsedPercent", { percent: vs()?.storageUsedPercent ?? 0 })
                  : t("homeStorageNormal")}
              </Text>
            </View>
            <If when={vs()?.storageUsedPercent !== undefined}>
              <View class="w-full h-2 rounded-full bg-muted overflow-hidden">
                <View
                  class="h-full rounded-full bg-verified"
                  style={{ width: `${vs()?.storageUsedPercent ?? 0}%` }}
                />
              </View>
            </If>
            <Text class="text-muted-foreground text-xs">{vs()?.storageStatusText}</Text>
          </View>
        </If>
      </View>
    </View>
  );
}
