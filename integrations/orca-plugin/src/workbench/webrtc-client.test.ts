import type { OrcaFrameApi } from "orca/frame";
import { assert, test } from "orca/testing";
import type { EmbodiedTeleopTelemetryMessage, EmbodiedWebRtcConnectionState } from "../generated/protocol.js";
import { EmbodiedWebRtcClient, type WebRtcClientStats } from "./webrtc-client.ts";

class FakeMediaStreamTrack {
  readonly kind: "audio" | "video";
  readyState: "live" | "ended" = "live";
  stopped = false;

  constructor(kind: "audio" | "video") {
    this.kind = kind;
  }

  stop(): void {
    this.stopped = true;
    this.readyState = "ended";
  }
}

class FakeMediaStream {
  private readonly tracks: FakeMediaStreamTrack[];

  constructor(tracks: FakeMediaStreamTrack[] = []) {
    this.tracks = [...tracks];
  }

  addTrack(track: FakeMediaStreamTrack): void {
    this.tracks.push(track);
  }

  getAudioTracks(): FakeMediaStreamTrack[] {
    return this.tracks.filter((t) => t.kind === "audio");
  }

  getTracks(): FakeMediaStreamTrack[] {
    return [...this.tracks];
  }
}

class FakeDataChannel {
  readonly label: string;
  readonly options: RTCDataChannelInit | undefined;
  readyState: RTCDataChannelState = "connecting";
  sent: string[] = [];
  closed = false;
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;

  constructor(label: string, options?: RTCDataChannelInit) {
    this.label = label;
    this.options = options;
  }

  send(data: string): void {
    if (this.readyState !== "open") {
      throw new Error("DataChannel is not open");
    }
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = "closed";
  }

  simulateOpen(): void {
    this.readyState = "open";
    this.onopen?.({} as Event);
  }

  simulateMessage(data: string): void {
    this.onmessage?.({ data } as MessageEvent);
  }
}

class FakeRtpSender {
  replacedTracks: Array<MediaStreamTrack | null> = [];
  track: MediaStreamTrack | null = null;

  async replaceTrack(track: MediaStreamTrack | null): Promise<void> {
    this.track = track;
    this.replacedTracks.push(track);
  }
}

class FakePeerConnection {
  readonly transceivers: Array<{
    kind: string;
    direction?: RTCRtpTransceiverDirection;
    preferredCodecs: RTCRtpCodec[];
    sender: FakeRtpSender;
  }> = [];
  readonly createdDataChannels: FakeDataChannel[] = [];
  readonly addedIceCandidates: RTCIceCandidateInit[] = [];
  readonly operationsOrder: string[] = [];

  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  connectionState: RTCPeerConnectionState = "new";
  iceConnectionState: RTCIceConnectionState = "new";
  closed = false;

