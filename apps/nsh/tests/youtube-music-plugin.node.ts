import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { PluginHost } from "../runtime/plugins/host.js";
import {
  MediaWebPlayerBroker,
  createMediaWebPlayerCapability,
  type NativeMediaWebPlayerPort,
} from "../runtime/media-web-player.js";
import type { MediaPlaybackPresence, MediaWebPlayerEvent } from "../runtime/plugins/contracts.js";
import {
  YOUTUBE_MUSIC_PLUGIN_ID,
  youtubeMusicDefinition,
} from "../plugins/youtube-music/runtime/index.js";
import {
  parseYouTubeSearchPayload,
  searchYouTubeTracks,
  type YouTubeFetchLike,
} from "../plugins/youtube-music/runtime/search.js";

function createFakeMediaPort() {
  const htmlLoads: Array<{ html: string; baseUrl: string }> = [];
  const evals: string[] = [];
  const logins: Array<{ url: string; title?: string }> = [];
  let stopCount = 0;
  let queuedEvents: MediaWebPlayerEvent[] = [];

  const port: NativeMediaWebPlayerPort = {
    supported: () => true,
    loadHtml: (html, baseUrl) => {
      htmlLoads.push({ html, baseUrl });
    },
    evalJs: (script) => {
      evals.push(script);
    },
    stop: () => {
      stopCount += 1;
    },
    openLogin: (url, title) => {
      logins.push({ url, title });
    },
    closeLogin: () => {},
    drainEvents: () => {
      const drained = queuedEvents;
      queuedEvents = [];
      return drained;
    },
  };

  return {
    port,
    htmlLoads,
    evals,
    logins,
    getStopCount: () => stopCount,
    pushEvent: (event: MediaWebPlayerEvent) => {
      queuedEvents.push(event);
    },
  };
}

function makeFakeSearchPayload(tracks: Array<{ id: string; title: string; artist: string; duration?: string }>) {
  return {
    contents: {
      twoColumnSearchResultsRenderer: {
        primaryContents: {
          sectionListRenderer: {
            contents: [
              {
                itemSectionRenderer: {
                  contents: tracks.map((t) => ({
                    videoRenderer: {
                      videoId: t.id,
                      title: { runs: [{ text: t.title }] },
                      ownerText: { runs: [{ text: t.artist }] },
                      ...(t.duration ? { lengthText: { simpleText: t.duration } } : {}),
                    },
                  })),
                },
              },
            ],
          },
        },
      },
    },
  };
}

test("parseYouTubeSearchPayload extracts deduplicated tracks and handles HTTP errors transparently", async () => {
  const payload = makeFakeSearchPayload([
    { id: "vid1", title: "晴天", artist: "周杰伦", duration: "4:29" },
    { id: "vid1", title: "晴天 (dup)", artist: "周杰伦" },
    { id: "vid2", title: "七里香", artist: "周杰伦", duration: "4:59" },
  ]);
  const parsed = parseYouTubeSearchPayload(payload);
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[0], {
    videoId: "vid1",
    title: "晴天",
    artist: "周杰伦",
    durationText: "4:29",
  });

  const failingFetch: YouTubeFetchLike = async () => ({
    ok: false,
    status: 503,
    statusText: "Service Unavailable",
    json: async () => ({}),
  });
  const errRes = await searchYouTubeTracks("晴天", { fetchImpl: failingFetch });
  assert.equal(errRes.ok, false);
  if (!errRes.ok) {
    assert.equal(errRes.failure.stage, "youtube.search");
    assert.equal(errRes.failure.code, "ERR_YOUTUBE_SEARCH_HTTP");
    assert.match(errRes.failure.reason, /503/);
  }
});

