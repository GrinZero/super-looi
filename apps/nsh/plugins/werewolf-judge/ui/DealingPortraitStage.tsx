import { cleanup, effect, Image, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { DeviceCameraPreview } from "../../../ui/DeviceCameraPreview";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type {
  WerewolfCommand,
  WerewolfPublicState,
  WerewolfSeatPublicView,
} from "../contracts";
import { WerewolfStageIcon } from "./WerewolfIcons";

export function DealingPortraitStage(props: {
  ctx: PluginViewContext<WerewolfPublicState, WerewolfCommand>;
  seat: () => WerewolfSeatPublicView | undefined;
  previewSessionId: () => string | null;
  visionAvailable: () => boolean;
  faceAligned: () => boolean;
}) {
  const retakingSeat = signal<number | null>(null);
  const capturing = signal(false);
  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  effect(() => {
    const activeSeat = props.seat()?.seat ?? null;
    if (retakingSeat() !== null && retakingSeat() !== activeSeat) {
      retakingSeat.set(null);
    }
  });

  const loc = () => props.ctx.locale();
  const seatNum = () => props.seat()?.seat ?? 1;
  const portraitUri = () => props.seat()?.portraitDataUri ?? null;
  const hasLiveCamera = () => Boolean(props.previewSessionId());
  const canCapture = () => hasLiveCamera() || props.visionAvailable();
  const showCapturedPhoto = () =>
    Boolean(portraitUri()) && retakingSeat() !== seatNum();
  const showLivePreview = () => hasLiveCamera() && !showCapturedPhoto();

  const statusText = () => {
    if (showCapturedPhoto()) {
      return loc() === "en-US" ? "Captured" : "已抓拍";
    }
    if (canCapture()) {
      return props.faceAligned()
        ? loc() === "en-US"
          ? "Aligned"
          : "已对准"
        : loc() === "en-US"
          ? "Face Camera"
          : "请正对镜头";
    }
    return loc() === "en-US" ? "Optional" : "可跳过";
  };

  const statusTextClass = () => {
    if (showCapturedPhoto() || (canCapture() && props.faceAligned())) {
      return "text-face-sage-core text-xs font-semibold";
    }
    return "text-stage-pill-muted text-xs font-medium";
  };

  const frameClass = () =>
    showCapturedPhoto() || (canCapture() && props.faceAligned())
      ? "w-40 h-40 rounded-3xl border-2 border-face-sage-edge bg-stage-tile overflow-hidden items-center justify-center"
      : "w-40 h-40 rounded-3xl border border-stage-pill-border bg-stage-tile overflow-hidden items-center justify-center";

  const onCaptureOrRetake = async () => {
    const current = props.seat();
    if (!current || capturing()) return;
    if (showCapturedPhoto()) {
      retakingSeat.set(current.seat);
      return;
    }
    capturing.set(true);
    try {
      await props.ctx.sendCommand({
        type: "capture_seat_portrait",
        seat: current.seat,
      });
      if (!disposed && retakingSeat() === current.seat) {
        retakingSeat.set(null);
      }
    } finally {
      if (!disposed) {
        capturing.set(false);
      }
    }
  };

  return (
    <View
      testID="werewolf-dealing-portrait-stage"
      class="w-[35%] shrink-0 rounded-3xl border border-stage-pill-border bg-stage-panel p-3 items-center justify-between gap-2"
      style={{ minWidth: 232, maxWidth: 300 }}
    >
      <View class="w-full flex-row items-center justify-between gap-2 shrink-0">
        <Text
          class="text-stage-fg text-sm font-bold"
          style={{ numberOfLines: 1, fontVariant: ["tabular-nums"] }}
        >
          {loc() === "en-US"
            ? `Seat #${seatNum()} Photo`
            : `${seatNum()}号玩家头像`}
        </Text>
        <Text class={statusTextClass()} style={{ numberOfLines: 1 }}>
          {statusText()}
        </Text>
      </View>

      <View class={frameClass()}>
        <If
          when={showLivePreview()}
          else={
            <If
              when={showCapturedPhoto()}
              else={
                <WerewolfStageIcon
                  name="avatar_silhouette"
                  tone="stageMuted"
                  size={56}
                />
              }
            >
              <Image
                testID="werewolf-seat-portrait"
                src={portraitUri() ?? ""}
                class="w-full h-full rounded-3xl"
              />
            </If>
          }
        >
          <DeviceCameraPreview
            sessionId={props.previewSessionId() ?? ""}
            class="w-full h-full"
          />
        </If>
      </View>

      <If
        when={canCapture()}
        else={
          <Text
            class="text-stage-pill-muted text-xs text-center"
            style={{ numberOfLines: 2 }}
          >
            {loc() === "en-US"
              ? `Player #${seatNum()}, hold to peek your role on the right.`
              : `${seatNum()}号请查看右侧底牌，松手即遮蔽`}
          </Text>
        }
      >
        <Button
          testID="werewolf-capture-portrait-btn"
          accessibilityLabel={
            showCapturedPhoto()
              ? loc() === "en-US"
                ? "Retake player portrait"
                : "重新抓拍头像"
              : loc() === "en-US"
                ? "Capture player portrait"
                : "抓拍玩家头像"
          }
          disabled={capturing() || (!showCapturedPhoto() && props.ctx.busy())}
          onPress={() => {
            void onCaptureOrRetake();
          }}
          class={
            showLivePreview() && props.faceAligned()
              ? "w-full min-h-11 px-4 rounded-full border border-face-sage-edge bg-stage-sage-bg items-center justify-center transition-transform duration-150 active:scale-[0.97] motion-reduce:active:scale-100 disabled:opacity-50"
              : "w-full min-h-11 px-4 rounded-full border border-stage-pill-border bg-stage-tile items-center justify-center transition-transform duration-150 active:scale-[0.97] motion-reduce:active:scale-100 disabled:opacity-50"
          }
        >
          <Text
            class={
              showLivePreview() && props.faceAligned()
                ? "text-face-sage-core text-xs font-semibold"
                : "text-stage-pill-fg text-xs font-semibold"
            }
            style={{ numberOfLines: 1 }}
          >
            {capturing()
              ? loc() === "en-US"
                ? "Capturing..."
                : "抓拍中..."
              : showCapturedPhoto()
                ? loc() === "en-US"
                  ? "Retake"
                  : "重新抓拍"
                : loc() === "en-US"
                  ? "Capture Portrait"
                  : "抓拍头像"}
          </Text>
        </Button>
      </If>
    </View>
  );
}
