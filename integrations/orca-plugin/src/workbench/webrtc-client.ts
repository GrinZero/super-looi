import type { OrcaFrameApi } from "orca/frame";
import type {
  EmbodiedCameraDimension,
  EmbodiedCameraFacing,
  EmbodiedTeleopTelemetryMessage,
  EmbodiedWebRtcConnectionState,
  MobileWebRtcIceCandidate,
  MobileWebRtcIceEvent,
  MobileWebRtcState,
  MobileWebRtcStateEvent,
} from "../generated/protocol.js";
import type {} from "../panel-contract.js";

export interface WebRtcClientStats {
  readonly fps: number | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly videoBitrateKbps: number | null;
  readonly audioBitrateKbps: number | null;
  readonly rttMs: number | null;
  readonly packetsLost: number | null;
  readonly videoCodec: string | null;
  readonly audioCodec: string | null;
  readonly dataChannelOpen: boolean;
}

export interface WebRtcConnectOptions {
  readonly facing: EmbodiedCameraFacing;
  readonly maxDimension: EmbodiedCameraDimension;
  readonly maxFps: number;
  readonly audioReceive?: boolean;
  readonly audioSend?: boolean;
}

export interface WebRtcReconfigureOptions {
  readonly facing?: EmbodiedCameraFacing;
  readonly maxDimension?: EmbodiedCameraDimension;
  readonly maxFps?: number;
  readonly audioReceive?: boolean;
  readonly audioSend?: boolean;
  readonly requestKeyframe?: boolean;
}

export interface EmbodiedWebRtcClientCallbacks {
  readonly onConnectionStateChange?: (state: EmbodiedWebRtcConnectionState, reason?: string) => void;
  readonly onRemoteStream?: (stream: MediaStream | null) => void;
  readonly onStats?: (stats: WebRtcClientStats) => void;
  readonly onDataChannelChange?: (open: boolean) => void;
  readonly onTelemetry?: (telemetry: EmbodiedTeleopTelemetryMessage) => void;
  readonly onTalkbackChange?: (active: boolean) => void;
  readonly onError?: (message: string) => void;
}

export interface EmbodiedWebRtcClientOptions {
  readonly callbacks?: EmbodiedWebRtcClientCallbacks;
  readonly statsIntervalMs?: number;
  readonly createPeerConnection?: (config: RTCConfiguration) => RTCPeerConnection;
  readonly getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  readonly getVideoCapabilities?: () => RTCRtpCapabilities | null;
}

interface PreviousBytesSample {
  readonly timestampMs: number;
  readonly videoBytes: number | null;
  readonly audioBytes: number | null;
}

type Disposable = { dispose(): void };

function generateSessionId(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `wb-${Date.now().toString(36)}-${rand}`;
}

function formatCodecLabel(rawMime: string | null | undefined): string | null {
  if (!rawMime) return null;
  const slash = rawMime.indexOf("/");
  const name = (slash >= 0 ? rawMime.slice(slash + 1) : rawMime).trim();
  if (!name) return null;
  const upper = name.toUpperCase();
  if (upper === "H264") return "H.264";
  if (upper === "OPUS") return "Opus";
  return name;
}

function inspectVideoSdpSection(sdp: string): {
  readonly hasVideoLine: boolean;
  readonly portZero: boolean;
  readonly inactive: boolean;
  readonly hasRtpmap: boolean;
  readonly hasH264: boolean;
} {
  const sections = sdp.split(/\r?\n(?=m=)/);
  const videoSection = sections.find((sec) => sec.startsWith("m=video "));
  if (!videoSection) {
    return { hasVideoLine: false, portZero: false, inactive: false, hasRtpmap: false, hasH264: false };
  }
  const lines = videoSection.split(/\r?\n/);
  const mParts = (lines[0] ?? "").trim().split(/\s+/);
  const portZero = mParts[1] === "0";
  const inactive = lines.some((line) => line.trim() === "a=inactive");
  const hasRtpmap = lines.some((line) => line.startsWith("a=rtpmap:"));
  const hasH264 = lines.some((line) => /^a=rtpmap:\d+\s+h264\/90000\b/i.test(line.trim()));
  return { hasVideoLine: true, portZero, inactive, hasRtpmap, hasH264 };
}

