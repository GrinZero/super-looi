import { Canvas, Text, token, View } from "nsh";
import { t } from "../../../i18n";

/**
 * Native Canvas bar chart primitive for Intelligent UI.
 * Redraws strictly when data/size/theme changes (zero polling), renders a clean
 * baseline when all values are 0, and exposes an accessible text summary alongside.
 */
export function IntelligentUiBars(props: {
  readonly id: string;
  readonly label: () => string;
  readonly values: () => readonly number[];
  readonly labels: () => readonly string[];
}) {
  const allZero = () => {
    const vals = props.values();
    return vals.length === 0 || vals.every((v) => !Number.isFinite(v) || v <= 0);
  };

  const summaryText = () => {
    const vals = props.values();
    const lbls = props.labels();
    if (allZero()) return t("iuiBarsEmpty");
    const items: string[] = [];
    for (let i = 0; i < Math.min(vals.length, lbls.length); i++) {
      items.push(
        t("iuiBarsItemSummary", {
          label: lbls[i] ?? "",
          value: String(vals[i] ?? 0),
        }),
      );
    }
    return items.join(" · ");
  };

  return (
    <View
      testID={`iui-bars-${props.id}`}
      accessibilityLabel={`${props.label()} ${summaryText()}`}
      class="w-full rounded-xl border border-stage-pill-border bg-stage-tile px-3 py-2 gap-1.5"
    >
      <View class="flex-row items-baseline justify-between gap-2">
        <Text class="text-xs font-medium text-stage-muted" style={{ numberOfLines: 1, flexShrink: 1 }}>
          {props.label()}
        </Text>
        <Text
          testID={`iui-bars-summary-${props.id}`}
          class="text-xs font-medium text-stage-fg"
          style={{ numberOfLines: 1, flexShrink: 1, fontVariant: ["tabular-nums"] }}
        >
          {summaryText()}
        </Text>
      </View>

      <Canvas
        testID={`iui-bars-canvas-${props.id}`}
        accessibilityElementsHidden={true}
        class="w-full"
        style={{ height: 56 }}
        draw={(cx, size) => {
          const w = size.width;
          const h = size.height;
          cx.clearRect(0, 0, w, h);
          if (w <= 0 || h <= 0) return;

          const vals = props.values();
          const lbls = props.labels();
          const count = Math.min(vals.length, lbls.length);
          const baselineY = h - 16;
          const plotTop = 4;
          const plotHeight = Math.max(8, baselineY - plotTop);

          const borderColor = token("stage-pill-border");
          const barColor = token("eye-core");
          const mutedColor = token("stage-muted");

          cx.strokeStyle = borderColor;
          cx.lineWidth = 1;
          cx.beginPath();
          cx.moveTo(0, baselineY);
          cx.lineTo(w, baselineY);
          cx.stroke();

          if (count === 0) return;

          let maxVal = 0;
          for (let i = 0; i < count; i++) {
            const v = vals[i] ?? 0;
            if (Number.isFinite(v) && v > maxVal) maxVal = v;
          }

          const slotW = w / count;
          const barW = Math.max(8, Math.min(44, slotW * 0.56));
          cx.font = "10px system-ui";
          cx.textAlign = "center";

          for (let i = 0; i < count; i++) {
            const v = Math.max(0, Number.isFinite(vals[i] ?? 0) ? (vals[i] ?? 0) : 0);
            const centerX = slotW * i + slotW / 2;
            const barH = maxVal > 0 ? Math.max(v > 0 ? 2 : 0, (v / maxVal) * plotHeight) : 0;
            if (barH > 0) {
              cx.fillStyle = barColor;
              const x = centerX - barW / 2;
              const y = baselineY - barH;
              const r = Math.min(4, barW / 2, barH / 2);
              cx.beginPath();
              cx.moveTo(x + r, y);
              cx.lineTo(x + barW - r, y);
              cx.quadraticCurveTo(x + barW, y, x + barW, y + r);
              cx.lineTo(x + barW, baselineY);
              cx.lineTo(x, baselineY);
              cx.lineTo(x, y + r);
              cx.quadraticCurveTo(x, y, x + r, y);
              cx.closePath();
              cx.fill();
            }
            cx.fillStyle = mutedColor;
            cx.fillText((lbls[i] ?? "").slice(0, 8), centerX, h - 3);
          }
        }}
      />
    </View>
  );
}
