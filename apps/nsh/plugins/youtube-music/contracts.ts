export interface YouTubeTrack {
  readonly videoId: string;
  readonly title: string;
  readonly artist: string;
  readonly durationText?: string;
}

export type YouTubePlaybackStatus = "idle" | "loading" | "playing" | "paused" | "error";

export type YouTubePlayMode =
  | "repeat_all"
  | "repeat_one"
  | "shuffle"
  | "shuffle_repeat";

export interface YouTubeMusicState {
  readonly supported: boolean;
  readonly status: YouTubePlaybackStatus;
  readonly playMode: YouTubePlayMode;
  readonly currentTrack: YouTubeTrack | null;
  readonly playlist: readonly YouTubeTrack[];
  readonly queue: readonly YouTubeTrack[];
  readonly history: readonly YouTubeTrack[];
  readonly volume: number;
  readonly ducked: boolean;
  readonly loginSheetOpen: boolean;
  readonly lastQuery: string;
  readonly lastError?: string;
}

export type YouTubeMusicCommand =
  | { readonly type: "open_login" }
  | { readonly type: "close_login" }
  | { readonly type: "play_query"; readonly query: string; readonly enqueue?: boolean }
  | { readonly type: "toggle_play_pause" }
  | { readonly type: "pause" }
  | { readonly type: "resume" }
  | { readonly type: "next" }
  | { readonly type: "previous" }
  | { readonly type: "stop" }
  | { readonly type: "set_volume"; readonly volume: number }
  | { readonly type: "set_play_mode"; readonly mode: YouTubePlayMode }
  | { readonly type: "cycle_play_mode" }
  | { readonly type: "play_track_id"; readonly trackId: string }
  | { readonly type: "play_queue_index"; readonly index: number }
  | { readonly type: "clear_queue" };
