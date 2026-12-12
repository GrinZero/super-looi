import { t } from "../i18n";
import { cleanup, computed, effect, signal, Text, View, Scroll } from "nsh";
import { AlertDialog, Button } from "nsh/base";
import type { createAppStore } from "../store";
import { ActionButton, SwitchRow } from "./Controls";
import { BodyControlsCard } from "./body/BodyControlsCard";
import { BodyNearbyDocksSection } from "./body/BodyNearbyDocksSection";
import { BatteryIcon, DockMiniIcon, DockStatusPill } from "./body/BodyDockIcons";

/** Landscape LOOI motorized dock connection and hardware control workspace. */
export function BodySpaceView(props: {
  store: ReturnType<typeof createAppStore>;
}) {
  const status = () => props.store.bodyStatus();
  const config = () => props.store.bodyConfiguration();
  const isSimulation = () => status().mode === "simulation";
  const canControlMotion = () => status().connected && !status().connecting;
  const canControlLight = () => status().connected && !status().connecting;
  const connectionBusy = () => status().scanning || status().connecting;

  const headDraft = signal<number | null>(null);
  type HeadRequest = number | "head_up" | "head_center" | "head_down";
  let requestedHead: HeadRequest | null = null;
  let headWrite: Promise<void> | null = null;
  let headRevision = 0;

  const wheelDraft = signal<{ speed: number; turn: number } | null>(null);
  const wheelResetToken = signal(0);

  const lightDraft = signal<number | null>(null);
  const lastNonZeroBrightness = signal(128);
  type LightRequest =
    | { kind: "set"; brightness: number }
    | { kind: "on"; brightness: number }
    | { kind: "off" };
  let requestedLight: LightRequest | null = null;
  let lightWrite: Promise<void> | null = null;
  let lightRevision = 0;

  effect(() => {
    const reported = status().lightBrightness;
    if (reported > 0) lastNonZeroBrightness.set(reported);
  });

  effect(() => {
    if (!canControlMotion()) {
      ++headRevision;
      requestedHead = null;
      if (headDraft() !== null) headDraft.set(null);
      if (wheelDraft() !== null) wheelDraft.set(null);
    }
  });

  effect(() => {
    if (!canControlLight()) {
      ++lightRevision;
      requestedLight = null;
      if (lightDraft() !== null) lightDraft.set(null);
    }
  });

  const stopControls = () => {
    ++headRevision;
    ++lightRevision;
    requestedHead = null;
    requestedLight = null;
    wheelResetToken.update((n) => n + 1);
    wheelDraft.set(null);
    headDraft.set(null);
    lightDraft.set(null);
    void props.store.stopBody();
  };
  const pageActive = computed(() => props.store.activeSpace() === "body");
  effect(() => {
    if (!pageActive()) stopControls();
  });
  cleanup(() => {
    if (pageActive()) stopControls();
  });

  const flushHead = (): Promise<void> => {
    if (headWrite) return headWrite;
    headWrite = (async () => {
      while (requestedHead !== null) {
        const request = requestedHead;
        requestedHead = null;
        if (typeof request === "number") {
          await props.store.controlBody("head_set", undefined, request);
        } else {
          await props.store.controlBody(request);
        }
      }
    })().finally(() => {
      headWrite = null;
      if (requestedHead !== null) void flushHead();
    });
    return headWrite;
  };

  const requestHead = (degrees: number) => {
    ++headRevision;
    headDraft.set(degrees);
    requestedHead = degrees;
    return flushHead();
  };

  const setHeadPreset = (action: "head_up" | "head_center" | "head_down") => {
    const revision = ++headRevision;
    requestedHead = action;
    headDraft.set(action === "head_up" ? 85 : action === "head_down" ? 25 : 55);
    void flushHead().finally(() => {
      if (revision === headRevision) headDraft.set(null);
    });
  };

  const flushLight = (): Promise<void> => {
    if (lightWrite) return lightWrite;
    lightWrite = (async () => {
      while (requestedLight !== null) {
        const request = requestedLight;
        requestedLight = null;
        if (request.kind === "set") {
          await props.store.controlBody("light_set", undefined, undefined, {
            brightness: request.brightness,
          });
        } else if (request.kind === "on") {
          await props.store.controlBody("light_on", undefined, undefined, {
            brightness: request.brightness,
          });
        } else {
          await props.store.controlBody("light_off");
        }
      }
    })().finally(() => {
      lightWrite = null;
      if (requestedLight !== null) void flushLight();
    });
    return lightWrite;
  };

  const effectiveLightBytes = () => {
    if (!status().connected) return 0;
    const draft = lightDraft();
    if (draft !== null) return draft;
    if (!status().lightOn) return 0;
    return status().lightBrightness > 0 ? status().lightBrightness : 128;
  };

  const effectiveLightOn = () => effectiveLightBytes() > 0;
  const effectiveLightPercent = () => Math.round((effectiveLightBytes() / 255) * 100);

  const percentToLightByte = (percent: number): number => {
    const clamped = Math.max(0, Math.min(100, Math.round(percent)));
    if (clamped === 0) return 0;
    return Math.max(1, Math.min(255, Math.round((clamped / 100) * 255)));
  };

  const requestLightPercent = (percent: number) => {
    ++lightRevision;
    const byte = percentToLightByte(percent);
    if (byte > 0) lastNonZeroBrightness.set(byte);
    lightDraft.set(byte);
    requestedLight = { kind: "set", brightness: byte };
    return flushLight();
  };

  const toggleLight = () => {
    const revision = ++lightRevision;
    if (effectiveLightOn()) {
      const current = effectiveLightBytes();
      if (current > 0) lastNonZeroBrightness.set(current);
      lightDraft.set(0);
      requestedLight = { kind: "off" };
    } else {
      const target = lastNonZeroBrightness() > 0 ? lastNonZeroBrightness() : 128;
      lightDraft.set(target);
      requestedLight = { kind: "on", brightness: target };
    }
    void flushLight().finally(() => {
      if (revision === lightRevision) lightDraft.set(null);
    });
  };

  const confirmForgetDock = async () => {
    const name = status().deviceName || t("looiDesktopDock");
    const result = await AlertDialog.show({
      title: t("bodyForgetConfirmTitle", { name }),
      description: t("bodyForgetConfirmDesc"),
      actions: [
        { id: "cancel", label: t("cancel"), role: "cancel" },
        { id: "confirm", label: t("forgetSavedDock"), role: "destructive" },
      ],
    });
    if (result.action === "confirm") {
      await props.store.forgetSavedDock();
    }
  };

  const wheelVectorLabel = () => {
    const vec = wheelDraft() ?? status().motion;
    if (vec.speed === 0 && vec.turn === 0) return t("wheelVectorIdle");
    const fmt = (n: number) => (n > 0 ? `+${n}` : String(n));
    return t("wheelVectorLive", { speed: fmt(vec.speed), turn: fmt(vec.turn) });
  };

  const otherCandidates = () => {
    const currentId = status().deviceId;
    return status().candidates.filter((c) => !status().connected || c.id !== currentId);
  };
  const nearbyExpanded = signal(false);
  const connectingDeviceId = signal<string | null>(null);
  const disconnectBusy = signal(false);
  const permissionDenied = () => !isSimulation() && status().permission === "denied";
  const showNearbySection = () =>
    !(status().connected && status().isDocked) ||
    nearbyExpanded() ||
    status().scanning ||
    (status().scanCompleted && otherCandidates().length > 0);

  return (
    <View class="flex-1 flex-row gap-3 min-h-0">
      <View style={{ flex: 5, minWidth: 0, minHeight: 0 }}>
        <Scroll class="flex-1" contentClass="gap-2.5 pb-2">
          <View class="rounded-2xl border border-border bg-card p-3 gap-2.5">
            <View class="flex-row items-center gap-3">
              <DockMiniIcon />
              <View class="flex-1 min-w-0 gap-1">
                <Text
                  testID="body-device-title"
                  role="header"
                  class="text-foreground text-lg font-bold"
                  style={{ numberOfLines: 1 }}
                >
                  {status().deviceName || t("looiDesktopDock")}
                </Text>
                <DockStatusPill
                  connecting={status().connecting}
                  connected={status().connected}
                  isDocked={status().isDocked}
                  scanning={status().scanning}
                />
              </View>
            </View>

            <If when={status().connected}>
              <View
                testID="body-power-row"
                class="min-h-11 rounded-xl bg-muted border border-border px-3 py-1 flex-row items-center justify-between gap-2"
              >
                <View class="flex-row items-center gap-2 flex-1 min-w-0">
                  <BatteryIcon
                    percent={status().powerStatus?.batteryPercent ?? null}
                    externalPower={Boolean(status().powerStatus?.externalPower)}
                  />
                  <Text
                    testID="body-power-percent"
                    class="text-foreground text-sm font-semibold"
                    style={{ fontVariant: ["tabular-nums"] }}
                  >
                    {status().powerStatus ? `${status().powerStatus!.batteryPercent}%` : "—"}
                  </Text>
                  <Text
                    testID="body-power-source"
                    class={
                      status().powerStatus?.externalPower
                        ? "text-verified text-xs font-medium flex-1"
                        : "text-muted-foreground text-xs font-medium flex-1"
                    }
                    style={{ numberOfLines: 1 }}
                  >
                    {status().powerStatus
                      ? status().powerStatus!.externalPower
                        ? t("externalPowerTag")
                        : t("batteryPowerTag")
                      : status().powerReading
                        ? t("readingPower")
                        : t("powerUnread")}
                  </Text>
                </View>
                <Button
                  testID="body-power-refresh"
                  accessibilityLabel={t("refreshPower")}
                  hitSlop={{ top: 4, bottom: 4 }}
                  disabled={status().powerReading}
                  onPress={() => void props.store.refreshBodyPower()}
                  class="min-h-9 px-3 rounded-lg border border-border bg-card items-center justify-center hover:bg-accent transition-colors duration-150 motion-reduce:transition-none active:opacity-75 disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <Text class="text-foreground text-xs font-medium">
                    {status().powerReading ? t("readingPower") : t("refreshPower")}
                  </Text>
                </Button>
              </View>
            </If>

            <If
              when={isSimulation()}
              else={
                <View class="gap-1">
                  <SwitchRow
                    label={t("connectSavedOnLaunch")}
                    testID="body-auto-reconnect-switch"
                    checked={config().autoConnect}
                    onChange={(next) => void props.store.configureBody({ autoConnect: next })}
                  />
                  <If when={!config().savedDeviceId}>
                    <Text class="text-muted-foreground text-xs px-1">
                      {t("bodyNoSavedDockHint")}
                    </Text>
                  </If>
                </View>
              }
            >
              <SwitchRow
                label={t("simulatePlaceOnDock")}
                testID="body-sim-dock-switch"
                checked={status().isDocked}
                disabled={!status().connected}
                onChange={(next) => props.store.setSimulatedDock(next)}
              />
            </If>

            <If when={permissionDenied()}>
              <View
                testID="body-permission-denied-card"
                class="rounded-xl border border-warning-border bg-warning-bg p-3 gap-2"
              >
                <Text class="text-warning text-xs font-semibold">
                  {t("bodyPermissionDeniedTitle")}
                </Text>
                <Text class="text-foreground text-xs">
                  {t("bodyPermissionDeniedHint")}
                </Text>
                <View class="items-start">
                  <ActionButton
                    compact
                    kind="quiet"
                    testID="body-open-bt-settings"
                    label={t("bodyOpenSystemSettings")}
                    onPress={() => void props.store.openSystemSettingsFor?.("bluetooth")}
                  />
                </View>
              </View>
            </If>

            <If when={status().connected && !status().isDocked}>
              <View class="rounded-xl border border-warning-border bg-warning-bg px-3 py-2">
                <Text class="text-warning text-xs">{t("bodyUndockedControlHint")}</Text>
              </View>
            </If>

            <If when={!isSimulation() && !connectionBusy() && !permissionDenied() && status().error}>
              <Text testID="body-connection-error" class="text-warning text-xs">
                {status().error}
              </Text>
            </If>

            <BodyNearbyDocksSection
              connected={() => status().connected}
              isDocked={() => status().isDocked}
              scanning={() => status().scanning}
              scanCompleted={() => status().scanCompleted}
              connecting={() => status().connecting}
              error={() => status().error}
              isSimulation={isSimulation}
              permissionDenied={permissionDenied}
              nearbyExpanded={() => nearbyExpanded()}
              showNearbySection={showNearbySection}
              candidates={otherCandidates}
              connectingDeviceId={() => connectingDeviceId()}
              onToggleNearby={() => nearbyExpanded.update((v) => !v)}
              onScan={() => void props.store.scanBodyDevices()}
              onTrySimulation={() => void props.store.configureBody({ mode: "simulation" })}
              onConnectCandidate={(candidate) => {
                connectingDeviceId.set(candidate.id);
                void props.store
                  .connectBodyDevice({ deviceId: candidate.id, deviceName: candidate.name })
                  .finally(() => {
                    if (connectingDeviceId() === candidate.id) connectingDeviceId.set(null);
                  });
              }}
            />

            <If when={status().connected || status().connecting || config().savedDeviceId}>
              <View class="border-t border-border pt-2 gap-2">
                <If
                  when={status().connected || status().connecting}
                  else={
                    <ActionButton
                      compact
                      kind="primary"
                      testID="body-connect-primary-btn"
                      busy={status().connecting}
                      disabled={status().connecting}
                      label={status().connecting ? t("connectingDock") : t("connectSavedDock")}
                      onPress={() => void props.store.connectBodyDevice()}
                    />
                  }
                >
                  <ActionButton
                    compact
                    kind="quiet"
                    testID="body-disconnect-btn"
                    busy={disconnectBusy()}
                    label={t("disconnectDockBtn")}
                    onPress={() => {
                      disconnectBusy.set(true);
                      void props.store.disconnectBody().finally(() => disconnectBusy.set(false));
                    }}
                  />
                </If>
                <If when={!isSimulation() && Boolean(config().savedDeviceId)}>
                  <ActionButton
                    compact
                    kind="danger"
                    testID="body-forget-saved-btn"
                    label={t("forgetSavedDock")}
                    onPress={() => void confirmForgetDock()}
                  />
                </If>
              </View>
            </If>
          </View>
        </Scroll>
      </View>

      <View style={{ flex: 7, minWidth: 0, minHeight: 0 }}>
        <Scroll class="flex-1 min-h-0" contentClass="gap-2 pb-1">
          <BodyControlsCard
            connected={() => status().connected}
            canControlMotion={canControlMotion}
            canControlLight={canControlLight}
            headPose={() => status().headPose}
            headDegrees={() => headDraft() ?? status().headDegrees}
            wheelVectorLabel={wheelVectorLabel}
            wheelResetToken={() => wheelResetToken()}
            effectiveLightOn={effectiveLightOn}
            effectiveLightPercent={effectiveLightPercent}
            onEmergencyStop={() => {
              wheelResetToken.update((n) => n + 1);
              wheelDraft.set(null);
              void props.store.stopBody(true);
            }}
            onVectorChange={(speed, turn) => {
              wheelDraft.set({ speed, turn });
              void props.store.setBodyDriveVector(speed, turn);
            }}
            onWheelRelease={() => {
              wheelDraft.set(null);
              void props.store.stopBody();
            }}
            onHeadPreset={setHeadPreset}
            onHeadChange={(deg) => {
              void requestHead(deg);
            }}
            onHeadChangeEnd={(deg) => {
              const finished = requestHead(deg);
              const revision = headRevision;
              void finished.finally(() => {
                if (revision === headRevision) headDraft.set(null);
              });
            }}
            onToggleLight={toggleLight}
            onLightChange={(pct) => {
              void requestLightPercent(pct);
            }}
            onLightChangeEnd={(pct) => {
              const finished = requestLightPercent(pct);
              const revision = lightRevision;
              void finished.finally(() => {
                if (revision === lightRevision) lightDraft.set(null);
              });
            }}
          />
        </Scroll>
      </View>
    </View>
  );
}
