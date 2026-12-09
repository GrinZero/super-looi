import { Canvas, effect, Image, Text, View, signal, token } from "nsh";
import { Button } from "nsh/base";
import { DeviceCameraPreview } from "../../../ui/DeviceCameraPreview";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type {
  WerewolfCommand,
  WerewolfLocale,
  WerewolfPublicState,
} from "../contracts";
import { normalizeWerewolfLocale } from "../i18n";
import { readWerewolfState } from "./StageCapsule";
import { WerewolfStageIcon } from "./WerewolfIcons";

export function SeatMapPanel(props: {
  ctx: PluginViewContext<WerewolfPublicState, WerewolfCommand>;
}) {
  const selectedSeat = signal<number | null>(null);
  const st = () => readWerewolfState(props.ctx);
  effect(() => {
    const sel = selectedSeat();
    if (sel !== null && sel > st().rules.playerCount) {
      selectedSeat.set(null);
    }
  });
  const loc = (): WerewolfLocale => normalizeWerewolfLocale(st().locale);
  const spatial = () => st().spatial;
  const isScanning = () =>
    spatial()?.scanStatus === "scanning" || spatial()?.scanStatus === "calibrating";
  const mappedCount = () =>
    (spatial()?.seatAnchors ?? []).filter((a) => a.bearingDeg !== null).length;
  const firstEmptySeat = () =>
    (spatial()?.seatAnchors ?? []).find((a) => a.bearingDeg === null)?.seat ?? null;
  const seatGridColsClass = () =>
    st().rules.playerCount <= 9 ? "grid grid-cols-3 gap-2" : "grid grid-cols-4 gap-1.5";

  const onSeatPress = (seat: number) => {
    const current = selectedSeat();
    if (current === null) {
      selectedSeat.set(seat);
      return;
    }
    if (current === seat) {
      selectedSeat.set(null);
      return;
    }
    selectedSeat.set(null);
    void props.ctx.sendCommand({
      type: "swap_seat_anchors",
      seatA: current,
      seatB: seat,
    });
  };

  const scanProgressRatio = () =>
    Math.max(0, Math.min(1, (spatial()?.scanProgressDeg ?? 0) / 360));

  return (
    <View testID="werewolf-seat-map-panel" class="flex-1 min-h-0 justify-between gap-2">
      {/* Header row: title + quick scan / align actions */}
      <View class="flex-row items-center justify-between gap-1.5 shrink-0">
        <View class="flex-row items-center gap-1.5 min-w-0">
          <Text class="text-stage-fg text-base font-bold" style={{ numberOfLines: 1 }}>
            {loc() === "en-US" ? "Tabletop Map" : "桌面环视座位图"}
          </Text>
          <Text
            class={
              mappedCount() > 0
                ? "text-face-sage-core text-xs font-semibold"
                : "text-face-amber-core text-xs font-semibold"
            }
            style={{ fontVariant: ["tabular-nums"] }}
          >
            {mappedCount() > 0
              ? `${mappedCount()}/${st().rules.playerCount}`
              : loc() === "en-US"
                ? `${st().rules.playerCount} Seats`
                : `共 ${st().rules.playerCount} 人`}
          </Text>
        </View>

        <View class="flex-row items-center gap-1.5 shrink-0">
          <If when={Boolean(spatial()?.mapReusable) && !isScanning()}>
            <Button
              testID="werewolf-align-seat1-btn"
              hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
              disabled={props.ctx.busy()}
              onPress={() => {
                selectedSeat.set(null);
                void props.ctx.sendCommand({ type: "align_seat_one" });
              }}
              class="h-8 px-2.5 rounded-full border border-stage-sage-border bg-stage-sage-bg items-center justify-center active:opacity-75"
            >
              <Text class="text-face-sage-core text-xs font-semibold" style={{ numberOfLines: 1 }}>
                {loc() === "en-US" ? "Align #1" : "对齐 1 号"}
              </Text>
            </Button>
          </If>

          <Button
            testID="werewolf-start-scan-btn"
            hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
            onPress={() => {
              selectedSeat.set(null);
              if (isScanning()) {
                void props.ctx.sendCommand({ type: "cancel_tabletop_scan" });
              } else {
                void props.ctx.sendCommand({ type: "start_tabletop_scan" });
              }
            }}
            class={
              isScanning()
                ? "h-8 px-2.5 rounded-full border border-stage-rose-border bg-stage-rose-bg items-center justify-center active:opacity-75"
                : "h-8 px-2.5 rounded-full border border-stage-mist-border bg-stage-mist-bg items-center justify-center active:opacity-75"
            }
          >
            <Text
              class={
                isScanning()
                  ? "text-face-rose-core text-xs font-semibold"
                  : "text-face-mist-core text-xs font-semibold"
              }
              style={{ numberOfLines: 1 }}
            >
              {isScanning()
                ? loc() === "en-US"
                  ? "Stop Scan"
                  : "停止扫视"
                : loc() === "en-US"
                  ? "360° Scan"
                  : "环视认座"}
            </Text>
          </Button>
        </View>
      </View>

      {/* Center area: live 360° scan monitor OR interactive seat anchor ring/grid */}
      <If
        when={isScanning()}
        else={
          <View class="flex-1 min-h-0 justify-center gap-2">
            <View class={seatGridColsClass()}>
              <Each of={st().seats} key={(item) => item.seat}>
                {(seatAcc) => {
                  const s = () => seatAcc();
                  const anchor = () =>
                    spatial()?.seatAnchors.find((a) => a.seat === s().seat) ?? null;
                  const portraitUri = () => anchor()?.portraitUri ?? s().portraitDataUri;
                  const bearing = () => anchor()?.bearingDeg ?? null;
                  const isSel = () => selectedSeat() === s().seat;

                  const compact = () => st().rules.playerCount > 9;
                  const circleSize = () => (compact() ? "w-9 h-9" : "w-11 h-11");

                  return (
                    <View class="items-center justify-center">
                      <Button
                        testID={`werewolf-seat-anchor-${s().seat}`}
                        accessibilityLabel={
                          loc() === "en-US"
                            ? `Seat ${s().seat}${bearing() !== null ? `, ${Math.round(bearing()!)} degrees` : ""}`
                            : `${s().seat}号座位${bearing() !== null ? `，${Math.round(bearing()!)}度` : ""}`
                        }
                        selected={isSel()}
                        hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                        onPress={() => onSeatPress(s().seat)}
                        class="items-center justify-center gap-0.5 active:opacity-75"
                      >
                        <View
                          class={
                            isSel()
                              ? `relative ${circleSize()} rounded-full border-2 border-face-amber-edge bg-stage-amber-bg items-center justify-center overflow-hidden`
                              : bearing() !== null
                                ? `relative ${circleSize()} rounded-full border border-face-sage-edge bg-stage-sage-bg items-center justify-center overflow-hidden`
                                : `relative ${circleSize()} rounded-full border border-stage-pill-border bg-stage-tile items-center justify-center overflow-hidden`
                          }
                        >
                          <If
                            when={Boolean(portraitUri())}
                            else={
                              <Text
                                class={
                                  isSel()
                                    ? "text-face-amber-core text-xs font-bold"
                                    : bearing() !== null
                                      ? "text-face-sage-core text-xs font-bold"
                                      : "text-stage-fg text-xs font-bold"
                                }
                                style={{ fontVariant: ["tabular-nums"] }}
                              >
                                {String(s().seat)}
                              </Text>
                            }
                          >
                            <Image src={portraitUri()!} class="w-full h-full" />
                          </If>
                          <If when={Boolean(portraitUri())}>
                            <View class="absolute bottom-0 right-0 px-1 rounded-full bg-stage-panel border border-stage-pill-border">
                              <Text
                                class="text-stage-fg text-[10px] font-bold"
                                style={{ fontVariant: ["tabular-nums"] }}
                              >
                                {String(s().seat)}
                              </Text>
                            </View>
                          </If>
                        </View>
                        <If when={bearing() !== null}>
                          <Text
                            class="text-stage-pill-muted text-[10px]"
                            style={{ fontVariant: ["tabular-nums"], numberOfLines: 1 }}
                          >
                            {`${Math.round(bearing()!)}°`}
                          </Text>
                        </If>
                      </Button>
                    </View>
                  );
                }}
              </Each>
            </View>

            {/* Selection editor strip OR unassigned bystander candidates OR helper hint */}
            <If
              when={selectedSeat() !== null}
              else={
                <If
                  when={(spatial()?.unassignedCandidates.length ?? 0) > 0}
                  else={
                    <If
                      when={Boolean(spatial()?.lastError)}
                      else={
                        <Text
                          class="text-stage-pill-muted text-xs text-center"
                          style={{ numberOfLines: 1 }}
                        >
                          {mappedCount() > 0
                            ? loc() === "en-US"
                              ? "Tap 2 seats to swap, or tap 1 to set #1 / retake."
                              : "点两位互换座号；点单座可设 1 号或补拍头像。"
                            : loc() === "en-US"
                              ? "Face Seat #1 & tap 360° Scan, or deal directly."
                              : "让 LOOI 朝向 1 号点「环视认座」，或直接发牌。"}
                        </Text>
                      }
                    >
                      <View class="flex-row items-center justify-center gap-1">
                        <WerewolfStageIcon name="alert" tone="rose" size={12} />
                        <Text class="text-face-rose-core text-xs" style={{ numberOfLines: 1 }}>
                          {spatial()!.lastError!.reason}
                        </Text>
                      </View>
                    </If>
                  }
                >
                  {() => {
                    const firstExtra = spatial()!.unassignedCandidates[0]!;
                    const targetEmpty = firstEmptySeat();
                    return (
                      <View
                        testID="werewolf-unassigned-candidate-bar"
                        class="flex-row items-center justify-between gap-1.5 px-2.5 py-1.5 rounded-2xl border border-stage-amber-border bg-stage-amber-bg"
                      >
                        <Text class="text-face-amber-core text-[11px] font-medium flex-1" style={{ numberOfLines: 1 }}>
                          {loc() === "en-US"
                            ? `Extra face at ${Math.round(firstExtra.bearingDeg)}°`
                            : `检测到多余人脸（${Math.round(firstExtra.bearingDeg)}°）`}
                        </Text>
                        <If when={targetEmpty !== null}>
                          <Button
                            testID="werewolf-assign-extra-btn"
                            hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                            onPress={() => {
                              void props.ctx.sendCommand({
                                type: "assign_scan_candidate",
                                candidateId: firstExtra.id,
                                seat: targetEmpty!,
                              });
                            }}
                            class="h-8 px-2.5 rounded-full bg-stage-panel border border-stage-amber-border items-center justify-center"
                          >
                            <Text class="text-face-amber-core text-[11px] font-semibold" style={{ numberOfLines: 1 }}>
                              {loc() === "en-US" ? `Fill #${targetEmpty}` : `补入 ${targetEmpty} 号`}
                            </Text>
                          </Button>
                        </If>
                        <Button
                          testID="werewolf-dismiss-extra-btn"
                          hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                          onPress={() => {
                            void props.ctx.sendCommand({
                              type: "dismiss_scan_candidate",
                              candidateId: firstExtra.id,
                            });
                          }}
                          class="h-8 px-2.5 rounded-full bg-stage-tile border border-stage-pill-border items-center justify-center"
                        >
                          <Text class="text-stage-pill-muted text-[11px]" style={{ numberOfLines: 1 }}>
                            {loc() === "en-US" ? "Remove" : "移除围观"}
                          </Text>
                        </Button>
                      </View>
                    );
                  }}
                </If>
              }
            >
              <View
                testID="werewolf-seat-edit-bar"
                class="flex-row items-center justify-center gap-1.5 flex-wrap"
              >
                <Button
                  testID="werewolf-set-seat1-btn"
                  hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                  onPress={() => {
                    const seat = selectedSeat();
                    selectedSeat.set(null);
                    if (seat !== null) {
                      void props.ctx.sendCommand({ type: "set_seat_one_anchor", seat });
                    }
                  }}
                  class="h-8 px-2.5 rounded-full border border-stage-amber-border bg-stage-amber-bg items-center justify-center"
                >
                  <Text class="text-face-amber-core text-xs font-semibold" style={{ numberOfLines: 1 }}>
                    {loc() === "en-US" ? `Set #${selectedSeat()} as #1` : `设 ${selectedSeat()} 号为 1 号`}
                  </Text>
                </Button>
                <Button
                  testID="werewolf-retake-anchor-btn"
                  hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                  onPress={() => {
                    const seat = selectedSeat();
                    selectedSeat.set(null);
                    if (seat !== null) {
                      void props.ctx.sendCommand({ type: "capture_seat_portrait", seat });
                    }
                  }}
                  class="h-8 px-2.5 rounded-full border border-stage-pill-border bg-stage-tile items-center justify-center"
                >
                  <Text class="text-stage-pill-fg text-xs" style={{ numberOfLines: 1 }}>
                    {loc() === "en-US" ? "Retake" : "补拍"}
                  </Text>
                </Button>
                <Button
                  hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                  onPress={() => selectedSeat.set(null)}
                  class="h-8 px-2.5 rounded-full border border-stage-pill-border bg-stage-tile items-center justify-center"
                >
                  <Text class="text-stage-pill-muted text-xs" style={{ numberOfLines: 1 }}>
                    {loc() === "en-US" ? "Done" : "取消"}
                  </Text>
                </Button>
              </View>
            </If>
          </View>
        }
      >
        <View
          testID="werewolf-scanning-monitor"
          class="flex-1 min-h-0 flex-row items-center justify-center gap-3 px-2"
        >
          <If when={Boolean(st().previewSessionId)}>
            <View class="w-24 h-24 rounded-2xl overflow-hidden border border-stage-mist-border bg-stage-tile shrink-0">
              <DeviceCameraPreview
                sessionId={st().previewSessionId!}
                class="w-full h-full"
              />
            </View>
          </If>

          <View class="items-center justify-center gap-1.5">
            <View class="relative w-16 h-16 items-center justify-center">
              <Canvas
                testID="werewolf-scan-progress-arc"
                class="w-16 h-16"
                style={{ pointerEvents: "none" }}
                draw={(cx, size) => {
                  cx.clearRect(0, 0, size.width, size.height);
                  const r = Math.min(size.width, size.height) / 2 - 4;
                  const c = size.width / 2;
                  cx.lineWidth = 4;
                  cx.strokeStyle = token("stage-pill-border");
                  cx.beginPath();
                  cx.arc(c, c, r, 0, Math.PI * 2);
                  cx.stroke();

                  const ratio = scanProgressRatio();
                  if (ratio > 0) {
                    cx.strokeStyle = token("face-mist-core");
                    cx.lineCap = "round";
                    cx.beginPath();
                    cx.arc(c, c, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * ratio);
                    cx.stroke();
                  }
                }}
              />
              <Text
                class="absolute text-stage-fg text-xs font-bold"
                style={{ fontVariant: ["tabular-nums"] }}
              >
                {`${Math.round(spatial()?.scanProgressDeg ?? 0)}°`}
              </Text>
            </View>

            <Text class="text-stage-fg text-xs font-semibold text-center">
              {spatial()?.scanStatus === "calibrating"
                ? loc() === "en-US"
                  ? "Calibrating base…"
                  : "正在标定底座…"
                : loc() === "en-US"
                  ? `Scanning · ${spatial()?.scanDetectedCount ?? 0} found`
                  : `环视认座中 · 已识别 ${spatial()?.scanDetectedCount ?? 0} 人`}
            </Text>
          </View>
        </View>
      </If>
    </View>
  );
}