function formatMicError(error: unknown): string {
  const errName = error && typeof error === "object" && "name" in error ? String((error as { name: unknown }).name) : "";
  const errMsg = error instanceof Error ? error.message : String(error);
  if (errName === "NotAllowedError" || errName === "PermissionDeniedError" || errName === "SecurityError") {
    return "麦克风权限被拒绝：请在系统设置或浏览器权限中允许 Orca / 工作台访问麦克风后再开启对讲。";
  }
  if (errName === "NotFoundError" || errName === "DevicesNotFoundError") {
    return "未检测到可用的 Mac 麦克风设备，无法开启对讲。";
  }
  if (errName === "NotReadableError" || errName === "TrackStartError") {
    return "麦克风正被其他应用占用或无法读取，请稍后重试。";
  }
  return `开启对讲失败：${errMsg || errName || "未知麦克风错误"}`;
}

function parseTelemetryMessage(raw: unknown): EmbodiedTeleopTelemetryMessage | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || parsed.type !== "telemetry") return null;
    const headingDeg =
      parsed.headingDeg === null
        ? null
        : typeof parsed.headingDeg === "number" && Number.isFinite(parsed.headingDeg)
          ? parsed.headingDeg
          : null;
    const servoActive = Boolean(parsed.servoActive);
    const cliffAny = Boolean(parsed.cliffAny);
    const ts = typeof parsed.ts === "number" && Number.isFinite(parsed.ts) ? parsed.ts : Date.now();
    return { type: "telemetry", headingDeg, servoActive, cliffAny, ts };
  } catch {
    return null;
  }
}

export class EmbodiedWebRtcClient {
  private readonly api: OrcaFrameApi;
  private readonly callbacks: EmbodiedWebRtcClientCallbacks;
  private readonly statsIntervalMs: number;
  private readonly createPeerConnectionFn?: (config: RTCConfiguration) => RTCPeerConnection;
  private readonly getUserMediaFn?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  private readonly getVideoCapabilitiesFn?: () => RTCRtpCapabilities | null;
  private readonly disposables: Disposable[] = [];

  private pc: RTCPeerConnection | null = null;
  private dataChannel: RTCDataChannel | null = null;
  private audioSender: RTCRtpSender | null = null;
  private remoteStream: MediaStream | null = null;
  private videoElement: HTMLVideoElement | null = null;
  private micStream: MediaStream | null = null;
  private micTrack: MediaStreamTrack | null = null;

  private sessionId: string | null = null;
  private state: EmbodiedWebRtcConnectionState = "idle";
  private speakerMuted = false;
  private talkbackActive = false;
  private dataChannelOpen = false;
  private remoteDescriptionSet = false;
  private offerAccepted = false;
  private teleopSeq = 0;

  private negotiatedVideoCodec: string | null = null;
  private negotiatedAudioCodec: string | null = null;
  private pendingLocalCandidates: MobileWebRtcIceCandidate[] = [];
  private pendingRemoteCandidates: MobileWebRtcIceCandidate[] = [];
  private statsTimer: ReturnType<typeof setInterval> | undefined;
  private prevBytesSample: PreviousBytesSample | null = null;
  private lastStats: WebRtcClientStats | null = null;
  private disposed = false;

