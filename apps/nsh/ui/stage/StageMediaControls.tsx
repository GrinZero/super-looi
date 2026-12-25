import { Canvas, Scroll, Text, token, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";
import type {
  MediaPlaybackPresence,
  MediaPlayerControlAction,
  MediaPlayMode,
} from "../../runtime/plugins/contracts";

type MediaIconKind =
  | "prev"
  | "next"
  | "play"
  | "pause"
  | "repeat_all"
  | "repeat_one"
  | "shuffle"
  | "shuffle_repeat"
  | "playlist"
  | "close";

function StageMediaIcon(props: {
  kind: MediaIconKind;
  tone?: "fg" | "accent" | "onAccent";
  size?: number;
}) {
  const box = () => props.size ?? 18;
  return (
    <Canvas
      style={{ width: box(), height: box(), pointerEvents: "none" }}
      draw={(cx, size) => {
        cx.clearRect(0, 0, size.width, size.height);
        cx.save();
        cx.scale(size.width / 24, size.height / 24);
        const color =
          props.tone === "onAccent"
            ? token("stage-bg")
            : props.tone === "accent"
              ? token("eye-core")
              : token("stage-pill-fg");
        cx.strokeStyle = color;
        cx.fillStyle = color;
        cx.lineWidth = 1.9;
        cx.lineCap = "round";
        cx.lineJoin = "round";

        if (props.kind === "play") {
          cx.beginPath();
          cx.moveTo(8.5, 5.5);
          cx.lineTo(19, 12);
          cx.lineTo(8.5, 18.5);
          cx.closePath();
          cx.fill();
        } else if (props.kind === "pause") {
          cx.beginPath();
          cx.roundRect(7, 5.5, 3.6, 13, 1.2);
          cx.roundRect(13.4, 5.5, 3.6, 13, 1.2);
          cx.fill();
        } else if (props.kind === "prev") {
          cx.beginPath();
          cx.moveTo(6, 6);
          cx.lineTo(6, 18);
          cx.stroke();
          cx.beginPath();
          cx.moveTo(18, 6.5);
          cx.lineTo(9.5, 12);
          cx.lineTo(18, 17.5);
          cx.closePath();
          cx.fill();
        } else if (props.kind === "next") {
          cx.beginPath();
          cx.moveTo(18, 6);
          cx.lineTo(18, 18);
          cx.stroke();
          cx.beginPath();
          cx.moveTo(6, 6.5);
          cx.lineTo(14.5, 12);
          cx.lineTo(6, 17.5);
          cx.closePath();
          cx.fill();
        } else if (props.kind === "repeat_all" || props.kind === "repeat_one") {
          cx.beginPath();
          cx.moveTo(17, 4.5);
          cx.lineTo(20, 7.5);
          cx.lineTo(17, 10.5);
          cx.moveTo(4.5, 12);
          cx.lineTo(4.5, 9.5);
          cx.quadraticCurveTo(4.5, 7.5, 6.5, 7.5);
          cx.lineTo(19.5, 7.5);
          cx.moveTo(7, 19.5);
          cx.lineTo(4, 16.5);
          cx.lineTo(7, 13.5);
          cx.moveTo(19.5, 12);
          cx.lineTo(19.5, 14.5);
          cx.quadraticCurveTo(19.5, 16.5, 17.5, 16.5);
          cx.lineTo(4.5, 16.5);
          cx.stroke();
          if (props.kind === "repeat_one") {
            // Crisp tiny "1" in center
            cx.lineWidth = 2;
            cx.beginPath();
            cx.moveTo(11.3, 10.5);
            cx.lineTo(12.4, 9.6);
            cx.lineTo(12.4, 14.3);
            cx.stroke();
          }
        } else if (props.kind === "shuffle") {
          cx.beginPath();
          cx.moveTo(4, 7.5);
          cx.lineTo(8.5, 7.5);
          cx.lineTo(15.5, 16.5);
          cx.lineTo(20, 16.5);
          cx.moveTo(17.5, 14);
          cx.lineTo(20, 16.5);
          cx.lineTo(17.5, 19);
          cx.moveTo(4, 16.5);
          cx.lineTo(8.5, 16.5);
          cx.lineTo(15.5, 7.5);
          cx.lineTo(20, 7.5);
          cx.moveTo(17.5, 5);
          cx.lineTo(20, 7.5);
          cx.lineTo(17.5, 10);
          cx.stroke();
        } else if (props.kind === "shuffle_repeat") {
          // Möbius infinity loop (∞) with 2 directional arrowheads
          cx.lineWidth = 1.85;
          cx.beginPath();
          // Left loop: center -> top-left -> bottom-left -> center
          cx.moveTo(12, 12);
          cx.bezierCurveTo(9.5, 7.2, 3.6, 7.2, 3.6, 12);
          cx.bezierCurveTo(3.6, 16.8, 9.5, 16.8, 12, 12);
          // Right loop: center -> top-right -> bottom-right -> center
          cx.bezierCurveTo(14.5, 7.2, 20.4, 7.2, 20.4, 12);
          cx.bezierCurveTo(20.4, 16.8, 14.5, 16.8, 12, 12);
          cx.stroke();
          // Arrowhead 1 on upper-right crest (pointing right/clockwise)
          cx.beginPath();
          cx.moveTo(16.2, 6.4);
          cx.lineTo(18.6, 8.2);
          cx.lineTo(15.8, 9.5);
          cx.stroke();
          // Arrowhead 2 on lower-left trough (pointing left/counter-clockwise)
          cx.beginPath();
          cx.moveTo(7.8, 17.6);
          cx.lineTo(5.4, 15.8);
          cx.lineTo(8.2, 14.5);
          cx.stroke();
        } else if (props.kind === "playlist") {
          cx.beginPath();
          cx.moveTo(4.5, 7);
          cx.lineTo(19.5, 7);
          cx.moveTo(4.5, 12);
          cx.lineTo(19.5, 12);
          cx.moveTo(4.5, 17);
          cx.lineTo(13.5, 17);
          cx.stroke();
          cx.beginPath();
          cx.arc(17.5, 17, 2.2, 0, Math.PI * 2);
          cx.fill();
        } else {
          cx.beginPath();
          cx.moveTo(7.5, 7.5);
          cx.lineTo(16.5, 16.5);
          cx.moveTo(16.5, 7.5);
          cx.lineTo(7.5, 16.5);
          cx.stroke();
        }
        cx.restore();
      }}
    />
  );
}

export function mediaPlayModeLabel(mode: MediaPlayMode): string {
  switch (mode) {
    case "repeat_one":
      return t("mediaModeRepeatOne");
    case "shuffle":
      return t("mediaModeShuffle");
    case "shuffle_repeat":
      return t("mediaModeShuffleRepeat");
    case "repeat_all":
    default:
      return t("mediaModeRepeatAll");
  }
}

const ALL_PLAY_MODES: readonly MediaPlayMode[] = [
  "repeat_all",
  "repeat_one",
  "shuffle",
  "shuffle_repeat",
];

/**
 * Style B Split Floating Bottom Dock:
 * - Left: Compact glowing glass track pill (tap to open slide-in playlist drawer)
 * - Right: Floating circular transport buttons (single-icon loop/Möbius mode, prev, glowing play/pause, next)
 * Placed in Layer 40 (completely outside Layer 35 tap-to-wake).
 */
export function StageMediaBar(props: {
  readonly media: MediaPlaybackPresence;
  readonly onControl: (action: MediaPlayerControlAction) => void;
  readonly onOpenPlaylist: () => void;
}) {
  const isPlaying = () =>
    props.media.status === "playing" || props.media.status === "buffering";
  const playMode = (): MediaPlayMode => props.media.playMode ?? "repeat_all";
  const trackCount = () => props.media.playlist?.length ?? 0;

  return (
    <View
      testID="stage-media-bar"
      class="w-full flex-row items-center justify-between gap-3"
      style={{ pointerEvents: "box-none" }}
    >
      {/* Left: Now Playing + Playlist Pill */}
      <Button
        testID="stage-media-playlist"
        accessibilityLabel={t("mediaPlaylist")}
        onPress={props.onOpenPlaylist}
        class="flex-1 min-w-0 rounded-full border border-stage-pill-border bg-glass-bg px-4 py-2 flex-row items-center gap-2.5 active:opacity-75"
        style={{ maxWidth: 420, minHeight: 46, pointerEvents: "auto" }}
      >
        <View class="flex-row items-end gap-0.5 shrink-0" accessibilityElementsHidden={true}>
          <View class="w-1 h-2.5 rounded-full bg-eye-core" />
          <View class="w-1 h-4 rounded-full bg-eye-core" />
          <View class="w-1 h-2 rounded-full bg-eye-core" />
        </View>

        <View class="flex-1 min-w-0">
          <Text
            testID="stage-media-title"
            class="text-stage-pill-fg text-sm font-medium"
            style={{ numberOfLines: 1 }}
          >
            {isPlaying()
              ? t("mediaNowPlayingSubtitle", { title: props.media.title })
              : t("mediaPausedSubtitle", { title: props.media.title })}
          </Text>
        </View>

        <View class="flex-row items-center gap-1 shrink-0 pl-1">
          <StageMediaIcon kind="playlist" size={15} />
          <If when={trackCount() > 0}>
            <Text
              class="text-stage-muted text-xs font-semibold"
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {String(trackCount())}
            </Text>
          </If>
        </View>
      </Button>

      {/* Right: Floating Circular Controls (icon-only mode, prev, glowing pause/play, next) */}
      <View
        class="flex-row items-center gap-2 shrink-0"
        style={{ pointerEvents: "auto" }}
      >
        <Button
          testID="stage-media-mode"
          accessibilityLabel={mediaPlayModeLabel(playMode())}
          hitSlop={4}
          onPress={() => props.onControl({ type: "cycle_play_mode" })}
          class="w-10 h-10 rounded-full border border-stage-pill-border bg-glass-bg items-center justify-center active:opacity-75"
        >
          <StageMediaIcon
            kind={playMode()}
            tone={playMode() !== "repeat_all" ? "accent" : "fg"}
            size={18}
          />
        </Button>

        <Button
          testID="stage-media-prev"
          accessibilityLabel={t("mediaPrevTrack")}
          hitSlop={4}
          onPress={() => props.onControl({ type: "previous" })}
          class="w-10 h-10 rounded-full border border-stage-pill-border bg-glass-bg items-center justify-center active:opacity-75"
        >
          <StageMediaIcon kind="prev" size={16} />
        </Button>

        <Button
          testID="stage-media-toggle"
          accessibilityLabel={isPlaying() ? t("mediaPause") : t("mediaPlay")}
          hitSlop={4}
          onPress={() => props.onControl({ type: "toggle_play_pause" })}
          class="w-11 h-11 rounded-full bg-eye-core items-center justify-center active:opacity-80"
        >
          <StageMediaIcon
            kind={isPlaying() ? "pause" : "play"}
            tone="onAccent"
            size={18}
          />
        </Button>

        <Button
          testID="stage-media-next"
          accessibilityLabel={t("mediaNextTrack")}
          hitSlop={4}
          onPress={() => props.onControl({ type: "next" })}
          class="w-10 h-10 rounded-full border border-stage-pill-border bg-glass-bg items-center justify-center active:opacity-75"
        >
          <StageMediaIcon kind="next" size={16} />
        </Button>
      </View>
    </View>
  );
}

/**
 * Right-side glass Playlist & Play-Mode drawer for LOOI's landscape stage.
 */
export function StagePlaylistSheet(props: {
  readonly open: boolean;
  readonly media: MediaPlaybackPresence | null;
  readonly onControl: (action: MediaPlayerControlAction) => void;
  readonly onClose: () => void;
}) {
  const playMode = (): MediaPlayMode => props.media?.playMode ?? "repeat_all";
  const tracks = () => props.media?.playlist ?? [];
  const currentId = () => props.media?.currentTrackId ?? "";

  return (
    <If when={props.open && Boolean(props.media)}>
      <View
        testID="stage-playlist-sheet"
        class="absolute inset-0 flex-row justify-end bg-backdrop p-3"
        style={{ zIndex: 50, pointerEvents: "auto" }}
      >
        {/* Tap left backdrop to dismiss */}
        <Button
          accessibilityLabel={t("close")}
          onPress={props.onClose}
          class="flex-1 bg-transparent"
        >
          <View class="flex-1" />
        </Button>

        <View
          class="h-full rounded-3xl border border-stage-pill-border bg-elevated-glass p-4 gap-3"
          style={{ width: 320 }}
        >
          {/* Header */}
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-2">
              <StageMediaIcon kind="playlist" tone="accent" size={18} />
              <Text class="text-stage-pill-fg text-sm font-semibold">
                {t("mediaPlaylist")}
              </Text>
              <Text
                class="text-stage-muted text-xs"
                style={{ fontVariant: ["tabular-nums"] }}
              >
                {`(${tracks().length})`}
              </Text>
            </View>
            <Button
              testID="stage-playlist-close"
              accessibilityLabel={t("close")}
              onPress={props.onClose}
              class="w-8 h-8 rounded-full border border-stage-pill-border bg-stage-pill-bg items-center justify-center active:opacity-75"
            >
              <StageMediaIcon kind="close" size={14} />
            </Button>
          </View>

          {/* 4-Mode Selector Row */}
          <View class="flex-row items-center gap-1.5">
            <Each of={[...ALL_PLAY_MODES]} key={(mode) => mode}>
              {(mode) => {
                const selected = () => playMode() === mode();
                return (
                  <Button
                    testID={`stage-mode-${mode()}`}
                    accessibilityLabel={mediaPlayModeLabel(mode())}
                    onPress={() => props.onControl({ type: "set_play_mode", mode: mode() })}
                    class={
                      selected()
                        ? "flex-1 h-9 rounded-full bg-eye-core items-center justify-center active:opacity-80"
                        : "flex-1 h-9 rounded-full border border-stage-pill-border bg-stage-pill-bg items-center justify-center active:opacity-75"
                    }
                  >
                    <StageMediaIcon
                      kind={mode()}
                      tone={selected() ? "onAccent" : "fg"}
                      size={16}
                    />
                  </Button>
                );
              }}
            </Each>
          </View>

          {/* Active mode text caption */}
          <Text class="text-stage-muted text-xs text-center">
            {mediaPlayModeLabel(playMode())}
          </Text>

          {/* Scrollable Track List */}
          <Scroll class="flex-1 min-h-0">
            <View class="gap-1.5">
              <If
                when={tracks().length > 0}
                else={
                  <Text class="text-stage-muted text-xs py-6 text-center">
                    {t("mediaPlaylistEmpty")}
                  </Text>
                }
              >
                <Each of={[...tracks()]} key={(item) => item.id}>
                  {(track) => {
                    const active = () => track().id === currentId();
                    return (
                      <Button
                        onPress={() => {
                          props.onControl({ type: "play_track_id", trackId: track().id });
                          props.onClose();
                        }}
                        class={
                          active()
                            ? "min-h-11 rounded-2xl border border-stage-pill-border bg-stage-pill-bg px-3 py-2 flex-row items-center justify-between gap-2 active:opacity-75"
                            : "min-h-11 rounded-2xl border border-transparent px-3 py-2 flex-row items-center justify-between gap-2 active:opacity-75"
                        }
                      >
                        <View class="flex-row items-center gap-2 flex-1 min-w-0">
                          <View
                            class={
                              active()
                                ? "w-2 h-2 rounded-full bg-eye-core shrink-0"
                                : "w-2 h-2 rounded-full bg-stage-pill-border shrink-0"
                            }
                          />
                          <View class="flex-1 min-w-0">
                            <Text
                              class={
                                active()
                                  ? "text-eye-core text-xs font-semibold"
                                  : "text-stage-pill-fg text-xs font-medium"
                              }
                              style={{ numberOfLines: 1 }}
                            >
                              {track().title}
                            </Text>
                            <If when={Boolean(track().artist)}>
                              <Text
                                class="text-stage-muted text-xs"
                                style={{ numberOfLines: 1 }}
                              >
                                {track().artist ?? ""}
                              </Text>
                            </If>
                          </View>
                        </View>
                        <If when={Boolean(track().durationText)}>
                          <Text
                            class="text-stage-muted text-xs shrink-0"
                            style={{ fontVariant: ["tabular-nums"] }}
                          >
                            {track().durationText ?? ""}
                          </Text>
                        </If>
                      </Button>
                    );
                  }}
                </Each>
              </If>
            </View>
          </Scroll>
        </View>
      </View>
    </If>
  );
}
