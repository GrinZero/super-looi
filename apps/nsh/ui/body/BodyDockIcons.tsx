import { Text, View } from "nsh";
import { t } from "../../i18n";

/** Stylized desktop LOOI dock glyph used on the Body connection status header. */
export function DockMiniIcon() {
  return (
    <View class="w-12 h-12 rounded-xl border border-border bg-muted items-center justify-center gap-0.5">
      <View class="w-6 h-4 rounded-sm border border-foreground bg-card flex-row items-center justify-center gap-1">
        <View class="w-1 h-1 rounded-full bg-foreground" />
        <View class="w-1 h-1 rounded-full bg-foreground" />
      </View>
      <View class="w-1.5 h-1 bg-foreground" />
      <View class="w-7 h-2 rounded-full bg-foreground" />
    </View>
  );
}

/** 4-bar BLE RSSI signal strength indicator. */
export function SignalBars(props: { rssi: number | null }) {
  const level = () => {
    const rssi = props.rssi;
    if (rssi === null) return 3;
    if (rssi >= -55) return 4;
    if (rssi >= -68) return 3;
    if (rssi >= -80) return 2;
    return 1;
  };
  const barClass = (bar: number) =>
    level() >= bar ? "w-1 rounded-full bg-foreground" : "w-1 rounded-full bg-border";

  return (
    <View class="flex-row items-end gap-0.5 h-3.5" accessibilityElementsHidden={true}>
      <View class={barClass(1)} style={{ height: 4 }} />
      <View class={barClass(2)} style={{ height: 7 }} />
      <View class={barClass(3)} style={{ height: 10 }} />
      <View class={barClass(4)} style={{ height: 13 }} />
    </View>
  );
}

/** Dock battery level gauge with semantic coloring for charging, low, and critical levels. */
export function BatteryIcon(props: { percent: number | null; externalPower: boolean }) {
  const fillWidth = () => {
    if (props.percent === null) return 0;
    return Math.max(2, Math.min(16, Math.round((props.percent / 100) * 16)));
  };
  const fillClass = () => {
    if (props.externalPower) return "h-2 rounded-xs bg-verified";
    if (props.percent !== null && props.percent <= 10) return "h-2 rounded-xs bg-destructive";
    if (props.percent !== null && props.percent < 25) return "h-2 rounded-xs bg-warning";
    return "h-2 rounded-xs bg-foreground";
  };

  return (
    <View class="flex-row items-center gap-0.5" accessibilityElementsHidden={true}>
      <View
        class="h-3.5 rounded-xs border border-muted-foreground px-0.5 flex-row items-center"
        style={{ width: 22 }}
      >
        <If when={props.percent !== null}>
          <View class={fillClass()} style={{ width: fillWidth() }} />
        </If>
      </View>
      <View class="w-0.5 h-1.5 rounded-r-xs bg-muted-foreground" />
    </View>
  );
}

/** Semantic dock connectivity & docking state badge (fully reactive to prop changes). */
export function DockStatusPill(props: {
  connecting: boolean;
  connected: boolean;
  isDocked: boolean;
  scanning: boolean;
}) {
  const pill = () => {
    if (props.connecting) {
      return {
        box: "self-start flex-row items-center gap-1.5 px-2.5 py-1 rounded-full bg-warning-bg border border-warning-border",
        dot: "w-2 h-2 rounded-full bg-warning",
        text: "text-warning text-xs font-medium",
        label: t("connectingDock"),
      };
    }
    if (props.connected && props.isDocked) {
      return {
        box: "self-start flex-row items-center gap-1.5 px-2.5 py-1 rounded-full bg-verified-bg border border-verified-border",
        dot: "w-2 h-2 rounded-full bg-verified",
        text: "text-verified text-xs font-semibold",
        label: t("dockedReady"),
      };
    }
    if (props.connected && !props.isDocked) {
      return {
        box: "self-start flex-row items-center gap-1.5 px-2.5 py-1 rounded-full bg-warning-bg border border-warning-border",
        dot: "w-2 h-2 rounded-full bg-warning",
        text: "text-warning text-xs font-semibold",
        label: t("connectedPlaceOnDock"),
      };
    }
    if (props.scanning) {
      return {
        box: "self-start flex-row items-center gap-1.5 px-2.5 py-1 rounded-full bg-muted border border-border",
        dot: "w-2 h-2 rounded-full bg-warning",
        text: "text-muted-foreground text-xs font-medium",
        label: t("scanningNearbyDocks"),
      };
    }
    return {
      box: "self-start flex-row items-center gap-1.5 px-2.5 py-1 rounded-full bg-muted border border-border",
      dot: "w-2 h-2 rounded-full bg-subtle-text",
      text: "text-muted-foreground text-xs font-medium",
      label: t("disconnectedDock"),
    };
  };

  return (
    <View testID="body-status-pill" class={pill().box}>
      <View class={pill().dot} />
      <Text class={pill().text}>{pill().label}</Text>
    </View>
  );
}