test("youtube-music plugin plays tracks, requests voice standby, ducks on wake, and advances queue", async () => {
  const db = new DatabaseSync(":memory:");
  const broker = new MediaWebPlayerBroker();
  const fake = createFakeMediaPort();
  broker.attachNativePort(fake.port);

  const presences: Array<MediaPlaybackPresence | null> = [];
  broker.onPlaybackPresenceChange((p) => presences.push(p));

  let standbyRequests = 0;
  broker.setVoiceStandbyHandler(() => {
    standbyRequests += 1;
  });

  const fakeFetch: YouTubeFetchLike = async (_url, init) => {
    const body = JSON.parse(init?.body ?? "{}") as { query?: string };
    const q = body.query ?? "";
    if (q.includes("晴天")) {
      return {
        ok: true,
        status: 200,
        json: async () =>
          makeFakeSearchPayload([
            { id: "vid_qingtian", title: "晴天", artist: "周杰伦", duration: "4:29" },
            { id: "vid_qingtian_alt", title: "晴天 (Live)", artist: "周杰伦" },
          ]),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () =>
        makeFakeSearchPayload([
          { id: "vid_qilixiang", title: "七里香", artist: "周杰伦", duration: "4:59" },
        ]),
    };
  };

  const host = new PluginHost(
    db,
    [youtubeMusicDefinition({ fetchImpl: fakeFetch })],
    {
      createMediaWebPlayerCapability: (manifest, scope) =>
        createMediaWebPlayerCapability(manifest, scope, broker),
    },
  );

  try {
    await host.setEnabled(YOUTUBE_MUSIC_PLUGIN_ID, true);
    const voiceTools = host.ai.voiceTools();
    const playTool = voiceTools.find((t) => t.name === "play_youtube_music");
    const controlTool = voiceTools.find((t) => t.name === "control_youtube_music");
    assert.ok(playTool, "play_youtube_music voice tool should be registered");
    assert.ok(controlTool, "control_youtube_music voice tool should be registered");

    // 1. Play first track (initial load embeds videoId directly in HTML and starts in "buffering")
    broker.setAudioFocus("ducked");
    const playResult = (await playTool.execute(
      { query: "周杰伦 晴天" },
      { sessionId: "s1", signal: new AbortController().signal },
    )) as { ok: boolean; action: string; track?: { videoId: string; title: string } };
    assert.equal(playResult.ok, true);
    assert.equal(playResult.action, "buffering");
    assert.equal(playResult.track?.videoId, "vid_qingtian");
    assert.equal(fake.htmlLoads.length, 1);
    assert.ok(fake.htmlLoads[0]!.html.includes("vid_qingtian"));
    assert.equal(standbyRequests, 1);
    assert.equal(presences.at(-1)?.status, "buffering");
    assert.equal(presences.at(-1)?.title, "晴天");

    // Voice ended while the IFrame was loading. Restore the target volume on ready.
    broker.setAudioFocus("full");
    fake.pushEvent({ kind: "message", payload: { type: "ready", videoId: "vid_qingtian" } });
    broker.pumpEvents();
    assert.ok(fake.evals.at(-1)?.includes("setVolume(85)"));

    // Simulate IFrame reporting playing (stateCode 1)
    fake.pushEvent({ kind: "message", payload: { type: "state", stateCode: 1 } });
    broker.pumpEvents();
    assert.equal(presences.at(-1)?.status, "playing");

    // 2. Wake LOOI -> audioFocus becomes "ducked" -> pauses without changing playback intent
    broker.setAudioFocus("ducked");
    assert.ok(fake.evals.at(-1)?.includes("setVolume(15)"));
    assert.ok(fake.evals.at(-1)?.includes("pause()"));
    fake.pushEvent({ kind: "message", payload: { type: "state", stateCode: 2 } });
    broker.pumpEvents();
    assert.equal(presences.at(-1)?.status, "playing");
    assert.equal(presences.at(-1)?.ducked, true);

    // 3. Return to idle/standby -> audioFocus becomes "full" -> restores target volume 85
    broker.setAudioFocus("full");
    assert.ok(fake.evals.at(-1)?.includes("setVolume(85)"));
    assert.ok(fake.evals.at(-1)?.includes("resume()"));
    assert.equal(presences.at(-1)?.ducked, false);

    // 3.5. User tells LOOI to rest ("去歇着") -> dismiss_voice triggers voice standby handoff
    const dismissRes = (await controlTool.execute(
      { action: "dismiss_voice" },
      { sessionId: "s1", signal: new AbortController().signal },
    )) as { ok: boolean; dismissedVoice?: boolean };
    assert.equal(dismissRes.ok, true);
    assert.equal(dismissRes.dismissedVoice, true);
    assert.equal(standbyRequests, 2);

    // 4. Enqueue second track (should NOT interrupt current playback or request standby)
    const enqueueResult = (await playTool.execute(
      { query: "七里香", action: "enqueue" },
      { sessionId: "s1", signal: new AbortController().signal },
    )) as { ok: boolean; action?: string; queueLength?: number };
    assert.equal(enqueueResult.ok, true);
    assert.equal(enqueueResult.action, "enqueued");
    assert.equal(enqueueResult.queueLength, 1);
    assert.equal(standbyRequests, 2);

    // 5. Simulate IFrame "ended" event (stateCode 0) -> auto-advances to 七里香
    fake.pushEvent({ kind: "message", payload: { type: "state", stateCode: 0 } });
    broker.pumpEvents();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(presences.at(-1)?.title, "七里香");
    assert.ok(fake.evals.some((s) => s.includes("vid_qilixiang")));
    fake.pushEvent({ kind: "message", payload: { type: "player_error", errorCode: 150, videoId: "vid_qingtian" } });
    broker.pumpEvents();
    assert.equal(broker.playbackPresence()?.title, "七里香", "ignore a delayed error for the previous track");

    // 6. Pause & Stop
    await controlTool.execute(
      { action: "pause" },
      { sessionId: "s1", signal: new AbortController().signal },
    );
    assert.equal(presences.at(-1)?.status, "paused");
    const count = fake.evals.length;
    broker.setAudioFocus("ducked");
    broker.setAudioFocus("full");
    assert.equal(fake.evals.length, count, "focus changes must preserve a manual pause");

    await controlTool.execute(
      { action: "stop" },
      { sessionId: "s1", signal: new AbortController().signal },
    );
    assert.equal(presences.at(-1), null);
    assert.ok(fake.getStopCount() >= 1);
  } finally {
    await host.close();
    broker.close();
    db.close();
  }
});

test("youtube-music plugin falls back to alternate search candidate on embed-restricted error 150", async () => {
  const db = new DatabaseSync(":memory:");
  const broker = new MediaWebPlayerBroker();
  const fake = createFakeMediaPort();
  broker.attachNativePort(fake.port);

  const fakeFetch: YouTubeFetchLike = async (_url, init) => ({
    ok: true,
    status: 200,
    json: async () =>
      makeFakeSearchPayload(JSON.parse(init?.body ?? "{}").query === "missing" ? [] : [
        { id: "vid_restricted", title: "Restricted Track", artist: "Label" },
        { id: "vid_playable", title: "Playable Track", artist: "Artist" },
      ]),
  });

  const host = new PluginHost(
    db,
    [youtubeMusicDefinition({ fetchImpl: fakeFetch })],
    {
      createMediaWebPlayerCapability: (manifest, scope) =>
        createMediaWebPlayerCapability(manifest, scope, broker),
    },
  );

  try {
    await host.setEnabled(YOUTUBE_MUSIC_PLUGIN_ID, true);
    await host.sendCommand(YOUTUBE_MUSIC_PLUGIN_ID, {
      type: "play_query",
      query: "test",
    });
    assert.equal(broker.playbackPresence()?.title, "Restricted Track");

    // IFrame reports error 150 (embed disabled) -> auto-switches to alternate candidate
    // and does NOT keep the unplayable track in playlist
    fake.pushEvent({ kind: "message", payload: { type: "player_error", errorCode: 150 } });
    broker.pumpEvents();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(broker.playbackPresence()?.title, "Playable Track");
    fake.pushEvent({ kind: "message", payload: { type: "state", stateCode: 1 } });
    broker.pumpEvents();
    assert.deepEqual(
      broker.playbackPresence()?.playlist?.map((t) => t.id),
      ["vid_playable"],
    );
    fake.pushEvent({ kind: "message", payload: { type: "player_error", errorCode: 150 } });
    broker.pumpEvents();
    const missing = await host.sendCommand(YOUTUBE_MUSIC_PLUGIN_ID, {
      type: "play_query",
      query: "missing",
    }) as Record<string, unknown>;
    assert.equal(missing.stage, "youtube.search");
    assert.equal(missing.code, "ERR_YOUTUBE_NO_RESULTS");
    const control = host.ai.voiceTools().find((tool) => tool.name === "control_youtube_music")!;
    const status = await control.execute(
      { action: "status" },
      { sessionId: "s1", signal: new AbortController().signal },
    ) as Record<string, unknown>;
    assert.equal(status.ok, false);
    assert.equal(status.stage, "youtube.player");
    assert.equal(status.code, "ERR_YOUTUBE_IFRAME_150");
    assert.equal(status.reason, "Video owner disabled embedded playback");
  } finally {
    await host.close();
    broker.close();
    db.close();
  }
});

test("youtube-music plugin supports repeat_one, repeat_all, shuffle, shuffle_repeat, and stage control actions", async () => {
  const db = new DatabaseSync(":memory:");
  const broker = new MediaWebPlayerBroker();
  const fake = createFakeMediaPort();
  broker.attachNativePort(fake.port);

  const fakeFetch: YouTubeFetchLike = async (_url, init) => {
    const body = JSON.parse(init?.body ?? "{}") as { query?: string };
    const q = body.query ?? "";
    const id = q.includes("A") ? "vidA" : "vidB";
    return {
      ok: true,
      status: 200,
      json: async () =>
        makeFakeSearchPayload([{ id, title: `Track ${id}`, artist: "Artist" }]),
    };
  };

  const host = new PluginHost(
    db,
    [youtubeMusicDefinition({ fetchImpl: fakeFetch })],
    {
      createMediaWebPlayerCapability: (manifest, scope) =>
        createMediaWebPlayerCapability(manifest, scope, broker),
    },
  );

  try {
    await host.setEnabled(YOUTUBE_MUSIC_PLUGIN_ID, true);
    await host.sendCommand(YOUTUBE_MUSIC_PLUGIN_ID, { type: "play_query", query: "A" });
    fake.pushEvent({ kind: "message", payload: { type: "state", stateCode: 1 } });
    broker.pumpEvents();
    await host.sendCommand(YOUTUBE_MUSIC_PLUGIN_ID, { type: "play_query", query: "B", enqueue: true });
    assert.equal(broker.playbackPresence()?.playlist?.length, 2);
    assert.equal(broker.playbackPresence()?.playMode, "repeat_all");

    // Stage cycle_play_mode -> repeat_one
    broker.dispatchControlAction({ type: "cycle_play_mode" });
    assert.equal(broker.playbackPresence()?.playMode, "repeat_one");

    // Natural end in repeat_one replays Track vidA
    fake.pushEvent({ kind: "message", payload: { type: "state", stateCode: 0 } });
    broker.pumpEvents();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(broker.playbackPresence()?.currentTrackId, "vidA");

    // Stage next -> moves to vidB
    broker.dispatchControlAction({ type: "next" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(broker.playbackPresence()?.currentTrackId, "vidB");

    // Stage set_play_mode -> shuffle_repeat & play_track_id -> vidA
    broker.dispatchControlAction({ type: "set_play_mode", mode: "shuffle_repeat" });
    assert.equal(broker.playbackPresence()?.playMode, "shuffle_repeat");
    broker.dispatchControlAction({ type: "play_track_id", trackId: "vidA" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(broker.playbackPresence()?.currentTrackId, "vidA");

    const finishTrack = async () => {
      fake.pushEvent({ kind: "message", payload: { type: "state", stateCode: 0 } });
      broker.pumpEvents();
      await new Promise((resolve) => setImmediate(resolve));
    };
    broker.dispatchControlAction({ type: "set_play_mode", mode: "shuffle" });
    await finishTrack();
    assert.equal(broker.playbackPresence()?.currentTrackId, "vidB");
    await finishTrack();
    assert.equal(broker.playbackPresence(), null);
    await host.sendCommand(YOUTUBE_MUSIC_PLUGIN_ID, { type: "play_query", query: "A" });
    await finishTrack();
    assert.equal(broker.playbackPresence()?.currentTrackId, "vidB", "shuffle must start a fresh round");
  } finally {
    await host.close();
    broker.close();
    db.close();
  }
});