  ontrack: ((ev: RTCTrackEvent) => void) | null = null;
  onicecandidate: ((ev: RTCPeerConnectionIceEvent) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;

  statsEntries: Array<Record<string, unknown>> = [];

  addTransceiver(kind: string, init?: RTCRtpTransceiverInit) {
    this.operationsOrder.push(`addTransceiver:${kind}:${init?.direction ?? ""}`);
    const entry = {
      kind,
      direction: init?.direction,
      preferredCodecs: [] as RTCRtpCodec[],
      sender: new FakeRtpSender(),
    };
    this.transceivers.push(entry);
    return {
      sender: entry.sender,
      setCodecPreferences(codecs: RTCRtpCodec[]) {
        entry.preferredCodecs = [...codecs];
      },
    } as unknown as RTCRtpTransceiver;
  }

  createDataChannel(label: string, options?: RTCDataChannelInit) {
    this.operationsOrder.push(`createDataChannel:${label}`);
    const dc = new FakeDataChannel(label, options);
    this.createdDataChannels.push(dc);
    return dc as unknown as RTCDataChannel;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    this.operationsOrder.push("createOffer");
    return { type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n" };
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.operationsOrder.push("setLocalDescription");
    this.localDescription = desc;
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.operationsOrder.push("setRemoteDescription");
    this.remoteDescription = desc;
  }

  async addIceCandidate(cand: RTCIceCandidateInit): Promise<void> {
    this.addedIceCandidates.push(cand);
  }

  async getStats(): Promise<RTCStatsReport> {
    const map = new Map<string, Record<string, unknown>>();
    for (let i = 0; i < this.statsEntries.length; i++) {
      const item = this.statsEntries[i]!;
      map.set(String(item.id ?? `stat-${i}`), item);
    }
    return map as unknown as RTCStatsReport;
  }

  close(): void {
    this.closed = true;
    this.connectionState = "closed";
  }

  emitLocalCandidate(candidate: string): void {
    this.onicecandidate?.({
      candidate: { candidate, sdpMid: "0", sdpMLineIndex: 0 },
    } as RTCPeerConnectionIceEvent);
  }

  setConnectionState(next: RTCPeerConnectionState): void {
    this.connectionState = next;
    this.onconnectionstatechange?.();
  }
}

function createMockFrameApi(
  handlers: Record<string, (input: unknown) => unknown>,
): {
  api: OrcaFrameApi;
  emitEvent: (event: string, payload: unknown) => void;
  calls: Array<{ name: string; input: unknown }>;
} {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const calls: Array<{ name: string; input: unknown }> = [];
  return {
    calls,
    api: {
      plugin: {
        async request(name: string, input?: unknown) {
          calls.push({ name, input });
          const fn = handlers[name];
          if (!fn) throw new Error(`Unhandled RPC: ${name}`);
          return (await fn(input)) as never;
        },
        on(event: string, handler: (payload: unknown) => void) {
          let set = listeners.get(event);
          if (!set) {
            set = new Set();
            listeners.set(event, set);
          }
          set.add(handler);
          return {
            dispose() {
              set?.delete(handler);
            },
          };
        },
      },
    } as unknown as OrcaFrameApi,
    emitEvent(event, payload) {
      for (const fn of listeners.get(event) ?? []) fn(payload);
    },
  };
}

test("EmbodiedWebRtcClient negotiates H.264 recvonly video, sendrecv audio, unordered teleop DC, ICE buffering, hot reconfigure, talkback, and stats", async () => {
  let activePc!: FakePeerConnection;
  let resolveOffer!: (answer: unknown) => void;
  const states: EmbodiedWebRtcConnectionState[] = [];
  const telemetryEvents: EmbodiedTeleopTelemetryMessage[] = [];
  const statsEvents: WebRtcClientStats[] = [];
  const talkbackStates: boolean[] = [];
  const errors: string[] = [];

  const mock = createMockFrameApi({
    "mobile.webrtc.offer": () =>
      new Promise((resolve) => {
        resolveOffer = resolve;
      }),
    "mobile.webrtc.ice": () => ({ accepted: true }),
    "mobile.webrtc.reconfigure": (input) => ({
      active: true,
      sessionId: (input as { sessionId: string }).sessionId,
      state: "connected",
      facing: (input as { facing?: string }).facing ?? "front",
      maxDimension: (input as { maxDimension?: number }).maxDimension ?? 1280,
      maxFps: (input as { maxFps?: number }).maxFps ?? 30,
      audioReceive: true,
      audioSend: true,
      videoCodec: "video/H264",
      audioCodec: "audio/opus",
      dataChannelOpen: true,
      videoFramesSent: 10,
      audioFramesSent: 10,
      audioFramesReceived: 0,
      updatedAtMs: Date.now(),
    }),
    "mobile.webrtc.close": () => ({ active: false, state: "closed" }),
  });

  const micTrack = new FakeMediaStreamTrack("audio");
  let gumConstraints: MediaStreamConstraints | null = null;
  let denyMic = false;

  const client = new EmbodiedWebRtcClient(mock.api, {
    statsIntervalMs: 60_000,
    createPeerConnection: () => {
      activePc = new FakePeerConnection();
      return activePc as unknown as RTCPeerConnection;
    },
    getVideoCapabilities: () => ({
      codecs: [
        { mimeType: "video/VP8", clockRate: 90000 },
        { mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: "profile-level-id=42e01f" },
        { mimeType: "video/rtx", clockRate: 90000 },
      ],
      headerExtensions: [],
    }),
    getUserMedia: async (constraints) => {
      gumConstraints = constraints;
      if (denyMic) {
        const err = new Error("Permission denied");
        err.name = "NotAllowedError";
        throw err;
      }
      return new FakeMediaStream([micTrack]) as unknown as MediaStream;
    },
    callbacks: {
      onConnectionStateChange: (s) => states.push(s),
      onTelemetry: (t) => telemetryEvents.push(t),
      onStats: (st) => statsEvents.push(st),
      onTalkbackChange: (active) => talkbackStates.push(active),
      onError: (msg) => errors.push(msg),
    },
  });

  // Start connect (offer RPC stays pending until we resolveOffer).
  const connectPromise = client.connect({
    facing: "front",
    maxDimension: 1280,
    maxFps: 30,
    audioReceive: true,
    audioSend: true,
  });

  // Wait one microtask for createOffer + setLocalDescription + offer RPC call.
  await new Promise((r) => setTimeout(r, 10));
  const sid = client.getSessionId()!;
  assert.ok(sid.startsWith("wb-"));

  // Verify transceiver order, H.264 codec preference, sendrecv audio, and DataChannel created BEFORE createOffer.
  assert.equal(activePc.transceivers[0]?.kind, "video");
  assert.equal(activePc.transceivers[0]?.direction, "recvonly");
  assert.equal(activePc.transceivers[0]?.preferredCodecs[0]?.mimeType, "video/H264");
  assert.equal(activePc.transceivers[1]?.kind, "audio");
  assert.equal(activePc.transceivers[1]?.direction, "sendrecv");

  const dc = activePc.createdDataChannels[0]!;
  assert.equal(dc.label, "teleop");
  assert.deepEqual(dc.options, { ordered: false, maxRetransmits: 0 });
  assert.ok(
    activePc.operationsOrder.indexOf("createDataChannel:teleop") <
      activePc.operationsOrder.indexOf("createOffer"),
  );

  // Local ICE generated before offer resolves must be buffered (not sent prematurely).
  activePc.emitLocalCandidate("candidate:local-early 1 UDP 1 192.168.1.2 4000 typ host");
  assert.equal(mock.calls.filter((c) => c.name === "mobile.webrtc.ice").length, 0);

  // Early remote ICE via SSE before setRemoteDescription must be buffered too.
  mock.emitEvent("mobile.webrtc.ice", {
    sessionId: sid,
    candidate: "candidate:remote-early 1 UDP 1 192.168.1.9 5000 typ host",
    sdpMid: "0",
    sdpMLineIndex: 0,
  });
  assert.equal(activePc.addedIceCandidates.length, 0);

  // Resolve offer answer with bundled candidate.
  resolveOffer({
    sessionId: sid,
    sdp: "v=0\r\no=- 2 2 IN IP4 192.168.1.9\r\n",
    candidates: [{ candidate: "candidate:bundled 1 UDP 1 192.168.1.9 5001 typ host", sdpMid: "0", sdpMLineIndex: 0 }],
    facing: "front",
    maxDimension: 1280,
    maxFps: 30,
    audioReceive: true,
    audioSend: true,
    videoCodec: "video/H264",
    audioCodec: "audio/opus",
  });
  await connectPromise;

  // Bundled + buffered remote ICE candidates were added; buffered local ICE was flushed.
  assert.equal(activePc.addedIceCandidates.length, 2);
  assert.equal(activePc.addedIceCandidates[0]?.candidate, "candidate:bundled 1 UDP 1 192.168.1.9 5001 typ host");
  assert.equal(activePc.addedIceCandidates[1]?.candidate, "candidate:remote-early 1 UDP 1 192.168.1.9 5000 typ host");
  assert.equal(mock.calls.filter((c) => c.name === "mobile.webrtc.ice").length, 1);

  // DataChannel closed -> sendServoDrive returns false (caller falls back to WS RPC).
  assert.equal(client.sendServoDrive(40, 0, 500), false);

  // Open DataChannel -> sendServoDrive & sendBodyStop send JSON datagrams.
  dc.simulateOpen();
  assert.equal(client.isDataChannelOpen(), true);
  assert.equal(client.sendServoDrive(45, -15, 550), true);
  assert.equal(client.sendBodyStop(), true);
  assert.deepEqual(JSON.parse(dc.sent[0]!), { type: "servo.drive", seq: 1, speed: 45, turn: -15, ttlMs: 550 });
  assert.deepEqual(JSON.parse(dc.sent[1]!), { type: "body.stop", seq: 2 });

  // Inbound telemetry JSON triggers callback.
  dc.simulateMessage(JSON.stringify({ type: "telemetry", headingDeg: 128.5, servoActive: true, cliffAny: false, ts: 12345 }));
  assert.equal(telemetryEvents.length, 1);
  assert.equal(telemetryEvents[0]?.headingDeg, 128.5);
  assert.equal(telemetryEvents[0]?.servoActive, true);

  // Hot reconfigure sends RPC without tearing down PeerConnection.
  const pcBeforeReconfig = activePc;
  await client.reconfigure({ facing: "back", maxDimension: 640, maxFps: 60 });
  assert.equal(activePc, pcBeforeReconfig);
  assert.equal(activePc.closed, false);
  const reconfigCall = mock.calls.find((c) => c.name === "mobile.webrtc.reconfigure");
  assert.deepEqual(reconfigCall?.input, { sessionId: sid, facing: "back", maxDimension: 640, maxFps: 60 });

  // Speaker mute toggles attached video element cleanly.
  const fakeVideo = { muted: false, srcObject: null, play: () => Promise.resolve() } as unknown as HTMLVideoElement;
  client.attachVideoElement(fakeVideo);
  client.setSpeakerMuted(true);
  assert.equal(fakeVideo.muted, true);
  client.setSpeakerMuted(false);
  assert.equal(fakeVideo.muted, false);

  // Talkback acquires mic with AEC/NS/AGC and swaps track via replaceTrack (zero renegotiation).
  const audioSender = activePc.transceivers[1]!.sender;
  const enabled = await client.setTalkbackActive(true);
  assert.equal(enabled, true);
  assert.equal(client.isTalkbackActive(), true);
  assert.deepEqual(gumConstraints, {
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  assert.equal(audioSender.replacedTracks[0], micTrack as unknown as MediaStreamTrack);

  // Disabling talkback swaps back null and stops mic track.
  await client.setTalkbackActive(false);
  assert.equal(client.isTalkbackActive(), false);
  assert.equal(audioSender.replacedTracks[1], null);
  assert.equal(micTrack.stopped, true);
  assert.deepEqual(talkbackStates, [true, false]);

  // Permission denial surfaces clear error and keeps talkback inactive.
  denyMic = true;
  const denied = await client.setTalkbackActive(true);
  assert.equal(denied, false);
  assert.equal(client.isTalkbackActive(), false);
  assert.ok(errors.some((e) => e.includes("麦克风权限被拒绝")));

  // Stats polling parses codecs, resolution, fps, RTT, packetsLost, and dataChannelOpen.
  activePc.statsEntries = [
    { id: "c-v", type: "codec", mimeType: "video/H264" },
    { id: "c-a", type: "codec", mimeType: "audio/opus" },
    { id: "pair-1", type: "candidate-pair", state: "succeeded", nominated: true, currentRoundTripTime: 0.018 },
    { id: "in-v", type: "inbound-rtp", kind: "video", framesPerSecond: 29.8, frameWidth: 1280, frameHeight: 720, bytesReceived: 100_000, packetsLost: 1, codecId: "c-v" },
    { id: "in-a", type: "inbound-rtp", kind: "audio", bytesReceived: 8_000, packetsLost: 0, codecId: "c-a" },
  ];
  activePc.setConnectionState("connected");
  const polled = await client.pollStatsOnce();
  assert.equal(polled?.fps, 30);
  assert.equal(polled?.width, 1280);
  assert.equal(polled?.height, 720);
  assert.equal(polled?.rttMs, 18);
  assert.equal(polled?.packetsLost, 1);
  assert.equal(polled?.videoCodec, "H.264");
  assert.equal(polled?.audioCodec, "Opus");
  assert.equal(polled?.dataChannelOpen, true);
  assert.ok(statsEvents.length >= 1);

  // Close cleans up PC and sends mobile.webrtc.close.
  await client.close("user_stop");
  assert.equal(activePc.closed, true);
  assert.equal(client.getSessionId(), null);
  assert.ok(states.includes("connecting"));
  assert.ok(states.includes("connected"));
  assert.ok(states.includes("closed"));
  assert.equal(mock.calls.some((c) => c.name === "mobile.webrtc.close"), true);
  client.dispose();
});

test("EmbodiedWebRtcClient merges video and audio tracks arriving in separate remote MediaStreams", async () => {
  let activePc!: FakePeerConnection;
  const mock = createMockFrameApi({
    "mobile.webrtc.offer": (input) => {
      const req = input as { sessionId: string };
      return {
        sessionId: req.sessionId,
        sdp: "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 108\r\na=rtpmap:108 H264/90000\r\na=sendonly\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\na=sendrecv\r\n",
        candidates: [],
        facing: "front",
        maxDimension: 1280,
        maxFps: 30,
        audioReceive: true,
        audioSend: true,
        videoCodec: "H264",
        audioCodec: "opus",
      };
    },
    "mobile.webrtc.close": () => ({ active: false, state: "closed" }),
  });

  const client = new EmbodiedWebRtcClient(mock.api, {
    statsIntervalMs: 60_000,
    createPeerConnection: () => {
      activePc = new FakePeerConnection();
      return activePc as unknown as RTCPeerConnection;
    },
  });

  const fakeVideo = { muted: false, srcObject: null as FakeMediaStream | null, play: () => Promise.resolve() };
  client.attachVideoElement(fakeVideo as unknown as HTMLVideoElement);
  await client.connect({ facing: "front", maxDimension: 1280, maxFps: 30 });

  // Simulate str0m assigning separate random msids to video (stream A) and audio (stream B).
  const videoTrack = new FakeMediaStreamTrack("video");
  const audioTrack = new FakeMediaStreamTrack("audio");
  const streamA = new FakeMediaStream([videoTrack]);
  const streamB = new FakeMediaStream([audioTrack]);

  activePc.ontrack?.({
    track: videoTrack as unknown as MediaStreamTrack,
    streams: [streamA as unknown as MediaStream],
  } as unknown as RTCTrackEvent);
  activePc.ontrack?.({
    track: audioTrack as unknown as MediaStreamTrack,
    streams: [streamB as unknown as MediaStream],
  } as unknown as RTCTrackEvent);

  const attached = fakeVideo.srcObject;
  assert.ok(attached, "video element must keep an attached MediaStream");
  const kinds = attached.getTracks().map((t) => t.kind).sort();
  assert.deepEqual(kinds, ["audio", "video"]);
  client.dispose();
});

test("EmbodiedWebRtcClient surfaces explicit error when browser SDP offer lacks H.264", async () => {
  const errors: string[] = [];
  const mock = createMockFrameApi({
    "mobile.webrtc.offer": (input) => {
      const req = input as { sessionId: string };
      return {
        sessionId: req.sessionId,
        sdp: "v=0\r\nm=video 0 UDP/TLS/RTP/SAVPF 96\r\na=inactive\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\na=sendrecv\r\n",
        candidates: [],
        facing: "front",
        maxDimension: 1280,
        maxFps: 30,
        audioReceive: true,
        audioSend: true,
        videoCodec: "",
        audioCodec: "opus",
      };
    },
    "mobile.webrtc.close": () => ({ active: false, state: "closed" }),
  });

  const client = new EmbodiedWebRtcClient(mock.api, {
    statsIntervalMs: 60_000,
    callbacks: {
      onError: (msg) => errors.push(msg),
    },
    createPeerConnection: () => {
      const pc = new FakePeerConnection();
      pc.createOffer = async () => ({
        type: "offer",
        sdp: "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 VP8/90000\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n",
      });
      return pc as unknown as RTCPeerConnection;
    },
  });

  await client.connect({ facing: "front", maxDimension: 1280, maxFps: 30 });
  assert.ok(errors.some((e) => e.includes("ERR_H264_UNSUPPORTED")));
  const stats = await client.pollStatsOnce();
  assert.equal(stats?.videoCodec, null);
  client.dispose();
});
