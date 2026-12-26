import { signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type { YouTubeMusicCommand, YouTubeMusicState } from "../contracts";

export function YouTubeMusicSettingsView(props: {
  ctx: PluginViewContext<YouTubeMusicState, YouTubeMusicCommand>;
}) {
  const isZh = () => props.ctx.locale() === "zh-CN";
  const state = () => props.ctx.state();
  const queryDraft = signal("");
  const busy = signal(false);

  const run = async (command: YouTubeMusicCommand) => {
    busy.set(true);
    try {
      await props.ctx.sendCommand(command);
    } finally {
      busy.set(false);
    }
  };

  const submitSearch = (enqueue: boolean) => {
    const q = queryDraft().trim();
    if (!q || busy() || !state().supported) return;
    queryDraft.set("");
    void run({ type: "play_query", query: q, enqueue });
  };

  const statusText = () => {
    const st = state();
    if (!st.supported) return isZh() ? "仅支持 iOS 应用内播放" : "iOS in-app playback only";
    if (st.status === "playing") return isZh() ? "正在播放" : "Playing";
    if (st.status === "loading") return isZh() ? "缓冲中…" : "Buffering…";
    if (st.status === "paused") return isZh() ? "已暂停" : "Paused";
    if (st.status === "error") return isZh() ? "播放异常" : "Playback Error";
    return isZh() ? "空闲" : "Idle";
  };

  return (
    <View class="gap-4">
      <View class="rounded-2xl border border-border bg-card p-4 gap-3">
        <View class="flex-row items-center justify-between gap-3">
          <View class="flex-1 min-w-0 gap-1">
            <Text class="text-foreground text-sm font-semibold">
              {isZh() ? "YouTube 账号" : "YouTube account"}
            </Text>
            <Text class="text-muted-foreground text-xs">
              {isZh()
                ? "在 YouTube Music 登录或查看 Premium 会员状态。受浏览器隐私设置影响，嵌入播放器可能仍以访客身份播放。"
                : "Sign in to YouTube Music or check Premium status. Browser privacy settings may keep the embedded player signed out."}
            </Text>
          </View>
          <Button
            testID="ytm-open-login"
            disabled={!state().supported || busy()}
            onPress={() => void run({ type: "open_login" })}
            class="min-h-11 px-4 rounded-xl bg-primary items-center justify-center active:opacity-80 disabled:opacity-40"
          >
            <Text class="text-primary-foreground text-xs font-semibold">
              {isZh() ? "打开 YouTube 登录" : "Open YouTube sign-in"}
            </Text>
          </Button>
        </View>
      </View>

      {/* Quick Search & Play */}
      <View class="rounded-2xl border border-border bg-card p-4 gap-3">
        <Text class="text-foreground text-sm font-semibold">
          {isZh() ? "搜索并播放" : "Search & Play"}
        </Text>
        <View class="flex-row items-center gap-2">
          <Input
            testID="ytm-search-input"
            value={queryDraft()}
            onChange={(e) => queryDraft.set(e.value)}
            onSubmit={() => submitSearch(false)}
            placeholder={isZh() ? "输入歌名、歌手或风格，例如：周杰伦 晴天" : "Song, artist, or mood…"}
            class="flex-1 h-11 rounded-xl border border-border bg-background px-3 text-foreground text-sm"
          />
          <Button
            testID="ytm-play-search"
            disabled={!state().supported || !queryDraft().trim() || busy()}
            onPress={() => submitSearch(false)}
            class="min-h-11 px-4 rounded-xl bg-primary items-center justify-center active:opacity-80 disabled:opacity-40"
          >
            <Text class="text-primary-foreground text-xs font-semibold">
              {isZh() ? "播放" : "Play"}
            </Text>
          </Button>
          <Button
            testID="ytm-enqueue-search"
            disabled={!state().supported || !queryDraft().trim() || busy()}
            onPress={() => submitSearch(true)}
            class="min-h-11 px-3.5 rounded-xl border border-border bg-secondary items-center justify-center active:opacity-80 disabled:opacity-40"
          >
            <Text class="text-secondary-foreground text-xs font-semibold">
              {isZh() ? "加入队列" : "Queue"}
            </Text>
          </Button>
        </View>
      </View>

      {/* Now Playing & Transport Controls */}
      <View class="rounded-2xl border border-border bg-card p-4 gap-3">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-foreground text-sm font-semibold">
            {isZh() ? "当前播放" : "Now Playing"}
          </Text>
          <View class="rounded-full bg-muted px-2.5 py-1">
            <Text class="text-muted-foreground text-xs font-medium">
              {state().ducked
                ? `${statusText()} · ${isZh() ? "已降音" : "Ducked"}`
                : statusText()}
            </Text>
          </View>
        </View>

        <If
          when={Boolean(state().currentTrack)}
          else={
            <Text class="text-muted-foreground text-xs">
              {isZh()
                ? "暂未播放歌曲。直接对 LOOI 说“放一首…”或在上方搜索即可。"
                : "Nothing playing yet. Ask LOOI to play a song or search above."}
            </Text>
          }
        >
          <View class="gap-1">
            <Text class="text-foreground text-base font-semibold" style={{ numberOfLines: 2 }}>
              {state().currentTrack?.title ?? ""}
            </Text>
            <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
              {state().currentTrack?.artist ?? ""}
              {state().currentTrack?.durationText ? ` · ${state().currentTrack?.durationText}` : ""}
            </Text>
          </View>
        </If>

        <View class="flex-row flex-wrap items-center gap-2">
          <Button
            testID="ytm-prev"
            disabled={busy() || (state().history.length === 0 && state().playlist.length < 2)}
            onPress={() => void run({ type: "previous" })}
            class="min-h-11 px-3.5 rounded-xl border border-border bg-secondary items-center justify-center active:opacity-80 disabled:opacity-40"
          >
            <Text class="text-secondary-foreground text-xs font-semibold">
              {isZh() ? "上一首" : "Prev"}
            </Text>
          </Button>
          <Button
            testID="ytm-toggle"
            disabled={!state().currentTrack || busy()}
            onPress={() => void run({ type: "toggle_play_pause" })}
            class="min-h-11 px-4 rounded-xl bg-primary items-center justify-center active:opacity-80 disabled:opacity-40"
          >
            <Text class="text-primary-foreground text-xs font-semibold">
              {state().status === "playing" || state().status === "loading"
                ? isZh()
                  ? "暂停"
                  : "Pause"
                : isZh()
                  ? "继续"
                  : "Resume"}
            </Text>
          </Button>
          <Button
            testID="ytm-next"
            disabled={busy() || (state().queue.length === 0 && state().playlist.length < 2)}
            onPress={() => void run({ type: "next" })}
            class="min-h-11 px-3.5 rounded-xl border border-border bg-secondary items-center justify-center active:opacity-80 disabled:opacity-40"
          >
            <Text class="text-secondary-foreground text-xs font-semibold">
              {isZh() ? "下一首" : "Next"}
            </Text>
          </Button>
          <Button
            testID="ytm-stop"
            disabled={!state().currentTrack || busy()}
            onPress={() => void run({ type: "stop" })}
            class="min-h-11 px-3.5 rounded-xl border border-border bg-background items-center justify-center active:opacity-80 disabled:opacity-40"
          >
            <Text class="text-foreground text-xs font-semibold">
              {isZh() ? "停止" : "Stop"}
            </Text>
          </Button>
        </View>

        {/* Volume Row */}
        <View class="flex-row items-center justify-between gap-2 pt-1">
          <Text class="text-muted-foreground text-xs" style={{ fontVariant: ["tabular-nums"] }}>
            {isZh() ? `音量：${state().volume}%` : `Volume: ${state().volume}%`}
          </Text>
          <View class="flex-row items-center gap-2">
            <Button
              testID="ytm-vol-down"
              disabled={state().volume <= 0 || busy()}
              onPress={() => void run({ type: "set_volume", volume: Math.max(0, state().volume - 10) })}
              class="min-h-11 px-3.5 rounded-xl border border-border bg-secondary items-center justify-center active:opacity-80 disabled:opacity-40"
            >
              <Text class="text-secondary-foreground text-xs font-semibold">-10%</Text>
            </Button>
            <Button
              testID="ytm-vol-up"
              disabled={state().volume >= 100 || busy()}
              onPress={() => void run({ type: "set_volume", volume: Math.min(100, state().volume + 10) })}
              class="min-h-11 px-3.5 rounded-xl border border-border bg-secondary items-center justify-center active:opacity-80 disabled:opacity-40"
            >
              <Text class="text-secondary-foreground text-xs font-semibold">+10%</Text>
            </Button>
          </View>
        </View>

        <If when={Boolean(state().lastError)}>
          <View class="rounded-xl bg-destructive/10 px-3 py-2">
            <Text class="text-destructive text-xs">{state().lastError ?? ""}</Text>
          </View>
        </If>
      </View>

      {/* Up Next Queue */}
      <If when={state().queue.length > 0}>
        <View class="rounded-2xl border border-border bg-card p-4 gap-2.5">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-foreground text-sm font-semibold">
              {isZh()
                ? `待播队列 (${state().queue.length})`
                : `Up Next (${state().queue.length})`}
            </Text>
            <Button
              testID="ytm-clear-queue"
              onPress={() => void run({ type: "clear_queue" })}
              class="min-h-9 px-3 rounded-lg border border-border bg-background items-center justify-center active:opacity-80"
            >
              <Text class="text-muted-foreground text-xs font-medium">
                {isZh() ? "清空" : "Clear"}
              </Text>
            </Button>
          </View>
          <View class="gap-1.5">
            <Each of={[...state().queue]} key={(item) => item.videoId}>
              {(track, idx) => (
                <Button
                  onPress={() => void run({ type: "play_queue_index", index: idx() })}
                  class="min-h-11 rounded-xl border border-border bg-background px-3 py-2 flex-row items-center justify-between gap-2 active:opacity-75"
                >
                  <View class="flex-1 min-w-0">
                    <Text class="text-foreground text-xs font-medium" style={{ numberOfLines: 1 }}>
                      {track().title}
                    </Text>
                    <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
                      {track().artist}
                    </Text>
                  </View>
                  <Text class="text-muted-foreground text-xs shrink-0">
                    {track().durationText ?? ""}
                  </Text>
                </Button>
              )}
            </Each>
          </View>
        </View>
      </If>
    </View>
  );
}