  constructor(api: OrcaFrameApi, options: EmbodiedWebRtcClientOptions = {}) {
    this.api = api;
    this.callbacks = options.callbacks ?? {};
    this.statsIntervalMs = options.statsIntervalMs ?? 1000;
    this.createPeerConnectionFn = options.createPeerConnection;
    this.getUserMediaFn = options.getUserMedia;
    this.getVideoCapabilitiesFn = options.getVideoCapabilities;

    if (typeof this.api.plugin?.on === "function") {
      this.disposables.push(
        this.api.plugin.on("mobile.webrtc.ice", (event) => {
          this.handleRemoteIce(event);
        }),
      );
      this.disposables.push(
        this.api.plugin.on("mobile.webrtc.state", (event) => {
          this.handleRemoteState(event);
        }),
      );
    }
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  getConnectionState(): EmbodiedWebRtcConnectionState {
    return this.state;
  }

  getRemoteStream(): MediaStream | null {
    return this.remoteStream;
  }

  isDataChannelOpen(): boolean {
    return this.dataChannelOpen && this.dataChannel?.readyState === "open";
  }

  isSpeakerMuted(): boolean {
    return this.speakerMuted;
  }

  isTalkbackActive(): boolean {
    return this.talkbackActive;
  }

  getLastStats(): WebRtcClientStats | null {
    return this.lastStats;
  }

  attachVideoElement(video: HTMLVideoElement | null): void {
    this.videoElement = video;
    if (!video) return;
    video.muted = this.speakerMuted;
    if (video.srcObject !== this.remoteStream) {
      video.srcObject = this.remoteStream;
    }
    if (this.remoteStream && typeof video.play === "function") {
      void video.play().catch(() => {});
    }
  }

  private setState(next: EmbodiedWebRtcConnectionState, reason?: string): void {
    if (this.state === next && !reason) return;
    this.state = next;
    this.callbacks.onConnectionStateChange?.(next, reason);
  }

  private createPeerConnection(): RTCPeerConnection {
    const config: RTCConfiguration = { iceServers: [] };
    if (this.createPeerConnectionFn) {
      return this.createPeerConnectionFn(config);
    }
    if (typeof RTCPeerConnection === "undefined") {
      throw new Error("[stage=workbench.webrtc.init code=ERR_WEBRTC_UNAVAILABLE] RTCPeerConnection is unavailable in this environment");
    }
    return new RTCPeerConnection(config);
  }

  private preferH264OnVideoTransceiver(transceiver: RTCRtpTransceiver): void {
    if (typeof transceiver.setCodecPreferences !== "function") return;
    let capabilities: RTCRtpCapabilities | null = null;
    try {
      if (this.getVideoCapabilitiesFn) {
        capabilities = this.getVideoCapabilitiesFn();
      } else if (typeof RTCRtpReceiver !== "undefined" && typeof RTCRtpReceiver.getCapabilities === "function") {
        capabilities = RTCRtpReceiver.getCapabilities("video");
      }
    } catch {
      return;
    }
    const codecs = capabilities?.codecs;
    if (!codecs || codecs.length === 0) return;

    const h264: RTCRtpCodec[] = [];
    const others: RTCRtpCodec[] = [];
    for (const codec of codecs) {
      if (codec.mimeType.toLowerCase() === "video/h264") {
        h264.push(codec);
      } else {
        others.push(codec);
      }
    }
    if (h264.length === 0) return;
    try {
      transceiver.setCodecPreferences([...h264, ...others]);
    } catch {
      // Ignore browser codec preference rejections and keep default SDP order.
    }
  }

  async connect(options: WebRtcConnectOptions): Promise<void> {
    if (this.disposed) return;
    if (this.pc || this.sessionId) {
      await this.close("reconnect", true);
    }

    const sessionId = generateSessionId();
    this.sessionId = sessionId;
    this.remoteDescriptionSet = false;
    this.offerAccepted = false;
    this.pendingLocalCandidates = [];
    this.pendingRemoteCandidates = [];
    this.prevBytesSample = null;
    this.negotiatedVideoCodec = null;
    this.negotiatedAudioCodec = null;
    this.dataChannelOpen = false;
    this.lastStats = null;
    this.setState("connecting");

    let pc: RTCPeerConnection;
    try {
      pc = this.createPeerConnection();
    } catch (error) {
      this.sessionId = null;
      const msg = error instanceof Error ? error.message : String(error);
      this.setState("failed", msg);
      this.callbacks.onError?.(msg);
      throw error;
    }
    this.pc = pc;

    // 1. Video transceiver: recvonly, preferring H.264.
    const videoTransceiver = pc.addTransceiver("video", { direction: "recvonly" });
    this.preferH264OnVideoTransceiver(videoTransceiver);

    // 2. Audio transceiver: ALWAYS sendrecv upfront so toggling Mac mic talkback needs zero SDP renegotiation.
    const audioTransceiver = pc.addTransceiver("audio", { direction: "sendrecv" });
    this.audioSender = audioTransceiver.sender;

    // 3. Unordered, unreliable DataChannel "teleop" created BEFORE createOffer().
    const dc = pc.createDataChannel("teleop", { ordered: false, maxRetransmits: 0 });
    this.dataChannel = dc;
    dc.onopen = () => {
      if (this.sessionId !== sessionId) return;
      this.dataChannelOpen = true;
      this.callbacks.onDataChannelChange?.(true);
      void this.pollStatsOnce();
    };
    dc.onclose = () => {
      if (this.sessionId !== sessionId) return;
      this.dataChannelOpen = false;
      this.callbacks.onDataChannelChange?.(false);
    };
    dc.onerror = () => {
      if (this.sessionId !== sessionId) return;
      this.dataChannelOpen = false;
      this.callbacks.onDataChannelChange?.(false);
    };
    dc.onmessage = (ev: MessageEvent) => {
      if (this.sessionId !== sessionId) return;
      const telemetry = parseTelemetryMessage(ev.data);
      if (telemetry) {
        this.callbacks.onTelemetry?.(telemetry);
      }
    };

    // 4. Remote media tracks.
    // Merge all remote tracks into a single MediaStream: str0m assigns distinct random msids
    // per m-line, so overwriting remoteStream with ev.streams[0] on the second (audio) ontrack
    // event would evict the video track from <video>.srcObject.
    pc.ontrack = (ev: RTCTrackEvent) => {
      if (this.sessionId !== sessionId) return;
      const incomingTrack = ev.track ?? null;
      const incomingStream = ev.streams?.[0] ?? null;

      let stream = this.remoteStream;
      if (!stream) {
        if (typeof MediaStream !== "undefined") {
          stream = new MediaStream();
        } else if (incomingStream) {
          stream = incomingStream;
        }
      }

      if (stream) {
        const tracksToMerge: MediaStreamTrack[] = [];
        if (incomingTrack) {
          tracksToMerge.push(incomingTrack);
        } else if (incomingStream && incomingStream !== stream && typeof incomingStream.getTracks === "function") {
          tracksToMerge.push(...incomingStream.getTracks());
        }

        if (typeof stream.addTrack === "function") {
          const existing = typeof stream.getTracks === "function" ? stream.getTracks() : [];
          for (const track of tracksToMerge) {
            if (existing.includes(track)) continue;
            if (typeof stream.removeTrack === "function") {
              for (const old of existing) {
                if (old !== track && old.kind === track.kind) {
                  stream.removeTrack(old);
                }
              }
            }
            stream.addTrack(track);
          }
        }

        this.remoteStream = stream;
        if (this.videoElement) {
          this.videoElement.muted = this.speakerMuted;
          if (this.videoElement.srcObject !== stream) {
            this.videoElement.srcObject = stream;
          }
          if (typeof this.videoElement.play === "function") {
            void this.videoElement.play().catch(() => {});
          }
        }
        if (incomingTrack && "onunmute" in incomingTrack) {
          incomingTrack.onunmute = () => {
            if (this.sessionId === sessionId && this.videoElement && typeof this.videoElement.play === "function") {
              void this.videoElement.play().catch(() => {});
            }
          };
        }
        this.callbacks.onRemoteStream?.(stream);
      }
    };

    // 5. Local trickle ICE candidates.
    pc.onicecandidate = (ev: RTCPeerConnectionIceEvent) => {
      if (this.sessionId !== sessionId || !ev.candidate || !ev.candidate.candidate) return;
      const cand: MobileWebRtcIceCandidate = {
        candidate: ev.candidate.candidate,
        ...(ev.candidate.sdpMid !== undefined ? { sdpMid: ev.candidate.sdpMid } : {}),
        ...(ev.candidate.sdpMLineIndex !== undefined ? { sdpMLineIndex: ev.candidate.sdpMLineIndex } : {}),
      };
      if (!this.offerAccepted) {
        this.pendingLocalCandidates.push(cand);
        return;
      }
      void this.sendLocalIceCandidate(sessionId, cand);
    };

    const handlePcStateChange = () => {
      if (this.sessionId !== sessionId || this.pc !== pc) return;
      const conn = pc.connectionState;
      const ice = pc.iceConnectionState;
      if (conn === "connected" || (!conn && (ice === "connected" || ice === "completed"))) {
        this.setState("connected");
        this.startStatsPolling();
      } else if (conn === "failed" || ice === "failed") {
        this.stopStatsPolling();
        this.setState("failed", "WebRTC P2P connection failed");
      } else if (conn === "closed") {
        this.stopStatsPolling();
        this.setState("closed");
      }
    };
    pc.onconnectionstatechange = handlePcStateChange;
    pc.oniceconnectionstatechange = handlePcStateChange;

    try {
      const offer = await pc.createOffer();
      if (this.sessionId !== sessionId) return;
      await pc.setLocalDescription(offer);
      if (this.sessionId !== sessionId) return;

      const localSdp = pc.localDescription?.sdp ?? offer.sdp ?? "";
      const answer = await this.api.plugin.request("mobile.webrtc.offer", {
        sessionId,
        sdp: localSdp,
        facing: options.facing,
        maxDimension: options.maxDimension,
        maxFps: options.maxFps,
        audioReceive: options.audioReceive ?? true,
        audioSend: options.audioSend ?? true,
      });

      if (this.sessionId !== sessionId || this.pc !== pc) {
        // Closed or superseded while awaiting offer answer; clean up mobile side.
        void this.api.plugin.request("mobile.webrtc.close", { sessionId, reason: "superseded" }).catch(() => {});
        return;
      }

      const offerVideo = inspectVideoSdpSection(localSdp);
      const answerVideo = inspectVideoSdpSection(answer.sdp);
      const videoRejected =
        answerVideo.portZero ||
        answerVideo.inactive ||
        (answerVideo.hasRtpmap && !answerVideo.hasH264);

      this.negotiatedVideoCodec = videoRejected ? null : formatCodecLabel(answer.videoCodec);
      this.negotiatedAudioCodec = formatCodecLabel(answer.audioCodec);
      await pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
      if (this.sessionId !== sessionId || this.pc !== pc) return;

      if (offerVideo.hasRtpmap && !offerVideo.hasH264) {
        this.callbacks.onError?.(
          "[stage=workbench.webrtc.video code=ERR_H264_UNSUPPORTED] 当前浏览器/运行环境未提供 H.264 WebRTC 视频解码能力，语音对讲与底座遥控可用；如需观看实时画面，请在 Chrome 或 Safari 中打开工作台。",
        );
      } else if (videoRejected) {
        this.callbacks.onError?.(
          "[stage=workbench.webrtc.video code=ERR_VIDEO_NEGOTIATION_REJECTED] 视频轨未协商成功（SDP video m-line 被拒绝或未匹配 H.264），仅语音与底座遥控可用。",
        );
      }

      this.remoteDescriptionSet = true;
      this.offerAccepted = true;

      for (const cand of answer.candidates ?? []) {
        await this.addRemoteIceCandidate(pc, cand);
      }
      const queuedRemote = this.pendingRemoteCandidates.splice(0);
      for (const cand of queuedRemote) {
        await this.addRemoteIceCandidate(pc, cand);
      }

      const queuedLocal = this.pendingLocalCandidates.splice(0);
      for (const cand of queuedLocal) {
        void this.sendLocalIceCandidate(sessionId, cand);
      }

      // If peer connection already reached connected during SDP/ICE setup, sync state immediately.
      handlePcStateChange();
    } catch (error) {
      if (this.sessionId === sessionId) {
        const msg = error instanceof Error ? error.message : String(error);
        this.teardownLocalResources("offer_failed");
        this.setState("failed", msg);
        this.callbacks.onError?.(msg);
      }
      throw error;
    }
  }

  private async sendLocalIceCandidate(sessionId: string, cand: MobileWebRtcIceCandidate): Promise<void> {
    if (this.sessionId !== sessionId) return;
    try {
      await this.api.plugin.request("mobile.webrtc.ice", {
        sessionId,
        candidate: cand.candidate,
        ...(cand.sdpMid !== undefined ? { sdpMid: cand.sdpMid } : {}),
        ...(cand.sdpMLineIndex !== undefined ? { sdpMLineIndex: cand.sdpMLineIndex } : {}),
      });
    } catch {
      // Best-effort trickle ICE delivery; peer may already be closing or connected.
    }
  }

  private async addRemoteIceCandidate(pc: RTCPeerConnection, cand: MobileWebRtcIceCandidate): Promise<void> {
    if (!cand.candidate) return;
    try {
      await pc.addIceCandidate({
        candidate: cand.candidate,
        sdpMid: cand.sdpMid ?? undefined,
        sdpMLineIndex: cand.sdpMLineIndex ?? undefined,
      });
    } catch {
      // Ignore late or redundant ICE candidates.
    }
  }

  handleRemoteIce(event: MobileWebRtcIceEvent): void {
    if (!event || !this.sessionId || event.sessionId !== this.sessionId || !this.pc) return;
    const cand: MobileWebRtcIceCandidate = {
      candidate: event.candidate,
      ...(event.sdpMid !== undefined ? { sdpMid: event.sdpMid } : {}),
      ...(event.sdpMLineIndex !== undefined ? { sdpMLineIndex: event.sdpMLineIndex } : {}),
    };
    if (!this.remoteDescriptionSet) {
      this.pendingRemoteCandidates.push(cand);
      return;
    }
    void this.addRemoteIceCandidate(this.pc, cand);
  }

  handleRemoteState(event: MobileWebRtcStateEvent): void {
    if (!event || !this.sessionId) return;
    if (event.sessionId && event.sessionId !== this.sessionId) return;
    if (event.state === "closed" || event.state === "failed") {
      this.teardownLocalResources(event.reason);
      this.setState(event.state, event.reason);
    }
  }

  async reconfigure(options: WebRtcReconfigureOptions): Promise<MobileWebRtcState | null> {
    if (!this.sessionId || !this.pc) return null;
    return this.api.plugin.request("mobile.webrtc.reconfigure", {
      sessionId: this.sessionId,
      ...(options.facing !== undefined ? { facing: options.facing } : {}),
      ...(options.maxDimension !== undefined ? { maxDimension: options.maxDimension } : {}),
      ...(options.maxFps !== undefined ? { maxFps: options.maxFps } : {}),
      ...(options.audioReceive !== undefined ? { audioReceive: options.audioReceive } : {}),
      ...(options.audioSend !== undefined ? { audioSend: options.audioSend } : {}),
      ...(options.requestKeyframe !== undefined ? { requestKeyframe: options.requestKeyframe } : {}),
    });
  }

  setSpeakerMuted(muted: boolean): void {
    this.speakerMuted = muted;
    if (this.videoElement) {
      this.videoElement.muted = muted;
      if (!muted && this.remoteStream && typeof this.videoElement.play === "function") {
        void this.videoElement.play().catch(() => {});
      }
    }
  }

  async setTalkbackActive(active: boolean): Promise<boolean> {
    if (!active) {
      await this.disableTalkback();
      return true;
    }
    if (!this.pc || !this.audioSender) {
      const msg = "请先建立 WebRTC 实时连接后再开启对讲。";
      this.callbacks.onError?.(msg);
      return false;
    }
    if (this.talkbackActive && this.micTrack && this.micTrack.readyState !== "ended") {
      return true;
    }

    const sessionId = this.sessionId;
    const sender = this.audioSender;
    const getUserMedia =
      this.getUserMediaFn ??
      (typeof navigator !== "undefined" && navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === "function"
        ? (constraints: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(constraints)
        : null);

    if (!getUserMedia) {
      const msg = "当前环境不支持麦克风采集（navigator.mediaDevices.getUserMedia 不可用）。";
      this.talkbackActive = false;
      this.callbacks.onTalkbackChange?.(false);
      this.callbacks.onError?.(msg);
      return false;
    }

    let stream: MediaStream;
    try {
      stream = await getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (error) {
      const msg = formatMicError(error);
      this.talkbackActive = false;
      this.callbacks.onTalkbackChange?.(false);
      this.callbacks.onError?.(msg);
      return false;
    }

    const track = stream.getAudioTracks()[0] ?? null;
    if (!track) {
      for (const t of stream.getTracks()) t.stop();
      const msg = "未获取到可用的麦克风音轨，请检查系统音频输入设置。";
      this.talkbackActive = false;
      this.callbacks.onTalkbackChange?.(false);
      this.callbacks.onError?.(msg);
      return false;
    }

    if (this.disposed || this.sessionId !== sessionId || this.audioSender !== sender) {
      for (const t of stream.getTracks()) t.stop();
      return false;
    }

    try {
      await sender.replaceTrack(track);
    } catch (error) {
      for (const t of stream.getTracks()) t.stop();
      const msg = formatMicError(error);
      this.talkbackActive = false;
      this.callbacks.onTalkbackChange?.(false);
      this.callbacks.onError?.(msg);
      return false;
    }

    if (this.disposed || this.sessionId !== sessionId || this.audioSender !== sender) {
      await sender.replaceTrack(null).catch(() => {});
      for (const t of stream.getTracks()) t.stop();
      return false;
    }

    this.micStream = stream;
    this.micTrack = track;
    this.talkbackActive = true;
    this.callbacks.onTalkbackChange?.(true);
    return true;
  }

  private async disableTalkback(): Promise<void> {
    const sender = this.audioSender;
    const stream = this.micStream;
    const track = this.micTrack;
    this.micStream = null;
    this.micTrack = null;
    const wasActive = this.talkbackActive;
    this.talkbackActive = false;

    if (sender) {
      await sender.replaceTrack(null).catch(() => {});
    }
    if (track) {
      try {
        track.stop();
      } catch {
        // Ignore already-stopped track errors.
      }
    }
    if (stream) {
      for (const t of stream.getTracks()) {
        try {
          t.stop();
        } catch {
          // Ignore track stop errors.
        }
      }
    }
    if (wasActive) {
      this.callbacks.onTalkbackChange?.(false);
    }
  }

  sendServoDrive(speed: number, turn: number, ttlMs?: number): boolean {
    if (!this.dataChannel || this.dataChannel.readyState !== "open") {
      return false;
    }
    const payload: Record<string, unknown> = {
      type: "servo.drive",
      seq: ++this.teleopSeq,
      speed: Math.max(-127, Math.min(127, Math.round(speed))),
      turn: Math.max(-127, Math.min(127, Math.round(turn))),
      ...(ttlMs !== undefined ? { ttlMs: Math.max(100, Math.min(2000, Math.round(ttlMs))) } : {}),
    };
    try {
      this.dataChannel.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  sendBodyStop(): boolean {
    if (!this.dataChannel || this.dataChannel.readyState !== "open") {
      return false;
    }
    try {
      this.dataChannel.send(
        JSON.stringify({
          type: "body.stop",
          seq: ++this.teleopSeq,
        }),
      );
      return true;
    } catch {
      return false;
    }
  }

  private startStatsPolling(): void {
    if (this.statsTimer !== undefined) return;
    void this.pollStatsOnce();
    this.statsTimer = setInterval(() => {
      void this.pollStatsOnce();
    }, this.statsIntervalMs);
  }

  private stopStatsPolling(): void {
    if (this.statsTimer !== undefined) {
      clearInterval(this.statsTimer);
      this.statsTimer = undefined;
    }
  }

  async pollStatsOnce(): Promise<WebRtcClientStats | null> {
    const pc = this.pc;
    if (!pc || typeof pc.getStats !== "function") return null;
    try {
      const report = await pc.getStats();
      if (this.pc !== pc) return null;

      const codecs = new Map<string, string>();
      let selectedPairId: string | null = null;
      const candidatePairs: Array<Record<string, unknown>> = [];

      let fps: number | null = null;
      let width: number | null = null;
      let height: number | null = null;
      let videoBytes: number | null = null;
      let audioBytes: number | null = null;
      let packetsLost: number | null = null;
      let videoCodecId: string | null = null;
      let audioCodecId: string | null = null;

      report.forEach((rawStat) => {
        const stat = rawStat as Record<string, unknown>;
        const type = stat.type;
        if (type === "codec" && typeof stat.id === "string" && typeof stat.mimeType === "string") {
          codecs.set(stat.id, stat.mimeType);
        } else if (type === "transport" && typeof stat.selectedCandidatePairId === "string") {
          selectedPairId = stat.selectedCandidatePairId;
        } else if (type === "candidate-pair") {
          candidatePairs.push(stat);
        } else if (type === "inbound-rtp") {
          const kind = stat.kind ?? stat.mediaType;
          if (kind === "video") {
            if (typeof stat.framesPerSecond === "number" && Number.isFinite(stat.framesPerSecond)) {
              fps = Math.round(stat.framesPerSecond);
            }
            if (typeof stat.frameWidth === "number" && stat.frameWidth > 0) {
              width = stat.frameWidth;
            }
            if (typeof stat.frameHeight === "number" && stat.frameHeight > 0) {
              height = stat.frameHeight;
            }
            if (typeof stat.bytesReceived === "number" && Number.isFinite(stat.bytesReceived)) {
              videoBytes = stat.bytesReceived;
            }
            if (typeof stat.packetsLost === "number" && Number.isFinite(stat.packetsLost)) {
              packetsLost = (packetsLost ?? 0) + stat.packetsLost;
            }
            if (typeof stat.codecId === "string") {
              videoCodecId = stat.codecId;
            }
          } else if (kind === "audio") {
            if (typeof stat.bytesReceived === "number" && Number.isFinite(stat.bytesReceived)) {
              audioBytes = stat.bytesReceived;
            }
            if (typeof stat.packetsLost === "number" && Number.isFinite(stat.packetsLost)) {
              packetsLost = (packetsLost ?? 0) + stat.packetsLost;
            }
            if (typeof stat.codecId === "string") {
              audioCodecId = stat.codecId;
            }
          }
        }
      });

      let rttMs: number | null = null;
      const chosenPair =
        (selectedPairId ? candidatePairs.find((p) => p.id === selectedPairId) : undefined) ??
        candidatePairs.find((p) => p.state === "succeeded" && (p.nominated === true || p.selected === true)) ??
        candidatePairs.find((p) => p.state === "succeeded");
      if (chosenPair && typeof chosenPair.currentRoundTripTime === "number" && Number.isFinite(chosenPair.currentRoundTripTime)) {
        rttMs = Math.round(chosenPair.currentRoundTripTime * 1000);
      }

      const now = Date.now();
      let videoBitrateKbps: number | null = null;
      let audioBitrateKbps: number | null = null;
      if (this.prevBytesSample) {
        const dtSec = (now - this.prevBytesSample.timestampMs) / 1000;
        if (dtSec > 0.1) {
          if (videoBytes !== null && this.prevBytesSample.videoBytes !== null && videoBytes >= this.prevBytesSample.videoBytes) {
            videoBitrateKbps = Math.round(((videoBytes - this.prevBytesSample.videoBytes) * 8) / (dtSec * 1000));
          }
          if (audioBytes !== null && this.prevBytesSample.audioBytes !== null && audioBytes >= this.prevBytesSample.audioBytes) {
            audioBitrateKbps = Math.round(((audioBytes - this.prevBytesSample.audioBytes) * 8) / (dtSec * 1000));
          }
        }
      }
      this.prevBytesSample = { timestampMs: now, videoBytes, audioBytes };

      const videoCodec =
        formatCodecLabel(videoCodecId ? codecs.get(videoCodecId) : null) ?? this.negotiatedVideoCodec;
      const audioCodec =
        formatCodecLabel(audioCodecId ? codecs.get(audioCodecId) : null) ?? this.negotiatedAudioCodec;

      const stats: WebRtcClientStats = {
        fps,
        width,
        height,
        videoBitrateKbps,
        audioBitrateKbps,
        rttMs,
        packetsLost,
        videoCodec,
        audioCodec,
        dataChannelOpen: this.isDataChannelOpen(),
      };
      this.lastStats = stats;
      this.callbacks.onStats?.(stats);
      return stats;
    } catch {
      return null;
    }
  }

  private teardownLocalResources(_reason?: string): void {
    this.stopStatsPolling();
    this.sessionId = null;
    this.remoteDescriptionSet = false;
    this.offerAccepted = false;
    this.pendingLocalCandidates = [];
    this.pendingRemoteCandidates = [];
    this.prevBytesSample = null;
    this.lastStats = null;

    if (this.micTrack) {
      try {
        this.micTrack.stop();
      } catch {
        // ignore
      }
      this.micTrack = null;
    }
    if (this.micStream) {
      for (const t of this.micStream.getTracks()) {
        try {
          t.stop();
        } catch {
          // ignore
        }
      }
      this.micStream = null;
    }
    if (this.talkbackActive) {
      this.talkbackActive = false;
      this.callbacks.onTalkbackChange?.(false);
    }

    if (this.dataChannel) {
      this.dataChannel.onopen = null;
      this.dataChannel.onclose = null;
      this.dataChannel.onerror = null;
      this.dataChannel.onmessage = null;
      try {
        this.dataChannel.close();
      } catch {
        // ignore
      }
      this.dataChannel = null;
    }
    if (this.dataChannelOpen) {
      this.dataChannelOpen = false;
      this.callbacks.onDataChannelChange?.(false);
    }

    this.audioSender = null;
    if (this.pc) {
      this.pc.ontrack = null;
      this.pc.onicecandidate = null;
      this.pc.onconnectionstatechange = null;
      this.pc.oniceconnectionstatechange = null;
      try {
        this.pc.close();
      } catch {
        // ignore
      }
      this.pc = null;
    }

    if (this.remoteStream) {
      this.remoteStream = null;
      if (this.videoElement) {
        this.videoElement.srcObject = null;
      }
      this.callbacks.onRemoteStream?.(null);
    }
  }

  async close(reason?: string, notifyRemote = true): Promise<void> {
    const sid = this.sessionId;
    this.teardownLocalResources(reason);
    if (this.state !== "closed" && this.state !== "idle") {
      this.setState("closed", reason);
    }
    if (notifyRemote && sid) {
      await this.api.plugin
        .request("mobile.webrtc.close", {
          sessionId: sid,
          ...(reason ? { reason } : {}),
        })
        .catch(() => {});
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const sid = this.sessionId;
    this.teardownLocalResources("dispose");
    if (sid) {
      void this.api.plugin.request("mobile.webrtc.close", { sessionId: sid, reason: "workbench_disposed" }).catch(() => {});
    }
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
  }
}
