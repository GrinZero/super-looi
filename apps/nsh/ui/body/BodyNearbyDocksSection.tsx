import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";
import { ActionButton } from "../Controls";
import { SignalBars } from "./BodyDockIcons";

export interface NearbyBodyCandidate {
  id: string;
  name: string;
  rssi?: number | null;
}

/** Collapsible nearby-docks scanner and quick-connect candidate list for BodySpaceView. */
export function BodyNearbyDocksSection(props: {
  connected: () => boolean;
  isDocked: () => boolean;
  scanning: () => boolean;
  scanCompleted: () => boolean;
  connecting: () => boolean;
  error: () => string | null | undefined;
  isSimulation: () => boolean;
  permissionDenied: () => boolean;
  nearbyExpanded: () => boolean;
  showNearbySection: () => boolean;
  candidates: () => NearbyBodyCandidate[];
  connectingDeviceId: () => string | null;
  onToggleNearby: () => void;
  onScan: () => void;
  onTrySimulation: () => void;
  onConnectCandidate: (candidate: NearbyBodyCandidate) => void;
}) {
  return (
    <View class="border-t border-border pt-2 gap-1.5">
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-muted-foreground text-xs font-medium">
          {props.connected() ? t("otherAvailableDocks") : t("nearbyDocks")}
        </Text>
        <If when={props.connected() && props.isDocked()}>
          <Button
            testID="body-nearby-toggle"
            hitSlop={6}
            onPress={props.onToggleNearby}
            class="min-h-8 px-2 rounded-lg hover:bg-muted active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Text class="text-muted-foreground text-xs font-medium">
              {props.nearbyExpanded()
                ? t("bodyNearbyCollapse")
                : t("bodyNearbyExpand", { count: props.candidates().length })}
            </Text>
          </Button>
        </If>
      </View>

      <If when={props.showNearbySection()}>
        <If
          when={props.candidates().length > 0}
          else={
            <View class="py-1 gap-2">
              <Text class="text-muted-foreground text-xs">
                {props.scanning()
                  ? t("scanningNearbyDocks")
                  : props.scanCompleted()
                    ? t(props.connected() ? "noOtherDocksFound" : "noNearbyDocksFound")
                    : props.error()
                      ? t("retryScanDock")
                      : t("scanToChooseDock")}
              </Text>
              <If when={!props.connected() && !props.isSimulation() && !props.permissionDenied()}>
                <View class="flex-row flex-wrap items-center gap-2">
                  <ActionButton
                    compact
                    kind="quiet"
                    testID="body-inline-scan-btn"
                    busy={props.scanning()}
                    label={t("bodyScanNow")}
                    onPress={props.onScan}
                  />
                  <ActionButton
                    compact
                    kind="quiet"
                    testID="body-inline-sim-btn"
                    label={t("bodyTrySimulation")}
                    onPress={props.onTrySimulation}
                  />
                </View>
              </If>
            </View>
          }
        >
          <View class="gap-1">
            <Each of={props.candidates()} key={(c) => c.id}>
              {(c) => {
                const isThisConnecting = () =>
                  props.connecting() && props.connectingDeviceId() === c().id;
                return (
                  <View class="min-h-11 flex-row items-center justify-between gap-2">
                    <Text
                      class="text-foreground text-sm font-medium flex-1"
                      style={{ numberOfLines: 1 }}
                    >
                      {c().name}
                    </Text>
                    <View class="flex-row items-center gap-2.5">
                      <SignalBars rssi={c().rssi ?? null} />
                      <ActionButton
                        compact
                        kind="quiet"
                        testID={`body-connect-${c().id}`}
                        busy={isThisConnecting()}
                        disabled={props.connecting()}
                        label={isThisConnecting() ? t("bodyConnectingTag") : t("connectDockBtn")}
                        onPress={() => props.onConnectCandidate(c())}
                      />
                    </View>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>
      </If>
    </View>
  );
}
